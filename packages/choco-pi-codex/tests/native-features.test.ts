import { isJsonObject, type BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexDiagnosticsLog } from "../src/diagnostics/logger.ts";
import { buildCachedWebSocketRequestBody } from "../src/providers/openai-codex/websocket-continuation.ts";
import { isWebSocketMessageTooBigError } from "../src/providers/openai-codex/websocket-connection.ts";
import {
  recordWebSocketSseFallback,
  isWebSocketSseFallbackActive,
  closeOpenAICodexWebSocketSessions,
} from "../src/providers/openai-codex/websocket-session-cache.ts";
import {
  normalizeCodexConversionConfig,
  DEFAULT_CODEX_CONVERSION_CONFIG,
} from "../src/adapter/activation/config.ts";
import { migrateCodexConversionConfigIfNeeded } from "../src/adapter/activation/config-migration.ts";
import {
  withAsyncCodeMode,
  rememberAsyncCodeModeCalls,
  consumeAsyncCodeModeCall,
  clearAsyncCodeModeCalls,
  supportsNativeResponsesModel,
  supportsNativeSteeringTools,
} from "../src/providers/openai-codex/native-features.ts";
import {
  openNativeSteering,
  closeNativeSteering,
  steerNativeResponse,
  type SteeringStatus,
} from "../src/providers/openai-codex/native-steering.ts";
import type {
  ResponsesBody,
  WebSocketLike,
  WebSocketEvent,
  CodexStreamEvent,
  CodexDiagnosticsEvent,
} from "../src/providers/openai-codex/types.ts";

class Socket implements WebSocketLike {
  sent: string[] = [];
  listeners = new Map<string, Set<(event: WebSocketEvent) => void>>();
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    for (const listener of this.listeners.get("close") ?? []) listener({ code, reason });
  }
  error() {
    for (const listener of this.listeners.get("error") ?? [])
      listener({ error: new Error("socket error") });
  }
  addEventListener(type: string, listener: (event: WebSocketEvent) => void) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: (event: WebSocketEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(event: CodexStreamEvent) {
    for (const listener of this.listeners.get("message") ?? [])
      listener({ data: JSON.stringify(event) });
  }
}
function body(): ResponsesBody {
  return {
    model: "gpt-6-astra",
    store: false,
    stream: true,
    input: [],
    text: { verbosity: "low" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
    tools: [
      { type: "custom", name: "exec", format: { type: "text" } },
      { type: "function", name: "wait" },
    ],
  };
}

test("native preferences default Auto and retain explicit Off, including legacy migration", () => {
  const defaults = normalizeCodexConversionConfig({});
  assert.equal(defaults.openai.midTurnSteering, true);
  assert.equal(defaults.openai.asyncCodeMode, true);
  const off = normalizeCodexConversionConfig({
    openai: { midTurnSteering: false, asyncCodeMode: false },
  });
  assert.equal(off.openai.midTurnSteering, false);
  assert.equal(off.openai.asyncCodeMode, false);
  const migrated = normalizeCodexConversionConfig(
    migrateCodexConversionConfigIfNeeded({ fast: true }).config,
  );
  assert.equal(
    migrated.openai.midTurnSteering,
    DEFAULT_CODEX_CONVERSION_CONFIG.openai.midTurnSteering,
  );
  assert.equal(migrated.openai.asyncCodeMode, true);
});

test("native async decorates only direct GPT-6 exec and excludes hosted PTC", () => {
  const input = body();
  assert.deepEqual(withAsyncCodeMode(input, true).tools, [
    { type: "custom", name: "exec", format: { type: "text" }, async: true },
    { type: "function", name: "wait" },
  ]);
  assert.equal(withAsyncCodeMode(input, false), input);
  for (const model of [
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6-luna",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
  ]) {
    assert.deepEqual(withAsyncCodeMode({ ...input, model }, true).tools?.[0], {
      type: "custom",
      name: "exec",
      format: { type: "text" },
      async: true,
    });
  }
  for (const model of [
    "gpt-5.6-sol",
    "gpt-6",
    "gpt-6-astra-mini",
    "gpt-6.1-astra",
    "gpt-6.1-luna",
    "gpt-6.1-sol-mini",
    "gpt-61-sol",
  ]) {
    const other = { ...input, model };
    assert.equal(withAsyncCodeMode(other, true), other);
  }
  const hosted = { ...input, tools: [...input.tools!, { type: "programmatic_tool_calling" }] };
  assert.equal(withAsyncCodeMode(hosted, true), hosted);
  const programmatic = {
    ...input,
    tools: [{ type: "custom", name: "exec", allowed_callers: ["programmatic"] }],
  };
  assert.deepEqual(withAsyncCodeMode(programmatic, true), programmatic);
  assert.deepEqual(input.tools?.[0], { type: "custom", name: "exec", format: { type: "text" } });
});

test("native features target exactly the GPT-6 family, GPT-6.1 Sol, GPT-6.2 Astra and Sol, and GPT-6.3 Astra", () => {
  for (const id of [
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-6.1-sol",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
  ]) {
    assert.equal(supportsNativeResponsesModel(id), true, id);
  }
  for (const id of [
    undefined,
    "gpt-6",
    "gpt-5.6-sol",
    "gpt-5.6-luna",
    "gpt-6-sol-mini",
    "gpt-6.1-astra",
    "gpt-6.1-luna",
    "gpt-6.1-sol-mini",
    "gpt-6.2-luna",
    "gpt-6.2-sol-mini",
    "gpt-6.3-sol",
    "gpt-6.3-astra-mini",
    "gpt-61-sol",
  ]) {
    assert.equal(supportsNativeResponsesModel(id), false, String(id));
  }
});

test("native steering excludes server-hosted actions from speculative successors", () => {
  assert.equal(supportsNativeSteeringTools(body()), true);
  assert.equal(supportsNativeSteeringTools({ ...body(), tools: [] }), true);
  assert.equal(
    supportsNativeSteeringTools({ ...body(), tools: [{ type: "mcp", server_label: "remote" }] }),
    false,
  );
  assert.equal(
    supportsNativeSteeringTools({
      ...body(),
      tools: [{ type: "namespace", tools: [{ type: "function", name: "safe" }] }],
    }),
    true,
  );
  assert.equal(
    supportsNativeSteeringTools({
      ...body(),
      tools: [{ type: "namespace", tools: [{ type: "shell" }] }],
    }),
    false,
  );
});

test("async hints are owner-scoped, one-shot, and cleared on shutdown", () => {
  rememberAsyncCodeModeCalls("a", [
    { type: "custom_tool_call", name: "exec", async: true, call_id: "call" },
  ]);
  assert.equal(consumeAsyncCodeModeCall("b", "call|item"), false);
  assert.equal(consumeAsyncCodeModeCall("a", "call|item"), true);
  assert.equal(consumeAsyncCodeModeCall("a", "call|item"), false);
  rememberAsyncCodeModeCalls("a", [
    { type: "custom_tool_call", name: "exec", async: true, call_id: "call" },
  ]);
  clearAsyncCodeModeCalls("a");
  assert.equal(consumeAsyncCodeModeCall("a", "call"), false);
});

async function active(owner: string) {
  const statuses: SteeringStatus[] = [];
  const diagnostics: CodexDiagnosticsEvent[] = [];
  const socket = new Socket();
  const connection = openNativeSteering(socket, owner, (event) => diagnostics.push(event));
  const controller = new AbortController();
  connection.begin(body(), controller.signal);
  const events = connection.responseEvents(controller.signal, 1000)[Symbol.asyncIterator]();
  socket.emit({ type: "response.created", response: { id: "r1" } });
  await events.next();
  assert.equal(
    steerNativeResponse(owner, "change", (status) => statuses.push(status)),
    true,
  );
  socket.emit({ type: "response.steer.accepted", steer: { id: "s1", previous_response_id: "r1" } });
  return { socket, connection, events, controller, statuses, diagnostics };
}

test("new native-steerable responses send full history instead of cached previous_response_id", () => {
  const warm = { role: "user", content: "warm" };
  const reply = { role: "assistant", content: "ready" };
  const question = { role: "user", content: "thinking task" };
  const initial = { ...body(), input: [warm], prompt_cache_key: "same-owner" };
  const continuation = {
    lastRequestBody: initial,
    lastResponseId: "warm-response",
    lastResponseItems: [reply],
  };
  const full = { ...initial, input: [warm, reply, question] };
  const native = buildCachedWebSocketRequestBody(continuation, full, true);
  assert.equal(native.decision, "native_steering_full");
  assert.equal(native.body, full, "keep full input and prompt-cache identity unchanged");
  assert.equal(native.body.previous_response_id, undefined);
  const ordinary = buildCachedWebSocketRequestBody(continuation, full);
  assert.equal(ordinary.decision, "delta");
  assert.equal(ordinary.body.previous_response_id, "warm-response");
  assert.deepEqual(ordinary.body.input, [question]);
  assert.deepEqual(full.input, [warm, reply, question]);
});

test("a changed max_output_tokens keeps the cached WebSocket continuation", () => {
  const first = { role: "user", content: "first" };
  const reply = { role: "assistant", content: "ready" };
  const question = { role: "user", content: "next" };
  const initial = { ...body(), input: [first], max_output_tokens: 4096 };
  const continuation = {
    lastRequestBody: initial,
    lastResponseId: "first-response",
    lastResponseItems: [reply],
  };
  const next = { ...initial, input: [first, reply, question], max_output_tokens: 2048 };
  const result = buildCachedWebSocketRequestBody(continuation, next);
  assert.equal(result.decision, "delta");
  assert.equal(result.body.previous_response_id, "first-response");
  assert.deepEqual(result.body.input, [question]);
  assert.equal(result.body.max_output_tokens, 2048);
});

for (const terminal of ["response.completed", "response.incomplete"]) {
  test(`steering buffers the automatic successor after ${terminal}`, async () => {
    const { socket, connection, events, statuses } = await active(terminal);
    try {
      socket.emit({
        type: terminal,
        response: {
          id: "r1",
          status: terminal === "response.incomplete" ? "incomplete" : "completed",
          incomplete_details: { reason: "steered" },
        },
      });
      socket.emit({ type: "response.created", response: { id: "r2" } });
      socket.emit({ type: "response.completed", response: { id: "r2", status: "completed" } });
      const original: CodexStreamEvent[] = [];
      for (let event = await events.next(); !event.done; event = await events.next())
        original.push(event.value);
      assert.equal(original.at(-1)?.response?.status, "completed");
      connection.finish();
      const next = {
        ...body(),
        previous_response_id: "r1",
        input: [{ role: "user", content: "change" }],
      };
      assert.deepEqual(await connection.prepare(next, next, undefined, 1000), {
        kind: "automatic",
      });
      assert.deepEqual(statuses, ["sent", "accepted"], "preparation is not application");
      const successor: CodexStreamEvent[] = [];
      for await (const event of connection.responseEvents(undefined, 1000)) successor.push(event);
      assert.equal(successor.at(-1)?.response?.id, "r2");
      assert.deepEqual(statuses, ["sent", "accepted", "applied"]);
      connection.close();
      assert.deepEqual(statuses, ["sent", "accepted", "applied"], "close cannot overwrite applied");
      assert.deepEqual(
        socket.sent.map((raw) => sentMessageType(raw)),
        ["response.steer"],
      );
    } finally {
      connection.close();
    }
  });
}

test("pending required input removes only the accepted steer, not tool outputs", async () => {
  const { socket, connection, events, statuses } = await active("required");
  try {
    socket.emit({
      type: "response.steer.pending",
      steer: { id: "s1", previous_response_id: "r1" },
    });
    const output = { type: "custom_tool_call_output", call_id: "call", output: "result" };
    const next = {
      ...body(),
      previous_response_id: "r1",
      input: [output, { role: "user", content: "change" }],
    };
    assert.deepEqual(await connection.prepare(next, next, undefined, 1000), {
      kind: "send",
      body: { ...next, input: [output] },
    });
    assert.deepEqual(statuses, ["sent", "accepted"]);
    socket.emit({ type: "response.completed", response: { id: "r1", status: "completed" } });
    while (!(await events.next()).done) {}
    socket.emit({ type: "response.created", response: { id: "r2" } });
    socket.emit({ type: "response.completed", response: { id: "r2", status: "completed" } });
    for await (const _event of connection.responseEvents(undefined, 1000)) {
    }
    assert.deepEqual(statuses, ["sent", "accepted", "applied"]);
  } finally {
    connection.close();
  }
});

test("changed queued input discards unconsumed generation rather than dropping user data", async () => {
  const { socket, connection, statuses } = await active("mismatch");
  try {
    socket.emit({ type: "response.created", response: { id: "r2" } });
    const next = {
      ...body(),
      previous_response_id: "r1",
      input: [{ role: "user", content: "transformed" }],
    };
    assert.deepEqual(await connection.prepare(next, next, undefined, 1000), { kind: "reconnect" });
    connection.close();
    assert.deepEqual(statuses, ["sent", "accepted", "fallback"]);
  } finally {
    connection.close();
  }
});

test("failed successors reconnect without reusing an invalidated response ID and log only safe metadata", async () => {
  const { socket, connection, statuses, diagnostics } = await active("failed");
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-steer-log-"));
  try {
    socket.emit({
      type: "response.steer.failed",
      steer: { id: "s1", previous_response_id: "r1", input: "private steering input" },
      error: { code: "successor_creation_failed", message: "private error message" },
    });
    const next = {
      ...body(),
      previous_response_id: "r1",
      input: [{ role: "user", content: "change" }],
    };
    assert.deepEqual(await connection.prepare(next, next, undefined, 1000), {
      kind: "reconnect",
    });
    assert.deepEqual(
      next.input,
      [{ role: "user", content: "change" }],
      "Pi still owns the queued input",
    );
    connection.close();
    assert.deepEqual(statuses, ["sent", "accepted", "fallback"]);
    const failure = diagnostics.find(
      (event) => event.type === "native-steering" && event.phase === "failed",
    );
    assert.ok(failure?.type === "native-steering");
    assert.equal(failure.failure?.code, "successor_creation_failed");
    const log = await createCodexDiagnosticsLog({
      sessionId: "fixture",
      cwd: directory,
      agentDir: directory,
      onError(error) {
        const thrown: unknown = error;
        throw thrown;
      },
    });
    try {
      log.record(failure);
    } finally {
      await log.close();
    }
    const output = await readFile(log.path, "utf8");
    assert.match(output, /phase="failed".*code="successor_creation_failed"/);
    assert.equal(output.includes("private"), false);
  } finally {
    connection.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("abort invalidates native steering synchronously and never affects another owner", async () => {
  const a = await active("abort-a");
  const b = await active("abort-b");
  try {
    a.controller.abort();
    assert.equal(steerNativeResponse("abort-a", "late"), false);
    assert.equal(b.connection.hasPending, true);
    await assert.rejects(a.connection.prepare(body(), body(), a.controller.signal, 1000), {
      name: "AbortError",
    });
    closeNativeSteering("abort-a");
    assert.equal(b.connection.hasPending, true);
  } finally {
    a.connection.close();
    b.connection.close();
  }
});

test("input before response.created stays on Pi's ordinary queue", () => {
  const socket = new Socket();
  const connection = openNativeSteering(socket, "early");
  try {
    connection.begin(body());
    assert.equal(steerNativeResponse("early", "change"), false);
    assert.deepEqual(socket.sent, []);
  } finally {
    connection.close();
  }
});

test("a received terminal frame is drained before a following socket close", async () => {
  const socket = new Socket();
  const connection = openNativeSteering(socket, "closing");
  connection.begin(body());
  socket.emit({ type: "response.created", response: { id: "r1" } });
  socket.emit({ type: "response.completed", response: { id: "r1", status: "completed" } });
  socket.close();
  const events: CodexStreamEvent[] = [];
  for await (const event of connection.responseEvents(undefined, 1000)) events.push(event);
  assert.equal(events.at(-1)?.type, "response.completed");
  connection.close();
});

test("zero idle timeout waits for delayed frames instead of closing immediately", async () => {
  const socket = new Socket();
  const connection = openNativeSteering(socket, "zero-idle");
  const signal = AbortSignal.timeout(2000);
  connection.begin(body(), signal);
  const timer = setTimeout(() => {
    socket.emit({ type: "response.completed", response: { id: "r1", status: "completed" } });
  }, 30);
  try {
    const events: CodexStreamEvent[] = [];
    for await (const event of connection.responseEvents(signal, 0)) events.push(event);
    assert.equal(events.at(-1)?.type, "response.completed");
  } finally {
    clearTimeout(timer);
    connection.close();
  }
});

test("zero continuation timeout waits for accepted steering's successor", async () => {
  const { socket, connection } = await active("zero-prepare");
  const timer = setTimeout(() => {
    socket.emit({ type: "response.created", response: { id: "r2" } });
  }, 30);
  try {
    const next = {
      ...body(),
      previous_response_id: "r1",
      input: [{ role: "user", content: "change" }],
    };
    assert.deepEqual(await connection.prepare(next, next, AbortSignal.timeout(2000), 0), {
      kind: "automatic",
    });
  } finally {
    clearTimeout(timer);
    connection.close();
  }
});

for (const errorFirst of [false, true]) {
  test(`close code 1009 retains immediate SSE fallback classification (error first: ${errorFirst})`, async () => {
    const socket = new Socket();
    const connection = openNativeSteering(socket, `close-1009-${errorFirst}`);
    connection.begin(body());
    if (errorFirst) socket.error();
    socket.close(1009, "message too big");
    try {
      await assert.rejects(
        async () => {
          for await (const _event of connection.responseEvents(undefined, 1000)) {
          }
        },
        (error: Error) => isWebSocketMessageTooBigError(error),
      );
    } finally {
      connection.close();
    }
  });
}

test("oversized close between turns marks the owner for SSE without an active reader", async () => {
  const owner = "parked-1009";
  const socket = new Socket();
  const connection = openNativeSteering(socket, owner, undefined, () => {
    recordWebSocketSseFallback(owner);
  });
  connection.begin(body());
  const events = connection.responseEvents(undefined, 1000)[Symbol.asyncIterator]();
  socket.emit({ type: "response.created", response: { id: "r1" } });
  await events.next();
  assert.equal(connection.steer("change"), true);
  socket.emit({ type: "response.completed", response: { id: "r1", status: "completed" } });
  while (!(await events.next()).done) {}
  connection.finish();
  try {
    socket.close(1009, "message too big");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isWebSocketSseFallbackActive(owner), true);
  } finally {
    connection.close();
    closeOpenAICodexWebSocketSessions(owner);
  }
});

function sentMessageType(raw: string): BoundaryValue {
  const parsed: unknown = JSON.parse(raw);
  return isJsonObject(parsed) ? parsed.type : undefined;
}
