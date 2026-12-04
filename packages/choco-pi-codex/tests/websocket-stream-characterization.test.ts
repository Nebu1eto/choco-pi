import assert from "node:assert/strict";
import test from "node:test";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import type { CodexCompactionContinuation } from "../src/adapter/compaction/diagnostics.ts";
import type { CodexDiagnosticsEvent, ResponsesBody } from "../src/providers/openai-codex/types.ts";
import {
  prewarmWebSocket,
  processWebSocketStream,
} from "../src/providers/openai-codex/websocket-stream.ts";
import { closeOpenAICodexWebSocketSessions } from "../src/providers/openai-codex/websocket-session-cache.ts";

const SOCKET_URL = "wss://stream.invalid/v1/responses";
const ACCOUNT = "account-1";
const ENV = { NO_PROXY: "*" };

interface SocketMessage {
  data: string;
}

interface ScriptedSocketLog {
  frames: string[];
  script: readonly object[];
}

const socketLog: ScriptedSocketLog = { frames: [], script: [] };

class ScriptedWebSocket {
  readyState = 0;
  readonly listeners = new Map<string, Set<(event: SocketMessage) => void>>();

  constructor() {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", { data: "" });
    });
  }

  addEventListener(name: string, listener: (event: SocketMessage) => void): void {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: (event: SocketMessage) => void): void {
    this.listeners.get(name)?.delete(listener);
  }

  send(data: string): void {
    socketLog.frames.push(data);
    const script = socketLog.script;
    setTimeout(() => {
      for (const event of script) this.emit("message", { data: JSON.stringify(event) });
    }, 1);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
  }

  private emit(name: string, event: SocketMessage): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

function withScriptedWebSocket(): () => void {
  const previous = Reflect.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Reflect.set(globalThis, "WebSocket", ScriptedWebSocket);
  closeOpenAICodexWebSocketSessions();
  socketLog.frames = [];
  return () => {
    closeOpenAICodexWebSocketSessions();
    if (previous) Reflect.defineProperty(globalThis, "WebSocket", previous);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  };
}

const model: Model<Api> = {
  id: "gpt-6-astra",
  name: "gpt-6-astra",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 272_000,
  maxTokens: 128_000,
};

function userInput(text: string) {
  return { role: "user", content: [{ type: "input_text", text }] };
}

function assistantItem(responseId: string) {
  return {
    type: "message",
    id: `msg-${responseId}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Done.", annotations: [] }],
  };
}

function requestBody(input: ResponsesBody["input"]): ResponsesBody {
  return {
    model: model.id,
    store: false,
    stream: true,
    input,
    text: { verbosity: "low" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
  };
}

function completedTurn(responseId: string, status = "completed"): object[] {
  return [
    { type: "response.created", response: { id: responseId } },
    { type: "response.output_item.done", item: assistantItem(responseId) },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status,
        usage: {
          input_tokens: 120,
          output_tokens: 7,
          total_tokens: 127,
          input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
        },
      },
    },
  ];
}

function emptyAssistant(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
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
    stopReason: "stop",
    timestamp: 0,
  };
}

interface StreamedTurn {
  output: AssistantMessage;
  starts: number;
}

async function streamTurn(
  input: ResponsesBody["input"],
  diagnostics: CodexDiagnosticsEvent[],
): Promise<StreamedTurn> {
  const output = emptyAssistant();
  let starts = 0;
  await processWebSocketStream(
    SOCKET_URL,
    requestBody(input),
    new Headers(),
    output,
    createAssistantMessageEventStream(),
    model,
    ACCOUNT,
    () => {
      starts += 1;
    },
    {
      sessionId: "stream-session",
      env: ENV,
      transport: "websocket-cached",
      compactionDiagnostics: {
        inputSource: "canonical",
        canonicalReplay: "validated",
        checkpointReused: false,
      },
    },
    undefined,
    { lane: "response", attempt: 1, record: (event) => diagnostics.push(event) },
    { reconstructedRequestBody: requestBody(input), decision: "validated" },
  );
  return { output, starts };
}

function prewarm(
  diagnostics: CodexDiagnosticsEvent[],
  preserveContinuation = false,
): ReturnType<typeof prewarmWebSocket> {
  return prewarmWebSocket(
    SOCKET_URL,
    requestBody([userInput("Warm.")]),
    new Headers(),
    ACCOUNT,
    { sessionId: "warm-session", env: ENV },
    undefined,
    (event) => diagnostics.push(event),
    preserveContinuation,
  );
}

function sentFrame(index: number): JsonObject {
  const frame = socketLog.frames[index];
  assert.ok(frame !== undefined);
  const parsed: unknown = JSON.parse(frame);
  assert.ok(isJsonObject(parsed));
  return parsed;
}

const TURN_USAGE = {
  input: 70,
  output: 7,
  cacheRead: 40,
  cacheWrite: 10,
  totalTokens: 127,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
  reasoning: 0,
};

function requestDiagnostic(
  socketReused: boolean,
  continuation: CodexCompactionContinuation,
  inputs: { full: number; sent: number; previousResponseId: boolean },
): CodexDiagnosticsEvent {
  return {
    type: "request",
    lane: "response",
    transport: "websocket",
    attempt: 1,
    fullInputItems: inputs.full,
    sentInputItems: inputs.sent,
    model: model.id,
    socketReused,
    continuation,
    previousResponseId: inputs.previousResponseId,
    canonicalHistory: "validated",
    compaction: {
      inputSource: "canonical",
      canonicalReplay: "validated",
      checkpointReused: false,
      transport: "websocket",
      continuation,
      previousResponseId: inputs.previousResponseId,
      fullInputItems: inputs.full,
      sentInputItems: inputs.sent,
    },
  };
}

test("a cached WebSocket turn streams output and continues the next turn as a delta", async () => {
  const restore = withScriptedWebSocket();
  try {
    const diagnostics: CodexDiagnosticsEvent[] = [];
    socketLog.script = completedTurn("resp-1");
    const first = await streamTurn([userInput("First.")], diagnostics);
    socketLog.script = completedTurn("resp-2");
    const second = await streamTurn(
      [userInput("First."), assistantItem("resp-1"), userInput("Second.")],
      diagnostics,
    );

    assert.equal(first.starts, 1);
    assert.deepEqual(first.output, {
      ...emptyAssistant(),
      content: [{ type: "text", text: "Done.", textSignature: '{"v":1,"id":"msg-resp-1"}' }],
      usage: TURN_USAGE,
      responseId: "resp-1",
      rawStopReason: "completed",
    });
    assert.equal(second.output.responseId, "resp-2");
    assert.deepEqual(diagnostics, [
      requestDiagnostic(false, "no_continuation", { full: 1, sent: 1, previousResponseId: false }),
      requestDiagnostic(true, "delta", { full: 3, sent: 1, previousResponseId: true }),
    ]);
    assert.deepEqual(sentFrame(0), {
      type: "response.create",
      ...requestBody([userInput("First.")]),
    });
    assert.deepEqual(sentFrame(1), {
      type: "response.create",
      ...requestBody([userInput("Second.")]),
      previous_response_id: "resp-1",
    });
  } finally {
    restore();
  }
});

test("a failed WebSocket turn throws and drops the cached continuation", async () => {
  const restore = withScriptedWebSocket();
  try {
    const diagnostics: CodexDiagnosticsEvent[] = [];
    socketLog.script = completedTurn("resp-1", "failed");
    await assert.rejects(streamTurn([userInput("First.")], diagnostics), {
      message: "Responses stream ended without a successful result",
    });
    socketLog.script = completedTurn("resp-2");
    await streamTurn(
      [userInput("First."), assistantItem("resp-1"), userInput("Next.")],
      diagnostics,
    );
    assert.deepEqual(
      diagnostics.map((event) => (event.type === "request" ? event.socketReused : undefined)),
      [false, false],
    );
  } finally {
    restore();
  }
});

test("prewarm reports usage, reuses its socket, and records failures", async () => {
  const restore = withScriptedWebSocket();
  try {
    const diagnostics: CodexDiagnosticsEvent[] = [];
    socketLog.script = completedTurn("warm-1");
    const warm = await prewarm(diagnostics);
    socketLog.script = completedTurn("warm-2");
    const keepalive = await prewarm(diagnostics, true);
    socketLog.script = completedTurn("warm-3", "failed");
    await assert.rejects(prewarm(diagnostics), {
      message: "Responses stream ended without a successful result",
    });

    const usage = { inputTokens: 70, cachedInputTokens: 40, cacheWriteInputTokens: 10 };
    assert.deepEqual(warm, { socketReused: false, usage });
    assert.deepEqual(keepalive, { socketReused: false, usage });
    const request = (socketReused: boolean): CodexDiagnosticsEvent => ({
      type: "request",
      lane: "prewarm",
      transport: "websocket",
      attempt: 1,
      fullInputItems: 1,
      sentInputItems: 1,
      socketReused,
      previousResponseId: false,
    });
    assert.deepEqual(diagnostics, [
      request(false),
      { type: "prewarm-ready", transport: "websocket", socketReused: false },
      request(false),
      { type: "prewarm-ready", transport: "websocket", socketReused: false },
      request(true),
      {
        type: "failure",
        lane: "prewarm",
        transport: "websocket",
        failure: { category: "protocol" },
      },
    ]);
    assert.deepEqual(sentFrame(0), {
      type: "response.create",
      ...requestBody([userInput("Warm.")]),
      generate: false,
    });
  } finally {
    restore();
  }
});
