import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  DefaultResourceLoader,
  type EventBus,
  type Extension,
  type ExtensionAPI,
  type ExtensionRuntime,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  registerBackgroundWorkParticipant,
  type BackgroundWorkItem,
} from "@choco-pi/shared/background-work";

import { registerGoalRuntimeController } from "../src/goal-runtime-controller.ts";
import { extensionQueuedGoalWorkMessageId } from "../src/queued-goal-work.ts";
import { CUSTOM_ENTRY_TYPE } from "../src/types.ts";

const ROOT = "goal-gate-root";

type RuntimeValue = {} | null | undefined;

function hostFixture<Target>(value: RuntimeValue): Target {
  // SAFETY: Callers pass partial fixtures covering every member the code under test reads.
  return value as Target;
}
const MINUTE = 60_000;

interface Sent {
  content: string;
  details: { kind?: string; goalId?: string } | null;
  options: { triggerTurn?: boolean; deliverAs?: string } | null;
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

interface ToolGoal {
  goal_id: string;
  status: string;
  time_used_seconds: number;
  pause_reason: string | null;
  paused_by: string | null;
}

function textOf(content: string | { type: string; text?: string }[]): string {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : content;
}

async function settle(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function activate(options: { statusRefreshIntervalMs?: number } = {}) {
  const bus: EventBus = createEventBus();
  const cwd = process.cwd();
  const clock = { now: 1_000_000 };
  const items: OwnedItem[] = [];
  const disposeParticipant = registerBackgroundWorkParticipant({
    name: "goal-gate-test",
    outstanding: (rootSessionId) => items.filter((item) => item.root === rootSessionId),
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    eventBus: bus,
    extensionFactories: [
      {
        name: "goal-gate",
        factory: (pi: ExtensionAPI) =>
          registerGoalRuntimeController(pi, {
            now: () => clock.now,
            statusRefreshIntervalMs: options.statusRefreshIntervalMs ?? 60_000,
          }),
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
  const runtime: ExtensionRuntime = loaded.runtime;
  const sent: Sent[] = [];
  runtime.sendMessage = (message, sendOptions) => {
    const details: Sent["details"] = JSON.parse(JSON.stringify(message.details ?? null));
    const options: Sent["options"] = JSON.parse(JSON.stringify(sendOptions ?? null));
    sent.push({ content: textOf(message.content), details, options });
  };
  runtime.sendUserMessage = (content, sendOptions) => {
    const options: Sent["options"] = JSON.parse(JSON.stringify(sendOptions ?? null));
    sent.push({ content: textOf(content), details: null, options });
  };
  runtime.appendEntry = () => {};

  const notifications: string[] = [];
  const statuses: (string | undefined)[] = [];
  let idle = true;
  let pending = false;
  const ctx = {
    cwd,
    hasUI: false,
    mode: "json",
    ui: {
      setStatus: (_key: string, text: string | undefined) => {
        statuses.push(text);
      },
      notify: (message: string) => {
        notifications.push(message);
      },
      confirm: async () => false,
    },
    sessionManager: {
      getSessionId: () => ROOT,
      getBranch: () => [],
      getEntries: () => [],
    },
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    getContextUsage: () => undefined,
    abort: () => {},
  };
  const toolContext = hostFixture<ExtensionToolContext>(ctx);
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
      toolContext,
    );
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  };
  const currentGoal = async (): Promise<ToolGoal> => {
    const parsed: { goal: ToolGoal | null } = JSON.parse(await callTool("get_goal", {}));
    assert.ok(parsed.goal);
    return parsed.goal;
  };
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
  const continuations = () => sent.filter((entry) => entry.details?.kind === "continuation");
  const runAgent = async (
    runOptions: { fromContinuation?: string; tools?: string[] } = {},
  ): Promise<void> => {
    idle = false;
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
    idle = true;
    await fire("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop" }],
    });
  };
  await fire("session_start", { type: "session_start", reason: "startup" });
  return {
    clock,
    sent,
    notifications,
    statuses,
    fire,
    callTool,
    currentGoal,
    emitChanged,
    addWork,
    finishWork,
    continuations,
    runAgent,
    setIdle(value: boolean) {
      idle = value;
    },
    setPending(value: boolean) {
      pending = value;
    },
    async shutdown() {
      await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
      disposeParticipant();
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
