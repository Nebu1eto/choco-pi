import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  loadFixtureExtension,
  makeExtensionContext,
  makeReadonlySessionManager,
} from "../../../tests/helpers/host-fixtures.ts";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../src/adapter/activation/config.ts";
import { registerCodexEvents } from "../src/extension/events.ts";
import { createCodexExtensionRuntime } from "../src/extension/runtime.ts";
import { createOpenAICodexProviderStream } from "../src/providers/openai-codex-custom-provider.ts";
import {
  cleanupOpenAICodexTransportSession,
  resetIdleOpenAICodexTransportSession,
  resetOpenAICodexTransportSession,
} from "../src/providers/openai-codex/transport-cleanup.ts";
import {
  consumeAsyncCodeModeCall,
  rememberAsyncCodeModeCalls,
} from "../src/providers/openai-codex/native-features.ts";
import type { WebSocketEvent } from "../src/providers/openai-codex/types.ts";
import { acquireWebSocket } from "../src/providers/openai-codex/websocket-session-cache.ts";
import { defaultCodexEventDependencies, makeCodexModel } from "./codex-host-fixtures.ts";

const ENV = { NO_PROXY: "*" };
const API_KEY = `fixture.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }),
).toString("base64url")}.fixture`;

class HeldWebSocket {
  static opened: HeldWebSocket[] = [];
  static holdHandshakes = false;
  readyState = 0;
  closes = 0;
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Set<(event: WebSocketEvent) => void>>();

  constructor() {
    HeldWebSocket.opened.push(this);
    if (!HeldWebSocket.holdHandshakes)
      queueMicrotask(() => {
        this.accept();
      });
  }

  accept(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  addEventListener(name: string, listener: (event: WebSocketEvent) => void): void {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: (event: WebSocketEvent) => void): void {
    this.listeners.get(name)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
    const index = this.sent.length;
    this.respond(
      { type: "response.created", response: { id: `response-${index}` } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "m", role: "assistant", status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        content_index: 0,
        item_id: "m",
        part: { type: "output_text", text: "", annotations: [] },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        item_id: "m",
        delta: "partial",
      },
    );
  }

  complete(): void {
    this.respond(
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "m",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "partial answer", annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: `response-${this.sent.length}`,
          status: "completed",
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    );
  }

  close(code = 1000, reason = ""): void {
    this.closes += 1;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  private respond(...events: object[]): void {
    setImmediate(() => {
      if (this.readyState !== 1) return;
      for (const event of events) this.emit("message", { data: JSON.stringify(event) });
    });
  }

  private emit(name: string, event: WebSocketEvent): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

async function withHeldWebSockets(run: () => Promise<void>): Promise<void> {
  const previous = Reflect.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Reflect.set(globalThis, "WebSocket", HeldWebSocket);
  HeldWebSocket.opened = [];
  HeldWebSocket.holdHandshakes = false;
  try {
    await run();
  } finally {
    if (previous) Reflect.defineProperty(globalThis, "WebSocket", previous);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  }
}

function acquire(sessionId: string) {
  return acquireWebSocket(
    "wss://example.test/v1/responses",
    new Headers(),
    sessionId,
    "fixture",
    undefined,
    1_000,
    ENV,
  );
}

function openSockets(): number {
  return HeldWebSocket.opened.filter((socket) => socket.readyState !== 3).length;
}

async function modelSelectHandler(sessionId: string): Promise<() => Promise<void>> {
  const dependencies = defaultCodexEventDependencies();
  const loaded = await loadFixtureExtension(
    (pi) => {
      const runtime = createCodexExtensionRuntime(pi);
      runtime.configureDiagnostics = () => Promise.resolve();
      runtime.execEnv = () => ({});
      runtime.startPrewarm = () => undefined;
      registerCodexEvents(
        pi,
        runtime,
        dependencies.tools,
        dependencies.ui,
        dependencies.codeMode,
        dependencies.proxyProvider,
      );
    },
    { getActiveTools: () => [], setActiveTools: () => undefined },
  );
  const ctx = makeExtensionContext({
    cwd: process.cwd(),
    getSystemPrompt: () => "test system prompt",
    hasUI: false,
    isProjectTrusted: () => false,
    model: undefined,
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => sessionId,
      getBranch: () => [],
    }),
  });
  return async () => {
    await loaded.emit("model_select", {}, ctx);
  };
}

for (const midTurnSteering of [false, true]) {
  test(`selecting a model mid-answer keeps the streaming response (mid-turn steering: ${midTurnSteering})`, async () => {
    await withHeldWebSockets(async () => {
      const sessionId = `model-select-${midTurnSteering}`;
      const selectModel = await modelSelectHandler(sessionId);
      const config = structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG);
      config.openai.midTurnSteering = midTurnSteering;
      const stream = createOpenAICodexProviderStream(
        makeCodexModel(),
        normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
        { apiKey: API_KEY, sessionId, env: ENV, transport: "websocket-cached" },
        { getConfig: () => config, useResponsesLite: () => false },
      );
      let selected = false;
      for await (const event of stream) {
        if (event.type !== "text_delta") continue;
        if (!selected) {
          selected = true;
          await selectModel();
        }
        HeldWebSocket.opened.at(-1)?.complete();
      }
      const message = await stream.result();

      assert.equal(selected, true);
      assert.equal(message.stopReason, "stop");
      assert.deepEqual(
        HeldWebSocket.opened.map((socket) => socket.sent.length),
        [1],
      );
      assert.equal(openSockets(), 0, "the detached socket closes when its turn ends");
      assert.equal(HeldWebSocket.opened[0]?.closes, 1);
      cleanupOpenAICodexTransportSession(sessionId);
    });
  });
}

test("a model-select reset closes idle sockets and shutdown closes detached busy ones", async () => {
  await withHeldWebSockets(async () => {
    const sessionId = "detached-shutdown";
    const idle = await acquire(sessionId);
    idle.release({ keep: true });
    resetIdleOpenAICodexTransportSession(sessionId);
    assert.equal(openSockets(), 0);

    const busy = await acquire(sessionId);
    resetIdleOpenAICodexTransportSession(sessionId);
    const replacement = await acquire(sessionId);
    assert.equal(openSockets(), 2);
    assert.notEqual(replacement.socket, busy.socket);

    cleanupOpenAICodexTransportSession(sessionId);
    assert.equal(openSockets(), 0);
    busy.release({ keep: true });
    replacement.release({ keep: true });
    assert.deepEqual(
      HeldWebSocket.opened.map((socket) => socket.closes),
      [1, 1, 1],
    );
    assert.equal((await acquire(sessionId)).reused, false);
    cleanupOpenAICodexTransportSession(sessionId);
  });
});

test("selecting a model keeps the marker of a pending async exec call", async () => {
  const sessionId = "pending-async-call";
  const selectModel = await modelSelectHandler(sessionId);
  rememberAsyncCodeModeCalls(sessionId, [
    { type: "custom_tool_call", call_id: "call-1", name: "exec", input: "", async: true },
  ]);
  await selectModel();
  assert.equal(consumeAsyncCodeModeCall(sessionId, "call-1|item-1"), true);
  cleanupOpenAICodexTransportSession(sessionId);
});

test("shutdown closes the uncached loser of a concurrent connect before its caller releases it", async () => {
  await withHeldWebSockets(async () => {
    const sessionId = "unreleased-loser";
    const acquired = await Promise.all([acquire(sessionId), acquire(sessionId)]);
    const late = await acquire(sessionId);
    assert.equal(openSockets(), 3);
    cleanupOpenAICodexTransportSession(sessionId);
    assert.equal(openSockets(), 0);
    for (const { release } of [...acquired, late]) release({ keep: true });
    assert.deepEqual(
      HeldWebSocket.opened.map((socket) => socket.closes),
      [1, 1, 1],
    );
  });
});

test("a prewarm and a turn that connect together leave no socket open after shutdown", async () => {
  await withHeldWebSockets(async () => {
    const sessionId = "connect-together";
    HeldWebSocket.holdHandshakes = true;
    const acquisitions = [acquire(sessionId), acquire(sessionId)];
    while (HeldWebSocket.opened.length < 2) await new Promise((resolve) => setImmediate(resolve));
    for (const socket of HeldWebSocket.opened) socket.accept();
    const [turn, prewarm] = await Promise.all(acquisitions);
    assert.ok(turn && prewarm);
    turn.release({ keep: true });
    prewarm.release({ keep: true });
    assert.equal(openSockets(), 1, "one socket stays cached for the next turn");
    cleanupOpenAICodexTransportSession(sessionId);
    assert.equal(openSockets(), 0);
  });
});

for (const [name, retire] of [
  ["shutdown", cleanupOpenAICodexTransportSession],
  ["a full reset", resetOpenAICodexTransportSession],
] as const) {
  test(`a handshake that finishes after ${name} leaves no socket open`, async () => {
    await withHeldWebSockets(async () => {
      const sessionId = `late-handshake-${name}`;
      HeldWebSocket.holdHandshakes = true;
      const first = acquire(sessionId);
      const second = acquire(sessionId);
      const rejected = assert.rejects(second, /session_shutdown/);
      while (HeldWebSocket.opened.length < 2) await new Promise((resolve) => setImmediate(resolve));
      HeldWebSocket.opened[0]?.accept();
      (await first).release({ keep: true });
      retire(sessionId);
      HeldWebSocket.opened[1]?.accept();
      await rejected;
      assert.equal(openSockets(), 0);

      HeldWebSocket.holdHandshakes = false;
      const next = await acquire(sessionId);
      next.release({ keep: true });
      assert.equal((await acquire(sessionId)).reused, true, "a new generation caches again");
      cleanupOpenAICodexTransportSession(sessionId);
    });
  });
}

test("a model-select reset lets a pending handshake finish and stay cached", async () => {
  await withHeldWebSockets(async () => {
    const sessionId = "model-select-handshake";
    HeldWebSocket.holdHandshakes = true;
    const pending = acquire(sessionId);
    while (HeldWebSocket.opened.length < 1) await new Promise((resolve) => setImmediate(resolve));
    resetIdleOpenAICodexTransportSession(sessionId);
    HeldWebSocket.opened[0]?.accept();
    (await pending).release({ keep: true });
    assert.equal((await acquire(sessionId)).reused, true);
    cleanupOpenAICodexTransportSession(sessionId);
    assert.equal(openSockets(), 0);
  });
});
