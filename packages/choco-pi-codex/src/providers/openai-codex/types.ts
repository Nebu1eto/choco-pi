import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  arr,
  bool,
  compile,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";
import { isJsonData } from "@choco-pi/shared/json";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type {
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
} from "openai/resources/responses/responses.js";
import type {
  CodexCompactionContinuation,
  CodexCompactionDiagnostic,
} from "../../adapter/compaction/diagnostics.ts";
import type { CodexFastModeDecision } from "./fast-mode-decision.ts";
import type { CodexAccessPrograms, CodexDaybreakTicket } from "./daybreak-decision.ts";

const responsesBodyRequiredValidator = compile(
  obj(
    {
      model: str(),
      store: bool(),
      stream: bool(),
      input: arr(unknown()),
      text: obj({ verbosity: str() }, { open: true }),
      include: arr(str()),
      tool_choice: oneOf(["auto", "none", "required"]),
      parallel_tool_calls: bool(),
    },
    { open: true },
  ),
);
const optionalText = opt(nullable(str()));
const optionalCount = opt(nullable(num()));
const optionalStatusCode = opt(nullable(union([num(), str()])));

const responseUsageSchema = obj(
  {
    input_tokens: optionalCount,
    output_tokens: optionalCount,
    total_tokens: optionalCount,
    input_tokens_details: opt(
      nullable(
        obj({ cached_tokens: optionalCount, cache_write_tokens: optionalCount }, { open: true }),
      ),
    ),
    output_tokens_details: opt(nullable(obj({ reasoning_tokens: optionalCount }, { open: true }))),
  },
  { open: true },
);

const responseErrorSchema = obj(
  {
    code: optionalText,
    type: optionalText,
    message: optionalText,
    status: optionalStatusCode,
    status_code: optionalStatusCode,
  },
  { open: true },
);

const responseEnvelopeSchema = obj(
  {
    id: optionalText,
    status: optionalText,
    service_tier: optionalText,
    usage: opt(nullable(responseUsageSchema)),
    error: opt(nullable(responseErrorSchema)),
  },
  { open: true },
);

const streamItemSchema = obj(
  {
    id: optionalText,
    type: optionalText,
    result: optionalText,
    output_format: optionalText,
    revised_prompt: optionalText,
    status: optionalText,
  },
  { open: true },
);

const codexStreamEventSchema = obj(
  {
    type: optionalText,
    headers: opt(nullable(map(unknown()))),
    response: opt(nullable(responseEnvelopeSchema)),
    item: opt(nullable(streamItemSchema)),
    code: optionalText,
    message: optionalText,
  },
  { open: true },
);
const codexStreamEventValidator = compile(codexStreamEventSchema);

export type ProtocolPrimitive = boolean | number | string | null;
export const protocolValueSchema: Schema<object | string | number | boolean | null> = {
  anyOf: [
    { type: "object" },
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
  ],
};
export type ProtocolValue = Static<typeof protocolValueSchema>;
export type ProtocolPropertyValue = ProtocolValue | undefined;
export type ProviderOutputItem = ResponseOutputItem | Extract<ProtocolValue, object>;
export interface ProtocolObject {
  [key: string]: ProtocolPropertyValue;
}

export function isProtocolObject<Value>(value: Value): value is Value & ProtocolObject {
  return (
    isJsonObject(value) &&
    Object.values(value).every((item) => item === undefined || isJsonData(item))
  );
}

export function isResponsesBody<Value>(value: Value): value is Value & ResponsesBody {
  return isProtocolObject(value) && responsesBodyRequiredValidator.check(value);
}

export interface WebSocketArrayBufferData {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface WebSocketEvent {
  data?: string | ArrayBuffer | ArrayBufferView | Blob | WebSocketArrayBufferData | undefined;
  code?: number | undefined;
  reason?: string | undefined;
  error?: object | undefined;
}

export interface WebSocketLike {
  readyState?: number | undefined;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: WebSocketEvent) => void): void;
  removeEventListener(type: string, listener: (event: WebSocketEvent) => void): void;
}

export interface WebSocketConstructorLike {
  new (
    url: string,
    options?: { headers?: Record<string, string> | undefined } | string | string[],
  ): WebSocketLike;
}

export interface SessionWebSocketCacheEntry {
  socket: WebSocketLike;
  busy: boolean;
  continuation?: CachedWebSocketContinuationState | undefined;
}

export interface AcquiredWebSocket {
  socket: WebSocketLike;
  entry?: SessionWebSocketCacheEntry | undefined;
  reused: boolean;
  release: (options?: { keep?: boolean | undefined }) => void;
}

export interface CachedWebSocketContinuationState {
  lastRequestBody: ResponsesBody;
  lastResponseId: string;
  lastResponseItems: ProtocolValue[];
}

export type WebSocketContinuationDecision = CodexCompactionContinuation;

export type CanonicalHistoryDecision =
  | "compaction"
  | "identity_mismatch"
  | "input_shorter_than_baseline"
  | "request_prefix_mismatch"
  | "response_prefix_mismatch"
  | "validated";

export type CodexDiagnosticsLane = "response" | "compaction" | "prewarm";
export type CodexDiagnosticsTransport = "websocket" | "sse";
export type CodexDiagnosticsFailureCategory =
  | "aborted"
  | "authentication"
  | "connection"
  | "connection_limit"
  | "message_too_big"
  | "overload"
  | "previous_response_missing"
  | "protocol"
  | "rate_limit"
  | "timeout"
  | "transport"
  | "unknown";
export interface CodexDiagnosticsFailure {
  category: CodexDiagnosticsFailureCategory;
  code?: string | undefined;
  status?: number | undefined;
}
export type CodexDiagnosticsEvent =
  | {
      type: "native-steering";
      failure?: CodexDiagnosticsFailure | undefined;
      phase:
        | "sent"
        | "accepted"
        | "automatic-ready"
        | "required-ready"
        | "failed"
        | "closed"
        | "fallback-history"
        | "fallback-input"
        | "fallback-settings";
    }
  | {
      type: "request";
      lane: CodexDiagnosticsLane;
      transport: CodexDiagnosticsTransport;
      attempt: number;
      fullInputItems: number;
      sentInputItems: number;
      model?: string | undefined;
      socketReused?: boolean | undefined;
      continuation?: WebSocketContinuationDecision | undefined;
      canonicalHistory?: CanonicalHistoryDecision | undefined;
      compaction?: CodexCompactionDiagnostic | undefined;
      previousResponseId?: boolean | undefined;
      nativeSteering?: "automatic" | "required" | undefined;
    }
  | {
      type: "usage";
      lane: Exclude<CodexDiagnosticsLane, "prewarm">;
      transport: CodexDiagnosticsTransport;
      inputTokens: number;
      cachedInputTokens: number;
      cacheWriteInputTokens: number;
      outputTokens: number;
    }
  | {
      type: "retry";
      lane: Exclude<CodexDiagnosticsLane, "prewarm">;
      transport: CodexDiagnosticsTransport;
      attempt: number;
      delayMs?: number | undefined;
      failure: CodexDiagnosticsFailure;
    }
  | {
      type: "fallback";
      lane: Exclude<CodexDiagnosticsLane, "prewarm">;
      from: CodexDiagnosticsTransport;
      to: CodexDiagnosticsTransport;
      reason: "upgrade_required" | "message_too_big" | "unauthorized" | "retry_budget_exhausted";
    }
  | {
      type: "failure";
      lane: CodexDiagnosticsLane;
      transport: CodexDiagnosticsTransport;
      failure: CodexDiagnosticsFailure;
    }
  | {
      type: "prewarm-ready";
      transport: "websocket";
      socketReused: boolean;
    };

export type CodexDiagnosticsSink = (event: CodexDiagnosticsEvent) => void;

export interface CachedWebSocketRequestBodyResult {
  body: ResponsesBody;
  decision: WebSocketContinuationDecision;
}

export type ServiceTier = ResponseCreateParamsStreaming["service_tier"];
export type ProviderEnv = Record<string, string>;
export type CodexProviderStreamOptions = SimpleStreamOptions & {
  serviceTier?: ServiceTier | undefined;
  textVerbosity?: string | undefined;
  reasoningSummary?: string | undefined;
  toolChoice?: "auto" | "none" | "required" | undefined;
};
export type CodexReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type OpenAICodexStreamOptions = CodexProviderStreamOptions & {
  fastModeDecision?: CodexFastModeDecision | undefined;
  daybreakTicket?: CodexDaybreakTicket | undefined;
  midTurnSteering?: boolean | undefined;
  asyncCodeMode?: boolean | undefined;
  reasoningEffort?: CodexReasoningEffort | undefined;
  responsesLite?: boolean | undefined;
  grammarToolInputProperties?: ReadonlyMap<string, string> | undefined;
  onOutputItemDone?: ((item: ProviderOutputItem) => void) | undefined;
  websocketConnectTimeoutMs?: number | undefined;
  env?: ProviderEnv | undefined;
  canonicalCompaction?: boolean | undefined;
  backgroundCompactionLane?: boolean | undefined;
  validateBackgroundCompactionPayload?: ((body: ResponsesBody) => boolean) | undefined;
  compactionDiagnostics?: CodexCompactionDiagnostic | undefined;
};

export interface ResponsesBody {
  model: string;
  store: boolean;
  stream: boolean;
  instructions?: string | undefined;
  previous_response_id?: string | undefined;
  input: ProtocolValue[];
  text: { verbosity: string };
  include: string[];
  prompt_cache_key?: string | undefined;
  tool_choice: "auto" | "none" | "required";
  parallel_tool_calls: boolean;
  temperature?: number | undefined;
  service_tier?: ServiceTier | undefined;
  access_programs?: CodexAccessPrograms | undefined;
  tools?: ProtocolValue[] | undefined;
  reasoning?:
    | {
        effort?: string | undefined;
        summary?: string | undefined;
        context?: "all_turns" | undefined;
      }
    | undefined;
  client_metadata?: Record<string, string> | undefined;
  [key: string]: ProtocolPropertyValue;
}

export interface CodexPrewarmUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
}

export interface CodexPrewarmResult {
  socketReused: boolean;
  usage?: CodexPrewarmUsage | undefined;
}

export type ResponseEnvelope = Static<typeof responseEnvelopeSchema> & ProtocolObject;

export type CodexStreamEvent = Omit<Static<typeof codexStreamEventSchema>, "response" | "item"> & {
  response?: ResponseEnvelope | null | undefined;
  item?: (Static<typeof streamItemSchema> & ProtocolObject) | null | undefined;
} & ProtocolObject;

export function isCodexStreamEvent<Value>(value: Value): value is Value & CodexStreamEvent {
  return codexStreamEventValidator.check(value);
}

export function createInitialAssistantMessage(model: {
  provider: string;
  id: string;
}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-codex-responses",
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}
