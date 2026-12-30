import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
import subagentsExtension from "../src/index.ts";
import { setRequireExplicitModel } from "../src/invocation-config.ts";
import { NUDGE_HOLD_MS } from "../src/notification-gate.ts";
import {
  SUBAGENT_JOURNAL_ENTRY,
  type SubagentJournalData,
  subagentJournalDataValidator,
} from "../src/revival-journal.ts";
import {
  loadExtension,
  type LoadedExtension,
  type LoadedHandler,
} from "./fixtures/load-extension.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import {
  cleanupProviders,
  createUsageLimitEnv,
  type Deferred,
  deferred,
  type RunAgentOptions,
  type UsageLimitEnv,
} from "./usage-limit-fixture.ts";
import { waitFor } from "./wait-for.ts";
import { isString } from "@choco-pi/shared/runtime-values";
import type { WorkflowStepDefinition } from "../src/workflow.ts";

interface SentMessage {
  customType: string;
  content: string;
}

interface PendingStep {
  id: string;
  settle: (outcome?: { text?: string; failure?: string }) => void;
}

interface ToolParams {
  agent_id?: string;
  workflow_id?: string;
  name?: string;
  dynamic?: boolean;
  finish?: boolean;
  steps?: WorkflowStepDefinition[];
  resume?: string;
  prompt?: string;
  description?: string;
  subagent_type?: string;
  run_in_background?: boolean;
}

interface Activation {
  sent: SentMessage[];
  start(reason?: string): Promise<void>;
  shutdown(reason?: string): Promise<void>;
  tool(name: string, params: ToolParams): Promise<string>;
}

function messageText(content: Parameters<ExtensionAPI["sendMessage"]>[0]["content"]): string {
  if (isString(content)) return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function journalEntriesOf(id: string, manager: SessionManager): SubagentJournalData[] {
  return manager
    .getEntries()
    .flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== SUBAGENT_JOURNAL_ENTRY) return [];
      return subagentJournalDataValidator.check(entry.data) ? [entry.data] : [];
    })
    .filter((data) => data.agent.id === id);
}

function taskNoticesFor(a: Activation, id: string): SentMessage[] {
  return a.sent.filter(
    (m) =>
      m.customType === "subagent-notification" && m.content.includes(`<task-id>${id}</task-id>`),
  );
}

function workflowNoticesFor(a: Activation, workflowId: string): SentMessage[] {
  return a.sent.filter(
    (m) =>
      m.customType === "subagent-notification" &&
      m.content.includes(`<workflow-id>${workflowId}</workflow-id>`),
  );
}

function extractWorkflowId(text: string): string {
  const match = /Workflow ID:\s+(\S+)/.exec(text);
  assert.ok(match?.[1], `missing workflow id in: ${text}`);
  return match[1];
}

class WorkflowResumeHarness {
  readonly pending: PendingStep[] = [];
  readonly aborted: string[] = [];
  readonly startedIds: string[] = [];
  private readonly readiness = new Map<string, Deferred<void>>();
  private readonly started = new Map<string, number>();
  private readonly managers: AgentManager[] = [];
  private readonly childSessions = new Map<string, AgentSession>();
  private readonly sessionToAgent = new Map<AgentSession, string>();
  private readonly t: TestContext;
  private readonly env: UsageLimitEnv;
  private readonly dir: string;
  readonly sm: SessionManager;

  constructor(t: TestContext, env: UsageLimitEnv, dir: string, sm: SessionManager) {
    this.t = t;
    this.env = env;
    this.dir = dir;
    this.sm = sm;
  }

  readySlot(id: string, run: number): Deferred<void> {
    const key = `${id}:${run}`;
    let slot = this.readiness.get(key);
    if (slot === undefined) {
      slot = deferred<void>();
      this.readiness.set(key, slot);
    }
    return slot;
  }

  async childFile(name: string): Promise<string> {
    const file = join(this.dir, name);
    await writeFile(file, "{}\n", "utf8");
    return file;
  }

  finish(id: string, outcome?: { text?: string; failure?: string }): void {
    const entry = this.pending.findLast((item) => item.id === id);
    assert.ok(entry, `pending run ${id}`);
    this.pending.splice(this.pending.indexOf(entry), 1);
    entry.settle(outcome);
  }

  finishAll(): void {
    while (this.pending.length > 0) {
      this.pending.shift()?.settle();
    }
  }

  private async childSessionFor(id: string, file: string): Promise<AgentSession> {
    let session = this.childSessions.get(file);
    if (session === undefined) {
      session = await this.env.childSession();
      session.sessionManager.getSessionFile = () => file;
      this.childSessions.set(file, session);
    }
    this.sessionToAgent.set(session, id);
    return session;
  }

  private async runAgent(options: RunAgentOptions) {
    const id = options.agentId ?? "unknown";
    this.startedIds.push(id);
    const ordinal = (this.started.get(id) ?? 0) + 1;
    this.started.set(id, ordinal);
    const file = options.resumeSessionFile ?? (await this.childFile(`child-${id}.jsonl`));
    const live = await this.childSessionFor(id, file);
    options.onSessionCreated?.(live);
    options.onTurnEnd?.(1);
    return new Promise<{
      responseText: string;
      session: AgentSession;
      aborted: boolean;
      steered: boolean;
      failure?: string;
    }>((resolve) => {
      let settled = false;
      const done = (outcome?: { text?: string; failure?: string }, aborted = false) => {
        if (settled) return;
        settled = true;
        resolve({
          responseText: aborted ? "" : (outcome?.text ?? `run-${ordinal}-output`),
          session: live,
          aborted,
          steered: false,
          failure: outcome?.failure,
        });
      };
      const onAbort = () => {
        this.aborted.push(id);
        done(undefined, true);
      };
      if (options.signal?.aborted === true) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.push({
        id,
        settle: (outcome) => {
          done(outcome, false);
        },
      });
      this.readySlot(id, ordinal).resolve();
    });
  }

  private resumeAgent(session: AgentSession, signal: AbortSignal | undefined) {
    const id = this.sessionToAgent.get(session) ?? "unknown";
    const ordinal = (this.started.get(id) ?? 0) + 1;
    this.started.set(id, ordinal);
    return new Promise<{
      text: string;
      failure?: string;
      aborted?: boolean;
      steered?: boolean;
    }>((resolve) => {
      let settled = false;
      const done = (outcome?: { text?: string; failure?: string }, aborted = false) => {
        if (settled) return;
        settled = true;
        resolve({
          text: aborted ? "" : (outcome?.text ?? `resumed-${ordinal}-output`),
          failure: outcome?.failure,
          aborted,
          steered: false,
        });
      };
      const onAbort = () => {
        this.aborted.push(id);
        done(undefined, true);
      };
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.push({
        id,
        settle: (outcome) => {
          done(outcome, false);
        },
      });
      this.readySlot(id, ordinal).resolve();
    });
  }

  installRunner(): void {
    const runner: AgentManagerRunner = {
      runAgent: (_ctx, _type, _prompt, options) => this.runAgent(options),
      resumeAgent: (session, _prompt, options) => this.resumeAgent(session, options?.signal),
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

  async activate(): Promise<Activation> {
    let open = false;
    let handlers = new Map<string, LoadedHandler>();
    this.t.after(async () => {
      if (!open) return;
      this.finishAll();
      await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
    });
    const sent: SentMessage[] = [];
    const loaded: LoadedExtension = await loadExtension(subagentsExtension, {
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      appendEntry: (customType, data) => {
        this.sm.appendCustomEntry(customType, data);
      },
      sendMessage: (message) => {
        sent.push({ customType: message.customType, content: messageText(message.content) });
      },
      getSettings: () => ({}),
    });
    handlers = loaded.handlers;
    const base = this.env.context({ sessionManager: this.sm });
    const ctx: ExtensionContext = {
      ...base,
      mode: "rpc",
      hasUI: false,
      ui: this.env.base.ui,
      sessionManager: this.sm,
      modelRegistry: base.modelRegistry,
    };
    return {
      sent,
      async start(reason = "startup") {
        const handler = handlers.get("session_start");
        assert.ok(handler);
        open = true;
        await handler({ type: "session_start", reason }, ctx);
      },
      async shutdown(reason = "quit") {
        const handler = handlers.get("session_shutdown");
        assert.ok(handler);
        open = false;
        await handler({ type: "session_shutdown", reason });
      },
      async tool(name, params) {
        const tool = loaded.tool(name);
        assert.ok(tool, `tool ${name}`);
        const result = await tool.execute(
          "test-call",
          params,
          undefined,
          undefined,
          toolContext(ctx),
        );
        const first = result.content[0];
        return first?.type === "text" ? first.text : "";
      },
    };
  }
}

async function setup(t: TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-wf-resume-agents-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  await symlink(
    join(import.meta.dirname, "..", "..", "..", "profile", "agents"),
    join(agentDir, "agents"),
  );
  setRequireExplicitModel(false);
  t.after(() => {
    setRequireExplicitModel(true);
  });
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
  });
  t.after(() => {
    cleanupProviders();
  });
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-wf-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sm = SessionManager.create(dir, join(dir, "sessions"));
  const harness = new WorkflowResumeHarness(t, env, dir, sm);
  harness.installRunner();
  return harness;
}

test("live Agent resume notifies and remains readable after dynamic workflow finishes", async (t) => {
  const h = await setup(t);
  const a = await h.activate();
  await a.start();

  const wfText = await a.tool("workflow_run", {
    name: "dyn-live",
    dynamic: true,
    steps: [{ id: "step-a", subagent_type: "general", prompt: "initial step" }],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "step-a started");
  const agentId = h.startedIds[0];
  assert.ok(agentId);
  await h.readySlot(agentId, 1).promise;

  h.finish(agentId, { text: "step-a-result" });
  await waitFor(
    () => taskNoticesFor(a, agentId).length === 1,
    "step-a notice",
    NUDGE_HOLD_MS + 500,
  );
  const firstRead = await a.tool("get_subagent_result", { agent_id: agentId });
  assert.match(firstRead, /step-a-result/);

  await a.tool("workflow_update", { workflow_id: workflowId, finish: true });
  await waitFor(
    () => workflowNoticesFor(a, workflowId).length === 1,
    "workflow finish notice",
    NUDGE_HOLD_MS + 500,
  );

  await a.tool("Agent", {
    resume: agentId,
    prompt: "follow-up live",
    description: "follow-up live",
    subagent_type: "general",
    run_in_background: true,
  });
  await h.readySlot(agentId, 2).promise;
  h.finish(agentId, { text: "live-resumed-result" });

  await waitFor(
    () => taskNoticesFor(a, agentId).length === 2,
    "live resumed task notice",
    NUDGE_HOLD_MS + 500,
  );
  const latest = journalEntriesOf(agentId, h.sm).at(-1);
  assert.equal(latest?.agent.resultConsumed, false);
  assert.equal(latest?.agent.options.workflowId, undefined);
  assert.equal(latest?.agent.options.workflowStepId, undefined);

  const resumedRead = await a.tool("get_subagent_result", { agent_id: agentId });
  assert.match(resumedRead, /live-resumed-result/);
  assert.doesNotMatch(resumedRead, /terminal_generation_already_consumed/);
});

test("dormant Agent resume notifies and remains readable after workflow finishes and reload", async (t) => {
  const h = await setup(t);
  const first = await h.activate();
  await first.start();

  const wfText = await first.tool("workflow_run", {
    name: "dyn-dormant",
    dynamic: true,
    steps: [{ id: "step-a", subagent_type: "general", prompt: "initial step" }],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "dormant test step-a started");
  const agentId = h.startedIds[0];
  assert.ok(agentId);
  await h.readySlot(agentId, 1).promise;

  h.finish(agentId, { text: "step-a-result" });
  await waitFor(
    () => taskNoticesFor(first, agentId).length === 1,
    "dormant test initial notice",
    NUDGE_HOLD_MS + 500,
  );
  await first.tool("get_subagent_result", { agent_id: agentId });
  await first.tool("workflow_update", { workflow_id: workflowId, finish: true });
  await waitFor(
    () => workflowNoticesFor(first, workflowId).length === 1,
    "dormant test workflow finish notice",
    NUDGE_HOLD_MS + 500,
  );
  await first.shutdown();

  const reopened = await h.activate();
  await reopened.start("reload");

  await reopened.tool("Agent", {
    resume: agentId,
    prompt: "follow-up dormant",
    description: "follow-up dormant",
    subagent_type: "general",
    run_in_background: true,
  });
  await h.readySlot(agentId, 2).promise;
  h.finish(agentId, { text: "dormant-resumed-result" });

  await waitFor(
    () => taskNoticesFor(reopened, agentId).length === 1,
    "dormant resumed task notice",
    NUDGE_HOLD_MS + 500,
  );
  const latest = journalEntriesOf(agentId, h.sm).at(-1);
  assert.equal(latest?.agent.resultConsumed, false);
  assert.equal(latest?.agent.options.workflowId, undefined);
  assert.equal(latest?.agent.options.workflowStepId, undefined);

  await reopened.shutdown();
  const third = await h.activate();
  await third.start("reload");
  const resumedRead = await third.tool("get_subagent_result", { agent_id: agentId });
  assert.match(resumedRead, /dormant-resumed-result/);
  assert.doesNotMatch(resumedRead, /terminal_generation_already_consumed/);
});

test("static workflow step does not double-notify, and a failed resumed run still notifies and is readable", async (t) => {
  const h = await setup(t);
  const a = await h.activate();
  await a.start();

  const wfText = await a.tool("workflow_run", {
    name: "static-wf",
    steps: [{ id: "step-s", subagent_type: "general", prompt: "static step" }],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "static step started");
  const agentId = h.startedIds[0];
  assert.ok(agentId);
  await h.readySlot(agentId, 1).promise;

  h.finish(agentId, { text: "static-done" });
  await waitFor(
    () => workflowNoticesFor(a, workflowId).length === 1,
    "static workflow finish notice",
    NUDGE_HOLD_MS + 500,
  );
  assert.equal(taskNoticesFor(a, agentId).length, 0);

  await a.tool("Agent", {
    resume: agentId,
    prompt: "resume after static",
    description: "resume after static",
    subagent_type: "general",
    run_in_background: true,
  });
  await h.readySlot(agentId, 2).promise;
  h.finish(agentId, { text: "partial", failure: "resumed failure boom" });

  await waitFor(
    () => taskNoticesFor(a, agentId).length === 1,
    "failed resumed task notice",
    NUDGE_HOLD_MS + 500,
  );
  const latest = journalEntriesOf(agentId, h.sm).at(-1);
  assert.equal(latest?.agent.resultConsumed, false);
  assert.equal(latest?.agent.options.workflowId, undefined);

  const resumedRead = await a.tool("get_subagent_result", { agent_id: agentId });
  assert.match(resumedRead, /resumed failure boom/);
  assert.doesNotMatch(resumedRead, /terminal_generation_already_consumed/);
});

test("resuming a step from a cancelled workflow still notifies and is readable", async (t) => {
  const h = await setup(t);
  const a = await h.activate();
  await a.start();

  const wfText = await a.tool("workflow_run", {
    name: "cancelled-wf",
    dynamic: true,
    steps: [
      { id: "step-a", subagent_type: "general", prompt: "first" },
      { id: "step-b", subagent_type: "general", prompt: "second", needs: ["step-a"] },
    ],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "cancel test step-a started");
  const stepAId = h.startedIds[0];
  assert.ok(stepAId);
  await h.readySlot(stepAId, 1).promise;
  h.finish(stepAId, { text: "step-a-ok" });
  await waitFor(() => h.startedIds.length === 2, "cancel test step-b started");
  const stepBId = h.startedIds[1];
  assert.ok(stepBId);
  await h.readySlot(stepBId, 1).promise;
  await waitFor(
    () => taskNoticesFor(a, stepAId).length === 1,
    "cancel test step-a notice",
    NUDGE_HOLD_MS + 500,
  );
  await a.tool("get_subagent_result", { agent_id: stepAId });

  await a.tool("workflow_cancel", { workflow_id: workflowId });
  await waitFor(
    () => workflowNoticesFor(a, workflowId).length === 1,
    "cancelled workflow notice",
    NUDGE_HOLD_MS + 500,
  );

  await a.tool("Agent", {
    resume: stepAId,
    prompt: "resume after cancel",
    description: "resume after cancel",
    subagent_type: "general",
    run_in_background: true,
  });
  await h.readySlot(stepAId, 2).promise;
  h.finish(stepAId, { text: "after-cancel-ok" });

  await waitFor(
    () => taskNoticesFor(a, stepAId).length === 2,
    "resumed after cancel notice",
    NUDGE_HOLD_MS + 500,
  );
  const resumedRead = await a.tool("get_subagent_result", { agent_id: stepAId });
  assert.match(resumedRead, /after-cancel-ok/);
});

test("resumed workflow agent interrupted by reload revives and delivers its completion notice", async (t) => {
  const h = await setup(t);
  const first = await h.activate();
  await first.start();

  const wfText = await first.tool("workflow_run", {
    name: "revive-resumed",
    dynamic: true,
    steps: [{ id: "step-a", subagent_type: "general", prompt: "initial" }],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "revive test step-a started");
  const stepAId = h.startedIds[0];
  assert.ok(stepAId);
  await h.readySlot(stepAId, 1).promise;

  h.finish(stepAId, { text: "step-a-done" });
  await waitFor(
    () => taskNoticesFor(first, stepAId).length === 1,
    "revive test step-a notice",
    NUDGE_HOLD_MS + 500,
  );
  await first.tool("get_subagent_result", { agent_id: stepAId });
  await first.tool("workflow_update", { workflow_id: workflowId, finish: true });
  await waitFor(
    () => workflowNoticesFor(first, workflowId).length === 1,
    "revive test workflow finish notice",
    NUDGE_HOLD_MS + 500,
  );

  await first.tool("Agent", {
    resume: stepAId,
    prompt: "independent follow-up",
    description: "independent follow-up",
    subagent_type: "general",
    run_in_background: true,
  });
  await h.readySlot(stepAId, 2).promise;
  await first.shutdown("reload");

  const reopened = await h.activate();
  await reopened.start("reload");
  await h.readySlot(stepAId, 3).promise;
  h.finish(stepAId, { text: "revived-after-reload-result" });

  await waitFor(
    () => taskNoticesFor(reopened, stepAId).length === 1,
    "revived resumed agent notice",
    NUDGE_HOLD_MS + 500,
  );
  const resumedRead = await reopened.tool("get_subagent_result", { agent_id: stepAId });
  assert.match(resumedRead, /revived-after-reload-result/);
});

test("static workflow step adopted after reload keeps workflow ownership and does not double-notify", async (t) => {
  const h = await setup(t);
  const first = await h.activate();
  await first.start();

  const wfText = await first.tool("workflow_run", {
    name: "adopt-static",
    steps: [{ id: "step-s", subagent_type: "general", prompt: "static adoptable" }],
  });
  const workflowId = extractWorkflowId(wfText);
  await waitFor(() => h.startedIds.length === 1, "adopt test step started");
  const agentId = h.startedIds[0];
  assert.ok(agentId);
  await h.readySlot(agentId, 1).promise;
  await first.shutdown("reload");

  const reopened = await h.activate();
  await reopened.start("reload");
  await h.readySlot(agentId, 2).promise;
  h.finish(agentId, { text: "adopted-done" });

  await waitFor(
    () => workflowNoticesFor(reopened, workflowId).length === 1,
    "adopted static workflow finish notice",
    NUDGE_HOLD_MS + 800,
  );
  await new Promise((resolve) => setTimeout(resolve, NUDGE_HOLD_MS + 100));
  assert.equal(taskNoticesFor(reopened, agentId).length, 0);
});
