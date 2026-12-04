import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { isJsonRecord } from "../../choco-pi-compaction/src/background/contract.ts";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, normalizeContext, type Model } from "@earendil-works/pi-ai";
import { buildSnapshot, deferred } from "../../choco-pi-compaction/tests/background-fakes.ts";
import type { ProviderScope } from "../../choco-pi-compaction/src/background/contract.ts";
import { createOpenAICodexProviderStream } from "../src/providers/openai-codex-custom-provider.ts";
import {
  canonicalCompactionPromptInput,
  canonicalCompactionRequestBody,
} from "../src/providers/openai-codex/session-continuity.ts";
import { cleanupOpenAICodexTransportSession } from "../src/providers/openai-codex/transport-cleanup.ts";
import { isWebSocketSseFallbackActive } from "../src/providers/openai-codex/websocket-session-cache.ts";
import {
  codexBackgroundAccountScope,
  captureCodexBackgroundRequest,
  createCodexBackgroundBackend,
  installCodexBackgroundCheckpoint,
  buildCodexBackgroundReplay,
} from "../src/adapter/compaction/background-v2.ts";
import {
  isResponsesBody,
  type CodexDiagnosticsEvent,
  type ResponsesBody,
  type WebSocketEvent,
  type WebSocketLike,
} from "../src/providers/openai-codex/types.ts";
import type { AdapterState } from "../src/adapter/activation/state.ts";

const originalFetch = globalThis.fetch;
let globalFetchCalls = 0;
globalThis.fetch = () => {
  globalFetchCalls++;
  throw new Error("NETWORK FORBIDDEN: use request-scoped fake fetch");
};
afterEach(() => {
  assert.equal(globalFetchCalls, 0);
});
after(() => {
  globalThis.fetch = originalFetch;
});
const model: Model<"openai-codex-responses"> = {
  id: "gpt-6-luna",
  name: "Fixture Luna",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 2048,
};
const account = "synthetic-account-not-a-credential";
const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.fixture`;
const scope: ProviderScope = {
  provider: model.provider,
  model: model.id,
  baseUrl: model.baseUrl,
  authMode: "oauth",
  accountScope: codexBackgroundAccountScope(account),
};
const opaque = {
  type: "compaction",
  id: "fixture-compaction",
  encrypted_content: "SYNTHETIC-OPAQUE-PLACEHOLDER-NOT-CIPHERTEXT",
};
function message(id: string, text: string) {
  return {
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}
function completion(id: string, items: readonly object[]) {
  return {
    type: "response.completed",
    response: {
      id,
      status: "completed",
      output: items,
      usage: { input_tokens: 41, output_tokens: 7, total_tokens: 48 },
    },
  };
}
function sse(items: readonly object[]): Response {
  return new Response(
    [
      ...items.map((item) => ({ type: "response.output_item.done", item })),
      completion("sse-fixture", items),
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
class FixtureSocket implements WebSocketLike {
  static sockets: FixtureSocket[] = [];
  static sent: ResponsesBody[] = [];
  static holdNext = false;
  static failNext = false;
  static held: FixtureSocket | undefined;
  static announced = deferred<void>();
  readyState = 0;
  readonly listeners = new Map<string, Set<(event: WebSocketEvent) => void>>();
  pendingBody: ResponsesBody | undefined;
  constructor() {
    FixtureSocket.sockets.push(this);
    queueMicrotask(() => {
      if (FixtureSocket.failNext) {
        FixtureSocket.failNext = false;
        this.emit("error", { error: new Error("Unexpected server response: 426") });
        return;
      }
      this.readyState = 1;
      this.emit("open", {});
    });
  }
  send(data: string) {
    const body: unknown = JSON.parse(data);
    assert.ok(isResponsesBody(body));
    FixtureSocket.sent.push(body);
    this.pendingBody = body;
    if (FixtureSocket.holdNext) {
      FixtureSocket.holdNext = false;
      FixtureSocket.held = this;
      FixtureSocket.announced.resolve();
      return;
    }
    this.finish();
  }
  finish() {
    setImmediate(() => {
      const index = FixtureSocket.sent.length;
      const item = message(`fixture-message-${index}`, `COMPLETED-${index}`);
      this.emit("message", { data: JSON.stringify({ type: "response.output_item.done", item }) });
      this.emit("message", {
        data: JSON.stringify(completion(`fixture-response-${index}`, [item])),
      });
    });
  }
  close() {
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }
  addEventListener(type: string, listener: (event: WebSocketEvent) => void) {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener);
  }
  removeEventListener(type: string, listener: (event: WebSocketEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: WebSocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const withoutResponsesLite = { useResponsesLite: () => false };

async function decodeRequestBody(init: RequestInit | undefined): Promise<ResponsesBody> {
  const headers = new Headers(init?.headers);
  const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
  const decoded =
    headers.get("content-encoding") === "zstd" ? await promisify(zstdDecompress)(bytes) : bytes;
  const body: unknown = JSON.parse(decoded.toString("utf8"));
  assert.ok(isResponsesBody(body));
  return body;
}

function foregroundTurn(
  input: readonly unknown[],
  turn: {
    readonly sessionId: string;
    readonly diagnostics: CodexDiagnosticsEvent[];
    readonly capturePayload?: ((payload: ResponsesBody) => void) | undefined;
  },
) {
  return createOpenAICodexProviderStream(
    model,
    normalizeContext({ messages: [] }),
    {
      apiKey: token,
      sessionId: turn.sessionId,
      transport: "websocket-cached",
      maxRetries: 0,
      timeoutMs: 1000,
      env: {},
      onPayload: (payload) => {
        assert.ok(isResponsesBody(payload));
        return { ...payload, instructions: "FROZEN INSTRUCTIONS", input };
      },
    },
    {
      useResponsesLite: () => false,
      getDiagnostics: () => (event) => turn.diagnostics.push(event),
      onPreparedPayload: (payload) => turn.capturePayload?.(payload),
    },
  ).result();
}

type ForegroundStream = (
  input: readonly unknown[],
  sessionId?: string,
) => ReturnType<typeof foregroundTurn>;
type BackgroundBackend = ReturnType<typeof createCodexBackgroundBackend>;
type BackgroundSnapshot = ReturnType<typeof buildSnapshot>;
type PreparedCandidate = Extract<
  Awaited<ReturnType<BackgroundBackend["prepare"]>>,
  { readonly draft: unknown }
>;
type BackgroundCapture = NonNullable<ReturnType<typeof captureCodexBackgroundRequest>>;

const LANE = "target-session";
const OTHER_LANE = "unrelated-session";
const LANE_IDENTITY = { url: "wss://chatgpt.com/backend-api/codex/responses", accountId: account };
const CUT_PREFIX = [
  { role: "user", content: [{ type: "input_text", text: "PREFIX PENDING" }] },
  { type: "function_call", name: "lookup", call_id: "prefix-call", arguments: "{}" },
  { type: "function_call_output", call_id: "prefix-call", output: "37" },
  { role: "user", content: [{ type: "input_text", text: "CUT" }] },
];
const AFTER_CUT = [
  { type: "function_call", name: "lookup", call_id: "tail-call", arguments: "{}" },
  { type: "function_call_output", call_id: "tail-call", output: "Kyoto" },
  { role: "user", content: [{ type: "input_text", text: "COMPLETE" }] },
];

function installFixtureWebSocket(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FixtureSocket });
  return () => {
    if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  };
}

function laneCanonicalInput(sessionId: string = LANE) {
  return canonicalCompactionPromptInput(sessionId, model.id, LANE_IDENTITY);
}

function clonedRecords(items: readonly unknown[]) {
  return items.map((item) => {
    assert.ok(isJsonRecord(item));
    return structuredClone(item);
  });
}

async function captureAtCut(stream: ForegroundStream) {
  const first = await stream(CUT_PREFIX);
  assert.equal(first.stopReason, "stop", first.errorMessage ?? "foreground fixture must complete");
  const canonicalAtCut = laneCanonicalInput();
  assert.ok(canonicalAtCut);
  const before = clonedRecords(canonicalAtCut);
  const captureFor = (accountId: string, reconstructedInput: typeof before) =>
    captureCodexBackgroundRequest({
      sessionId: LANE,
      providerScope: scope,
      accountId,
      reconstructedInput,
    });
  const capture = captureFor(account, before);
  assert.ok(capture);
  assert.equal(capture.body.instructions, "FROZEN INSTRUCTIONS");
  assert.equal(captureFor(account, []), undefined);
  assert.equal(captureFor("wrong-account", before), undefined);
  return { before, capture };
}

interface ObservedBackgroundRequest {
  body: ResponsesBody | undefined;
  session: string;
}

async function heldBackgroundBackend() {
  const received = deferred<void>();
  const response = deferred<Response>();
  const observed: ObservedBackgroundRequest = { body: undefined, session: "" };
  const fakeFetch: typeof fetch = async (_url, init) => {
    observed.session = new Headers(init?.headers).get("session-id") ?? "";
    observed.body = await decodeRequestBody(init);
    received.resolve();
    return response.promise;
  };
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  runtime.registerProvider(model.provider, {
    api: model.api,
    models: [model],
    streamSimple: (m, context, options) =>
      createOpenAICodexProviderStream(m, normalizeContext(context), options, withoutResponsesLite),
  });
  const backend = createCodexBackgroundBackend({
    modelRegistry: new ModelRegistry(runtime),
    resolveRuntime: () =>
      Promise.resolve({
        provider: model.provider,
        api: model.api,
        apiFamily: model.api,
        codexTransport: true,
        model: model.id,
        baseUrl: model.baseUrl,
        apiKey: token,
        currentModel: model,
      }),
    isCurrent: () => true,
    fetch: fakeFetch,
  });
  return { backend, received, response, observed };
}

function prepareBackgroundCandidate(backend: BackgroundBackend, snapshot: BackgroundSnapshot) {
  return backend.prepare(snapshot, {
    signal: new AbortController().signal,
    budget: {
      maxInputTokens: 10000,
      maxOutputTokens: 100,
      maxResultBytes: 10000,
      deadlineMs: Date.now() + 5000,
      maxAttempts: 1,
    },
    candidateId: "candidate-1",
  });
}

async function prepareDuringConcurrentForeground(
  stream: ForegroundStream,
  cut: { readonly before: ReturnType<typeof clonedRecords>; readonly capture: BackgroundCapture },
) {
  const { before, capture } = cut;
  const held = await heldBackgroundBackend();
  const snapshot = buildSnapshot({ ownerKey: LANE, providerScope: scope, backendCapture: capture });
  const preparation = prepareBackgroundCandidate(held.backend, snapshot);
  await held.received.promise;
  assert.notEqual(held.observed.session, LANE);
  assert.deepEqual(laneCanonicalInput(), before);
  FixtureSocket.holdNext = true;
  const foreground = stream([...before, ...AFTER_CUT]);
  await FixtureSocket.announced.promise;
  assert.ok(FixtureSocket.held);
  assert.equal(FixtureSocket.held, FixtureSocket.sockets[0]);
  const wireConcurrent = FixtureSocket.sent.at(-1);
  assert.ok(wireConcurrent?.previous_response_id);
  assert.deepEqual(wireConcurrent.input, AFTER_CUT);
  held.response.resolve(sse([opaque]));
  const candidate = await preparation;
  assert.ok("draft" in candidate);
  assert.deepEqual(laneCanonicalInput(), before);
  const backgroundBody = held.observed.body;
  assert.deepEqual(backgroundBody?.input, [...capture.body.input, { type: "compaction_trigger" }]);
  assert.equal(backgroundBody.instructions, capture.body.instructions);
  assert.equal(backgroundBody.client_metadata?.session_id, held.observed.session);
  assert.equal(backgroundBody.client_metadata.thread_id, held.observed.session);
  FixtureSocket.held.finish();
  const foregroundResult = await foreground;
  assert.equal(foregroundResult.stopReason, "stop");
  return { candidate, snapshot };
}

function installCheckpoint(
  checkpoint: { readonly candidate: PreparedCandidate; readonly snapshot: BackgroundSnapshot },
  target: {
    readonly sessionId: string;
    readonly state: Pick<AdapterState, "pendingPiCompactionNativeWindow">;
    readonly committedEntryId?: string;
    readonly ownerKey?: string;
  },
): void {
  const { candidate, snapshot } = checkpoint;
  installCodexBackgroundCheckpoint({
    sessionId: target.sessionId,
    committedEntryId: target.committedEntryId ?? "committed-1",
    candidateId: candidate.candidateId,
    fingerprint: snapshot.prefixFingerprint,
    ownerKey: target.ownerKey ?? snapshot.ownerKey,
    ownerGeneration: snapshot.ownerGeneration,
    currentScope: scope,
    details: candidate.details,
    state: target.state,
  });
}

function assertReplayDiagnostics(diagnostics: readonly CodexDiagnosticsEvent[]): void {
  assert.equal(
    diagnostics.some(
      (event) => event.type === "request" && event.transport === "websocket" && event.socketReused,
    ),
    true,
  );
  assert.equal(
    diagnostics.some((event) => event.type === "fallback" || event.type === "retry"),
    false,
  );
}

async function replayThroughSseFallback(replay: readonly unknown[]) {
  let fallbackInput: unknown;
  const fallback = await createOpenAICodexProviderStream(
    model,
    normalizeContext({ messages: [] }),
    {
      apiKey: token,
      sessionId: LANE,
      transport: "auto",
      maxRetries: 0,
      env: {},
      fetch: async (_url, init) => {
        fallbackInput = (await decodeRequestBody(init)).input;
        return sse([message("fallback-message", "COMPLETE")]);
      },
      onPayload: (payload) => {
        assert.ok(isResponsesBody(payload));
        return { ...payload, input: replay };
      },
    },
    { useResponsesLite: () => false },
  ).result();
  assert.equal(fallback.stopReason, "stop");
  assert.deepEqual(fallbackInput, replay);
}

interface ForegroundCapture {
  body?: ResponsesBody;
}

function laneForegroundStream(
  diagnostics: CodexDiagnosticsEvent[],
  foreground: ForegroundCapture,
): ForegroundStream {
  return (input, sessionId = LANE) =>
    foregroundTurn(input, {
      sessionId,
      diagnostics,
      capturePayload:
        sessionId === LANE
          ? (payload) => {
              foreground.body = structuredClone(payload);
            }
          : undefined,
    });
}

async function assertFullReplay(
  stream: ForegroundStream,
  candidate: PreparedCandidate,
  exactTail: ReturnType<typeof clonedRecords>,
) {
  const details = candidate.details;
  const replay = buildCodexBackgroundReplay(details, scope, exactTail);
  const replayResult = await stream(replay);
  assert.equal(replayResult.stopReason, "stop");
  const replayWire = FixtureSocket.sent.at(-1);
  assert.deepEqual(replayWire?.input, replay);
  assert.equal(replayWire.previous_response_id, undefined);
  assert.deepEqual(replay.slice(0, details.compactedWindow.length), details.compactedWindow);
  assert.equal(
    replay.filter((item) => "call_id" in item && item.call_id === "tail-call").length,
    2,
  );
  return replay;
}

test("isolated SSE preparation cannot corrupt concurrent cached-WebSocket foreground history; targeted adoption restores full replay", async () => {
  const restoreWebSocket = installFixtureWebSocket();
  const diagnostics: CodexDiagnosticsEvent[] = [];
  const foreground: ForegroundCapture = {};
  const stream = laneForegroundStream(diagnostics, foreground);
  try {
    const cut = await captureAtCut(stream);
    assert.ok(foreground.body);
    await stream(
      [{ role: "user", content: [{ type: "input_text", text: "UNRELATED" }] }],
      OTHER_LANE,
    );
    const otherBefore = structuredClone(laneCanonicalInput(OTHER_LANE));
    const otherSocket = FixtureSocket.sockets.at(-1);
    const checkpoint = await prepareDuringConcurrentForeground(stream, cut);
    const canonicalAfterForeground = laneCanonicalInput();
    assert.ok(canonicalAfterForeground);
    const exactTail = clonedRecords(canonicalAfterForeground.slice(cut.before.length));
    assert.deepEqual(exactTail.slice(0, AFTER_CUT.length), AFTER_CUT);
    const targetState: Pick<AdapterState, "pendingPiCompactionNativeWindow"> = {};
    const unrelatedState: Pick<AdapterState, "pendingPiCompactionNativeWindow"> = {};
    assert.throws(() => {
      installCheckpoint(checkpoint, { sessionId: OTHER_LANE, state: unrelatedState });
    }, /incompatible/);
    assert.deepEqual(laneCanonicalInput(), canonicalAfterForeground);
    assert.equal(otherSocket?.readyState, 1);
    installCheckpoint(checkpoint, { sessionId: LANE, state: targetState });
    assert.equal(
      targetState.pendingPiCompactionNativeWindow?.sourceCompactionEntryId,
      "committed-1",
    );
    assert.deepEqual(unrelatedState, {});
    assert.deepEqual(laneCanonicalInput(OTHER_LANE), otherBefore);
    assert.equal(otherSocket.readyState, 1);
    assert.equal(canonicalCompactionRequestBody(LANE, model.id, LANE_IDENTITY), undefined);
    const replay = await assertFullReplay(stream, checkpoint.candidate, exactTail);
    assertReplayDiagnostics(diagnostics);
    assert.equal(FixtureSocket.sockets[0]?.readyState, 3);
    FixtureSocket.failNext = true;
    installCheckpoint(checkpoint, { sessionId: LANE, state: targetState });
    assert.equal(isWebSocketSseFallbackActive(LANE), false);
    await replayThroughSseFallback(replay);
    assert.equal(isWebSocketSseFallbackActive(LANE), true);
    installCheckpoint(checkpoint, { sessionId: LANE, state: targetState });
    assert.equal(isWebSocketSseFallbackActive(LANE), true);
    assert.equal(otherSocket.readyState, 1);
    assert.throws(() => {
      installCheckpoint(checkpoint, {
        sessionId: LANE,
        state: targetState,
        committedEntryId: "commit",
        ownerKey: "wrong-owner",
      });
    }, /incompatible/);
    assert.equal(otherSocket.readyState, 1);
  } finally {
    cleanupOpenAICodexTransportSession(LANE);
    cleanupOpenAICodexTransportSession(OTHER_LANE);
    restoreWebSocket();
  }
});

async function sseRequestAttempts(sessionId: string, lane: { backgroundCompactionLane: boolean }) {
  let calls = 0;
  const output = await createOpenAICodexProviderStream(
    model,
    normalizeContext({ messages: [] }),
    {
      apiKey: token,
      sessionId,
      transport: "sse",
      maxRetries: 0,
      env: {},
      backgroundCompactionLane: lane.backgroundCompactionLane,
      validateBackgroundCompactionPayload: () => true,
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          calls === 1
            ? new Response("overloaded", { status: 503 })
            : sse([message("retry-message", "COMPLETE")]),
        );
      },
    },
    { useResponsesLite: () => false },
  ).result();
  cleanupOpenAICodexTransportSession(sessionId);
  return { calls, stopReason: output.stopReason };
}

test("SSE request retries keep the foreground budget; only the background lane honors maxRetries", async () => {
  assert.deepEqual(
    await sseRequestAttempts("foreground-retry-lane", { backgroundCompactionLane: false }),
    {
      calls: 2,
      stopReason: "stop",
    },
  );
  assert.deepEqual(
    await sseRequestAttempts("background-retry-lane", { backgroundCompactionLane: true }),
    {
      calls: 1,
      stopReason: "error",
    },
  );
});
