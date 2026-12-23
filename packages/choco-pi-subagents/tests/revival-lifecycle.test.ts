import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import { getAvailableTypes } from "../src/agent-types.ts";
import { runInChildSessionContext } from "../src/child-context.ts";
import subagentsExtension from "../src/index.ts";
import { NUDGE_HOLD_MS } from "../src/notification-gate.ts";
import {
  buildJournalData,
  CAPPED_REVIVAL_ERROR,
  type JournalAgentSnapshot,
  reduceJournal,
  SUBAGENT_JOURNAL_ENTRY,
  type SubagentJournalData,
  subagentJournalDataValidator,
} from "../src/revival-journal.ts";
import {
  loadExtension,
  type LoadedExtension,
  type LoadedHandler,
} from "./fixtures/load-extension.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import {
  cleanupProviders,
  createUsageLimitEnv,
  type Deferred,
  deferred,
  flush,
  installPolicy,
  policyState,
  type RunAgentOptions,
  type UsageLimitEnv,
} from "./usage-limit-fixture.ts";
import { setRequireExplicitModel } from "../src/invocation-config.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { isString } from "@choco-pi/shared/runtime-values";
import { ownMethod } from "./fixtures/own-method.ts";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import { waitFor } from "./wait-for.ts";

const REVIVAL_WAIT_MS = 600;
const MARKER = "Your last tool call may have run partly or fully.";

const inputResultValidator = compile(obj({ action: str() }));

function messageText(content: Parameters<ExtensionAPI["sendMessage"]>[0]["content"]): string {
  if (isString(content)) return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface SentMessage {
  customType: string;
  content: string;
}

interface ToolParams {
  agent_id?: string;
  prompt?: string;
  description?: string;
  subagent_type?: string;
  run_in_background?: boolean;
  resume?: string;
  model?: string;
}

interface RunCall {
  prompt: string;
  options: RunAgentOptions;
}

interface Activation {
  handlers: Map<string, LoadedHandler>;
  sent: SentMessage[];
  notices: string[];
  ctx: ExtensionContext;
  start(reason?: string): Promise<void>;
  shutdown(reason?: string): Promise<void>;
  tool(name: string, params: ToolParams): Promise<string>;
  mention(text: string): Promise<{ action: string }>;
}

interface Env {
  env: UsageLimitEnv;
  dir: string;
  runs: RunCall[];
  aborted: string[];
  atAbort: Map<string, SubagentJournalData | undefined>;
  sm: SessionManager;
  activate(options?: { mode?: ExtensionContext["mode"]; sm?: SessionManager }): Promise<Activation>;
  journal(id: string, sm?: SessionManager): SubagentJournalData[];
  seed(agent: JournalAgentSnapshot, suspended: boolean): void;
  childFile(name: string): Promise<string>;
  ready(id: string, run?: number): Promise<void>;
  finishAll(): void;
  finish(id: string): void;
}

function snap(id: string, overrides: Partial<JournalAgentSnapshot> = {}): JournalAgentSnapshot {
  return {
    id,
    handle: `worker-${id}`,
    type: "general-purpose",
    description: `task ${id}`,
    depth: 1,
    status: "interrupted",
    options: { isBackground: true },
    revivals: 0,
    resultConsumed: false,
    ...overrides,
  };
}

type RunResult = Awaited<ReturnType<AgentManagerRunner["runAgent"]>>;

interface ActivationLifecycle {
  handlers: Map<string, LoadedHandler>;
  open: boolean;
}

interface ActivateOptions {
  mode?: ExtensionContext["mode"];
  sm?: SessionManager;
}

function journalEntriesOf(id: string, manager: SessionManager): SubagentJournalData[] {
  return manager
    .getEntries()
    .flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== SUBAGENT_JOURNAL_ENTRY) return [];
      assert.ok(
        subagentJournalDataValidator.check(entry.data),
        "journal entries must match the schema",
      );
      return [entry.data];
    })
    .filter((data) => data.agent.id === id);
}

function activationOf(
  lifecycle: ActivationLifecycle,
  loaded: LoadedExtension,
  ctx: ExtensionContext,
  messages: { sent: SentMessage[]; notices: string[] },
): Activation {
  const handlers = lifecycle.handlers;
  const tuiCtx: ExtensionContext = { ...ctx, mode: "tui" };
  return {
    handlers,
    sent: messages.sent,
    notices: messages.notices,
    ctx,
    async start(reason = "startup") {
      const handler = handlers.get("session_start");
      assert.ok(handler);
      lifecycle.open = true;
      await handler({ type: "session_start", reason }, ctx);
    },
    async shutdown(reason = "quit") {
      const handler = handlers.get("session_shutdown");
      assert.ok(handler);
      lifecycle.open = false;
      await handler({ type: "session_shutdown", reason });
    },
    async tool(name, params) {
      const tool = loaded.tool(name);
      assert.ok(tool, `tool ${name}`);
      const result = await tool.execute(
        "fixture-call",
        params,
        undefined,
        undefined,
        toolContext(ctx),
      );
      const first = result.content[0];
      return first?.type === "text" ? first.text : "";
    },
    async mention(text) {
      const handler = handlers.get("input");
      assert.ok(handler);
      const result = await handler({ type: "input", text, source: "interactive" }, tuiCtx);
      assert.ok(inputResultValidator.check(result), "the input handler must return an action");
      return result;
    },
  };
}

class LifecycleHarness {
  readonly runs: RunCall[] = [];
  readonly aborted: string[] = [];
  readonly atAbort = new Map<string, SubagentJournalData | undefined>();
  readonly pending: Array<{ id: string; settle: () => void }> = [];
  private readonly readiness = new Map<string, Deferred<void>[]>();
  private readonly started = new Map<string, number>();
  private readonly managers: AgentManager[] = [];
  private readonly childSessions = new Map<string, AgentSession>();
  private readonly t: TestContext;
  private readonly env: UsageLimitEnv;
  private readonly dir: string;
  private readonly sm: SessionManager;

  constructor(t: TestContext, env: UsageLimitEnv, dir: string, sm: SessionManager) {
    this.t = t;
    this.env = env;
    this.dir = dir;
    this.sm = sm;
  }

  readySlot(id: string, run: number): Deferred<void> {
    let slots = this.readiness.get(id);
    if (slots === undefined) {
      slots = [];
      this.readiness.set(id, slots);
    }
    while (slots.length < run) slots.push(deferred<void>());
    const slot = slots[run - 1];
    assert.ok(slot, `readiness slot ${id}#${run}`);
    return slot;
  }

  async childFile(name: string): Promise<string> {
    const file = join(this.dir, name);
    await writeFile(file, '{"type":"session"}\n');
    return file;
  }

  finishAll(): void {
    for (const run of this.pending.splice(0)) run.settle();
  }

  finish(id: string): void {
    const run = this.pending.findLast((entry) => entry.id === id);
    assert.ok(run, `pending run ${id}`);
    this.pending.splice(this.pending.indexOf(run), 1);
    run.settle();
  }

  private async childSessionFor(file: string): Promise<AgentSession> {
    let session = this.childSessions.get(file);
    if (session === undefined) {
      session = await this.env.childSession();
      session.sessionManager.getSessionFile = () => file;
      this.childSessions.set(file, session);
    }
    return session;
  }

  private awaitSettle(
    id: string,
    ordinal: number,
    live: AgentSession,
    signal: AbortSignal | undefined,
  ): Promise<RunResult> {
    return new Promise((resolve) => {
      const settle = (aborted: boolean) => {
        resolve({ responseText: aborted ? "" : "done", session: live, aborted, steered: false });
      };
      const onAbort = () => {
        this.aborted.push(id);
        this.atAbort.set(id, journalEntriesOf(id, this.sm).at(-1));
        settle(true);
      };
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.push({
        id,
        settle: () => {
          settle(false);
        },
      });
      this.readySlot(id, ordinal).resolve();
    });
  }

  private async runAgent(prompt: string, options: RunAgentOptions): Promise<RunResult> {
    this.runs.push({ prompt, options });
    const id = options.agentId ?? "unknown";
    const ordinal = (this.started.get(id) ?? 0) + 1;
    this.started.set(id, ordinal);
    const file = options.resumeSessionFile ?? (await this.childFile(`child-${id}.jsonl`));
    const live = await this.childSessionFor(file);
    options.onSessionCreated?.(live);
    options.onTurnEnd?.(1);
    return this.awaitSettle(id, ordinal, live, options.signal);
  }

  installRunner(): void {
    const runner: AgentManagerRunner = {
      runAgent: (_ctx, _type, prompt, options) => this.runAgent(prompt, options),
      resumeAgent() {
        return promiseFrom(() => {
          throw new Error("unexpected in-memory resume");
        });
      },
    };
    const managers = this.managers;
    const setSink = ownMethod(AgentManager.prototype, "setJournalSink");
    this.t.mock.method(
      AgentManager.prototype,
      "setJournalSink",
      function (this: AgentManager, ...args: Parameters<AgentManager["setJournalSink"]>) {
        if (!managers.includes(this)) {
          managers.push(this);
          assert.equal(Reflect.set(this, "runner", runner), true);
        }
        setSink.apply(this, args);
      },
    );
    this.t.after(() => {
      for (const manager of managers) manager.dispose();
    });
  }

  private activationContext(
    session: SessionManager,
    mode: ExtensionContext["mode"],
    notices: string[],
  ) {
    const base = this.env.context({ sessionManager: session });
    const ui = this.env.base.ui;
    this.t.mock.method(ui, "notify", (message: string) => {
      notices.push(message);
    });
    const ctx: ExtensionContext = {
      ...base,
      mode,
      hasUI: false,
      ui,
      sessionManager: session,
      modelRegistry: base.modelRegistry,
    };
    return ctx;
  }

  async activate(options: ActivateOptions = {}): Promise<Activation> {
    const lifecycle: ActivationLifecycle = { handlers: new Map(), open: false };
    this.t.after(async () => {
      if (!lifecycle.open) return;
      this.finishAll();
      await lifecycle.handlers.get("session_shutdown")?.({
        type: "session_shutdown",
        reason: "quit",
      });
    });
    const sent: SentMessage[] = [];
    const notices: string[] = [];
    const session = options.sm ?? this.sm;
    const loaded = await loadExtension(subagentsExtension, {
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      appendEntry: (customType, data) => {
        session.appendCustomEntry(customType, data);
      },
      sendMessage: (message) => {
        sent.push({ customType: message.customType, content: messageText(message.content) });
      },
      getSettings: () => ({}),
    });
    lifecycle.handlers = loaded.handlers;
    const ctx = this.activationContext(session, options.mode ?? "rpc", notices);
    return activationOf(lifecycle, loaded, ctx, { sent, notices });
  }
}

async function setup(t: TestContext): Promise<Env> {
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
  });
  t.after(() => {
    cleanupProviders();
  });
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sm = SessionManager.create(dir, join(dir, "sessions"));
  const harness = new LifecycleHarness(t, env, dir, sm);
  harness.installRunner();
  return {
    env,
    dir,
    runs: harness.runs,
    aborted: harness.aborted,
    atAbort: harness.atAbort,
    sm,
    activate: (options) => harness.activate(options),
    journal: (id, manager = sm) => journalEntriesOf(id, manager),
    seed(agent, suspended) {
      sm.appendCustomEntry(
        SUBAGENT_JOURNAL_ENTRY,
        buildJournalData({ rootSessionId: sm.getSessionId(), suspended, agent }),
      );
    },
    childFile: (name) => harness.childFile(name),
    ready: (id, run = 1) => harness.readySlot(id, run).promise,
    finishAll: () => {
      harness.finishAll();
    },
    finish: (id) => {
      harness.finish(id);
    },
  };
}

async function spawnBackground(a: Activation): Promise<string> {
  setRequireExplicitModel(false);
  const text = await a.tool("Agent", {
    prompt: "long task",
    description: "long task",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  const id = /Agent ID: (\S+)/.exec(text)?.[1];
  assert.ok(id, text);
  return id;
}

for (const reason of ["reload", "quit", "resume", "fork"]) {
  test(`shutdown (${reason}) journals the running agent as suspended before aborting it`, async (t) => {
    const s = await setup(t);
    const a = await s.activate();
    await a.start();
    const id = await spawnBackground(a);
    await s.ready(id);
    assert.equal(s.journal(id).at(-1)?.agent.status, "running");

    await a.shutdown(reason);
    assert.deepEqual(s.aborted, [id]);
    const atAbort = s.atAbort.get(id);
    assert.equal(atAbort?.suspended, true, "suspend entry precedes the abort");
    assert.equal(atAbort?.agent.status, "interrupted");
    const own = s.journal(id);
    assert.equal(own.at(-1)?.suspended, true, "nothing is journaled after the suspend entry");
    assert.equal(
      own.some((entry) => entry.agent.status === "stopped"),
      false,
    );
    assert.ok(own.at(-1)?.agent.sessionFile, "the child file is journaled");
  });
}

test("startup revives an interrupted agent under its id, after session_start returns", async (t) => {
  const s = await setup(t);
  const first = await s.activate();
  await first.start();
  const id = await spawnBackground(first);
  await s.ready(id);
  await first.shutdown("reload");
  const file = s.journal(id).at(-1)?.agent.sessionFile;
  assert.ok(file);
  const before = s.runs.length;

  const second = await s.activate();
  await second.start("reload");
  await flush();
  assert.equal(s.runs.length, before, "revival is deferred past the session_start handler");
  await sleep(REVIVAL_WAIT_MS);
  assert.equal(s.runs.length, before + 1);
  const revived = s.runs.at(-1);
  assert.equal(revived?.options.agentId, id);
  assert.equal(revived?.options.resumeSessionFile, file);
  assert.ok(revived?.prompt.includes(MARKER), revived?.prompt);
  const latest = s.journal(id).at(-1);
  assert.equal(latest?.agent.status, "running");
  assert.equal(latest?.agent.revivals, 0);
  assert.equal(latest?.agent.handle, s.journal(id)[0]?.agent.handle);

  await s.ready(id, 2);
  s.finishAll();
  await sleep(50);
  assert.equal(s.journal(id).at(-1)?.agent.status, "completed");
  await second.shutdown("quit");
});

test("a revival scheduled for a session that already shut down does nothing", async (t) => {
  const s = await setup(t);
  const file = await s.childFile("stale.jsonl");
  s.seed(snap("stale", { sessionFile: file }), true);
  const a = await s.activate();
  await a.start();
  await a.shutdown("reload");
  await sleep(REVIVAL_WAIT_MS);
  assert.equal(s.runs.length, 0);
});

test("print mode and in-memory roots do not journal and abort as before", async (t) => {
  const s = await setup(t);
  const print = await s.activate({ mode: "print" });
  await print.start();
  const id = await spawnBackground(print);
  await s.ready(id);
  await print.shutdown("quit");
  assert.deepEqual(s.journal(id), []);
  assert.deepEqual(s.aborted, [id]);

  const memory = SessionManager.inMemory(s.dir);
  const inMemory = await s.activate({ sm: memory });
  await inMemory.start();
  const other = await spawnBackground(inMemory);
  await s.ready(other);
  await inMemory.shutdown("quit");
  assert.deepEqual(s.journal(other, memory), []);
  assert.deepEqual(s.aborted, [id, other]);
});

test("a child-session activation registers no lifecycle handlers and never revives", async (t) => {
  const s = await setup(t);
  const { handlers } = await runInChildSessionContext(() =>
    loadExtension(subagentsExtension, {
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      registerTool: () => undefined,
      appendEntry: () => undefined,
      sendMessage: () => undefined,
    }),
  );
  assert.equal(handlers.has("session_start"), false);
  assert.equal(handlers.has("session_shutdown"), false);
  assert.equal(s.runs.length, 0);
});

test("a capped agent is journaled as an error and reported once", async (t) => {
  const s = await setup(t);
  const file = await s.childFile("capped.jsonl");
  s.seed(snap("cap", { status: "running", sessionFile: file, revivals: 2 }), false);
  const first = await s.activate();
  await first.start();
  await sleep(REVIVAL_WAIT_MS);
  assert.equal(s.runs.length, 0);
  const reports = first.sent.filter((message) => message.customType === "subagent-revival");
  assert.equal(reports.length, 1);
  assert.match(reports[0]?.content ?? "", /cap.*capped/s);
  assert.match(reports[0]?.content ?? "", /resume: "cap"/);
  const latest = s.journal("cap").at(-1)?.agent;
  assert.equal(latest?.status, "error");
  assert.equal(latest?.error, CAPPED_REVIVAL_ERROR);
  await first.shutdown("quit");

  const second = await s.activate();
  await second.start();
  await sleep(REVIVAL_WAIT_MS);
  assert.equal(second.sent.filter((m) => m.customType === "subagent-revival").length, 0);
  assert.equal(s.runs.length, 0);
  await second.shutdown("quit");
});

test("dormant agents: result read, stop before revival, Agent resume and @handle", async (t) => {
  const s = await setup(t);
  const doneFile = await s.childFile("done.jsonl");
  const waitFile = await s.childFile("wait.jsonl");
  const mentionFile = await s.childFile("mention.jsonl");
  const a = await s.activate();
  const type = getAvailableTypes()[0];
  assert.ok(type);
  s.seed(
    snap("done", { type, status: "completed", result: "final answer", sessionFile: doneFile }),
    false,
  );
  s.seed(snap("held", { type, status: "interrupted", sessionFile: waitFile }), true);
  s.seed(
    snap("talk", { type, status: "completed", result: "earlier", sessionFile: mentionFile }),
    false,
  );
  await a.start();

  const notRunning = await a.tool("get_subagent_result", { agent_id: "held" });
  assert.match(notRunning, /is not running \(saved status: interrupted\)/);
  const stopped = await a.tool("stop_subagent", { agent_id: "worker-held" });
  assert.match(stopped, /marked stopped and will not be revived/);
  await sleep(REVIVAL_WAIT_MS);
  assert.equal(s.runs.length, 0, "an explicitly stopped dormant agent is not revived");
  const heldLatest = s.journal("held").at(-1)?.agent;
  assert.equal(heldLatest?.status, "stopped");
  assert.equal(heldLatest?.stoppedByUser, true);

  const read = await a.tool("get_subagent_result", { agent_id: "done" });
  assert.match(read, /final answer/);
  assert.equal(s.journal("done").at(-1)?.agent.resultConsumed, true);
  const again = await a.tool("get_subagent_result", { agent_id: "done" });
  assert.match(again, /terminal_generation_already_consumed/);
  const nothing = await a.tool("stop_subagent", { agent_id: "done" });
  assert.match(nothing, /not running \(status: completed\); nothing to stop/);

  const resumed = await a.tool("Agent", {
    prompt: "follow up",
    description: "follow up",
    subagent_type: "general-purpose",
    resume: "done",
  });
  assert.match(resumed, /resumed in background from its saved session/);
  assert.equal(s.runs.at(-1)?.options.agentId, "done");
  assert.equal(s.runs.at(-1)?.options.resumeSessionFile, doneFile);
  assert.equal(s.runs.at(-1)?.prompt, "follow up");

  assert.deepEqual(await a.mention("@worker-talk please continue"), { action: "handled" });
  await sleep(50);
  assert.equal(s.runs.at(-1)?.options.agentId, "talk");
  assert.equal(s.runs.at(-1)?.options.resumeSessionFile, mentionFile);
  assert.equal(s.runs.at(-1)?.prompt, "please continue");

  const unknown = await a.tool("Agent", {
    prompt: "x",
    description: "x",
    subagent_type: "general-purpose",
    resume: "missing",
  });
  assert.match(unknown, /Agent not found: "missing"/);

  await s.ready("done");
  await s.ready("talk");
  s.finishAll();
  await sleep(50);
  await a.shutdown("quit");
});

test("a pending notification for a dormant unread result survives a restart", async (t) => {
  const s = await setup(t);
  s.seed(snap("note", { status: "completed", result: "the result" }), false);
  s.sm.appendCustomEntry("subagent-notification-pending", { keys: ["note"] });
  const a = await s.activate();
  await a.start();
  await sleep(NUDGE_HOLD_MS * 3);
  const notification = a.sent.find((message) => message.customType === "subagent-notification");
  assert.ok(notification, JSON.stringify(a.sent));
  assert.match(notification.content, /<task-id>note<\/task-id>/);
  assert.match(notification.content, /the result/);
  assert.equal(
    reduceJournal(s.sm.getEntries(), s.sm.getSessionId()).get("note")?.agent.resultConsumed,
    false,
    "delivery does not consume the result",
  );
  await a.shutdown("quit");
});

const BATCH_WINDOW_MS = 100;

function noticesFor(a: Activation, id: string): number {
  return a.sent.filter(
    (message) =>
      message.customType === "subagent-notification" &&
      message.content.includes(`<task-id>${id}</task-id>`),
  ).length;
}

for (const { moment, grouped, read, expected } of [
  { moment: "before its launch batch forms a group", grouped: false, read: false, expected: 1 },
  { moment: "while its launch group is incomplete", grouped: true, read: false, expected: 1 },
  { moment: "and its result was already read", grouped: true, read: true, expected: 0 },
]) {
  test(`an agent that finished ${moment} gets ${expected} notices after a reload`, async (t) => {
    const s = await setup(t);
    const first = await s.activate();
    await first.start();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const done = await spawnBackground(first);
    const running = await spawnBackground(first);
    await Promise.all([s.ready(done), s.ready(running)]);
    if (grouped) t.mock.timers.tick(BATCH_WINDOW_MS);
    s.finish(done);
    await waitFor(() => s.journal(done).at(-1)?.agent.status === "completed", "the first result");
    if (read) await first.tool("get_subagent_result", { agent_id: done });
    await first.shutdown("reload");
    assert.equal(noticesFor(first, done), 0);
    t.mock.timers.reset();

    const second = await s.activate();
    await second.start("reload");
    await s.ready(running, 2);
    await sleep(NUDGE_HOLD_MS * 3);
    assert.deepEqual([noticesFor(second, done), noticesFor(second, running)], [expected, 0]);
    s.finish(running);
    await waitFor(() => noticesFor(second, running) === 1, "the other agent's notice");
    assert.equal(noticesFor(second, done), expected);
    await second.shutdown("reload");

    const third = await s.activate();
    await third.start("reload");
    await sleep(NUDGE_HOLD_MS * 3);
    assert.deepEqual([noticesFor(third, done), noticesFor(third, running)], [0, 0]);
    await third.shutdown("quit");
  });
}

test("schedules survive a refused session switch and stop with the session", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const store = await ScheduleStore.open(resolveStorePath(a.ctx.cwd, s.sm.getSessionId()));
  await store.add(
    new SubagentScheduler().buildJob({
      name: "tick",
      description: "tick",
      schedule: "1s",
      subagent_type: "general-purpose",
      prompt: "p",
    }),
  );
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  await a.start();
  await waitFor(() => {
    t.mock.timers.tick(1000);
    return s.runs.length > 0;
  }, "the first scheduled run");

  const beforeSwitch = s.runs.length;
  await a.handlers.get("session_before_switch")?.({ type: "session_before_switch", reason: "new" });
  t.mock.timers.tick(1000);
  assert.equal(s.runs.length, beforeSwitch + 1);

  await a.shutdown("new");
  const afterShutdown = s.runs.length;
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(s.runs.length, afterShutdown);
});

test("Agent resume of a dormant agent with model: switches and journals, or refuses a closed provider", async (t) => {
  const s = await setup(t);
  const file = await s.childFile("model.jsonl");
  const closedFile = await s.childFile("closed.jsonl");
  const a = await s.activate();
  const type = getAvailableTypes()[0];
  assert.ok(type);
  const anthropic = { provider: "anthropic", id: "claude-opus-4-5" };
  s.seed(
    snap("mod", { type, status: "completed", result: "r", sessionFile: file, model: anthropic }),
    false,
  );
  s.seed(
    snap("shut", {
      type,
      status: "completed",
      result: "r",
      sessionFile: closedFile,
      model: anthropic,
    }),
    false,
  );
  const installed = installPolicy(
    policyState({ isClosed: (providerKey) => providerKey === "moonshotai" }),
    s.sm.getSessionId(),
  );
  t.after(() => {
    installed.remove();
  });
  await a.start();

  const refused = await a.tool("Agent", {
    prompt: "go",
    description: "go",
    subagent_type: type,
    resume: "shut",
    model: "moonshotai/kimi-k3",
  });
  assert.match(refused, /Failed to resume agent "shut": .*Provider moonshotai unavailable/);
  assert.equal(s.runs.length, 0);

  const resumed = await a.tool("Agent", {
    prompt: "on sol",
    description: "on sol",
    subagent_type: type,
    resume: "mod",
    model: "openai/gpt-5.6-sol",
  });
  assert.match(resumed, /resumed in background from its saved session/);
  const run = s.runs.at(-1);
  assert.equal(run?.options.agentId, "mod");
  assert.equal(run?.options.resumeSessionFile, file);
  assert.equal(`${run?.options.model?.provider}/${run?.options.model?.id}`, "openai/gpt-5.6-sol");
  await s.ready("mod");
  const entries = s.journal("mod").filter((entry) => entry.agent.status !== "completed");
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.deepEqual(entry.agent.model, { provider: "openai", id: "gpt-5.6-sol" });
  }
  s.finishAll();
  await sleep(50);
  await a.shutdown("quit");
});

async function rawInput(a: Activation, text: string, mode: ExtensionContext["mode"]) {
  const handler = a.handlers.get("input");
  assert.ok(handler);
  return handler({ type: "input", text, source: "interactive" }, { ...a.ctx, mode });
}

test("mention input passes plain text through and rewrites the reserved @main handle", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  await a.start();
  assert.deepEqual(await rawInput(a, "no mention here", "tui"), { action: "continue" });
  assert.deepEqual(await rawInput(a, "@main summarize this", "tui"), {
    action: "transform",
    text: "summarize this",
  });
  assert.deepEqual(await rawInput(a, "@nobody-known hello", "tui"), { action: "continue" });
  await a.shutdown("quit");
});

test("mention input steers a running agent in the TUI and defers to the model elsewhere", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  await a.start();
  const id = await spawnBackground(a);
  await s.ready(id);
  const handle = s.journal(id).at(-1)?.agent.handle;
  assert.ok(handle);

  assert.deepEqual(await rawInput(a, `@${handle} keep going`, "rpc"), { action: "continue" });
  assert.deepEqual(await a.mention(`@${handle} keep going`), { action: "handled" });
  assert.ok(a.notices.includes(`Sent to @${handle}`), a.notices.join("\n"));

  s.finishAll();
  await sleep(50);
  await a.shutdown("quit");
});

test("mention input resumes a finished live agent from its session in the background", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  await a.start();
  const id = await spawnBackground(a);
  await s.ready(id);
  s.finishAll();
  await sleep(50);
  const handle = s.journal(id).at(-1)?.agent.handle;
  assert.ok(handle);
  assert.equal(s.journal(id).at(-1)?.agent.status, "completed");

  assert.deepEqual(await a.mention(`@${handle} one more thing`), { action: "handled" });
  assert.ok(a.notices.includes(`Resuming @${handle}`), a.notices.join("\n"));
  await sleep(50);
  await a.shutdown("quit");
});
