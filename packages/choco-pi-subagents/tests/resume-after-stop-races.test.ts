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
import { isString } from "@choco-pi/shared/runtime-values";
import {
  isStopReport,
  STOP_CONTROL_PROTOCOL,
  STOP_CONTROL_REGISTRY_KEY,
  STOP_CONTROL_REPORT_CHANNEL,
  STOP_CONTROL_RESUME_CHANNEL,
  STOP_CONTROL_REVOKE_CHANNEL,
  type StopReport,
} from "@choco-pi/shared/stop-control";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import subagentsExtension from "../src/index.ts";
import { setRequireExplicitModel } from "../src/invocation-config.ts";
import { MAX_DORMANT } from "../src/manager/contracts.ts";
import { USER_STOP_SETTLE_TIMEOUT_MS } from "../src/manager/state.ts";
import { NUDGE_HOLD_MS } from "../src/notification-gate.ts";
import { defaultReviewRoundsDir, ReviewRoundStore } from "../src/review-rounds.ts";
import {
  buildJournalData,
  type JournalAgentSnapshot,
  reduceJournal,
  SUBAGENT_JOURNAL_ENTRY,
} from "../src/revival-journal.ts";
import { reduceWorkflowJournal, type WorkflowJournalState } from "../src/workflow-journal.ts";
import { loadExtension, type LoadedExtension } from "./fixtures/load-extension.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { useProfileAgents } from "./fixtures/profile-agents.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import {
  cleanupProviders,
  createUsageLimitEnv,
  deferred,
  flush,
  type RunAgentOptions,
  type UsageLimitEnv,
} from "./usage-limit-fixture.ts";
import { waitFor } from "./wait-for.ts";

type BusValue = {} | null | undefined;
type BusHandler = (data: BusValue) => void;
type MessageContent = Parameters<ExtensionAPI["sendMessage"]>[0]["content"];

interface HeldRun {
  id: string;
  release(): void;
}

interface Step {
  id: string;
  subagent_type: string;
  prompt: string;
  needs?: string[];
}

interface ToolParams {
  agent_id?: string;
  prompt?: string;
  description?: string;
  subagent_type?: string;
  run_in_background?: boolean;
  workflow_id?: string;
  name?: string;
  work_task?: string;
  dynamic?: boolean;
  steps?: Step[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const step = (id: string, extra: Partial<Step> = {}): Step => ({
  id,
  subagent_type: "general-purpose",
  prompt: `do ${id}`,
  ...extra,
});

function textOf(content: MessageContent): string {
  if (isString(content)) return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function createBus() {
  const handlers = new Map<string, Set<BusHandler>>();
  return {
    on(channel: string, handler: BusHandler) {
      const set = handlers.get(channel) ?? new Set<BusHandler>();
      set.add(handler);
      handlers.set(channel, set);
      return () => {
        set.delete(handler);
      };
    },
    emit(channel: string, data: BusValue) {
      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
  };
}

class HeldRunner {
  readonly runs: HeldRun[] = [];
  private readonly sessions = new Map<string, AgentSession>();
  private readonly env: UsageLimitEnv;
  private readonly dir: string;

  constructor(env: UsageLimitEnv, dir: string) {
    this.env = env;
    this.dir = dir;
  }

  private hold(id: string, signal: AbortSignal | undefined): Promise<boolean> {
    return new Promise((resolve) => {
      this.runs.push({
        id,
        release: () => {
          resolve(signal?.aborted === true);
        },
      });
    });
  }

  private async open(options: RunAgentOptions): Promise<AgentSession> {
    const file = options.resumeSessionFile ?? join(this.dir, `child-${options.agentId}.jsonl`);
    await writeFile(file, '{"type":"session"}\n');
    const session = this.sessions.get(file) ?? (await this.env.childSession());
    session.sessionManager.getSessionFile = () => file;
    this.sessions.set(file, session);
    options.onSessionCreated?.(session);
    options.onTurnEnd?.(1);
    return session;
  }

  install(t: TestContext): void {
    const runner: AgentManagerRunner = {
      runAgent: async (_ctx, _type, _prompt, options) => {
        const session = await this.open(options);
        const aborted = await this.hold(options.agentId ?? "unknown", options.signal);
        return { responseText: aborted ? "" : "done", session, aborted, steered: false };
      },
      resumeAgent: async (session, _prompt, options) => {
        const aborted = await this.hold(session.sessionId, options?.signal);
        return { text: aborted ? "" : "done", aborted, steered: false };
      },
    };
    const setSink = ownMethod(AgentManager.prototype, "setJournalSink");
    t.mock.method(
      AgentManager.prototype,
      "setJournalSink",
      function (this: AgentManager, ...args: Parameters<AgentManager["setJournalSink"]>) {
        assert.equal(Reflect.set(this, "runner", runner), true);
        setSink.apply(this, args);
      },
    );
  }

  releaseAll(): void {
    for (const run of this.runs) run.release();
  }
}

function installLatch(t: TestContext) {
  const latch = { epoch: 0, closed: false };
  const previous = Object.getOwnPropertyDescriptor(globalThis, STOP_CONTROL_REGISTRY_KEY);
  Object.defineProperty(globalThis, STOP_CONTROL_REGISTRY_KEY, {
    value: { protocol: STOP_CONTROL_PROTOCOL, state: () => ({ ...latch }) },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, STOP_CONTROL_REGISTRY_KEY);
    else Object.defineProperty(globalThis, STOP_CONTROL_REGISTRY_KEY, previous);
  });
  return latch;
}

interface Host {
  t: TestContext;
  env: UsageLimitEnv;
  dir: string;
  sm: SessionManager;
  latch: ReturnType<typeof installLatch>;
  held: HeldRunner;
}

interface Session {
  bus: ReturnType<typeof createBus>;
  loaded: LoadedExtension;
  ctx: ExtensionContext;
  sent: string[];
  shutdown: (cause: string) => Promise<void>;
}

function driverOf({ latch, sm }: Host, { bus, loaded, ctx, sent, shutdown }: Session) {
  const root = sm.getSessionId();
  const reports: StopReport[] = [];
  bus.on(STOP_CONTROL_REPORT_CHANNEL, (data) => {
    assert.ok(isStopReport(data));
    reports.push(data);
  });

  async function tool(name: string, params: ToolParams): Promise<string> {
    const definition = loaded.tool(name);
    assert.ok(definition, name);
    const result = await definition.execute("call", params, undefined, undefined, toolContext(ctx));
    return textOf(result.content);
  }

  async function started(text: Promise<string>, label: RegExp): Promise<string> {
    const answer = await text;
    const id = label.exec(answer)?.[1];
    assert.ok(id, answer);
    return id;
  }

  const request = () => ({ requestId: `request-${reports.length}`, rootSessionId: root });
  const resumeStopped = (stoppedEpoch: number): StopReport["counts"] => {
    bus.emit(STOP_CONTROL_RESUME_CHANNEL, { ...request(), epoch: latch.epoch, stoppedEpoch });
    return reports.at(-1)?.counts;
  };
  return {
    sent,
    tool,
    shutdown,
    resumeStopped,
    stop() {
      if (!latch.closed) latch.epoch += 1;
      latch.closed = true;
      bus.emit(STOP_CONTROL_REVOKE_CHANNEL, { ...request(), epoch: latch.epoch, scope: "all" });
    },
    resumeWork() {
      const stoppedEpoch = latch.epoch;
      latch.epoch += 1;
      latch.closed = false;
      return resumeStopped(stoppedEpoch);
    },
    agent: (extra: ToolParams = {}) =>
      started(
        tool("Agent", {
          prompt: "long task",
          description: "long task",
          subagent_type: "general-purpose",
          run_in_background: true,
          ...extra,
        }),
        /Agent ID: (\S+)/,
      ),
    workflow: (steps: Step[], extra: ToolParams = {}) =>
      started(tool("workflow_run", { name: "wf", steps, ...extra }), /Workflow ID: (\S+)/),
  };
}

async function activateSession(host: Host, reason: string) {
  const { t, env, dir, sm, held } = host;
  const bus = createBus();
  const sent: string[] = [];
  const loaded = await loadExtension(subagentsExtension, {
    events: bus,
    registerCommand: () => undefined,
    registerMessageRenderer: () => undefined,
    appendEntry: (customType, data) => {
      sm.appendCustomEntry(customType, data);
    },
    sendMessage: (message) => {
      sent.push(textOf(message.content));
    },
    getSettings: () => ({}),
  });
  const base = env.context({ cwd: dir, sessionManager: sm });
  const ctx: ExtensionContext = {
    ...base,
    ui: env.base.ui,
    modelRegistry: env.base.modelRegistry,
    mode: "rpc",
    hasUI: false,
  };
  let open = true;
  const shutdown = async (cause: string): Promise<void> => {
    open = false;
    await loaded.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: cause });
  };
  t.after(async () => {
    held.releaseAll();
    await flush();
    if (open) await shutdown("quit");
    held.releaseAll();
  });
  await loaded.handlers.get("session_start")?.({ type: "session_start", reason }, ctx);

  return driverOf(host, { bus, loaded, ctx, sent, shutdown });
}

async function setup(t: TestContext) {
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
    cleanupProviders();
  });
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-stop-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sm = SessionManager.create(dir, join(dir, "sessions"));
  const root = sm.getSessionId();
  const latch = installLatch(t);
  const held = new HeldRunner(env, dir);
  held.install(t);
  setRequireExplicitModel(false);
  const host: Host = { t, env, dir, sm, latch, held };

  const { runs } = held;
  return {
    runs,
    root,
    latch,
    seed(agent: JournalAgentSnapshot) {
      const data = buildJournalData({ rootSessionId: root, suspended: false, agent });
      sm.appendCustomEntry(SUBAGENT_JOURNAL_ENTRY, data);
    },
    activate: (reason = "startup") => activateSession(host, reason),
    async started(count: number) {
      await waitFor(() => runs.length >= count, `${count} runs started`);
      await flush();
      assert.equal(runs.length, count);
    },
    release(index: number) {
      const run = runs[index];
      assert.ok(run, `run ${index}`);
      run.release();
    },
    savedAgent(id: string): JournalAgentSnapshot {
      const saved = reduceJournal(sm.getEntries(), root).get(id)?.agent;
      assert.ok(saved);
      return saved;
    },
    savedWorkflow(id: string): WorkflowJournalState {
      const saved = reduceWorkflowJournal(sm.getEntries(), root).get(id);
      assert.ok(saved);
      return saved;
    },
  };
}

async function quiet(): Promise<void> {
  await sleep(100);
  await flush();
}

test("/resume-work before the stopped run has wound down resumes the agent once", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const id = await a.agent();
  await s.started(1);

  a.stop();
  assert.equal(a.resumeWork()?.agents, 1);
  a.resumeStopped(1);
  await quiet();
  assert.equal(s.runs.length, 1, "the old run still owns the agent");

  s.release(0);
  await s.started(2);
  assert.equal(s.savedAgent(id).status, "running");
  assert.equal(s.savedAgent(id).stoppedEpoch, undefined);
});

test("/resume-work before the stopped step has wound down resumes the workflow", async (t) => {
  for (const dynamic of [false, true]) {
    await t.test(dynamic ? "dynamic" : "static", async (t) => {
      const s = await setup(t);
      const a = await s.activate();
      const id = await a.workflow([step("one")], { dynamic });
      await s.started(1);

      a.stop();
      assert.equal(a.resumeWork()?.workflows, 1);
      a.resumeStopped(1);
      await quiet();
      s.release(0);
      await s.started(2);
      assert.equal(s.savedWorkflow(id).settled, undefined);
      assert.equal(s.savedWorkflow(id).steps.get("one")?.status, "running");
    });
  }
});

test("stopped work that never winds down is reported by name", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent();
  await s.started(1);
  const workflow = await a.workflow([step("one")]);
  await s.started(2);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  a.stop();
  a.resumeWork();
  await flush();
  const reported = (id: string) =>
    a.sent.filter((text) => text.includes(id) && text.includes("could not be resumed")).length;
  assert.equal(reported(agent) + reported(workflow), 0);
  t.mock.timers.tick(USER_STOP_SETTLE_TIMEOUT_MS);
  await waitFor(() => reported(agent) > 0 && reported(workflow) > 0, "both reports");
  t.mock.timers.reset();
  assert.deepEqual([reported(agent), reported(workflow)], [1, 1]);
  assert.equal(s.runs.length, 2);
});

test("a workflow resumed inside the notice delay sends no stale cancelled notice", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const id = await a.workflow([step("one")]);
  await s.started(1);
  a.stop();
  s.release(0);
  await waitFor(() => s.savedWorkflow(id).settled !== undefined, "the workflow settled");
  a.resumeWork();
  await s.started(2);

  const notices = () => a.sent.filter((text) => text.includes("<workflow-notification>"));
  await sleep(NUDGE_HOLD_MS * 2);
  assert.deepEqual(notices(), []);
  assert.equal(s.savedWorkflow(id).notified, false);

  s.release(1);
  await waitFor(() => s.savedWorkflow(id).notified, "the final notice");
  assert.equal(notices().length, 1);
  assert.match(notices()[0] ?? "", /<status>completed<\/status>/);
});

for (const [moment, cancelAt] of [
  ["after the step wound down", 1],
  ["while the step winds down", 0],
  ["while /resume-work waits", 2],
] as const) {
  test(`workflow_cancel ${moment} survives /resume-work`, async (t) => {
    const s = await setup(t);
    const a = await s.activate();
    const id = await a.workflow([step("one")]);
    await s.started(1);
    a.stop();
    if (cancelAt === 1) {
      s.release(0);
      await waitFor(() => s.savedWorkflow(id).settled !== undefined, "the workflow settled");
    }
    if (cancelAt === 2) a.resumeWork();
    assert.match(await a.tool("workflow_cancel", { workflow_id: id }), /"status": "cancelled"/);
    if (cancelAt !== 2) assert.equal(a.resumeWork()?.workflows, 0);
    s.release(0);
    await quiet();
    assert.equal(s.runs.length, 1);
    assert.equal(s.savedWorkflow(id).settled?.status, "cancelled");
  });
}

test("/stop straight after /resume-work keeps the agent and workflow resumable", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent();
  await s.started(1);
  const workflow = await a.workflow([step("one"), step("two", { needs: ["one"] })]);
  await s.started(2);
  a.stop();
  s.release(0);
  s.release(1);
  await waitFor(() => s.savedWorkflow(workflow).settled !== undefined, "the workflow settled");

  a.resumeWork();
  a.stop();
  await quiet();
  assert.equal(s.runs.length, 2, "nothing starts while stopped");
  assert.equal(s.savedWorkflow(workflow).settled?.status, "cancelled");
  assert.equal(s.savedAgent(agent).status, "stopped");

  assert.deepEqual(a.resumeWork(), { agents: 1, workflows: 1 });
  await s.started(4);
  assert.equal(s.savedAgent(agent).status, "running");
  assert.equal(s.savedWorkflow(workflow).settled, undefined);
});

test("/stop and /resume-work again while the first resume still waits resume each target once", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent();
  await s.started(1);
  const workflow = await a.workflow([step("one")]);
  await s.started(2);
  a.stop();
  a.resumeWork();
  await flush();
  a.stop();
  assert.deepEqual(a.resumeWork(), { agents: 1, workflows: 1 });
  s.release(0);
  s.release(1);
  await s.started(4);
  await quiet();
  assert.equal(s.runs.length, 4);
  assert.equal(s.savedAgent(agent).status, "running");
  assert.equal(s.savedWorkflow(workflow).settled, undefined);
  assert.deepEqual(
    a.sent.filter((text) => text.includes("could not be resumed")),
    [],
  );
});

test("a reload while /resume-work waits continues the acknowledged work in the new runtime", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent();
  await s.started(1);
  const workflow = await a.workflow([step("one")]);
  await s.started(2);
  a.stop();
  a.resumeWork();
  await flush();
  await a.shutdown("reload");
  s.release(0);
  s.release(1);
  await quiet();
  assert.equal(s.runs.length, 2, "the closed runtime starts nothing");

  await s.activate("reload");
  await s.started(4);
  assert.equal(s.savedAgent(agent).status, "running");
  assert.equal(s.savedWorkflow(workflow).settled, undefined);
});

test("/stop while saved agents are being reopened leaves them for the next /resume-work", async (t) => {
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent();
  await s.started(1);
  a.stop();
  s.release(0);
  await quiet();
  await a.shutdown("reload");

  const b = await s.activate("reload");
  const revive = ownMethod(AgentManager.prototype, "reviveFromJournal");
  let reopening = 0;
  t.mock.method(
    AgentManager.prototype,
    "reviveFromJournal",
    function (this: AgentManager, ...args: Parameters<AgentManager["reviveFromJournal"]>) {
      const pass = revive.apply(this, args);
      reopening += 1;
      if (reopening === 1) b.stop();
      return pass;
    },
  );
  assert.equal(b.resumeWork()?.agents, 1);
  await waitFor(() => reopening === 1, "the saved agent is being reopened");
  await quiet();
  assert.equal(s.runs.length, 1);
  assert.equal(s.savedAgent(agent).status, "stopped");

  assert.equal(b.resumeWork()?.agents, 1);
  await s.started(2);
  assert.equal(s.savedAgent(agent).status, "running");
});

test("workflow_update keeps work_task, so a review step still runs after a reload", async (t) => {
  await useProfileAgents(t);
  const s = await setup(t);
  const a = await s.activate();
  const id = await a.workflow(
    [
      step("one", { subagent_type: "implementer" }),
      step("review", { subagent_type: "reviewer", needs: ["one"] }),
    ],
    { work_task: "unit-x", dynamic: true },
  );
  await s.started(1);
  const three = step("three", { subagent_type: "implementer", needs: ["review"] });
  assert.match(await a.tool("workflow_update", { workflow_id: id, steps: [three] }), /three/);
  assert.equal(s.savedWorkflow(id).definition.work_task, "unit-x");
  assert.equal(s.savedWorkflow(id).definition.dynamic, true);

  const closing = a.shutdown("reload");
  s.release(0);
  await closing;
  await s.activate("reload");
  await s.started(2);
  s.release(1);
  await s.started(3);
  assert.equal(s.savedWorkflow(id).steps.get("review")?.status, "running");
});

function holdAdmissions(t: TestContext) {
  const admit = ownMethod(ReviewRoundStore.prototype, "admit");
  const gates = [deferred<void>(), deferred<void>()];
  let requests = 0;
  t.mock.method(
    ReviewRoundStore.prototype,
    "admit",
    async function (this: ReviewRoundStore, ...args: Parameters<ReviewRoundStore["admit"]>) {
      const gate = gates[requests];
      requests += 1;
      await gate?.promise;
      return admit.apply(this, args);
    },
  );
  return {
    gates,
    requested: (count: number) => waitFor(() => requests >= count, `${count} admissions requested`),
  };
}

test("a review resume overtaken by /stop and /resume-work starts one run and spends one round", async (t) => {
  await useProfileAgents(t);
  const s = await setup(t);
  const a = await s.activate();
  const agent = await a.agent({ subagent_type: "reviewer", work_task: "unit-x" });
  await s.started(1);
  a.stop();
  s.release(0);
  await quiet();

  const { gates, requested } = holdAdmissions(t);
  a.resumeWork();
  await requested(1);
  a.stop();
  assert.equal(a.resumeWork()?.agents, 1);
  await quiet();

  gates[0]?.resolve();
  await quiet();
  for (const run of s.runs) run.release();
  await quiet();
  gates[1]?.resolve();
  await quiet();
  assert.equal(s.runs.length, 2);
  assert.equal(s.savedAgent(agent).stoppedEpoch, undefined);
  const rounds = await new ReviewRoundStore(defaultReviewRoundsDir()).summary(s.root);
  assert.match(rounds, /"unit-x": 2\//);
  assert.equal(
    a.sent.some((text) => text.includes("could not be resumed")),
    false,
  );
});

test("a second /stop moves a stopped agent that the dormant cache no longer holds", async (t) => {
  const s = await setup(t);
  const saved = (id: string, extra: Partial<JournalAgentSnapshot>): JournalAgentSnapshot => ({
    id,
    type: "general-purpose",
    description: id,
    depth: 1,
    status: "completed",
    options: { isBackground: true },
    revivals: 0,
    resultConsumed: true,
    ...extra,
  });
  s.seed(saved("evicted", { status: "stopped", stoppedEpoch: 1, prompt: "long task" }));
  for (let index = 0; index < MAX_DORMANT; index++) s.seed(saved(`finished-${index}`, {}));
  s.latch.epoch = 1;
  s.latch.closed = true;

  const a = await s.activate();
  assert.equal(a.resumeWork()?.agents, 1);
  a.stop();
  await quiet();
  assert.equal(s.runs.length, 0);
  assert.equal(s.savedAgent("evicted").stoppedEpoch, 3);
  assert.equal(a.resumeWork()?.agents, 1);
  await s.started(1);
  assert.equal(s.savedAgent("evicted").status, "running");
});

for (const origin of ["live", "saved", "new"] as const) {
  test(`a workflow review step (${origin} agent) overtaken by /stop and /resume-work starts once`, async (t) => {
    await useProfileAgents(t);
    const s = await setup(t);
    let a = await s.activate();
    const begin = () =>
      a.workflow([step("review", { subagent_type: "reviewer" })], { work_task: "unit-x" });
    let workflow = "";
    if (origin !== "new") {
      workflow = await begin();
      await s.started(1);
      a.stop();
      s.release(0);
      await waitFor(() => s.savedWorkflow(workflow).settled !== undefined, "the workflow settled");
    }
    if (origin === "saved") {
      await a.shutdown("reload");
      a = await s.activate("reload");
    }
    const { gates, requested } = holdAdmissions(t);
    if (origin === "new") workflow = await begin();
    else a.resumeWork();
    await requested(1);
    a.stop();
    assert.equal(a.resumeWork()?.workflows, 1);
    gates[0]?.resolve();
    await quiet();
    for (const run of s.runs) run.release();
    await requested(2);
    gates[1]?.resolve();
    await waitFor(
      () => s.savedWorkflow(workflow).steps.get("review")?.agentId !== undefined,
      "the review step started",
    );
    await quiet();
    const expected = origin === "new" ? 1 : 2;
    assert.equal(s.runs.length, expected);
    assert.equal(s.savedWorkflow(workflow).steps.get("review")?.status, "running");
    const rounds = await new ReviewRoundStore(defaultReviewRoundsDir()).summary(s.root);
    assert.match(rounds, new RegExp(`"unit-x": ${expected}/`));
  });
}
