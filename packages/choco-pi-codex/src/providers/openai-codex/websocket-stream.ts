import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
} from "@earendil-works/pi-ai";
import { normalizeTimeoutMs } from "./sse.ts";
import {
  withAsyncCodeMode,
  rememberAsyncCodeModeCalls,
  supportsNativeResponsesModel,
  supportsNativeSteeringTools,
} from "./native-features.ts";
import { nativeSteeringForSocket, openNativeSteering } from "./native-steering.ts";
import { buildCachedWebSocketRequestBody } from "./websocket-continuation.ts";
import {
  acquireWebSocket,
  parseWebSocket,
  startWebSocketOutputOnFirstEvent,
  recordWebSocketSseFallback,
} from "./websocket.ts";
import {
  assertSuccessfulCodexOutput,
  assertSuccessfulCodexStatus,
  mapCodexEvents,
  processMappedCodexResponsesStream,
} from "./stream-events.ts";
import type {
  CachedWebSocketRequestBodyResult,
  CanonicalHistoryDecision,
  CodexDiagnosticsEvent,
  CodexDiagnosticsLane,
  CodexDiagnosticsSink,
  CodexPrewarmResult,
  CodexStreamEvent,
  OpenAICodexStreamOptions,
  ProviderOutputItem,
  ResponseEnvelope,
  ResponsesBody,
} from "./types.ts";
import type { CodexTurnState } from "./turn-state.ts";
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
} from "./constants.ts";
import { codexDiagnosticsFailure, noThrowCodexDiagnosticsSink } from "./diagnostic-failure.ts";
import {
  recordCanonicalSessionResponse,
  type CanonicalSessionToken,
} from "./session-continuity.ts";
import {
  publishTransportProbe,
  type TransportProbeRecord,
} from "../../diagnostics/transport-probe-registry.ts";

type SendablePreparation = { kind: "automatic" } | { kind: "send"; body: ResponsesBody };

export function sendPreparedWebSocketRequest(
  socket: { send(data: string): void },
  preparation: SendablePreparation,
  probe: Omit<
    TransportProbeRecord,
    "previousResponseId" | "sentInputItemCount" | "nativeSteering"
  > & { nativeSteering?: boolean },
): void {
  if (preparation.kind === "automatic") return;
  publishTransportProbe({
    ...probe,
    previousResponseId: Boolean(preparation.body.previous_response_id),
    sentInputItemCount: preparation.body.input.length,
  });
  socket.send(JSON.stringify({ type: "response.create", ...preparation.body }));
}

type TurnDiagnostics = {
  lane: Exclude<CodexDiagnosticsLane, "prewarm">;
  attempt: number;
  record: CodexDiagnosticsSink;
};

type CanonicalTurn = {
  reconstructedRequestBody: ResponsesBody;
  token?: CanonicalSessionToken | undefined;
  decision?: CanonicalHistoryDecision | undefined;
};

type AcquiredSocket = Awaited<ReturnType<typeof acquireWebSocket>>;
type NativeSteering = NonNullable<ReturnType<typeof openNativeSteering>>;
type TurnPreparation = Awaited<ReturnType<NativeSteering["prepare"]>> | SendablePreparation;

interface WebSocketTurnRequest<TApi extends Api> {
  readonly url: string;
  readonly headers: Headers;
  readonly output: AssistantMessage;
  readonly stream: AssistantMessageEventStream;
  readonly model: Model<TApi>;
  readonly accountId: string;
  readonly onStart: () => void;
  readonly options: OpenAICodexStreamOptions | undefined;
  readonly turnState: CodexTurnState | undefined;
  readonly diagnostics: TurnDiagnostics | undefined;
  readonly canonical: CanonicalTurn | undefined;
}

interface WebSocketTurn<TApi extends Api> extends WebSocketTurnRequest<TApi> {
  readonly body: ResponsesBody;
  readonly captureTurnState: ReturnType<CodexTurnState["captureForTurn"]> | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly acquired: AcquiredSocket;
  readonly responseItems: ProviderOutputItem[];
  readonly nativeEnabled: boolean;
  readonly useCachedContext: boolean;
  readonly cachedRequest: CachedWebSocketRequestBodyResult;
  readonly recordDiagnostics: CodexDiagnosticsSink | undefined;
}

function cachedTurnRequest(
  acquired: AcquiredSocket,
  fullBody: ResponsesBody,
  useCachedContext: boolean,
  nativeEnabled: boolean,
): CachedWebSocketRequestBodyResult {
  const { entry, socket } = acquired;
  if (useCachedContext && entry) {
    return buildCachedWebSocketRequestBody(
      entry.continuation,
      fullBody,
      nativeEnabled && !nativeSteeringForSocket(socket)?.hasPending,
    );
  }
  return {
    body: fullBody,
    decision: useCachedContext ? "no_session_cache_entry" : "disabled",
  } satisfies CachedWebSocketRequestBodyResult;
}

function recordCompactionTransport(
  options: OpenAICodexStreamOptions | undefined,
  fullBody: ResponsesBody,
  cachedRequest: CachedWebSocketRequestBodyResult,
): void {
  if (!options?.compactionDiagnostics) return;
  Object.assign(options.compactionDiagnostics, {
    transport: "websocket",
    continuation: cachedRequest.decision,
    previousResponseId: Boolean(cachedRequest.body.previous_response_id),
    fullInputItems: fullBody.input.length,
    sentInputItems: cachedRequest.body.input.length,
  });
}

function turnTimeouts(options: OpenAICodexStreamOptions | undefined) {
  const idleTimeoutMs = normalizeTimeoutMs(
    options?.timeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    "timeoutMs",
  );
  const websocketConnectTimeoutMs = normalizeTimeoutMs(
    options?.websocketConnectTimeoutMs,
    "websocketConnectTimeoutMs",
  );
  return { idleTimeoutMs, websocketConnectTimeoutMs };
}

function nativeSteeringEnabled(
  options: OpenAICodexStreamOptions | undefined,
  body: ResponsesBody,
  acquired: AcquiredSocket,
): boolean {
  return (
    options?.midTurnSteering === true &&
    supportsNativeResponsesModel(body.model) &&
    supportsNativeSteeringTools(body) &&
    Boolean(acquired.entry && options.sessionId)
  );
}

function usesCachedContext(
  options: OpenAICodexStreamOptions | undefined,
  nativeEnabled: boolean,
): boolean {
  const transport = options?.transport ?? "auto";
  return transport === "websocket-cached" || transport === "auto" || nativeEnabled;
}

async function openWebSocketTurn<TApi extends Api>(
  request: WebSocketTurnRequest<TApi>,
  requestedBody: ResponsesBody,
): Promise<WebSocketTurn<TApi>> {
  const { options } = request;
  const captureTurnState = request.turnState?.captureForTurn();
  const body = withAsyncCodeMode(requestedBody, options?.asyncCodeMode === true);
  const { idleTimeoutMs, websocketConnectTimeoutMs } = turnTimeouts(options);
  const acquired = await acquireWebSocket(
    request.url,
    request.headers,
    options?.sessionId,
    request.accountId,
    options?.signal,
    websocketConnectTimeoutMs,
    options?.env,
  );
  const nativeEnabled = nativeSteeringEnabled(options, body, acquired);
  const useCachedContext = usesCachedContext(options, nativeEnabled);
  const cachedRequest = cachedTurnRequest(acquired, body, useCachedContext, nativeEnabled);
  const recordDiagnostics = noThrowCodexDiagnosticsSink(request.diagnostics?.record);
  recordCompactionTransport(options, body, cachedRequest);
  return {
    ...request,
    body,
    captureTurnState,
    idleTimeoutMs,
    acquired,
    responseItems: [],
    nativeEnabled,
    useCachedContext,
    cachedRequest,
    recordDiagnostics,
  };
}

function openTurnNativeSteering<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
): NativeSteering | undefined {
  const sessionId = turn.options?.sessionId;
  if (!turn.nativeEnabled || !sessionId) return undefined;
  return openNativeSteering(
    turn.acquired.socket,
    sessionId,
    turn.recordDiagnostics,
    recordWebSocketSseFallback.bind(undefined, sessionId),
  );
}

function sendCachedTurnRequest<TApi extends Api>(turn: WebSocketTurn<TApi>): SendablePreparation {
  return { kind: "send" as const, body: turn.cachedRequest.body };
}

function prepareNativeTurnRequest<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
  native: NativeSteering,
): Promise<TurnPreparation> {
  return native.prepare(
    turn.cachedRequest.body,
    turn.body,
    turn.options?.signal,
    turn.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
}

function nativeSteeringMode(
  preparation: SendablePreparation,
  requestBody: ResponsesBody,
): "automatic" | "required" | undefined {
  if (preparation.kind === "automatic") return "automatic";
  return preparation.body === requestBody ? undefined : "required";
}

function recordTurnRequest<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
  preparation: SendablePreparation,
): void {
  const { diagnostics, recordDiagnostics, options, cachedRequest, body } = turn;
  const sentInputItems = preparation.kind === "automatic" ? 0 : preparation.body.input.length;
  if (options?.compactionDiagnostics) options.compactionDiagnostics.sentInputItems = sentInputItems;
  if (!diagnostics || !recordDiagnostics) return;
  const requestBody = cachedRequest.body;
  const requestEvent: Extract<CodexDiagnosticsEvent, { type: "request" }> = {
    type: "request",
    lane: diagnostics.lane,
    transport: "websocket",
    attempt: diagnostics.attempt,
    fullInputItems: body.input.length,
    sentInputItems,
    model: body.model,
    socketReused: turn.acquired.reused,
    continuation: cachedRequest.decision,
    previousResponseId: Boolean(requestBody.previous_response_id),
  };
  if (turn.canonical?.decision) requestEvent.canonicalHistory = turn.canonical.decision;
  const nativeSteering = nativeSteeringMode(preparation, requestBody);
  if (nativeSteering) requestEvent.nativeSteering = nativeSteering;
  if (options?.compactionDiagnostics) {
    requestEvent.compaction = structuredClone(options.compactionDiagnostics);
  }
  recordDiagnostics(requestEvent);
}

function sendTurnRequest<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
  native: NativeSteering | undefined,
  preparation: SendablePreparation,
): void {
  const { body, cachedRequest, options } = turn;
  const transportProbe = {
    stream: options?.sessionId ?? "process",
    ts: new Date().toISOString(),
    provider: turn.model.provider,
    model: body.model,
    continuation: cachedRequest.decision,
    fullInputItemCount: body.input.length,
  };
  sendPreparedWebSocketRequest(
    turn.acquired.socket,
    preparation,
    native && preparation.kind === "send"
      ? { ...transportProbe, nativeSteering: preparation.body !== cachedRequest.body }
      : transportProbe,
  );
}

async function streamTurnResponse<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
  native: NativeSteering | undefined,
): Promise<void> {
  const { options, output } = turn;
  const idleTimeoutMs = turn.idleTimeoutMs;
  let streamStarted = false;
  const events = native
    ? native.responseEvents(
        options?.signal,
        idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        turn.captureTurnState,
      )
    : parseWebSocket(turn.acquired.socket, options?.signal, idleTimeoutMs, turn.captureTurnState);
  await processMappedCodexResponsesStream(
    startWebSocketOutputOnFirstEvent(mapCodexEvents(events, output), () => {
      if (!streamStarted) {
        streamStarted = true;
        turn.onStart();
      }
    }),
    output,
    turn.stream,
    turn.model,
    {
      ...options,
      onOutputItemDone: (item) => turn.responseItems.push(item),
    },
  );
}

function completeTurnResponse<TApi extends Api>(turn: WebSocketTurn<TApi>): boolean {
  const { options, output, body, responseItems } = turn;
  if (options?.signal?.aborted) return false;
  assertSuccessfulCodexOutput(output);
  if (options?.asyncCodeMode && supportsNativeResponsesModel(body.model))
    rememberAsyncCodeModeCalls(options.sessionId, responseItems);
  for (const item of responseItems) options?.onOutputItemDone?.(item);
  rememberTurnContinuation(turn);
  return true;
}

function rememberTurnContinuation<TApi extends Api>(turn: WebSocketTurn<TApi>): void {
  const { options, output, body, responseItems } = turn;
  const entry = turn.acquired.entry;
  if (turn.useCachedContext && entry && output.responseId) {
    entry.continuation = {
      lastRequestBody: body,
      lastResponseId: output.responseId,
      lastResponseItems: responseItems,
    };
  }
  if (entry) {
    recordCanonicalSessionResponse({
      sessionId: options?.sessionId,
      url: turn.url,
      accountId: turn.accountId,
      requestBody: body,
      reconstructedRequestBody: turn.canonical?.reconstructedRequestBody,
      responseItems,
      token: turn.canonical?.token,
    });
  }
}

function reconnectWithoutNativeSteering<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
): Promise<void> {
  return processWebSocketStream(
    turn.url,
    turn.body,
    turn.headers,
    turn.output,
    turn.stream,
    turn.model,
    turn.accountId,
    turn.onStart,
    { ...turn.options, midTurnSteering: false },
    turn.turnState,
    turn.diagnostics,
    turn.canonical,
  );
}

type ReleaseSocket = (releaseOptions?: { keep?: boolean | undefined }) => void;

async function runWebSocketTurn<TApi extends Api>(
  turn: WebSocketTurn<TApi>,
  releaseOnce: ReleaseSocket,
): Promise<boolean> {
  const { options, output } = turn;
  const previousNative = nativeSteeringForSocket(turn.acquired.socket);
  const native = openTurnNativeSteering(turn);
  const preparation = native
    ? await prepareNativeTurnRequest(turn, native)
    : sendCachedTurnRequest(turn);
  options?.signal?.throwIfAborted();
  if ((!native && previousNative) || preparation.kind === "reconnect") {
    (native ?? previousNative)?.close();
    releaseOnce({ keep: false });
    await reconnectWithoutNativeSteering(turn);
    return true;
  }
  native?.begin(turn.body, options?.signal);
  recordTurnRequest(turn, preparation);
  sendTurnRequest(turn, native, preparation);
  await streamTurnResponse(turn, native);
  const keepConnection = completeTurnResponse(turn);
  if (native?.steered) output.rawStopReason = "incomplete.steered";
  native?.finish();
  releaseOnce({ keep: keepConnection });
  return keepConnection;
}

export async function processWebSocketStream<TApi extends Api>(
  url: string,
  body: ResponsesBody,
  headers: Headers,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  model: Model<TApi>,
  accountId: string,
  onStart: () => void,
  options: OpenAICodexStreamOptions | undefined,
  turnState?: CodexTurnState,
  diagnostics?: TurnDiagnostics,
  canonical?: CanonicalTurn,
): Promise<void> {
  const turn = await openWebSocketTurn(
    {
      url,
      headers,
      output,
      stream,
      model,
      accountId,
      onStart,
      options,
      turnState,
      diagnostics,
      canonical,
    },
    body,
  );
  const { socket, entry, release } = turn.acquired;
  let keepConnection = true;
  let released = false;
  const releaseOnce: ReleaseSocket = (releaseOptions) => {
    if (released) return;
    released = true;
    release(releaseOptions);
  };

  try {
    keepConnection = await runWebSocketTurn(turn, releaseOnce);
  } catch (error) {
    nativeSteeringForSocket(socket)?.close();
    if (entry) entry.continuation = undefined;
    keepConnection = false;
    releaseOnce({ keep: false });
    throw error;
  } finally {
    releaseOnce({ keep: keepConnection });
  }
}

type PrewarmUsage = CodexPrewarmResult["usage"];

interface PrewarmResponse {
  responseId: string | undefined;
  responseStatus: string | undefined;
  usage: PrewarmUsage;
  readonly responseItems: ProviderOutputItem[];
}

function prewarmUsage(responseUsage: NonNullable<ResponseEnvelope["usage"]>): PrewarmUsage {
  const cacheRead = responseUsage.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = responseUsage.input_tokens_details?.cache_write_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (responseUsage.input_tokens ?? 0) - cacheRead - cacheWrite),
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite,
  };
}

function recordPrewarmEvent(response: PrewarmResponse, event: CodexStreamEvent): void {
  if (event.type === "response.created" && event.response?.id)
    response.responseId = event.response.id;
  if (event.type === "response.output_item.done" && event.item)
    response.responseItems.push(event.item);
  if (event.type !== "response.completed") return;
  if (event.response?.id) response.responseId = event.response.id;
  response.responseStatus = event.response?.status ?? undefined;
  const responseUsage = event.response?.usage;
  if (responseUsage) response.usage = prewarmUsage(responseUsage);
}

export async function prewarmWebSocket(
  url: string,
  body: ResponsesBody,
  headers: Headers,
  accountId: string,
  options: OpenAICodexStreamOptions,
  turnState?: CodexTurnState,
  diagnostics?: CodexDiagnosticsSink,
  preserveContinuation = false,
): Promise<CodexPrewarmResult> {
  body = withAsyncCodeMode(body, options.asyncCodeMode === true);
  const recordDiagnostics = noThrowCodexDiagnosticsSink(diagnostics);
  const websocketConnectTimeoutMs = normalizeTimeoutMs(
    options.websocketConnectTimeoutMs,
    "websocketConnectTimeoutMs",
  );
  const socketSessionId = preserveContinuation
    ? `${options.sessionId}:cache-keepalive`
    : options.sessionId;
  const { socket, entry, release, reused } = await acquireWebSocket(
    url,
    headers,
    socketSessionId,
    accountId,
    options.signal,
    websocketConnectTimeoutMs,
    options.env,
  );
  let keepConnection = true;
  const response: PrewarmResponse = {
    responseId: undefined,
    responseStatus: undefined,
    usage: undefined,
    responseItems: [],
  };
  const idleTimeoutMs = normalizeTimeoutMs(
    options.timeoutMs ?? options.websocketConnectTimeoutMs ?? DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
    "timeoutMs",
  );
  try {
    recordDiagnostics?.({
      type: "request",
      lane: "prewarm",
      transport: "websocket",
      attempt: 1,
      fullInputItems: body.input.length,
      sentInputItems: body.input.length,
      socketReused: reused,
      previousResponseId: Boolean(body.previous_response_id),
    });
    socket.send(JSON.stringify({ type: "response.create", ...body, generate: false }));
    const events = parseWebSocket(socket, options.signal, idleTimeoutMs, (value) => {
      if (!preserveContinuation) turnState?.capturePrewarm(value);
    });
    for await (const event of mapCodexEvents(events)) recordPrewarmEvent(response, event);
    assertSuccessfulCodexStatus(response.responseStatus);
    if (!preserveContinuation && entry && response.responseId) {
      entry.continuation = {
        lastRequestBody: body,
        lastResponseId: response.responseId,
        lastResponseItems: response.responseItems,
      };
    }
    recordDiagnostics?.({ type: "prewarm-ready", transport: "websocket", socketReused: reused });
    const result: CodexPrewarmResult = { socketReused: reused };
    if (response.usage) result.usage = response.usage;
    return result;
  } catch (error) {
    keepConnection = false;
    recordDiagnostics?.({
      type: "failure",
      lane: "prewarm",
      transport: "websocket",
      failure: codexDiagnosticsFailure(error),
    });
    throw error;
  } finally {
    release({ keep: keepConnection });
  }
}
