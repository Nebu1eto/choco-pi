import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/agent-manager.ts";
import { registerAgents } from "../src/agent-types.ts";
import { installWorkflowManager } from "../src/extension/workflow-manager.ts";
import { installWorkflowTools } from "../src/extension/workflow-tools.ts";
import type { SubagentsRuntime } from "../src/extension/runtime.ts";
import {
  assignIndexedHandle,
  handleBase,
  handleSlug,
  resolveWorkflowChildAlias,
} from "../src/mention.ts";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import { publishTerminalResult } from "../src/result-read.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import type { ScheduleStore } from "../src/schedule-store.ts";
import type { AgentRecord, ScheduledSubagent } from "../src/types.ts";
import { mentionRoster } from "../src/ui/agent-mention.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { createUsageLimitEnv } from "./usage-limit-fixture.ts";

function partialFixture<T extends object>(fixture: Partial<T>): T {
  // SAFETY: Each test supplies the exact structural slice exercised by its subject.
  return fixture as T;
}

function sessionFixture(): AgentSession {
  const messages: AgentSession["messages"] = [];
  return partialFixture<AgentSession>({
    messages,
    async prompt(prompt: string) {
      messages.push(
        partialFixture<AssistantMessage>({
          role: "assistant",
          content: [{ type: "text", text: `reply:${prompt}` }],
          stopReason: "stop",
        }),
      );
    },
    subscribe: () => () => {},
    abort: async () => {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    dispose: () => {},
    sessionManager: partialFixture<AgentSession["sessionManager"]>({
      getSessionId: () => "workflow-naming-session",
    }),
  });
}

function stubbedManager(): AgentManager {
  const manager = new AgentManager(undefined, 8);
  Object.defineProperty(manager, "startAgent", {
    value: (_id: string, record: AgentRecord) => {
      record.status = "completed";
      record.completedAt = Date.now();
      record.session = sessionFixture();
      record.sessionFile = `/tmp/${record.id}.jsonl`;
      publishTerminalResult(record);
      record.promise = Promise.resolve("");
    },
  });
  return manager;
}

const stubPi = partialFixture<ExtensionAPI>({
  events: partialFixture<ExtensionAPI["events"]>({ emit: () => {} }),
});
const stubCtx = partialFixture<ExtensionContext>({});

function spawnStub(
  manager: AgentManager,
  type: string,
  prompt: string,
  options: Parameters<AgentManager["spawn"]>[4],
): string {
  return manager.spawn(stubPi, stubCtx, type, prompt, options);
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

test("workflow steps use step id as alias and scope nested children and resumes under it", async () => {
  const manager = stubbedManager();
  try {
    const stepId = spawnStub(manager, "general", "write sfh", {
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

    const child1 = spawnStub(manager, "general", "child 1", {
      description: "first child",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const child2 = spawnStub(manager, "general", "child 2", {
      description: "second child",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const namedChild = spawnStub(manager, "general", "api check", {
      description: "api docs",
      name: "api-docs",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const prePrefixedChild = spawnStub(manager, "general", "schema", {
      description: "schema",
      name: "write-sfh-schema",
      parentAgentId: stepId,
      depth: 2,
      isBackground: false,
    });
    const grandchild = spawnStub(manager, "general", "grandchild", {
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

    const secondStepId = spawnStub(manager, "general", "second run", {
      description: "Workflow: novaid-docs-2",
      name: "write-sfh",
      workflowId: "wf-2",
      workflowStepId: "write-sfh",
      isBackground: false,
    });
    assert.equal(manager.getRecord(secondStepId)?.alias, "write-sfh-4");
    const secondStepChild = spawnStub(manager, "general", "sub", {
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

test("workflow_run spawns steps with step id alias and workflow name description", async () => {
  registerAgents(new Map());
  const manager = stubbedManager();
  type WorkflowRunArgs = {
    name: string;
    steps: Array<{ id: string; subagent_type: string; prompt: string }>;
  };
  type WorkflowRunResult = { content: Array<{ type: string; text?: string }> };
  let runWorkflow:
    | ((args: WorkflowRunArgs, ctx: ExtensionToolContext) => Promise<WorkflowRunResult>)
    | undefined;
  const pi = partialFixture<ExtensionAPI>({
    events: partialFixture<ExtensionAPI["events"]>({ emit: () => {} }),
    appendEntry: () => {},
    sendMessage: () => {},
    registerTool(tool) {
      if (tool.name === "workflow_run") {
        runWorkflow = async (args, toolCtx) => {
          // SAFETY: workflow_run registers WorkflowDefinitionSchema parameters and accepts WorkflowRunArgs.
          const params = args as never;
          const result = await tool.execute("call-wf", params, undefined, undefined, toolCtx);
          // SAFETY: Every registered tool returns content blocks matching WorkflowRunResult.
          return result as WorkflowRunResult;
        };
      }
    },
  });
  const baseRt = partialFixture<SubagentsRuntime>({
    core: partialFixture<SubagentsRuntime["core"]>({ manager }),
    state: partialFixture<SubagentsRuntime["state"]>({ completionDeliveries: 0 }),
    agentActivity: new Map(),
    views: partialFixture<SubagentsRuntime["views"]>({
      fleet: partialFixture<SubagentsRuntime["views"]["fleet"]>({
        ensureTimer: () => {},
        update: () => {},
      }),
    }),
    revival: partialFixture<SubagentsRuntime["revival"]>({
      refreshAgentsForSession: async () => true,
    }),
    registry: partialFixture<SubagentsRuntime["registry"]>({
      admitReviewRound: async () => ({ kind: "none" }),
      ticketOf: () => undefined,
    }),
    notifications: partialFixture<SubagentsRuntime["notifications"]>({
      QUEUE_WAIT_POLL_MS: 5,
      scheduleNudge: () => {},
      cancelNudge: () => {},
      emitLifecycle: () => {},
    }),
  });
  const workflowRuntime = installWorkflowManager(pi, baseRt);
  const rt = partialFixture<SubagentsRuntime>({
    ...baseRt,
    workflowRuntime,
  });
  installWorkflowTools(pi, rt);

  assert.ok(runWorkflow);
  const ctx = toolContext(
    partialFixture<ExtensionContext>({
      cwd: "/tmp/choco-pi-workflow-run-alias-test",
      sessionManager: partialFixture<ExtensionContext["sessionManager"]>({
        getSessionId: () => "wf-root-session",
      }),
      modelRegistry: partialFixture<ExtensionContext["modelRegistry"]>({
        getAvailable: () => [],
      }),
      ui: partialFixture<ExtensionContext["ui"]>({ notify: () => {} }),
    }),
  );

  try {
    const startResult = await runWorkflow(
      {
        name: "novaid-docs",
        steps: [
          { id: "write-sfh", subagent_type: "general-purpose", prompt: "write sfh" },
          { id: "facts-code", subagent_type: "general-purpose", prompt: "gather facts" },
        ],
      },
      ctx,
    );
    const text = startResult.content[0]?.text ?? "";
    const idMatch = /Workflow ID: (\S+)/.exec(text);
    assert.ok(idMatch, `expected Workflow ID in tool result, got: ${text}`);
    const finalResult = await workflowRuntime.workflowManager.wait(idMatch[1]);
    assert.equal(finalResult?.status, "completed", JSON.stringify(finalResult));
    const agents = manager.listAgents();
    const sfh = agents.find((record) => record.workflowStepId === "write-sfh");
    const facts = agents.find((record) => record.workflowStepId === "facts-code");
    assert.ok(sfh);
    assert.ok(facts);
    assert.equal(sfh.alias, "write-sfh");
    assert.equal(sfh.description, "Workflow: novaid-docs");
    assert.equal(facts.alias, "facts-code");
    assert.equal(facts.description, "Workflow: novaid-docs");
  } finally {
    workflowRuntime.workflowManager.dispose();
    manager.dispose();
  }
});

test("nested Agent tool guides workflow children to use short step-scoped labels", async (t) => {
  const env = await createUsageLimitEnv(["anthropic"]);
  t.after(() => env.dispose());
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
    resume: async () => undefined,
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

test("SubagentScheduler passes job.name as the spawned agent alias", async () => {
  const manager = stubbedManager();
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
  const store = partialFixture<ScheduleStore>({
    list: () => [job],
    get: (id: string) => (id === job.id ? job : undefined),
    update: async () => job,
  });
  try {
    scheduler.start(stubPi, stubCtx, manager, store);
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
