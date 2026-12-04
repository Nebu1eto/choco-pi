import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/agent-manager.ts";
import { registerAgents } from "../src/agent-types.ts";
import subagentsExtension from "../src/index.ts";
import {
  assignIndexedHandle,
  handleBase,
  handleSlug,
  resolveWorkflowChildAlias,
} from "../src/mention.ts";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import { publishTerminalResult } from "../src/result-read.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.ts";
import type { AgentRecord, ScheduledSubagent } from "../src/types.ts";
import { mentionRoster } from "../src/ui/agent-mention.ts";
import { loadExtensionHost } from "./fixtures/extension-host.ts";
import { makeAssistantMessage } from "./fixtures/messages.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { createUsageLimitEnv } from "./usage-limit-fixture.ts";
import { modellessHost, type SdkHost } from "./sdk-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";

function stubSession(session: AgentSession): AgentSession {
  session.prompt = (prompt: string) =>
    promiseFrom(() => {
      session.messages.push(
        makeAssistantMessage({ content: [{ type: "text", text: `reply:${prompt}` }] }),
      );
    });
  session.subscribe = () => () => {};
  session.abort = () => Promise.resolve();
  session.clearQueue = () => ({ steering: [], followUp: [] });
  session.dispose = () => {};
  session.sessionManager.getSessionId = () => "workflow-naming-session";
  return session;
}

function completeImmediately(session: AgentSession) {
  return (_id: string, record: AgentRecord) => {
    record.status = "completed";
    record.completedAt = Date.now();
    record.session = session;
    record.sessionFile = `/tmp/${record.id}.jsonl`;
    publishTerminalResult(record);
    record.promise = Promise.resolve("");
  };
}

interface StubbedManager {
  manager: AgentManager;
  host: SdkHost;
}

async function stubbedManager(t: TestContext): Promise<StubbedManager> {
  const host = await modellessHost(t);
  const manager = new AgentManager(undefined, 8);
  Object.defineProperty(manager, "startAgent", {
    value: completeImmediately(stubSession(host.session)),
  });
  return { manager, host };
}

function spawnStub(
  { manager, host }: StubbedManager,
  type: string,
  prompt: string,
  options: Parameters<AgentManager["spawn"]>[4],
): string {
  return manager.spawn(host.pi, host.ctx, type, prompt, options);
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

test("resolveWorkflowChildAlias derives 1-based indices and non-doubled short-word aliases", () => {
  assert.equal(handleSlug("  ---  "), "");
  assert.equal(handleBase("Write_SFH"), "write_sfh");

  const taken = new Set<string>(["write-sfh"]);
  assert.equal(assignIndexedHandle("write-sfh", taken), "write-sfh-1");
  taken.add("write-sfh-1");
  assert.equal(resolveWorkflowChildAlias("write-sfh", undefined, taken), "write-sfh-2");
  assert.equal(resolveWorkflowChildAlias("write-sfh", "   ", taken), "write-sfh-2");
  assert.equal(resolveWorkflowChildAlias("write-sfh", "write-sfh", taken), "write-sfh-2");

  assert.equal(resolveWorkflowChildAlias("write-sfh", "api-docs", taken), "write-sfh-api-docs");
  taken.add("write-sfh-api-docs");
  assert.equal(resolveWorkflowChildAlias("write-sfh", "api-docs", taken), "write-sfh-api-docs-2");
  assert.equal(
    resolveWorkflowChildAlias("write-sfh", "write-sfh-schema", taken),
    "write-sfh-schema",
  );

  const longStep = "a".repeat(64);
  assert.equal(
    resolveWorkflowChildAlias(longStep, "check", new Set([longStep])),
    `${longStep}-1`,
    "falls back to a 1-based index when max handle length swallows the word suffix",
  );
});

test("workflow steps use step id as alias and scope nested children and resumes under it", async (t) => {
  const stubbed = await stubbedManager(t);
  const { manager } = stubbed;
  try {
    const stepId = spawnStub(stubbed, "general", "write sfh", {
      description: "Workflow: novaid-docs",
      name: "write-sfh",
      workflowId: "wf-1",
      workflowStepId: "write-sfh",
      isBackground: false,
    });
    const stepRecord = manager.getRecord(stepId);
    assert.ok(stepRecord);
    assert.equal(stepRecord.alias, "write-sfh");

    const roster = mentionRoster(manager, [{ name: "general", description: "General" }]);
    const target = roster.find((item) => item.kind === "record" && item.record.id === stepId);
    assert.ok(target);
    assert.equal(target.handle, "write-sfh");

    const child1 = spawnStub(stubbed, "general", "child 1", {
      description: "first child",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const child2 = spawnStub(stubbed, "general", "child 2", {
      description: "second child",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const namedChild = spawnStub(stubbed, "general", "api check", {
      description: "api docs",
      name: "api-docs",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const prePrefixedChild = spawnStub(stubbed, "general", "schema", {
      description: "schema",
      name: "write-sfh-schema",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const grandchild = spawnStub(stubbed, "general", "grandchild", {
      description: "grandchild",
      parentAgentId: namedChild,
      depth: 3,
      isBackground: false,
    });

    assert.equal(manager.getRecord(child1)?.alias, "write-sfh-1");
    assert.equal(manager.getRecord(child2)?.alias, "write-sfh-2");
    assert.equal(manager.getRecord(namedChild)?.alias, "write-sfh-api-docs");
    assert.equal(manager.getRecord(prePrefixedChild)?.alias, "write-sfh-schema");
    assert.equal(manager.getRecord(grandchild)?.alias, "write-sfh-3");

    const resumed = await manager.resume(namedChild, "refine", undefined, { name: "review" });
    assert.ok(resumed);
    assert.equal(resumed.alias, "write-sfh-review");
    const resumedSame = await manager.resume(namedChild, "again", undefined, { name: "review" });
    assert.ok(resumedSame);
    assert.equal(resumedSame.alias, "write-sfh-review");

    const secondStepId = spawnStub(stubbed, "general", "second run", {
      description: "Workflow: novaid-docs-2",
      name: "write-sfh",
      workflowId: "wf-2",
      workflowStepId: "write-sfh",
      isBackground: false,
    });
    assert.equal(manager.getRecord(secondStepId)?.alias, "write-sfh-4");
    const secondStepChild = spawnStub(stubbed, "general", "sub", {
      description: "second step child",
      parentAgentId: secondStepId,
      depth: 2,
      isBackground: false,
    });
    assert.equal(manager.getRecord(secondStepChild)?.alias, "write-sfh-4-1");
  } finally {
    manager.dispose();
  }
});

test("workflow_run spawns steps with step id alias and workflow name description", async (t) => {
  registerAgents(new Map());
  const host = await loadExtensionHost(t, subagentsExtension, {
    sessionId: "wf-root-session",
    cwd: "/tmp/choco-pi-workflow-run-alias-test",
    overrides: {
      events: { emit: () => {}, on: () => () => {} },
      appendEntry: () => {},
      sendMessage: () => {},
    },
  });
  const managers: AgentManager[] = [];
  const startAgent = completeImmediately(stubSession(host.session));
  const spawn = ownMethod(AgentManager.prototype, "spawn");
  t.mock.method(
    AgentManager.prototype,
    "spawn",
    function (this: AgentManager, ...args: Parameters<AgentManager["spawn"]>) {
      if (!managers.includes(this)) managers.push(this);
      Object.defineProperty(this, "startAgent", { value: startAgent, configurable: true });
      return spawn.apply(this, args);
    },
  );
  await host.start();
  const runTool = host.tool("workflow_run");
  const resultTool = host.tool("get_workflow_result");
  assert.ok(runTool);
  assert.ok(resultTool);
  const ctx = toolContext(host.ctx);

  try {
    const startResult = await runTool.execute(
      "call-wf",
      {
        name: "novaid-docs",
        steps: [
          { id: "write-sfh", subagent_type: "general-purpose", prompt: "write sfh" },
          { id: "facts-code", subagent_type: "general-purpose", prompt: "gather facts" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    const text = textOf(startResult);
    const idMatch = /Workflow ID: (\S+)/.exec(text);
    assert.ok(idMatch, `expected Workflow ID in tool result, got: ${text}`);
    const finalResult = await resultTool.execute(
      "wait-wf",
      { workflow_id: idMatch[1], wait: true },
      undefined,
      undefined,
      ctx,
    );
    assert.match(textOf(finalResult), /"status": "completed"/);
    const agents = managers.flatMap((manager) => manager.listAgents());
    const sfh = agents.find((record) => record.workflowStepId === "write-sfh");
    const facts = agents.find((record) => record.workflowStepId === "facts-code");
    assert.ok(sfh);
    assert.ok(facts);
    assert.equal(sfh.alias, "write-sfh");
    assert.equal(sfh.description, "Workflow: novaid-docs");
    assert.equal(facts.alias, "facts-code");
    assert.equal(facts.description, "Workflow: novaid-docs");
  } finally {
    await host.shutdown();
  }
});

test("nested Agent tool guides workflow children to use short step-scoped labels", async (t) => {
  const env = await createUsageLimitEnv(["anthropic"]);
  t.after(() => {
    env.dispose();
  });
  const workflowParent: AgentRecord = {
    id: "wf-step-agent",
    type: "general-purpose",
    handle: "general-purpose",
    alias: "write-sfh",
    workflowId: "wf-1",
    workflowStepId: "write-sfh",
    description: "Workflow: docs",
    status: "running",
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
  };
  const manager: NestedAgentManager = {
    spawn: () => "child",
    spawnAndWait: () => assert.fail("unexpected"),
    getRecord: (id: string) => (id === workflowParent.id ? workflowParent : undefined),
    listAgents: () => [workflowParent],
    getActiveCount: () => 1,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
  };
  const [agentTool] = await createNestedSubagentTools({
    manager,
    pi: env.pi,
    parentAgentId: workflowParent.id,
    depth: 1,
    maxSubagentDepth: 3,
    allowedSubagents: "all",
    configCwd: "/tmp/choco-pi-workflow-nested-desc-test",
  });
  const schemaText = JSON.stringify(agentTool.parameters);
  assert.match(schemaText, /@write-sfh-<words>/);
  assert.match(schemaText, /@write-sfh-<1-based-index>/);
});

test("SubagentScheduler passes job.name as the spawned agent alias", async (t) => {
  const { manager, host } = await stubbedManager(t);
  const scheduler = new SubagentScheduler();
  const job: ScheduledSubagent = {
    id: "job-1",
    name: "nightly-audit",
    description: "Run nightly audit",
    schedule: "10ms",
    scheduleType: "interval",
    intervalMs: 10,
    subagent_type: "general-purpose",
    prompt: "audit",
    enabled: true,
    createdAt: new Date().toISOString(),
    runCount: 0,
  };
  const storeDir = await mkdtemp(join(tmpdir(), "workflow-naming-schedule-"));
  t.after(() => rm(storeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const store = await ScheduleStore.open(resolveStorePath(storeDir, "workflow-naming-root"));
  assert.equal(await store.add(job), true);
  try {
    scheduler.start(host.pi, host.ctx, manager, store);
    const deadline = Date.now() + 1_000;
    while (manager.listAgents().length === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    const agents = manager.listAgents();
    assert.ok(agents.length >= 1);
    assert.equal(agents[0]?.alias, "nightly-audit");
  } finally {
    scheduler.stop();
    manager.dispose();
  }
});
