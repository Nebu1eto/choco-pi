import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  compile,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
  type Static,
  type Validator,
} from "@earendil-works/pi-schema";
import type { ByType, ResponsesStreamEvent } from "./stream-event-schema.ts";
import type { ResponsesStreamContext } from "./stream-state.ts";

type StreamEvents = ByType<ResponsesStreamEvent>;

const OPEN = { open: true } as const;
const optionalCount = opt(nullable(num()));
const optionalText = opt(nullable(str()));

const terminalResponseSchema = obj(
  {
    id: opt(unknown()),
    status: opt(unknown()),
    usage: opt(unknown()),
    service_tier: opt(unknown()),
    incomplete_details: opt(unknown()),
    error: opt(unknown()),
  },
  OPEN,
);
const responseUsageSchema = obj(
  {
    input_tokens: optionalCount,
    output_tokens: optionalCount,
    total_tokens: optionalCount,
    input_tokens_details: opt(
      nullable(obj({ cached_tokens: optionalCount, cache_write_tokens: optionalCount }, OPEN)),
    ),
    output_tokens_details: opt(nullable(obj({ reasoning_tokens: optionalCount }, OPEN))),
  },
  OPEN,
);
const serviceTierSchema = nullable(
  oneOf(["auto", "default", "flex", "scale", "priority", "fast", "ultrafast"]),
);
const incompleteDetailsSchema = obj({ reason: str() }, OPEN);
const responseErrorSchema = obj({ code: optionalText, message: optionalText }, OPEN);

const terminalResponseValidator = compile(terminalResponseSchema);
const responseUsageValidator = compile(responseUsageSchema);
const serviceTierValidator = compile(serviceTierSchema);
const incompleteDetailsValidator = compile(incompleteDetailsSchema);
const responseErrorValidator = compile(responseErrorSchema);
const textValidator = compile(str());

type ResponseUsage = Static<typeof responseUsageSchema>;
type ServiceTier = Static<typeof serviceTierSchema>;

interface TerminalResponse {
  id: string | undefined;
  status: string | undefined;
  usage: ResponseUsage | undefined;
  serviceTier: ServiceTier | undefined;
  incompleteReason: string | undefined;
}

interface MappedStopReason {
  stopReason: AssistantMessage["stopReason"];
  errorMessage?: string | undefined;
}

function decoded<Value>(validator: Validator<Value>, value: BoundaryValue): Value | undefined {
  return validator.check(value) ? value : undefined;
}

function nonEmptyText(value: BoundaryValue): string | undefined {
  const text = decoded(textValidator, value);
  return text === "" ? undefined : text;
}

function readTerminalResponse(value: BoundaryValue): TerminalResponse {
  const response = decoded(terminalResponseValidator, value);
  return {
    id: decoded(textValidator, response?.id),
    status: decoded(textValidator, response?.status),
    usage: decoded(responseUsageValidator, response?.usage),
    serviceTier: decoded(serviceTierValidator, response?.service_tier),
    incompleteReason: decoded(incompleteDetailsValidator, response?.incomplete_details)?.reason,
  };
}

function responseUsage(usage: ResponseUsage): Usage {
  const cachedTokens = usage.input_tokens_details?.cached_tokens ?? 0;
  const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens ?? 0;
  const converted: Usage = {
    input: Math.max(0, (usage.input_tokens ?? 0) - cachedTokens - cacheWriteTokens),
    output: usage.output_tokens ?? 0,
    cacheRead: cachedTokens,
    cacheWrite: cacheWriteTokens,
    totalTokens: usage.total_tokens ?? 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  Object.assign(converted, { reasoning: usage.output_tokens_details?.reasoning_tokens ?? 0 });
  return converted;
}

function applyServiceTierPricing(
  responseServiceTier: ServiceTier | undefined,
  context: ResponsesStreamContext,
): void {
  const { options, output } = context;
  if (!options?.applyServiceTierPricing) return;
  const serviceTier = options.resolveServiceTier
    ? options.resolveServiceTier(responseServiceTier, options.serviceTier)
    : (responseServiceTier ?? options.serviceTier);
  options.applyServiceTierPricing(output.usage, serviceTier);
}

function incompleteStopReason(incompleteReason: string | undefined): MappedStopReason {
  if (incompleteReason === "max_output_tokens") return { stopReason: "length" };
  return {
    stopReason: "error",
    errorMessage: incompleteReason
      ? `Response incomplete: ${incompleteReason}`
      : "Response incomplete without a provider reason",
  };
}

function mapStopReason(status: string | undefined, incompleteReason?: string): MappedStopReason {
  if (!status) return { stopReason: "pending" };
  switch (status) {
    case "completed":
      return { stopReason: "stop" };
    case "incomplete":
      return incompleteStopReason(incompleteReason);
    case "failed":
    case "cancelled":
      return { stopReason: "error" };
    case "in_progress":
    case "queued":
      return { stopReason: "pending" };
    default:
      throw new Error(`Unhandled stop reason: ${status}`);
  }
}

function rawStopReasonOf(response: TerminalResponse): string | undefined {
  if (!response.incompleteReason) return response.status;
  return `${String(response.status)}.${response.incompleteReason}`;
}

function applyStopReason(response: TerminalResponse, output: AssistantMessage): void {
  const rawStopReason = rawStopReasonOf(response);
  if (rawStopReason !== undefined) output.rawStopReason = rawStopReason;
  const mappedStop = mapStopReason(response.status, response.incompleteReason);
  output.stopReason = mappedStop.stopReason;
  if (mappedStop.errorMessage !== undefined) output.errorMessage = mappedStop.errorMessage;
  if (output.content.some((block) => block.type === "toolCall") && output.stopReason === "stop") {
    output.stopReason = "toolUse";
  }
}

export function handleResponseCreated(
  event: StreamEvents["response.created"],
  context: ResponsesStreamContext,
): void {
  context.output.responseId = event.response.id;
}

export function handleResponseFinished(
  event: StreamEvents["response.completed"] | StreamEvents["response.incomplete"],
  context: ResponsesStreamContext,
): void {
  const { output } = context;
  const response = readTerminalResponse(event.response);
  if (response.id) output.responseId = response.id;
  if (response.usage) output.usage = responseUsage(response.usage);
  context.calculateCost(output.usage);
  applyServiceTierPricing(response.serviceTier, context);
  applyStopReason(response, output);
}

export function handleErrorEvent(event: StreamEvents["error"]): never {
  const details = [nonEmptyText(event.code), nonEmptyText(event.message)]
    .filter((part) => part !== undefined)
    .join(": ");
  throw new Error(details || "Unknown error");
}

function failureMessage(value: BoundaryValue): string {
  const response = decoded(terminalResponseValidator, value);
  const error = decoded(responseErrorValidator, response?.error);
  if (error) {
    return `${nonEmptyText(error.code) ?? "unknown"}: ${nonEmptyText(error.message) ?? "no message"}`;
  }
  const incompleteReason = decoded(
    incompleteDetailsValidator,
    response?.incomplete_details,
  )?.reason;
  return incompleteReason
    ? `incomplete: ${incompleteReason}`
    : "Unknown error (no error details in response)";
}

export function handleResponseFailed(event: StreamEvents["response.failed"]): never {
  throw new Error(failureMessage(event.response));
}
