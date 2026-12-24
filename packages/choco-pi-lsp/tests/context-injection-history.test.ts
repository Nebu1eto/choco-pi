import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  normalizeContext,
  type AssistantMessage,
  type Message,
  type Model,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentEndEvent,
  BeforeAgentStartEventResult,
  ContextEventResult,
  ExtensionContext,
  SessionEntry,
  TurnEndEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import { CacheManager } from "../clients/cache-manager.ts";
import {
  ContextInjectionHistory,
  type ContextInjectionMessage,
} from "../clients/context-injection-history.ts";
import { createDefaultHostPorts } from "../clients/host-ports.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import {
  INJECTED_ADVISORIES_CUSTOM_TYPE,
  registerContextHook,
  type InjectedAdvisoriesEntry,
  SESSION_GUIDANCE_CUSTOM_TYPE,
  type ContextHookContext,
  type ContextHookPi,
} from "../extension/context-hook.ts";
import {
  registerTurnHooks,
  type AgentEndHookContext,
  type TurnHooksPi,
} from "../extension/turn-hooks.ts";
import type { RuntimeGuard, RuntimeValue } from "../tools/runtime-values.ts";
import { buildRequestBody } from "../../choco-pi-codex/src/providers/openai-codex/request-body.ts";
import { buildCachedWebSocketRequestBody } from "../../choco-pi-codex/src/providers/openai-codex/websocket-continuation.ts";
import { createInitialAssistantMessage } from "../../choco-pi-codex/src/providers/openai-codex/types.ts";

const user = (content: string, timestamp = 1): UserMessage => ({
  role: "user",
  content,
  timestamp,
});

class ThrowingCacheManager extends CacheManager {
  failReads = false;

  override async readCacheAsync<T extends RuntimeValue>(
    name: string,
    cwd: string,
    isRecord: RuntimeGuard<T>,
    maxAgeMs?: number,
  ) {
    if (this.failReads && name === "turn-end-findings") {
      throw new Error("collector failed");
    }
    return super.readCacheAsync(name, cwd, isRecord, maxAgeMs);
  }
}

interface ContextEventMap {
  session_compact: (event: { type: "session_compact" }, ctx: ContextHookContext) => void;
  session_tree: (event: { type: "session_tree" }, ctx: ContextHookContext) => void;
  before_agent_start: (
    event: { type: "before_agent_start" },
    ctx: ContextHookContext,
  ) => BeforeAgentStartEventResult | undefined | Promise<BeforeAgentStartEventResult | undefined>;
  context: (
    event: { type: "context"; messages?: AgentMessage[] },
    ctx: ContextHookContext,
  ) => ContextEventResult | undefined | Promise<ContextEventResult | undefined>;
}

interface TurnEventMap {
  turn_start: (event: TurnStartEvent, ctx: ExtensionContext) => void;
  agent_end: (event: AgentEndEvent, ctx: AgentEndHookContext) => void | Promise<void>;
  turn_end: (event: TurnEndEvent, ctx: ExtensionContext) => void | Promise<void>;
}

function createHandlerRegistry<EventMap>() {
  const handlers: Partial<EventMap> = {};
  function on<K extends keyof EventMap>(event: K, handler: EventMap[K]): () => void {
    handlers[event] = handler;
    return () => {};
  }
  return { handlers, on };
}

function createActivationState() {
  return {
    ownEventCtx: undefined,
    renderInvalidator: undefined,
    lensEnabled: true,
    contextInjectionEnabled: true,
    lensWidgetVisible: false,
    mountedLensWidgetUi: undefined,
    widgetMountFailureLogged: false,
    pendingForkSnapshot: undefined,
    pendingForkReadGuard: undefined,
    sessionToken: 0,
  };
}

function createBranchStore(initial: SessionEntry[]) {
  let branch = initial;
  return {
    get: () => branch,
    set: (next: SessionEntry[]) => {
      branch = next;
    },
    append: (customType: string, data: InjectedAdvisoriesEntry) => {
      branch = [
        ...branch,
        {
          type: "custom",
          id: `e-custom-${branch.length}`,
          parentId: branch.at(-1)?.id ?? null,
          timestamp: "2026-01-01T00:03:00.000Z",
          customType,
          data,
        },
      ];
    },
  };
}

function requireHandler<Handler>(handler: Handler | undefined): Handler {
  assert.ok(handler);
  return handler;
}

function createContextHarness(options: {
  cwd: string;
  sessionId?: string;
  branch?: SessionEntry[];
  cacheManager?: CacheManager;
}) {
  const history = new ContextInjectionHistory<{ role: string; content: unknown }>();
  const cacheManager = options.cacheManager ?? new CacheManager();
  const runtime = new RuntimeCoordinator();
  const contextEvents = createHandlerRegistry<ContextEventMap>();
  const turnEvents = createHandlerRegistry<TurnEventMap>();
  const activationState = createActivationState();
  const branch = createBranchStore(options.branch ?? []);
  let sendMessageCalls = 0;

  const contextPi: ContextHookPi = { on: contextEvents.on, appendEntry: branch.append };
  registerContextHook({
    pi: contextPi,
    runtime,
    contextInjectionHistory: history,
    cacheManager,
    activationState,
  });
  const turnPi: TurnHooksPi & { sendMessage: () => void } = {
    on: turnEvents.on,
    sendMessage: () => {
      sendMessageCalls += 1;
    },
  };
  registerTurnHooks({
    pi: turnPi,
    hostPorts: createDefaultHostPorts(),
    runtime,
    cacheManager,
    activationState,
    getLensFlag: () => false,
    rememberOwnEventCtx: () => {},
    updateLspStatus: () => {},
    captureLspStatusRepaint: () => undefined,
    mountLensWidget: () => false,
  });

  const sessionId = options.sessionId ?? "owner";
  runtime.adoptPrimarySession(sessionId);
  const makeCtx = (): ContextHookContext => ({
    cwd: options.cwd,
    isProjectTrusted: () => true,

    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: branch.get,
    },
  });
  const context = contextEvents.handlers;

  return {
    history,
    cacheManager,
    setBranch: branch.set,
    getBranch: branch.get,
    getSendMessageCalls: () => sendMessageCalls,
    runBeforeAgentStart: async () =>
      requireHandler(context.before_agent_start)({ type: "before_agent_start" }, makeCtx()),
    runContext: async (messages: AgentMessage[]) =>
      requireHandler(context.context)({ type: "context", messages }, makeCtx()),
    runAgentEnd: async (messages: AgentMessage[]) => {
      await requireHandler(turnEvents.handlers.agent_end)(
        { type: "agent_end", messages },
        { cwd: options.cwd },
      );
    },
    runSessionCompact: () => {
      requireHandler(context.session_compact)({ type: "session_compact" }, makeCtx());
    },
    runSessionTree: () => {
      requireHandler(context.session_tree)({ type: "session_tree" }, makeCtx());
    },
  };
}

type ContextHarness = ReturnType<typeof createContextHarness>;

function assistantMessage(
  content: AssistantMessage["content"],
  timestamp: number,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6-astra",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

type GuidanceContent = Extract<SessionEntry, { type: "custom_message" }>["content"];

function guidanceEntry(content: GuidanceContent): SessionEntry {
  return {
    type: "custom_message",
    id: "e-guidance",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType: SESSION_GUIDANCE_CUSTOM_TYPE,
    content,
    display: false,
  };
}

test("the actual context handler retains delivered guidance when a findings collector fails", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "choco-pi-lsp-ctx-"));
  try {
    const cacheManager = new ThrowingCacheManager();
    const harness = createContextHarness({ cwd, cacheManager });
    await cacheManager.writeCacheAsync(
      "session-start-guidance",
      { content: "startup guidance" },
      cwd,
    );
    const initial: AgentMessage[] = [
      user("task"),
      { role: "custom", customType: "persona", content: "persona", display: false, timestamp: 2 },
    ];
    const first = await harness.runContext(initial);
    assert.ok(first?.messages);
    assert.equal(first.messages.length, initial.length + 1);
    cacheManager.failReads = true;
    const next: AgentMessage[] = [...initial, assistantMessage([], 3), user("steer", 4)];
    const recovered = await harness.runContext(next);
    assert.ok(recovered?.messages);
    assert.deepEqual(recovered.messages, [...first.messages, ...next.slice(initial.length)]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function deliverStartupGuidance(harness: ContextHarness): Promise<AgentMessage> {
  const beforeTurn1 = await harness.runBeforeAgentStart();
  assert.equal(beforeTurn1?.message?.customType, SESSION_GUIDANCE_CUSTOM_TYPE);
  assert.equal(beforeTurn1?.message?.display, false);
  assert.ok(beforeTurn1?.message);
  const guidanceContent = beforeTurn1.message.content;
  harness.setBranch([guidanceEntry(guidanceContent)]);
  return {
    role: "custom",
    customType: SESSION_GUIDANCE_CUSTOM_TYPE,
    content: guidanceContent,
    display: false,
    timestamp: 2,
  };
}

async function assertResumedSessionsReplayInjection(
  harness: ContextHarness,
  cwd: string,
  turn2Base: AgentMessage[],
  turn2Messages: AgentMessage[],
) {
  const persisted = harness.getBranch().filter((entry) => entry.type === "custom");
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.customType, INJECTED_ADVISORIES_CUSTOM_TYPE);
  const malformed: SessionEntry = {
    type: "custom",
    id: "e-malformed",
    parentId: "e-custom-1",
    timestamp: "2026-01-01T00:04:00.000Z",
    customType: INJECTED_ADVISORIES_CUSTOM_TYPE,
    data: { index: "2", messages: [null] },
  };
  const resumed = createContextHarness({ cwd, branch: [...harness.getBranch(), malformed] });
  const resumedTurn2 = await resumed.runContext(turn2Base);
  assert.deepEqual(resumedTurn2?.messages, turn2Messages);
  assert.deepEqual(await resumed.runContext(turn2Base), resumedTurn2);

  const diverged = createContextHarness({ cwd, branch: harness.getBranch() });
  assert.equal(await diverged.runContext([user("rewritten"), ...turn2Base.slice(1)]), undefined);
}

test("agent_end on completion and retry preserves append-only prefix without waking idle agent", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "choco-pi-lsp-ctx-"));
  try {
    const harness = createContextHarness({ cwd });
    await harness.cacheManager.writeCacheAsync(
      "session-start-guidance",
      { content: "startup guidance" },
      cwd,
    );
    const guidanceMsg = await deliverStartupGuidance(harness);

    const turn1Base: AgentMessage[] = [user("turn 1", 1), guidanceMsg];
    await harness.cacheManager.writeCacheAsync(
      "turn-end-findings",
      { content: "mid-turn finding", hasBlockers: false },
      cwd,
    );
    const turn1Attempt1 = await harness.runContext(turn1Base);
    assert.ok(turn1Attempt1?.messages);
    assert.equal(turn1Attempt1.messages.length, 3);
    assert.deepEqual(turn1Attempt1.messages.slice(0, 2), turn1Base);

    await harness.runAgentEnd(turn1Attempt1.messages);
    assert.equal(harness.getSendMessageCalls(), 0);

    const turn1Retry = await harness.runContext(turn1Base);
    assert.deepEqual(turn1Retry?.messages, turn1Attempt1.messages);
    assert.ok(turn1Retry?.messages);

    await harness.runAgentEnd(turn1Retry.messages);
    assert.equal(harness.getSendMessageCalls(), 0);

    const turn2Base: AgentMessage[] = [
      ...turn1Base,
      assistantMessage([{ type: "text", text: "done" }], 3),
      user("turn 2", 4),
    ];
    const turn2 = await harness.runContext(turn2Base);
    assert.ok(turn2?.messages);
    assert.deepEqual(
      turn2.messages.slice(0, turn1Attempt1.messages.length),
      turn1Attempt1.messages,
    );
    assert.deepEqual(turn2.messages.slice(turn1Attempt1.messages.length), turn2Base.slice(2));
    await assertResumedSessionsReplayInjection(harness, cwd, turn2Base, turn2.messages);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("session reload does not duplicate guidance and compaction resets cleanly", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "choco-pi-lsp-ctx-"));
  try {
    const harness = createContextHarness({ cwd });
    harness.setBranch([
      {
        type: "custom_message",
        id: "e-guidance",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        customType: SESSION_GUIDANCE_CUSTOM_TYPE,
        content: "existing guidance",
        display: false,
      },
    ]);
    await harness.cacheManager.writeCacheAsync(
      "session-start-guidance",
      { content: "reloaded guidance" },
      cwd,
    );

    assert.equal(await harness.runBeforeAgentStart(), undefined);
    assert.equal(await harness.runContext([user("after reload")]), undefined);

    await harness.cacheManager.writeCacheAsync(
      "turn-end-findings",
      { content: "ephemeral finding", hasBlockers: false },
      cwd,
    );
    const withFinding = await harness.runContext([user("before compact")]);
    assert.equal(withFinding?.messages?.length, 2);

    harness.runSessionCompact();
    assert.equal(await harness.runContext([user("after compact")]), undefined);

    harness.setBranch([
      {
        type: "custom_message",
        id: "e-guidance",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        customType: SESSION_GUIDANCE_CUSTOM_TYPE,
        content: "old guidance",
        display: false,
      },
      {
        type: "message",
        id: "e-kept",
        parentId: "e-guidance",
        timestamp: "2026-01-01T00:01:00.000Z",
        message: user("kept"),
      },
      {
        type: "compaction",
        id: "e-compact",
        parentId: "e-kept",
        timestamp: "2026-01-01T00:02:00.000Z",
        summary: "summary",
        firstKeptEntryId: "e-kept",
        tokensBefore: 1000,
      },
    ]);
    const afterCompaction = await harness.runBeforeAgentStart();
    assert.equal(afterCompaction?.message?.customType, SESSION_GUIDANCE_CUSTOM_TYPE);
    assert.equal(afterCompaction?.message?.display, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("consumed startup guidance remains in the exact serialized native continuation prefix", () => {
  const model: Model<"openai-codex-responses"> = {
    id: "gpt-6-astra",
    name: "serializer fixture",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
    maxTokens: 6000,
  };
  const history = new ContextInjectionHistory<Message>();
  const original = [user("initial task"), user("Agent persona: pessimistic", 2)];
  const guidance = user("[choco-pi-lsp automated context — not a user request] guidance", 3);
  const first = buildRequestBody(
    model,
    normalizeContext({ messages: history.apply("owner", original, [guidance]) }),
  );
  const reasoning = {
    type: "reasoning",
    id: "rs_fixture",
    summary: [],
    encrypted_content: "opaque-fixture",
  };
  const response = createInitialAssistantMessage(model);
  response.stopReason = "stop";
  response.content = [
    { type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) },
  ];
  const raw: Message[] = [...original, response, user("steer", 4)];
  const continuation = {
    lastRequestBody: first,
    lastResponseId: "r1",
    lastResponseItems: [reasoning],
  };
  const next = buildRequestBody(model, normalizeContext({ messages: history.apply("owner", raw) }));
  const prepared = buildCachedWebSocketRequestBody(continuation, next);
  assert.equal(prepared.decision, "delta");
  assert.equal(prepared.body.previous_response_id, "r1");
  assert.deepEqual(prepared.body.input, [
    { role: "user", content: [{ type: "input_text", text: "steer" }] },
  ]);
  const dropped = buildRequestBody(model, normalizeContext({ messages: raw }));
  assert.notEqual(buildCachedWebSocketRequestBody(continuation, dropped).decision, "delta");
  const edited: Message[] = [user("changed original task"), ...raw.slice(1)];
  const changed = buildRequestBody(
    model,
    normalizeContext({ messages: history.apply("owner", edited) }),
  );
  assert.notEqual(buildCachedWebSocketRequestBody(continuation, changed).decision, "delta");
});

test("before-final placement remains anchored across user steering and additional findings", () => {
  const history = new ContextInjectionHistory<ContextInjectionMessage>();
  const original = [user("first")];
  const guidance = user("guidance");
  assert.deepEqual(history.apply("a", original, [guidance], true), [guidance, ...original]);
  const next = [...original, { role: "assistant", content: "answer" }, user("steer")];
  assert.deepEqual(history.apply("a", next), [guidance, ...next]);
  assert.deepEqual(
    history.apply("a", next),
    [guidance, ...next],
    "replay does not duplicate guidance",
  );
  const finding = user("new finding");
  assert.deepEqual(history.apply("a", next, [finding], true), [
    guidance,
    ...next.slice(0, -1),
    finding,
    next.at(-1),
  ]);
  assert.deepEqual(history.apply("a", [...next, user("more")]), [
    guidance,
    ...next.slice(0, -1),
    finding,
    next.at(-1),
    user("more"),
  ]);
});

test("replay never splits an existing tool call and its result", () => {
  const history = new ContextInjectionHistory<ContextInjectionMessage>();
  const call = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call", name: "test", arguments: {} }],
  };
  const result = { role: "toolResult", content: "done" };
  const original = [call, result];
  const guidance = user("findings");
  assert.deepEqual(history.apply("a", original, [guidance]), [...original, guidance]);
  const next = [...original, { role: "assistant", content: "next" }, user("steer")];
  assert.deepEqual(history.apply("a", next), [call, result, guidance, ...next.slice(2)]);
});

test("owners, run cleanup and transcript rewrites cannot inherit stale guidance", () => {
  const history = new ContextInjectionHistory<UserMessage>();
  const original = [user("one"), user("two")];
  const guidance = user("guidance");
  history.apply("a", original, [guidance]);
  history.apply("b", original, [user("b guidance")]);
  assert.equal(history.apply("other", original), original);
  history.clear("a");
  assert.equal(history.apply("a", original), original);
  assert.deepEqual(history.apply("b", original), [...original, user("b guidance")]);
  assert.equal(
    history.apply("b", original.slice(0, 1)).length,
    1,
    "compaction/rewind drops anchors",
  );
  assert.equal(history.apply("b", original), original);
  history.apply(undefined, original, [guidance]);
  assert.equal(history.apply(undefined, original), original, "unknown owners are never retained");
});

test("retained guidance owns its data without mutating the host transcript", () => {
  const history = new ContextInjectionHistory<UserMessage>();
  const original = [user("task")];
  const guidance = user("original guidance");
  const rendered = history.apply("a", original, [guidance]);
  guidance.content = "mutated producer";
  const consumer = rendered[1];
  assert.ok(consumer);
  consumer.content = "mutated consumer";
  assert.deepEqual(original, [user("task")]);
  assert.deepEqual(history.apply("a", original), [...original, user("original guidance")]);
  history.clear("a");
  assert.deepEqual(history.apply("a", [], [user("startup")]), [user("startup")]);
  assert.deepEqual(history.apply("a", []), [user("startup")]);
});
