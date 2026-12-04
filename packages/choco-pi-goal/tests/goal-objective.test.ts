import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  DefaultResourceLoader,
  type EventBus,
  type Extension,
  type ExtensionRuntime,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { compile, nullable, obj, str, type Static } from "@earendil-works/pi-schema";
import { finiteNum } from "@choco-pi/shared/value-guards";

import goalExtension from "../src/index.ts";
import { amendGoalObjective, createGoal, setEntry, updateGoalStatus } from "../src/state.ts";
import { CUSTOM_ENTRY_TYPE, type ThreadGoal } from "../src/types.ts";
import { createHostFixtures } from "./helpers/host-fixtures.ts";

const ROOT = "goal-objective-session";

interface Sent {
  via: "message" | "user";
  content: string;
  details: string;
  options: string;
}

interface ToolParams {
  objective?: string;
  status?: string;
  reason?: string;
  user_request?: string;
}

interface LifecycleEvent {
  type: string;
  reason?: string;
  text?: string;
  source?: string;
  messages?: { role: string; stopReason?: string }[];
}

const ToolGoalSchema = obj(
  {
    goal_id: str(),
    objective: str(),
    status: str(),
    revision: finiteNum(),
    time_used_seconds: finiteNum(),
    pause_reason: nullable(str()),
    paused_by: nullable(str()),
    amended_by: nullable(str()),
  },
  { open: true },
);

type ToolGoal = Static<typeof ToolGoalSchema>;

const isGetGoalText = compile(obj({ goal: nullable(ToolGoalSchema) }, { open: true })).check;
const isNoticeDetails = compile(obj({ kind: str() }, { open: true })).check;

function branchEntry(goal: ThreadGoal): SessionEntry {
  return {
    type: "custom",
    id: "goal-entry",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: CUSTOM_ENTRY_TYPE,
    data: setEntry(goal, "tool"),
  };
}

function textOf(content: string | { type: string; text?: string }[]): string {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : content;
}

async function loadGoalExtension(bus: EventBus, cwd: string) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    eventBus: bus,
    extensionFactories: [{ name: "goal-objective", factory: goalExtension }],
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
    (entry) => entry.path === "<inline:goal-objective>",
  );
  assert.ok(extension);
  const runtime: ExtensionRuntime = loaded.runtime;
  return { extension, runtime };
}

function captureSentMessages(runtime: ExtensionRuntime): Sent[] {
  const sent: Sent[] = [];
  runtime.sendMessage = (message, options) => {
    sent.push({
      via: "message",
      content: textOf(message.content),
      details: JSON.stringify(message.details ?? null),
      options: JSON.stringify(options ?? null),
    });
  };
  runtime.sendUserMessage = (content, options) => {
    sent.push({
      via: "user",
      content: textOf(content),
      details: "null",
      options: JSON.stringify(options ?? null),
    });
  };
  runtime.appendEntry = () => {};
  return sent;
}

function createObjectiveContexts(
  cwd: string,
  branch: SessionEntry[],
  notifications: string[],
  signals: { idle: boolean },
) {
  const host = createHostFixtures(cwd);
  const contextOverrides = {
    cwd,
    hasUI: false,
    mode: "json" as const,
    ui: host.makeUi({
      setStatus: () => {},
      notify: (message) => {
        notifications.push(message);
      },
      confirm: () => Promise.resolve(false),
    }),
    sessionManager: host.makeSessionManager({
      getSessionId: () => ROOT,
      getBranch: () => branch,
      getEntries: () => branch,
    }),
    isIdle: () => signals.idle,
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
    abort: () => {},
  };
  return {
    toolContext: host.makeToolContext(contextOverrides),
    commandContext: host.makeCommandContext(contextOverrides),
  };
}

async function activate(branch: SessionEntry[] = []) {
  const bus: EventBus = createEventBus();
  const cwd = process.cwd();
  const { extension, runtime } = await loadGoalExtension(bus, cwd);
  const sent = captureSentMessages(runtime);
  const notifications: string[] = [];
  const signals = { idle: true };
  const { toolContext, commandContext } = createObjectiveContexts(
    cwd,
    branch,
    notifications,
    signals,
  );
  const fire = async (name: string, event: LifecycleEvent): Promise<void> => {
    for (const handler of extension.handlers.get(name) ?? []) await handler(event, toolContext);
  };
  const command = async (args: string): Promise<void> => {
    const registered = extension.commands.get("goal");
    assert.ok(registered);
    await registered.handler(args, commandContext);
  };
  const callTool = async (name: string, params: ToolParams): Promise<string> => {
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
  const currentGoal = async (): Promise<ToolGoal | null> => {
    const parsed: unknown = JSON.parse(await callTool("get_goal", {}));
    assert.ok(isGetGoalText(parsed));
    return parsed.goal;
  };
  await fire("session_start", { type: "session_start", reason: "startup" });
  return {
    sent,
    notifications,
    fire,
    command,
    callTool,
    currentGoal,
    userInput: (text: string, source = "interactive") =>
      fire("input", { type: "input", text, source }),
    setIdle(value: boolean) {
      signals.idle = value;
    },
    shutdown: () => fire("session_shutdown", { type: "session_shutdown", reason: "quit" }),
  };
}

async function settle(ms = 150): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function persistedGoal(mutate: (goal: ThreadGoal) => ThreadGoal): ThreadGoal {
  const created = createGoal(null, "Original objective");
  assert.ok(created.goal);
  return mutate(created.goal);
}

test("/goal <text> without a goal stores the text verbatim and queues exactly one start turn", async () => {
  const session = await activate();
  try {
    await session.command("  Ship   the <b> feature & docs  ");
    const goal = await session.currentGoal();
    assert.ok(goal);
    assert.equal(goal.objective, "Ship   the <b> feature & docs");
    assert.equal(goal.status, "active");
    assert.equal(goal.revision, 1);
    assert.equal(session.sent.length, 1);
    const [start] = session.sent;
    assert.ok(start);
    assert.equal(start.via, "message");
    assert.deepEqual(JSON.parse(start.details), { kind: "command_start", goalId: goal.goal_id });
    assert.deepEqual(JSON.parse(start.options), { triggerTurn: true, deliverAs: "followUp" });
    assert.match(start.content, /Ship {3}the &lt;b&gt; feature &amp; docs/);
    assert.doesNotMatch(start.content, /token|budget/i);

    await session.fire("agent_start", { type: "agent_start" });
    await session.fire("agent_end", { type: "agent_end", messages: [] });
    await settle();
    assert.equal(session.sent.length, 1);
    assert.deepEqual(session.notifications, ["Goal set and started."]);
  } finally {
    await session.shutdown();
  }
});

test("/goal <text> after a completed goal starts a new goal", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "First objective" });
    const first = await session.currentGoal();
    assert.ok(first);
    await session.callTool("update_goal", { status: "complete" });
    await session.command("Second objective");
    const second = await session.currentGoal();
    assert.ok(second);
    assert.notEqual(second.goal_id, first.goal_id);
    assert.equal(second.objective, "Second objective");
    assert.equal(second.status, "active");
    assert.equal(second.revision, 1);
    assert.equal(
      session.sent.filter((entry) => entry.details.includes('"command_start"')).length,
      1,
    );
  } finally {
    await session.shutdown();
  }
});

test("/goal <text> on a paused goal amends the same goal, keeps usage, and resumes it", async () => {
  const paused = persistedGoal((goal) => {
    const result = updateGoalStatus(
      { ...goal, revision: 3, usage: { activeSeconds: 42 } },
      "paused",
      { pausedBy: "runtime", reason: "aborted" },
    );
    assert.ok(result.goal);
    return result.goal;
  });
  const session = await activate([branchEntry(paused)]);
  try {
    await session.command("Replacement objective");
    const goal = await session.currentGoal();
    assert.ok(goal);
    assert.equal(goal.goal_id, paused.goalId);
    assert.equal(goal.objective, "Replacement objective");
    assert.equal(goal.revision, 4);
    assert.equal(goal.status, "active");
    assert.equal(goal.paused_by, null);
    assert.equal(goal.pause_reason, null);
    assert.equal(goal.amended_by, "user");
    assert.ok(goal.time_used_seconds >= 42);
    assert.equal(session.sent.length, 1);
    assert.deepEqual(JSON.parse(session.sent[0]?.details ?? "null"), {
      kind: "command_start",
      goalId: paused.goalId,
    });
    assert.deepEqual(session.notifications, ["Goal objective updated and resumed."]);
  } finally {
    await session.shutdown();
  }
});

test("/goal <text> on an active goal amends it and steers the agent toward the new objective", async () => {
  const active = persistedGoal((goal) => goal);
  const session = await activate([branchEntry(active)]);
  try {
    session.setIdle(false);
    const sentAtStart = session.sent.length;
    await session.command("Narrowed objective");
    const goal = await session.currentGoal();
    assert.ok(goal);
    assert.equal(goal.goal_id, active.goalId);
    assert.equal(goal.revision, 2);
    assert.equal(goal.status, "active");
    assert.equal(session.sent.length, sentAtStart + 1);
    const notice = session.sent.at(-1);
    assert.ok(notice);
    const noticeDetails: unknown = JSON.parse(notice.details);
    assert.ok(isNoticeDetails(noticeDetails));
    assert.equal(noticeDetails.kind, "objective_updated");
    assert.deepEqual(JSON.parse(notice.options), { triggerTurn: false, deliverAs: "steer" });
    assert.match(notice.content, /Narrowed objective/);

    session.setIdle(true);
    await session.command("Final objective");
    assert.equal(session.sent.length, sentAtStart + 2);
    assert.deepEqual(JSON.parse(session.sent.at(-1)?.options ?? "null"), {
      triggerTurn: true,
      deliverAs: "steer",
    });
  } finally {
    await session.shutdown();
  }
});

test("create_goal refuses while a non-complete goal exists", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Only goal" });
    await assert.rejects(
      session.callTool("create_goal", { objective: "Second goal" }),
      /non-complete goal.*update_goal with objective and user_request/,
    );
    assert.equal((await session.currentGoal())?.objective, "Only goal");
  } finally {
    await session.shutdown();
  }
});

test("update_goal paused requires a reason and records agent provenance", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Deploy the service" });
    await assert.rejects(session.callTool("update_goal", { status: "paused" }), /reason/);
    await assert.rejects(
      session.callTool("update_goal", { status: "paused", reason: "   " }),
      /reason/,
    );
    await assert.rejects(session.callTool("update_goal", {}), /status, objective/);
    assert.equal((await session.currentGoal())?.status, "active");

    await session.callTool("update_goal", { status: "paused", reason: "needs deploy credentials" });
    const goal = await session.currentGoal();
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.paused_by, "agent");
    assert.equal(goal?.pause_reason, "needs deploy credentials");
  } finally {
    await session.shutdown();
  }
});

test("update_goal objective needs a verbatim genuine user request since the current revision", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Build the web UI" });
    const amend = (userRequest: string) =>
      session.callTool("update_goal", {
        objective: "Build the CLI",
        user_request: userRequest,
      });

    await assert.rejects(amend("switch the goal to the CLI"), /verbatim quote/);
    await session.userInput("switch the goal to the CLI please", "extension");
    await assert.rejects(amend("switch the goal to the CLI"), /verbatim quote/);

    await session.userInput("Actually, switch the goal to the CLI please.");
    await assert.rejects(amend("C"), /at least 2 non-whitespace characters/);
    await assert.rejects(amend(" C "), /at least 2 non-whitespace characters/);
    await assert.rejects(amend("switch the goal to the TUI"), /verbatim quote/);
    await assert.rejects(amend("  switch the goal to the CLI  "), /verbatim quote/);
    await assert.rejects(amend("switch  the goal to the CLI"), /verbatim quote/);
    await amend("switch the goal to the CLI");

    const goal = await session.currentGoal();
    assert.equal(goal?.objective, "Build the CLI");
    assert.equal(goal?.revision, 2);
    assert.equal(goal?.amended_by, "agent");

    await assert.rejects(amend("switch the goal to the CLI"), /verbatim quote/);
    assert.equal((await session.currentGoal())?.revision, 2);
  } finally {
    await session.shutdown();
  }
});

test("update_goal objective accepts a short exact CJK request and rejects stale ones", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "웹 UI 만들기" });
    const amend = (objective: string, userRequest: string) =>
      session.callTool("update_goal", { objective, user_request: userRequest });

    await session.userInput("CLI로 바꿔");
    await assert.rejects(amend("CLI 만들기", "바"), /at least 2 non-whitespace characters/);
    await amend("CLI 만들기", "바꿔");
    assert.equal((await session.currentGoal())?.revision, 2);

    await assert.rejects(amend("TUI 만들기", "바꿔"), /since the current objective revision/);
    await session.userInput("修正", "extension");
    await assert.rejects(amend("TUI 만들기", "修正"), /verbatim quote/);
    await session.userInput("修正");
    await amend("TUI 만들기", "修正");
    const goal = await session.currentGoal();
    assert.equal(goal?.objective, "TUI 만들기");
    assert.equal(goal?.revision, 3);
  } finally {
    await session.shutdown();
  }
});

test("an agent-paused goal resumes on genuine user input without queuing a continuation", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Migrate the database" });
    await session.callTool("update_goal", { status: "paused", reason: "which region?" });
    const sentBefore = session.sent.length;

    await session.userInput("ignored hidden text", "extension");
    assert.equal((await session.currentGoal())?.status, "paused");

    await session.userInput("Use eu-west-1.");
    const goal = await session.currentGoal();
    assert.equal(goal?.status, "active");
    assert.equal(goal?.paused_by, null);
    assert.equal(goal?.pause_reason, null);
    await settle();
    assert.equal(session.sent.length, sentBefore);
  } finally {
    await session.shutdown();
  }
});

test("user-paused and runtime-paused goals stay paused on user input", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Refactor the parser" });
    await session.command("pause");
    assert.equal((await session.currentGoal())?.paused_by, "user");
    await session.userInput("What is the status?");
    assert.equal((await session.currentGoal())?.status, "paused");

    await session.command("resume");
    assert.equal((await session.currentGoal())?.status, "active");
    await session.fire("agent_start", { type: "agent_start" });
    await session.fire("agent_end", {
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "aborted" }],
    });
    const aborted = await session.currentGoal();
    assert.equal(aborted?.status, "paused");
    assert.equal(aborted?.paused_by, "runtime");
    assert.equal(aborted?.pause_reason, "aborted");
    await session.userInput("Continue please.");
    assert.equal((await session.currentGoal())?.status, "paused");
  } finally {
    await session.shutdown();
  }
});

test("amending an objective keeps id and usage and bumps the revision", () => {
  const created = createGoal(null, "Original objective");
  assert.ok(created.goal);
  const used = { ...created.goal, usage: { activeSeconds: 120 } };
  const amended = amendGoalObjective(used, "  New objective  ", "user", used.updatedAt + 5);
  assert.equal(amended.ok, true);
  assert.equal(amended.goal?.goalId, used.goalId);
  assert.equal(amended.goal?.objective, "New objective");
  assert.equal(amended.goal?.revision, 2);
  assert.equal(amended.goal?.usage.activeSeconds, 120);
  assert.equal(amended.goal?.amendedAt, used.updatedAt + 5);

  const complete = updateGoalStatus(used, "complete").goal;
  assert.equal(amendGoalObjective(complete, "Another", "user").ok, false);
  assert.equal(amendGoalObjective(used, "   ", "user").ok, false);
});

test("an agent objective amendment never resumes a user-paused goal", async () => {
  const session = await activate();
  try {
    await session.callTool("create_goal", { objective: "Write the report" });
    await session.command("pause");
    await session.userInput("Please change the goal to write the summary instead.");
    await session.callTool("update_goal", {
      objective: "Write the summary",
      user_request: "change the goal to write the summary instead",
    });
    const goal = await session.currentGoal();
    assert.equal(goal?.objective, "Write the summary");
    assert.equal(goal?.revision, 2);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.paused_by, "user");
  } finally {
    await session.shutdown();
  }
});
