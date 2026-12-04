import {
  arr,
  compile,
  int,
  lit,
  map,
  nullable,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import type { BoundaryValue } from "../boundary.ts";
import { isObjectValue } from "../boundary.ts";
import { formatCodeModeToolHelp } from "./custom-tool-prompt.ts";
import { codeModeNameForToolIdentity, resolveCodeModeToolIdentity } from "./tool-identity.ts";
import type {
  CodeModeToolDefinition,
  CustomToolDefinition,
  RuntimeContentItem,
  RuntimeResponse,
} from "./types.ts";

export const MAX_CODE_MODE_OUTPUT_TOKENS = 100_000;
export const DEFAULT_CODE_MODE_OUTPUT_TOKENS = 10_000;
export const DEFAULT_CODE_MODE_EXEC_YIELD_MS = 30_000;

export function toWireToolDefinition(tool: CodeModeToolDefinition) {
  if (!isCustomToolDefinition(tool) && tool.kind === "function" && !tool.inputSchema)
    throw new Error(`Function code-mode tool requires inputSchema: ${tool.name}`);
  const toolName = resolveCodeModeToolIdentity(tool);
  if (codeModeNameForToolIdentity(toolName) !== tool.name) {
    throw new Error(`Code-mode tool identity does not match its JavaScript name: ${tool.name}`);
  }
  return {
    name: tool.name,
    tool_name: { name: toolName.name, namespace: toolName.namespace ?? null },
    description: formatCodeModeToolHelp(tool),
    kind: isCustomToolDefinition(tool) ? "freeform" : tool.kind,
    input_schema:
      isCustomToolDefinition(tool) || tool.kind === "freeform" ? null : (tool.inputSchema ?? null),
    output_schema: null,
  };
}

export function isCustomToolDefinition(tool: CodeModeToolDefinition): tool is CustomToolDefinition {
  return "command" in tool;
}

export interface ParsedExecSource {
  code: string;
  yieldTimeMs: number | null;
  maxOutputTokens: number | null;
}

export function parseExecSource(source: string): ParsedExecSource {
  if (!source.trim()) throw new Error("exec requires non-empty JavaScript source");
  const [first, ...rest] = source.split("\n");
  const trimmed = first?.trimStart() ?? "";
  if (!trimmed.startsWith("// @exec:"))
    return { code: source, yieldTimeMs: null, maxOutputTokens: null };
  if (rest.join("\n").trim() === "")
    throw new Error("exec pragma must be followed by JavaScript source");
  const options: unknown = JSON.parse(trimmed.slice("// @exec:".length).trim());
  if (!isObjectValue(options)) throw new Error("exec pragma must contain a JSON object");
  for (const key of Object.keys(options))
    if (key !== "yield_time_ms" && key !== "max_output_tokens")
      throw new Error(`Unsupported exec pragma field: ${key}`);
  return {
    code: rest.join("\n"),
    yieldTimeMs: parseInteger(options.yield_time_ms, "yield_time_ms"),
    maxOutputTokens: parseInteger(
      options.max_output_tokens,
      "max_output_tokens",
      1,
      MAX_CODE_MODE_OUTPUT_TOKENS,
    ),
  };
}

const OPEN = { open: true } as const;
const messageIdSchema = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const imageDetailSchema = nullable(oneOf(["auto", "low", "high", "original"]));

const runtimeBodySchema = obj(
  { cell_id: str(), content_items: opt(arr(unknown())), error_text: opt(unknown()) },
  OPEN,
);
const contentItemSchema = union([
  obj({ type: lit("input_text"), text: str() }, OPEN),
  obj({ type: lit("input_image"), image_url: str(), detail: opt(imageDetailSchema) }, OPEN),
]);
const hostResultSchema = union([
  obj({ status: lit("ok"), value: opt(unknown()) }, OPEN),
  obj({ status: lit("error"), message: str() }, OPEN),
]);
const toolInvocationSchema = obj(
  {
    cell_id: str(),
    runtime_tool_call_id: str(),
    input: opt(unknown()),
    tool_name: obj({ name: str(), namespace: opt(nullable(str())) }, OPEN),
  },
  OPEN,
);
const notificationSchema = obj(
  { type: lit("notification/send"), cellId: str(), text: str() },
  OPEN,
);

const hostRecordSchema = map(unknown());
const RecordValue = compile(hostRecordSchema);
const TextValue = compile(str());
const MessageId = compile(messageIdSchema);
const RuntimeBody = compile(runtimeBodySchema);
const ContentItem = compile(contentItemSchema);
const AudioContentItem = compile(obj({ type: lit("input_audio") }, OPEN));
const HostResultMessage = compile(obj({ result: hostResultSchema }, OPEN));
const ConnectionReady = compile(obj({ selectedVersion: lit(1), capabilities: arr(str()) }, OPEN));
const CellClosed = compile(obj({ cellId: str() }, OPEN));
const DelegateRequest = compile(obj({ request: obj({ type: str() }, OPEN) }, OPEN));
const Notification = compile(notificationSchema);
const ToolInvocationRequest = compile(
  obj({ type: lit("tool/invoke"), invocation: toolInvocationSchema }, OPEN),
);

type ValidatedInvocation = Static<typeof toolInvocationSchema>;

const RUNTIME_RESPONSE_KINDS = [
  ["Yielded", "yielded"],
  ["Terminated", "terminated"],
  ["Result", "result"],
] as const;

function invalidRuntimeResponse(): Error {
  return new Error("Code-mode host returned an invalid runtime response");
}

export function parseRuntimeResponse(value: BoundaryValue): RuntimeResponse {
  if (!RecordValue.check(value)) throw invalidRuntimeResponse();
  const match = RUNTIME_RESPONSE_KINDS.find(([key]) => RecordValue.check(value[key]));
  if (!match) throw invalidRuntimeResponse();
  const [key, kind] = match;
  const body = value[key];
  if (!RuntimeBody.check(body)) throw invalidRuntimeResponse();
  const contentItems = parseContentItems(body.content_items);
  if (kind !== "result") return { kind, cellId: body.cell_id, contentItems };
  const response: Extract<RuntimeResponse, { kind: "result" }> = {
    kind,
    cellId: body.cell_id,
    contentItems,
  };
  if (TextValue.check(body.error_text)) response.errorText = body.error_text;
  return response;
}

function parseContentItems(value: readonly unknown[] | undefined): RuntimeContentItem[] {
  return (value ?? []).map((item) => {
    if (AudioContentItem.check(item))
      throw new Error("Code-mode audio output is not supported by Pi");
    if (!ContentItem.check(item))
      throw new Error("Code-mode host returned an invalid content item");
    if (item.type === "input_text") return { type: "input_text", text: item.text };
    const content: RuntimeContentItem = { type: "input_image", image_url: item.image_url };
    if (item.detail !== undefined) content.detail = item.detail;
    return content;
  });
}

function parseInteger(
  value: BoundaryValue,
  name: string,
  minimum = 0,
  maximum = Number.MAX_SAFE_INTEGER,
): number | null {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum)
    throw new Error(`${name} must be a safe integer from ${minimum} to ${maximum}`);
  return Number(value);
}

export type HostMessage =
  | { type: "connection/ready"; selectedVersion: 1; capabilities: string[] }
  | { type: "connection/rejected"; reason: unknown }
  | { type: "operation/response"; id: number; result: HostResult }
  | { type: "execute/initialResponse"; id: number; result: HostResult }
  | ({ type: "delegate/request" } & DelegateRequestMessage)
  | { type: "delegate/cancel"; id: number }
  | { type: "cell/closed"; cellId: string };

export interface DelegateRequestMessage {
  id: number;
  request:
    | { type: "notification/send"; cellId: string; text: string }
    | {
        type: "tool/invoke";
        invocation: {
          cell_id: string;
          input?: unknown;
          runtime_tool_call_id: string;
          tool_name: { name: string; namespace?: string | undefined };
        };
      };
}

export type HostResult = { status: "ok"; value: unknown } | { status: "error"; message: string };

type HostMessageRecord = Static<typeof hostRecordSchema>;

function messageId(value: HostMessageRecord): number {
  if (!MessageId.check(value.id)) throw new Error("Code-mode host returned an invalid message id");
  return value.id;
}

function hostResult(value: HostMessageRecord): HostResult {
  if (!HostResultMessage.check(value))
    throw new Error("Code-mode host returned an invalid operation result");
  const { result } = value;
  return result.status === "ok"
    ? { status: "ok", value: result.value }
    : { status: "error", message: result.message };
}

function connectionReady(value: HostMessageRecord): HostMessage {
  if (!ConnectionReady.check(value))
    throw new Error("Code-mode host negotiated an invalid protocol");
  return { type: "connection/ready", selectedVersion: 1, capabilities: [...value.capabilities] };
}

function cellClosed(value: HostMessageRecord): HostMessage {
  if (!CellClosed.check(value)) throw new Error("Code-mode host returned an invalid cell closure");
  return { type: "cell/closed", cellId: value.cellId };
}

export function parseHostMessage(value: BoundaryValue): HostMessage {
  if (!RecordValue.check(value) || !TextValue.check(value.type))
    throw new Error("Code-mode host returned an invalid message");
  return parseTypedHostMessage(value, value.type);
}

function parseTypedHostMessage(value: HostMessageRecord, type: string): HostMessage {
  if (type === "connection/ready") return connectionReady(value);
  if (type === "connection/rejected") return { type, reason: value.reason };
  if (type === "operation/response" || type === "execute/initialResponse")
    return { type, id: messageId(value), result: hostResult(value) };
  if (type === "delegate/cancel") return { type, id: messageId(value) };
  if (type === "cell/closed") return cellClosed(value);
  if (type === "delegate/request") return { type, ...parseDelegateRequest(value) };
  throw new Error(`Code-mode host returned an unsupported message: ${type}`);
}

export function executionCellId(value: BoundaryValue): string | undefined {
  return RecordValue.check(value) &&
    value.type === "execution/started" &&
    TextValue.check(value.cellId)
    ? value.cellId
    : undefined;
}

export function runtimeOutcome(value: BoundaryValue): BoundaryValue {
  if (!RecordValue.check(value) || !RecordValue.check(value.outcome)) return undefined;
  return value.outcome.LiveCell ?? value.outcome.MissingCell;
}

export function isMissingRuntimeOutcome(value: BoundaryValue): boolean {
  return (
    RecordValue.check(value) && RecordValue.check(value.outcome) && "MissingCell" in value.outcome
  );
}

function parseDelegateRequest(value: HostMessageRecord): DelegateRequestMessage {
  const id = messageId(value);
  if (!DelegateRequest.check(value))
    throw new Error("Code-mode host returned an invalid delegate request");
  const { request } = value;
  if (request.type === "notification/send") {
    if (!Notification.check(request))
      throw new Error("Code-mode host returned an invalid notification");
    return { id, request: { type: request.type, cellId: request.cellId, text: request.text } };
  }
  if (!ToolInvocationRequest.check(request))
    throw new Error("Code-mode host returned an invalid tool invocation");
  return { id, request: { type: "tool/invoke", invocation: hostInvocation(request.invocation) } };
}

function hostInvocation(invocation: ValidatedInvocation): ToolInvocation {
  const { name, namespace } = invocation.tool_name;
  const parsed: ToolInvocation = {
    cell_id: invocation.cell_id,
    runtime_tool_call_id: invocation.runtime_tool_call_id,
    tool_name: { name },
  };
  if (TextValue.check(namespace)) parsed.tool_name.namespace = namespace;
  if (invocation.input !== undefined) parsed.input = invocation.input;
  return parsed;
}

type ToolInvocation = Extract<
  DelegateRequestMessage["request"],
  { type: "tool/invoke" }
>["invocation"];
