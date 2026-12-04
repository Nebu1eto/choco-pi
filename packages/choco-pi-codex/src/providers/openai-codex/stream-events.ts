import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { isString, isNumber, isBoolean } from "@choco-pi/code-mode/value-guards";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import { processResponsesStream } from "../openai-responses/shared.ts";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
} from "@earendil-works/pi-ai";
import {
  CODEX_RESPONSE_STATUSES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  DEFAULT_OVERLOAD_INITIAL_RETRY_DELAY_MS,
  DEFAULT_OVERLOAD_RECOVERY_BUDGET_MS,
  DEFAULT_OVERLOAD_RETRY_DELAY_MS,
  DEFAULT_RATE_LIMIT_RECOVERY_BUDGET_MS,
} from "./constants.ts";
import { isRetryableStreamStatus, isTerminalRateLimitError } from "./errors.ts";
import { applyServiceTierPricing, resolveCodexServiceTier } from "./usage.ts";
import type { CodexStreamEvent, OpenAICodexStreamOptions, ResponseEnvelope } from "./types.ts";

function nonEmptyText(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const PREVIOUS_RESPONSE_NOT_FOUND_CODE = "previous_response_not_found";
const OVERLOAD_CODEX_ERROR_CODES = new Set(["server_is_overloaded", "slow_down"]);
const RETRYABLE_CODEX_ERROR_CODES = new Set([
  WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE,
  PREVIOUS_RESPONSE_NOT_FOUND_CODE,
  "rate_limit_exceeded",
  "server_is_overloaded",
  "slow_down",
]);
const FATAL_CODEX_ERROR_CODES = new Set([
  "bio_policy",
  "context_length_exceeded",
  "cyber_policy",
  "insufficient_quota",
  "invalid_prompt",
  "invalid_request",
  "invalid_request_error",
  "usage_not_included",
  "usage_limit_reached",
]);

type EventRecord = JsonObject;

interface CodexApiErrorOptions {
  code?: string | undefined;
  payload?: CodexStreamEvent | undefined;
  retryable?: boolean | undefined;
  retryDelayMs?: number | undefined;
  status?: number | undefined;
}

class CodexApiError extends Error {
  readonly code?: string | undefined;
  readonly payload?: CodexStreamEvent | undefined;
  readonly retryable: boolean;
  readonly retryDelayMs?: number | undefined;
  readonly status?: number | undefined;

  constructor(message: string, options?: CodexApiErrorOptions) {
    super(message);
    this.name = "CodexApiError";
    this.code = options?.code;
    this.payload = options?.payload;
    this.retryable = options?.retryable ?? false;
    this.retryDelayMs = options?.retryDelayMs;
    this.status = options?.status;
  }
}

class CodexRetryableStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexRetryableStreamError";
  }
}

export class CodexProtocolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CodexProtocolError";
  }
}

export function isRetryableCodexStreamError(error: BoundaryValue): boolean {
  if (error instanceof CodexApiError) return error.retryable;
  return !(error instanceof CodexProtocolError);
}

export function isCodexApiError(error: BoundaryValue): boolean {
  return error instanceof CodexApiError;
}

export function codexStreamRetryDelay(error: BoundaryValue): number | undefined {
  return error instanceof CodexApiError ? error.retryDelayMs : undefined;
}

export function createCodexHttpError(
  message: string,
  code: string | undefined,
  status: number,
): Error {
  const options: CodexApiErrorOptions = {
    status,
    retryable: !(code && FATAL_CODEX_ERROR_CODES.has(code)) && isRetryableStreamStatus(status),
  };
  if (code) options.code = code;
  return new CodexApiError(message, options);
}

export function isCodexOverloadError(error: BoundaryValue): boolean {
  return (
    error instanceof CodexApiError && !!error.code && OVERLOAD_CODEX_ERROR_CODES.has(error.code)
  );
}

export function isCodexRateLimitError(error: BoundaryValue): boolean {
  return error instanceof CodexApiError && error.code === "rate_limit_exceeded";
}

export function codexOverloadRetryDelay(
  error: BoundaryValue,
  retryCount: number,
  waitedMs: number,
): number | undefined {
  if (!isCodexOverloadError(error)) return undefined;
  const remainingMs = Math.max(0, DEFAULT_OVERLOAD_RECOVERY_BUDGET_MS - waitedMs);
  if (remainingMs === 0) return undefined;
  const defaultDelayMs =
    retryCount === 0 ? DEFAULT_OVERLOAD_INITIAL_RETRY_DELAY_MS : DEFAULT_OVERLOAD_RETRY_DELAY_MS;
  const requestedDelayMs = Math.max(defaultDelayMs, codexStreamRetryDelay(error) ?? 0);
  return Math.min(DEFAULT_MAX_RETRY_DELAY_MS, remainingMs, requestedDelayMs);
}

export function codexRateLimitRetryDelay(
  error: BoundaryValue,
  fallbackDelayMs: number,
  waitedMs: number,
): number | undefined {
  if (!isCodexRateLimitError(error)) return undefined;
  const requestedDelayMs = codexStreamRetryDelay(error) ?? fallbackDelayMs;
  const remainingMs = Math.max(0, DEFAULT_RATE_LIMIT_RECOVERY_BUDGET_MS - waitedMs);
  return requestedDelayMs <= remainingMs ? requestedDelayMs : undefined;
}

export function assertSuccessfulCodexOutput(
  output: AssistantMessage,
): asserts output is AssistantMessage & { stopReason: "stop" | "length" | "toolUse" } {
  if (output.stopReason === "pending") {
    throw new CodexRetryableStreamError("Responses stream ended with a pending result");
  }
  if (output.stopReason === "aborted" || output.stopReason === "error") {
    throw new CodexProtocolError(
      nonEmptyText(output.errorMessage) ?? "Responses stream ended without a successful result",
    );
  }
}

export function assertSuccessfulCodexStatus(
  status: string | undefined,
): asserts status is "completed" {
  if (status === "completed") return;
  if (!status || status === "queued" || status === "in_progress") {
    throw new CodexRetryableStreamError("Responses stream ended with a pending result");
  }
  if (status === "failed" || status === "cancelled") {
    throw new CodexProtocolError("Responses stream ended without a successful result");
  }
  throw new CodexProtocolError(`Unhandled Codex response status: ${status}`);
}

function isRecord<T>(value: T): value is Extract<T, object> & EventRecord {
  return isJsonObject(value);
}

function recordStatus(record: EventRecord | undefined): number | undefined {
  const status = record?.status ?? record?.status_code ?? record?.statusCode;
  const parsed = isString(status) && /^\d+$/.test(status) ? Number(status) : status;
  return isNumber(parsed) && Number.isInteger(parsed) ? parsed : undefined;
}

function eventStatus(event: CodexStreamEvent): number | undefined {
  const eventError = isRecord(event.error) ? event.error : undefined;
  const response = isRecord(event.response) ? event.response : undefined;
  const responseError = isRecord(response?.error) ? response.error : undefined;
  return (
    recordStatus(event) ??
    recordStatus(eventError) ??
    recordStatus(responseError) ??
    recordStatus(response)
  );
}

function isRetryableCodexApiFailure(
  code: string | undefined,
  message: string | undefined,
  status: number | undefined,
  defaultRetryable: boolean,
): boolean {
  if (code === "rate_limit_exceeded" && isTerminalRateLimitError(`${code} ${message ?? ""}`))
    return false;
  if (code && RETRYABLE_CODEX_ERROR_CODES.has(code)) return true;
  if (code && FATAL_CODEX_ERROR_CODES.has(code)) return false;
  if (status !== undefined) return isRetryableStreamStatus(status);
  return defaultRetryable;
}

function codexApiRetryDelayMs(
  code: string | undefined,
  message: string | undefined,
): number | undefined {
  if (
    !code ||
    (code !== "rate_limit_exceeded" && !OVERLOAD_CODEX_ERROR_CODES.has(code)) ||
    !message
  )
    return undefined;
  const match = /try again in\s*(\d+(?:\.\d+)?)\s*(s|ms|seconds?)/i.exec(message);
  if (!match?.[1] || !match[2]) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const delayMs = match[2].toLowerCase() === "ms" ? value : value * 1000;
  return Number.isFinite(delayMs) ? delayMs : undefined;
}

interface CodexEventError {
  code?: string | undefined;
  message?: string | undefined;
}

function errorRecordCode(record: EventRecord | undefined): string | undefined {
  if (isString(record?.code)) return record.code;
  return isString(record?.type) ? record.type : undefined;
}

function errorRecordMessage(record: EventRecord | undefined): string | undefined {
  return isString(record?.message) ? record.message : undefined;
}

function extractCodexEventError(event: CodexStreamEvent): CodexEventError {
  const nested = isRecord(event.error) ? event.error : undefined;
  return {
    code: event.code ?? errorRecordCode(nested),
    message: event.message ?? errorRecordMessage(nested),
  };
}

function extractCodexResponseFailure(event: CodexStreamEvent): CodexEventError {
  const error = isRecord(event.response?.error) ? event.response.error : undefined;
  return { code: errorRecordCode(error), message: errorRecordMessage(error) };
}

function createCodexEventApiError(
  text: string,
  failure: CodexEventError,
  event: CodexStreamEvent,
): CodexApiError {
  const { code, message } = failure;
  const status = eventStatus(event);
  const retryDelayMs = codexApiRetryDelayMs(code, message);
  const options: CodexApiErrorOptions = {
    code,
    payload: event,
    retryable: isRetryableCodexApiFailure(code, message, status, true),
  };
  if (retryDelayMs !== undefined) options.retryDelayMs = retryDelayMs;
  if (status !== undefined) options.status = status;
  return new CodexApiError(text, options);
}

function codexErrorEventError(event: CodexStreamEvent): CodexApiError {
  const failure = extractCodexEventError(event);
  const detail =
    nonEmptyText(failure.message) ?? nonEmptyText(failure.code) ?? JSON.stringify(event);
  return createCodexEventApiError(`Codex error: ${detail}`, failure, event);
}

function codexResponseFailureError(event: CodexStreamEvent): CodexApiError {
  const failure = extractCodexResponseFailure(event);
  const text = nonEmptyText(failure.message) ?? "Codex response failed";
  return createCodexEventApiError(text, failure, event);
}

const TERMINAL_RESPONSE_EVENT_TYPES = new Set([
  "response.done",
  "response.completed",
  "response.incomplete",
]);

function withNormalizedStatus(response: ResponseEnvelope): ResponseEnvelope {
  const normalized = { ...response };
  delete normalized.status;
  const status = normalizeCodexStatus(response.status ?? undefined);
  if (status !== undefined) normalized.status = status;
  return normalized;
}

function completedResponseEvent(
  event: CodexStreamEvent,
  output: AssistantMessage | undefined,
): CodexStreamEvent {
  const response = event.response;
  if (output && isBoolean(response?.end_turn)) {
    output.endTurn = response.end_turn;
  }
  return {
    ...event,
    type: "response.completed",
    response: response ? withNormalizedStatus(response) : response,
  };
}

export async function* mapCodexEvents(
  events: AsyncIterable<CodexStreamEvent>,
  output?: AssistantMessage,
): AsyncIterable<CodexStreamEvent> {
  for await (const event of events) {
    const type = event.type;
    if (!type) continue;
    if (type === "error") throw codexErrorEventError(event);
    if (type === "response.failed") throw codexResponseFailureError(event);
    if (TERMINAL_RESPONSE_EVENT_TYPES.has(type)) {
      yield completedResponseEvent(event, output);
      return;
    }
    yield event;
  }

  throw new Error("Stream closed before response.completed");
}

function normalizeCodexStatus(status: string | undefined): string | undefined {
  if (status === undefined) return undefined;
  return CODEX_RESPONSE_STATUSES.has(status) ? status : undefined;
}

function responseStreamOptions<TApi extends Api>(
  options: OpenAICodexStreamOptions | undefined,
  model: Model<TApi>,
): Parameters<typeof processResponsesStream>[4] {
  const streamOptions: Parameters<typeof processResponsesStream>[4] = {
    serviceTier: options?.serviceTier,
    resolveServiceTier: resolveCodexServiceTier,
    applyServiceTierPricing: (usage, serviceTier) => {
      applyServiceTierPricing(usage, serviceTier, model);
    },
  };
  if (options?.grammarToolInputProperties) {
    streamOptions.grammarToolInputProperties = options.grammarToolInputProperties;
  }
  if (options?.onOutputItemDone) streamOptions.onOutputItemDone = options.onOutputItemDone;
  return streamOptions;
}

function observeProviderEvents<TApi extends Api>(
  events: AsyncIterable<CodexStreamEvent>,
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): AsyncIterable<CodexStreamEvent> {
  const observer = options?.onProviderStreamEvent;
  const signal = options?.signal;
  if (!observer) return events;
  const capturedModel = structuredClone(model);
  return (async function* () {
    for await (const event of events) {
      signal?.throwIfAborted();
      try {
        await observer(structuredClone(event), capturedModel);
      } catch {
        signal?.throwIfAborted();
      }
      signal?.throwIfAborted();
      yield event;
    }
  })();
}

export async function processMappedCodexResponsesStream<TApi extends Api>(
  sourceEvents: AsyncIterable<CodexStreamEvent>,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): Promise<void> {
  const events = observeProviderEvents(sourceEvents, model, options);
  await processResponsesStream(
    events,
    output,
    stream,
    model,
    responseStreamOptions(options, model),
  );
}

export async function processCodexResponsesStream<TApi extends Api>(
  events: AsyncIterable<CodexStreamEvent>,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): Promise<void> {
  await processMappedCodexResponsesStream(
    mapCodexEvents(events, output),
    output,
    stream,
    model,
    options,
  );
}
