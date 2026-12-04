import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  DefaultResourceLoader,
  type EventBus,
  type Extension,
  type ExtensionAPI,
  type ExtensionRuntime,
} from "@earendil-works/pi-coding-agent";
import { bool, compile, nullable, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { finiteNum } from "@choco-pi/shared/value-guards";
import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  registerBackgroundWorkParticipant,
  type BackgroundWorkItem,
} from "@choco-pi/shared/background-work";

import { registerGoalRuntimeController } from "../src/goal-runtime-controller.ts";
import { extensionQueuedGoalWorkMessageId } from "../src/queued-goal-work.ts";
import { CUSTOM_ENTRY_TYPE } from "../src/types.ts";
import { createHostFixtures } from "./helpers/host-fixtures.ts";

const ROOT = "goal-gate-root";
const MINUTE = 60_000;

const SentDetailsSchema = nullable(obj({ kind: opt(str()), goalId: opt(str()) }, { open: true }));
const SentOptionsSchema = nullable(
  obj({ triggerTurn: opt(bool()), deliverAs: opt(str()) }, { open: true }),
);
const isSentDetails = compile(SentDetailsSchema).check;
const isSentOptions = compile(SentOptionsSchema).check;

interface Sent {
  content: string;
  details: Static<typeof SentDetailsSchema>;
  options: Static<typeof SentOptionsSchema>;
}

interface LifecycleMessage {
  role: string;
  customType?: string;
  content?: string;
  display?: boolean;
  details?: { kind: string; goalId: string } | null;
  stopReason?: string;
  timestamp?: number;
}

interface LifecycleEvent {
  type: string;
  reason?: string;
  text?: string;
  source?: string;
  toolName?: string;
  willRetry?: boolean;
  message?: LifecycleMessage;
  messages?: LifecycleMessage[];
}

interface OwnedItem extends BackgroundWorkItem {
  root: string;
}

const ToolGoalSchema = obj(
  {
    goal_id: str(),
    status: str(),
    time_used_seconds: finiteNum(),
    pause_reason: nullable(str()),
    paused_by: nullable(str()),
  },
  { open: true },
);

type ToolGoal = Static<typeof ToolGoalSchema>;

const isGetGoalText = compile(obj({ goal: nullable(ToolGoalSchema) }, { open: true })).check;

function textOf(content: string | { type: string; text?: string }[]): string {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : content;
}

async function settle(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface HostSignals {
  idle: boolean;
  pending: boolean;
}

interface Clock {
  now: number;
}

async function loadGoalGateExtension(
  bus: EventBus,
  cwd: string,
  clock: Clock,
  statusRefreshIntervalMs: number,
): Promise<{ extension: Extension; runtime: ExtensionRuntime }> {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    eventBus: bus,
    extensionFactories: [
      {
        name: "goal-gate",
        factory: (pi: ExtensionAPI) => {
          registerGoalRuntimeController(pi, {
            now: () => clock.now,
            statusRefreshIntervalMs,
          });
        },
      },
    ],
    noExtensions: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension: Extension | undefined = loaded.extensions.find(
    (entry) => entry.path === "<inline:goal-gate>",
  );
  assert.ok(extension);
  return { extension, runtime: loaded.runtime };
}

function captureSentMessages(runtime: ExtensionRuntime): Sent[] {
  const sent: Sent[] = [];
  runtime.sendMessage = (message, sendOptions) => {
    const details: unknown = JSON.parse(JSON.stringify(message.details ?? null));
    const options: unknown = JSON.parse(JSON.stringify(sendOptions ?? null));
    assert.ok(isSentDetails(details));
    assert.ok(isSentOptions(options));
    sent.push({ content: textOf(message.content), details, options });
  };
  runtime.sendUserMessage = (content, sendOptions) => {
    const options: unknown = JSON.parse(JSON.stringify(sendOptions ?? null));
    assert.ok(isSentOptions(options));
    sent.push({ content: textOf(content), details: null, options });
  };
  runtime.appendEntry = () => {};
  return sent;
}

function createGateContext(
  cwd: string,
  signals: HostSignals,
  statuses: (string | undefined)[],
  notifications: string[],
) {
  const host = createHostFixtures(cwd);
  return host.makeToolContext({
    cwd,
    hasUI: false,
    mode: "json",
    ui: host.makeUi({
      setStatus: (_key, text) => {
        statuses.push(text);
      },
      notify: (message) => {
        notifications.push(message);
      },
      confirm: () => Promise.resolve(false),
    }),
    sessionManager: host.makeSessionManager({
      getSessionId: () => ROOT,
      getBranch: () => [],
      getEntries: () => [],
    }),
    isIdle: () => signals.idle,
    hasPendingMessages: () => signals.pending,
    getContextUsage: () => undefined,
    abort: () => {},
  });
}

type GateContext = Awaited<ReturnType<typeof createGateContext>>;

function createWorkTracker(bus: EventBus, clock: Clock) {
  const items: OwnedItem[] = [];
  const disposeParticipant = registerBackgroundWorkParticipant({
    name: "goal-gate-test",
    outstanding: (rootSessionId) => items.filter((item) => item.root === rootSessionId),
  });
  const emitChanged = (rootSessionId = ROOT): void => {
    bus.emit(BACKGROUND_WORK_CHANGED_CHANNEL, { rootSessionId });
  };
  const addWork = (kind: BackgroundWorkItem["kind"], root = ROOT): OwnedItem => {
    const item: OwnedItem = {
      kind,
      id: `${kind}-${items.length + 1}`,
      label: kind,
      startedAt: clock.now,
      root,
    };
    items.push(item);
    emitChanged(root);
    return item;
  };
  const finishWork = (item: OwnedItem, emit = true): void => {
    items.splice(items.indexOf(item), 1);
    if (emit) emitChanged(item.root);
  };
  return { disposeParticipant, emitChanged, addWork, finishWork };
}

function createExtensionDriver(extension: Extension, ctx: GateContext) {
  const fire = async (name: string, event: LifecycleEvent): Promise<void> => {
    for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx);
  };
  const callTool = async (name: string, params: Record<string, string>): Promise<string> => {
    const registered = extension.tools.get(name);
    assert.ok(registered);
    const result = await registered.definition.execute(
      "call-1",
      params,
      new AbortController().signal,
      () => {},
      ctx,
    );
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  };
  const currentGoal = async (): Promise<ToolGoal> => {
    const parsed: unknown = JSON.parse(await callTool("get_goal", {}));
    assert.ok(isGetGoalText(parsed));
    assert.ok(parsed.goal);
    return parsed.goal;
  };
  return { fire, callTool, currentGoal };
}

async function runAgentTurn(
  fire: (name: string, event: LifecycleEvent) => Promise<void>,
  signals: HostSignals,
  clock: Clock,
  runOptions: { fromContinuation?: string; tools?: string[] },
): Promise<void> {
  signals.idle = false;
  await fire("agent_start", { type: "agent_start" });
  if (runOptions.fromContinuation !== undefined) {
    await fire("message_start", {
      type: "message_start",
      message: {
        role: "custom",
        customType: CUSTOM_ENTRY_TYPE,
        content: "continuation",
        display: false,
        details: { kind: "continuation", goalId: runOptions.fromContinuation },
        timestamp: clock.now,
      },
    });
  }
  for (const toolName of runOptions.tools ?? []) {
    await fire("tool_execution_end", { type: "tool_execution_end", toolName });
  }
  signals.idle = true;
  await fire("agent_end", {
    type: "agent_end",
    messages: [{ role: "assistant", stopReason: "stop" }],
  });
}

async function activate(options: { statusRefreshIntervalMs?: number } = {}) {
  const bus: EventBus = createEventBus();
  const cwd = process.cwd();
  const clock: Clock = { now: 1_000_000 };
  const work = createWorkTracker(bus, clock);
  const { extension, runtime } = await loadGoalGateExtension(
    bus,
    cwd,
    clock,
    options.statusRefreshIntervalMs ?? 60_000,
  );
  const sent = captureSentMessages(runtime);
  const notifications: string[] = [];
  const statuses: (string | undefined)[] = [];
  const signals: HostSignals = { idle: true, pending: false };
  const ctx = createGateContext(cwd, signals, statuses, notifications);
  const { fire, callTool, currentGoal } = createExtensionDriver(extension, ctx);
  await fire("session_start", { type: "session_start", reason: "startup" });
  return {
    clock,
    sent,
    notifications,
    statuses,
    fire,
    callTool,
    currentGoal,
    emitChanged: work.emitChanged,
    addWork: work.addWork,
    finishWork: work.finishWork,
    continuations: () => sent.filter((entry) => entry.details?.kind === "continuation"),
    runAgent: (runOptions: { fromContinuation?: string; tools?: string[] } = {}) =>
      runAgentTurn(fire, signals, clock, runOptions),
    setIdle(value: boolean) {
      signals.idle = value;
    },
    setPending(value: boolean) {
      signals.pending = value;
    },
    async shutdown() {
      await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
      work.disposeParticipant();
    },
  };
}

type Session = Awaited<ReturnType<typeof activate>>;

async function withGoal(
  run: (session: Session, goalId: string) => Promise<void>,
  options: { statusRefreshIntervalMs?: number } = {},
): Promise<void> {
  const session = await activate(options);
  try {
    await session.callTool("create_goal", { objective: "Ship the <gate> feature" });
    const goal = await session.currentGoal();
    await run(session, goal.goal_id);
  } finally {
    await session.shutdown();
  }
}

test("agent_end holds the continuation while this root owns background work and continues once after it settles", async () => {
  await withGoal(async (session, goalId) => {
    const agent = session.addWork("subagent");
    const shell = session.addWork("shell");
    await session.runAgent();
    await settle();
    assert.equal(session.continuations().length, 0);
    assert.match(session.statuses.at(-1) ?? "", /^Goal waiting on 1 agent, 1 shell/);

    session.finishWork(agent);
    await settle();
    assert.equal(session.continuations().length, 0);

    session.finishWork(shell);
    await settle();
    assert.equal(session.continuations().length, 1);
    const [continuation] = session.continuations();
    assert.deepEqual(continuation?.details, { kind: "continuation", goalId });
    assert.deepEqual(continuation?.options, { triggerTurn: true, deliverAs: "followUp" });
    assert.match(continuation?.content ?? "", /Ship the &lt;gate&gt; feature/);
    assert.match(continuation?.content ?? "", /completion notices will resume you/);
    assert.doesNotMatch(continuation?.content ?? "", /get_goal if needed/);

    session.emitChanged();
    await settle();
    assert.equal(session.continuations().length, 1);
  });
});

test("a completion notice that already triggered a turn defers the settle continuation to that turn's end", async () => {
  await withGoal(async (session) => {
    const agent = session.addWork("subagent");
    await session.runAgent();
    await settle();

    session.setIdle(false);
    session.setPending(true);
    session.finishWork(agent);
    await settle();
    assert.equal(session.continuations().length, 0);

    session.setPending(false);
    await session.fire("agent_start", { type: "agent_start" });
    await session.fire("message_start", {
      type: "message_start",
      message: {
        role: "custom",
        customType: "subagent-notification",
        content: "agent finished",
        display: true,
        details: null,
        timestamp: session.clock.now,
      },
    });
    await settle();
    assert.equal(session.continuations().length, 0);

    session.setIdle(true);
    await settle();
    assert.equal(session.continuations().length, 0);
    await session.fire("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop" }],
    });
    await settle();
    assert.equal(session.continuations().length, 1);
  });
});

test("background work reported for another root does not hold this goal", async () => {
  await withGoal(async (session) => {
    session.addWork("subagent", "some-other-root");
    await session.runAgent();
    await settle();
    assert.equal(session.continuations().length, 1);
  });
});

test("the refresh tick continues after work settles without a changed event", async () => {
  await withGoal(
    async (session) => {
      const shell = session.addWork("shell");
      await session.runAgent();
      await settle();
      assert.equal(session.continuations().length, 0);
      session.finishWork(shell, false);
      await settle(200);
      assert.equal(session.continuations().length, 1);
    },
    { statusRefreshIntervalMs: 20 },
  );
});

test("compaction while background work is outstanding stores goal context without a turn", async () => {
  await withGoal(async (session, goalId) => {
    session.addWork("workflow");
    await session.fire("session_compact", { type: "session_compact", willRetry: false });
    await settle();
    assert.equal(session.continuations().length, 0);
    const context = session.sent.filter((entry) => entry.details?.kind === "compaction_context");
    assert.equal(context.length, 1);
    assert.deepEqual(context[0]?.options, { deliverAs: "steer" });
    assert.deepEqual(context[0]?.details, { kind: "compaction_context", goalId });
    assert.match(context[0]?.content ?? "", /Ship the &lt;gate&gt; feature/);
    assert.match(context[0]?.content ?? "", /still outstanding/);
    assert.equal(
      extensionQueuedGoalWorkMessageId({
        role: "custom",
        customType: CUSTOM_ENTRY_TYPE,
        content: context[0]?.content,
        details: context[0]?.details,
      }),
      null,
    );
  });
});

test("compaction while idle with no background work triggers a full-objective continuation", async () => {
  await withGoal(async (session) => {
    await session.fire("session_compact", { type: "session_compact", willRetry: false });
    await settle();
    assert.equal(session.continuations().length, 1);
    assert.match(session.continuations()[0]?.content ?? "", /Ship the &lt;gate&gt; feature/);
    assert.equal(
      session.sent.filter((entry) => entry.details?.kind === "compaction_context").length,
      0,
    );
  });
});

test("compaction while the agent runs or will retry defers goal context until idle", async () => {
  await withGoal(async (session) => {
    session.setIdle(false);
    await session.fire("session_compact", { type: "session_compact", willRetry: true });
    await settle();
    assert.equal(session.sent.length, 0);

    session.addWork("subagent");
    session.setIdle(true);
    await settle();
    assert.equal(session.continuations().length, 0);
    const context = session.sent.filter((entry) => entry.details?.kind === "compaction_context");
    assert.equal(context.length, 1);
    assert.deepEqual(context[0]?.options, { deliverAs: "steer" });
  });
  await withGoal(async (session) => {
    session.setIdle(false);
    await session.fire("session_compact", { type: "session_compact", willRetry: false });
    await settle();
    assert.equal(session.sent.length, 0);
    session.setIdle(true);
    await settle();
    assert.equal(session.continuations().length, 1);
    assert.equal(session.sent.length, 1);
  });
});

test("two consecutive no-action continuation runs pause the goal; one does not", async () => {
  await withGoal(async (session, goalId) => {
    await session.runAgent({ fromContinuation: goalId });
    assert.equal((await session.currentGoal()).status, "active");
    await session.runAgent({ fromContinuation: goalId, tools: ["bash"] });
    await session.runAgent({ fromContinuation: goalId, tools: ["get_goal"] });
    assert.equal((await session.currentGoal()).status, "active");
    await session.runAgent();
    await session.runAgent({ fromContinuation: goalId });
    assert.equal((await session.currentGoal()).status, "active");

    await session.runAgent({ fromContinuation: goalId, tools: ["pi__get_goal"] });
    const paused = await session.currentGoal();
    assert.equal(paused.status, "paused");
    assert.equal(paused.paused_by, "runtime");
    assert.equal(paused.pause_reason, "continuation produced no actions");
  });
});

test("a waiting episode notifies after 10 minutes and then every 30 minutes", async () => {
  await withGoal(async (session) => {
    const agent = session.addWork("subagent");
    await session.runAgent();
    const advanceTo = (minutes: number): void => {
      session.clock.now = agent.startedAt + minutes * MINUTE;
      session.emitChanged();
    };
    advanceTo(9);
    assert.equal(session.notifications.length, 0);
    advanceTo(10);
    assert.deepEqual(session.notifications, ["Goal still waiting on 1 agent (10m)."]);
    advanceTo(39);
    assert.equal(session.notifications.length, 1);
    advanceTo(40);
    advanceTo(41);
    assert.equal(session.notifications.length, 2);
    advanceTo(70);
    assert.equal(session.notifications.length, 3);

    session.finishWork(agent);
    await settle();
    const next = session.addWork("shell");
    await session.runAgent();
    session.clock.now = next.startedAt + 9 * MINUTE;
    session.emitChanged();
    assert.equal(session.notifications.length, 3);
    session.clock.now = next.startedAt + 10 * MINUTE;
    session.emitChanged();
    assert.equal(session.notifications.length, 4);
  });
});

test("goal time accrues only while the agent runs or background work is outstanding", async () => {
  await withGoal(async (session) => {
    session.clock.now += 100_000;
    session.emitChanged();
    assert.equal((await session.currentGoal()).time_used_seconds, 0);

    session.setIdle(false);
    await session.fire("agent_start", { type: "agent_start" });
    session.clock.now += 30_000;
    session.setIdle(true);
    await session.fire("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop" }],
    });
    assert.equal((await session.currentGoal()).time_used_seconds, 30);
    session.clock.now += 100_000;
    assert.equal((await session.currentGoal()).time_used_seconds, 30);

    const shell = session.addWork("shell");
    session.clock.now += 50_000;
    assert.equal((await session.currentGoal()).time_used_seconds, 80);
    session.finishWork(shell);
    session.clock.now += 100_000;
    assert.equal((await session.currentGoal()).time_used_seconds, 80);
  });
});
