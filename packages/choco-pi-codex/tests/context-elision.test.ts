import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { arr, compile, num, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { COMPACTION_TRUNCATED_TOOL_OUTPUT_MESSAGE } from "../src/adapter/compaction/request-shrink.ts";
import {
  isAdapterRuntime,
  resolveCodexRuntimePlan,
} from "../src/adapter/activation/runtime-plan.ts";
import {
  assignTurnOrdinals,
  computeCut,
  eligibleToolResultChars,
  elideToolResults,
  ELISION_STEP_CHARS,
} from "../src/extension/context-elision.ts";
import { rewriteCodexProviderRequest } from "../src/adapter/provider-request.ts";
import { registerCodexEvents } from "../src/extension/events.ts";
import {
  createCodexExtensionRuntime,
  type CodexExtensionRuntime,
} from "../src/extension/runtime.ts";
import {
  loadFixtureExtension,
  makeExtensionContext,
} from "../../../tests/helpers/host-fixtures.ts";
import {
  defaultCodexEventDependencies,
  makeCodexModel,
  textMessages,
} from "./codex-host-fixtures.ts";
import {
  closeNativeSteering,
  openNativeSteering,
  steerNativeResponse,
} from "../src/providers/openai-codex/native-steering.ts";
import type {
  CodexStreamEvent,
  ResponsesBody,
  WebSocketEvent,
  WebSocketLike,
} from "../src/providers/openai-codex/types.ts";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const result = (text: string, overrides: Partial<ToolResultMessage> = {}): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "exec_command",
  isError: false,
  timestamp: 2,
  content: [{ type: "text", text }],
  ...overrides,
});
const history = (text = "x".repeat(ELISION_STEP_CHARS)): Message[] => [
  user("first"),
  result(text),
  user("second"),
  result(text),
  user("current"),
  result(text),
];
const cutFor = (messages: AgentMessage[], priorCut = 0) =>
  computeCut({
    ordinal: assignTurnOrdinals(messages),
    priorCut,
    eligibleChars: messages.map(eligibleToolResultChars),
  });

test("cut advances at the exact character step, stays monotonic and deterministic", () => {
  assert.equal(cutFor(history("x".repeat(ELISION_STEP_CHARS - 1))), 0);
  const messages = history();
  assert.deepEqual(assignTurnOrdinals(messages), [1, 1, 2, 2, 3, 3]);
  assert.equal(cutFor(messages), 2);
  assert.equal(cutFor(messages), cutFor(messages));
  assert.equal(cutFor(messages, 2), 2);
  assert.equal(cutFor([], 2), 2);
  const next = [...messages, user("next"), result("x".repeat(ELISION_STEP_CHARS - 1))];
  assert.equal(cutFor(next, 2), 4);
  assert.equal(cutFor(next, 4), 4);
  assert.equal(
    computeCut({
      ordinal: [1, 1, 1, 2, 3],
      priorCut: 0,
      eligibleChars: [0, 49, 50, 0, 0],
      stepChars: 100,
    }),
    0,
  );
  assert.equal(
    computeCut({
      ordinal: [1, 1, 1, 2, 3],
      priorCut: 0,
      eligibleChars: [0, 49, 51, 0, 0],
      stepChars: 100,
    }),
    3,
  );
  assert.equal(
    computeCut({
      ordinal: [1, 1, 1, 2, 3],
      priorCut: 2,
      eligibleChars: [0, 100, 99, 0, 0],
      stepChars: 100,
    }),
    2,
  );
});

test("request copies preserve pairing, non-text blocks, last two turns and input", () => {
  const text = [
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "é".repeat(ELISION_STEP_CHARS),
    "tail-1",
    "tail-2",
    "tail-3",
    "tail-4",
    "tail-5",
  ].join("\n");
  const details = { exitCode: 0, nested: { retained: true } };
  const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
  const messages = history(text);
  messages[1] = result(text, { details, content: [{ type: "text", text }, image] });
  const original = structuredClone(messages);
  for (const message of messages) Object.freeze(message);
  Object.freeze(messages);
  const rewritten = elideToolResults(messages, cutFor(messages));
  assert.deepEqual(messages, original);
  rewritten.forEach((message, index) => {
    assert.notEqual(message, messages[index]);
  });
  assert.deepEqual(rewritten.slice(2), messages.slice(2));
  const old = rewritten[1];
  assert.ok(old?.role === "toolResult");
  assert.equal(old.toolCallId, "call-1");
  assert.equal(old.toolName, "exec_command");
  assert.equal(old.isError, false);
  assert.equal(old.details, details);
  assert.equal(old.content[1], image);
  const content = old.content[0];
  assert.ok(content?.type === "text");
  assert.ok(content.text.includes(COMPACTION_TRUNCATED_TOOL_OUTPUT_MESSAGE));
  assert.ok(content.text.startsWith(`[exec_command: ${Buffer.byteLength(text)} bytes]`));
  assert.ok(content.text.includes("first\nsecond\nthird\nfourth\nfifth"));
  assert.ok(content.text.endsWith("tail-1\ntail-2\ntail-3\ntail-4\ntail-5"));
  assert.ok(content.text.length < 6_000);
  assert.deepEqual(elideToolResults(messages, 0), messages);
  assert.equal(cutFor([user("only"), result(text)]), 0);
});

test("an unchanged cut keeps earlier request messages identical as turns append", () => {
  const messages = history();
  const before = elideToolResults(messages, 4);
  const after = elideToolResults([...messages, user("next")], 4);
  assert.deepEqual(after.slice(0, messages.length), before);
  assert.notDeepEqual(before[3], messages[3]);
});

test("giant single lines retain their beginning and ending without defeating elision", () => {
  const messages = history(`BEGIN${"x".repeat(ELISION_STEP_CHARS)}END`);
  const output = elideToolResults(messages, 2)[1];
  assert.ok(output?.role === "toolResult" && output.content[0]?.type === "text");
  assert.ok(output.content[0].text.includes("BEGIN"));
  assert.ok(output.content[0].text.endsWith("END"));
  assert.ok(output.content[0].text.length < 2_000);
});

test("errors, encrypted web outputs and small results neither count nor change", () => {
  for (const message of [
    result("x".repeat(ELISION_STEP_CHARS), { isError: true }),
    result("x".repeat(ELISION_STEP_CHARS), { details: { webRun: { encrypted_output: "opaque" } } }),
    result("short"),
  ]) {
    const messages = [user("old"), message, user("recent"), user("current")];
    assert.equal(eligibleToolResultChars(message), 0);
    assert.equal(cutFor(messages), 0);
    assert.deepEqual(elideToolResults(messages, 2), messages);
  }
});

function hostModel(fields: Pick<Model<Api>, "provider" | "api" | "id" | "input">): Model<Api> {
  return makeCodexModel({ ...fields, name: fields.id, baseUrl: "https://example.invalid" });
}

const isUsageLimitEntryData = compile(obj({ observedAt: num() })).check;
const isContextResult = compile(obj({ messages: arr(unknown()) }, { open: true })).check;

function contextMessages(response: RuntimeValue): unknown[] {
  assert.ok(isContextResult(response), "context must return messages");
  return response.messages;
}

async function harness(manager = SessionManager.inMemory()) {
  let runtime: CodexExtensionRuntime | undefined;
  const dependencies = defaultCodexEventDependencies();
  const loaded = await loadFixtureExtension(
    (pi) => {
      const created = createCodexExtensionRuntime(pi);
      created.configureDiagnostics = () => Promise.resolve();
      created.startPrewarm = () => undefined;
      created.execEnv = () => ({});
      runtime = created;
      registerCodexEvents(
        pi,
        created,
        dependencies.tools,
        dependencies.ui,
        dependencies.codeMode,
        dependencies.proxyProvider,
      );
    },
    {
      appendEntry: (customType, data) => {
        manager.appendCustomEntry(customType, data);
      },
      getActiveTools: () => [],
      setActiveTools: () => undefined,
    },
  );
  assert.ok(runtime);
  const codexRuntime = runtime;
  const ctx = makeExtensionContext({
    sessionManager: manager,
    cwd: process.cwd(),
    hasUI: false,
    isProjectTrusted: () => false,
    getSystemPrompt: () => "system",
    model: undefined,
  });
  const invoke = (name: string, event: RuntimeValue = {}) => {
    const registered = loaded.handlers(name);
    assert.ok(registered.length);
    return registered.map((handler) => handler(event, ctx)).at(-1);
  };
  const activate = () => {
    ctx.model = makeCodexModel();
    codexRuntime.state.config.voiceFeaturesOnly = false;
  };
  const context = () => {
    const response: RuntimeValue = invoke("context", {
      messages: manager.buildSessionContext().messages,
    });
    assert.ok(!(response instanceof Promise), "context elision must stay synchronous");
    return contextMessages(response);
  };
  const invokeSync = (name: string, event: RuntimeValue = {}) => {
    const result: unknown = invoke(name, event);
    assert.ok(!(result instanceof Promise), name + " must stay synchronous");
    return result;
  };
  return { manager, runtime: codexRuntime, ctx, invoke, invokeSync, activate, context };
}

async function withIsolatedAgentDir(run: () => Promise<void>): Promise<void> {
  const agentDir = await mkdtemp(join(tmpdir(), "codex-legacy-gate-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  }
}

test("wire hooks persist once, restore maximum epoch cut, and reset after compaction", async () => {
  await withIsolatedAgentDir(async () => {
    const first = await harness();
    for (const message of history()) first.manager.appendMessage(message);
    await first.invoke("session_start", { reason: "resume" });
    first.activate();
    const originals = first.manager.buildSessionContext().messages;
    assert.equal(first.invoke("turn_start"), undefined);
    const persisted = first.manager.getLeafEntry();
    assert.ok(persisted?.type === "custom");
    assert.equal(persisted.customType, "codex-context-elision");
    assert.deepEqual(persisted.data, { epoch: "", cut: 2 });
    const rewritten = first.context();
    assert.notDeepEqual(rewritten[1], originals[1]);
    await first.invoke("turn_start");
    assert.equal(first.manager.getLeafEntry(), persisted);
    assert.deepEqual(first.manager.buildSessionContext().messages, originals);
    first.manager.appendCustomEntry("codex-context-elision", { epoch: "", cut: 0 });
    first.manager.appendCustomEntry("codex-context-elision", { epoch: "unrelated", cut: 999 });
    const resumed = await harness(first.manager);
    await resumed.invoke("session_start", { reason: "resume" });
    resumed.activate();
    assert.deepEqual(resumed.context(), rewritten);
    const kept = first.manager.getBranch().find((entry) => entry.type === "message");
    assert.ok(kept);
    const compactionId = first.manager.appendCompaction("summary", kept.id, 100);
    await resumed.invoke("session_compact", {
      compactionEntry: first.manager.getEntry(compactionId),
      fromExtension: false,
    });
    assert.deepEqual(resumed.context(), first.manager.buildSessionContext().messages);
    await resumed.invoke("turn_start");
    const next = first.manager.getLeafEntry();
    assert.ok(next?.type === "custom");
    assert.deepEqual(next.data, { epoch: compactionId, cut: 3 });
    const afterCompaction = await harness(first.manager);
    await afterCompaction.invoke("session_start", { reason: "resume" });
    afterCompaction.activate();
    assert.deepEqual(afterCompaction.context(), resumed.context());
  });
});

test("branch navigation cannot carry a cut from a different branch", async () => {
  await withIsolatedAgentDir(async () => {
    const host = await harness();
    for (const message of history()) host.manager.appendMessage(message);
    const branchPoint = host.manager.getLeafId();
    assert.ok(branchPoint);
    host.activate();
    await host.invoke("turn_start");
    const elidedLeaf = host.manager.getLeafId();
    assert.ok(elidedLeaf);
    const rewritten = host.context();
    host.manager.branch(branchPoint);
    await host.invoke("session_tree");
    assert.deepEqual(host.context(), host.manager.buildSessionContext().messages);
    host.manager.branch(elidedLeaf);
    await host.invoke("session_tree");
    assert.deepEqual(host.context(), rewritten);
  });
});

class Socket implements WebSocketLike {
  private readonly listeners = new Map<string, Set<(event: WebSocketEvent) => void>>();
  send(): void {}
  close(): void {}
  addEventListener(type: string, listener: (event: WebSocketEvent) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: (event: WebSocketEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(event: CodexStreamEvent): void {
    for (const listener of this.listeners.get("message") ?? [])
      listener({ data: JSON.stringify(event) });
  }
}

test("pending native steering preserves frozen elision and blocks cut advancement", async () => {
  const host = await harness();
  for (const message of history()) host.manager.appendMessage(message);
  host.activate();
  await host.invoke("turn_start");
  const rewritten = host.context();
  const owner = host.manager.getSessionId();
  const socket = new Socket();
  const connection = openNativeSteering(socket, owner);
  const body: ResponsesBody = {
    model: "gpt-6-astra",
    store: false,
    stream: true,
    input: [],
    text: { verbosity: "low" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
  };
  let pending: unknown[] | undefined;
  try {
    connection.begin(body);
    const events = connection.responseEvents(undefined, 1000)[Symbol.asyncIterator]();
    socket.emit({ type: "response.created", response: { id: "response-1" } });
    await events.next();
    assert.equal(steerNativeResponse(owner, "follow up"), true);
    pending = host.context();
    assert.deepEqual(pending, rewritten);
    host.manager.appendMessage(user("next"));
    const leaf = host.manager.getLeafEntry();
    await host.invoke("turn_start");
    assert.equal(host.manager.getLeafEntry(), leaf);
  } finally {
    closeNativeSteering(owner);
  }
  const cleared = host.context().slice(0, rewritten.length);
  assert.deepEqual(cleared, rewritten);
  assert.ok(pending);
  const sequenceEligibleChars = [rewritten, pending, cleared].map((messages) =>
    textMessages(messages).reduce((total, message) => total + eligibleToolResultChars(message), 0),
  );
  assert.deepEqual(
    sequenceEligibleChars,
    [...sequenceEligibleChars].sort((a, b) => b - a),
  );
});
test("inactive runtimes bypass context elision and cut advancement", async () => {
  const host = await harness();
  for (const message of history()) host.manager.appendMessage(message);
  host.activate();
  host.invokeSync("turn_start");
  host.ctx.model = hostModel({
    provider: "anthropic",
    api: "anthropic-messages",
    id: "claude-sonnet-4-5",
    input: ["text"],
  });
  host.runtime.state.config.scope.allProviders = "off";
  assert.deepEqual(host.context(), host.manager.buildSessionContext().messages);
  const leaf = host.manager.getLeafEntry();
  host.invokeSync("turn_start");
  assert.equal(host.manager.getLeafEntry(), leaf);
});

test("non-Codex prompt-cached adapter providers never elide or advance the cut", async () => {
  for (const model of [
    { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5" },
    { provider: "google", api: "google-generative-ai", id: "gemini-2.5-pro" },
    { provider: "xai", api: "openai-responses", id: "grok-4" },
  ]) {
    const host = await harness();
    for (const message of history()) host.manager.appendMessage(message);
    host.activate();
    host.invokeSync("turn_start");
    host.ctx.model = hostModel({ ...model, input: ["text"] });
    assert.ok(isAdapterRuntime(resolveCodexRuntimePlan(host.ctx, host.runtime.state.config)));
    assert.deepEqual(host.context(), host.manager.buildSessionContext().messages);
    host.manager.appendMessage(user("next"));
    const leaf = host.manager.getLeafEntry();
    host.invokeSync("turn_start");
    assert.equal(host.manager.getLeafEntry(), leaf);
  }
});

test("message_end persists an observedAt-only usage-limit entry for openai sign-in", async () => {
  const host = await harness();
  const before = Date.now();
  host.invokeSync("message_end", {
    message: {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.5",
      stopReason: "error",
      errorMessage: "Error Code subscription_sharing_usage_limit_exceeded: limit reached",
      timestamp: 1,
    },
  });
  const entry = host.manager.getLeafEntry();
  assert.ok(entry?.type === "custom");
  assert.equal(entry.customType, "choco-pi-codex-usage-limit");
  const data = entry.data;
  assert.ok(isUsageLimitEntryData(data));
  assert.ok(data.observedAt >= before && data.observedAt <= Date.now());
  host.invokeSync("message_end", {
    message: {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.5",
      stopReason: "error",
      errorMessage: "OpenAI API error (500): boom",
      timestamp: 2,
    },
  });
  assert.equal(host.manager.getLeafEntry(), entry);
});

test("a cancelled session switch keeps the legacy request rewrite while background compaction is off", async () => {
  await withIsolatedAgentDir(async () => {
    const host = await harness();
    host.manager.appendMessage(user("hello"));
    await host.invoke("session_start", { reason: "resume" });
    host.activate();
    const payload = () => ({
      model: "gpt-6-astra",
      instructions: "system",
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      stream: true,
      store: false,
    });
    const expected = await rewriteCodexProviderRequest(payload(), host.ctx, host.runtime.state);
    assert.notEqual(expected, undefined);
    await host.invoke("session_before_switch", { reason: "new" });
    const actual = await host.invoke("before_provider_request", { payload: payload() });
    assert.deepEqual(actual, expected);
  });
});
