import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";

import subagentsExtension from "../src/index.ts";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import type { AgentRecord } from "../src/types.ts";
import { loadExtensionHost, type ExtensionHost } from "./fixtures/extension-host.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { modellessHost } from "./sdk-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";

interface GlobalManagerEntry {
  getRecord(id: string): AgentRecord | undefined;
  waitForAll(): Promise<void>;
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: { description: string; isBackground: boolean; isolated: boolean },
  ): string;
}

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ToolParams = Parameters<ToolDefinition["execute"]>[1];

function managerRegistry(): { [registryKey: symbol]: GlobalManagerEntry | undefined } {
  // SAFETY: This test reads only the package's documented process-global manager slot.
  return globalThis;
}

function resultText(result: ToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

function isErrorResult(result: ToolResult): boolean {
  return "isError" in result && result.isError === true;
}

async function withRootTools(
  t: TestContext,
  sessionId: string,
  run: (host: ExtensionHost, context: ExtensionContext, pi: ExtensionAPI) => Promise<void>,
): Promise<void> {
  const noop = () => undefined;
  const host = await loadExtensionHost(t, subagentsExtension, {
    sessionId,
    overrides: {
      events: { emit: noop, on: () => noop },
      appendEntry: noop,
      sendMessage: noop,
    },
  });
  await host.start();
  try {
    await run(host, host.ctx, host.pi);
  } finally {
    await host.shutdown();
  }
}

function tool(host: ExtensionHost, name: string): ToolDefinition {
  const found = host.tool(name);
  assert.ok(found, `${name} must be registered`);
  return found;
}

async function call(
  host: ExtensionHost,
  context: ExtensionContext,
  name: string,
  params: ToolParams,
): Promise<ToolResult> {
  return tool(host, name).execute(name, params, undefined, undefined, toolContext(context));
}

test("root failure results set isError for not-found and invalid input", async (t) => {
  await withRootTools(t, "tool-error-results", async (host, context) => {
    const missing = "no-such-id";
    const cases: [string, ToolParams][] = [
      ["workflow_run", { name: "bad", steps: [] }],
      ["workflow_update", { workflow_id: missing }],
      ["workflow_update", { workflow_id: missing, finish: true }],
      ["get_workflow_result", { workflow_id: missing }],
      ["workflow_cancel", { workflow_id: missing }],
      ["set_subagent_fast_mode", { agent_id: missing, enabled: true }],
      ["set_subagent_daybreak", { agent_id: missing, enabled: true }],
      ["get_subagent_result", { agent_id: missing }],
      ["agent_message", { to: missing, message: "hi" }],
      ["stop_subagent", { agent_id: missing }],
    ];
    for (const [name, params] of cases) {
      const result = await call(host, context, name, params);
      assert.equal(isErrorResult(result), true, `${name} ${JSON.stringify(params)}`);
    }
    const update = await call(host, context, "workflow_update", { workflow_id: missing });
    assert.match(resultText(update), /requires `steps` or `finish: true`/);
  });
});

test("root agent_message holds for a queued agent and rejects a settled one", async (t) => {
  await withRootTools(t, "tool-error-steer", async (host, context, pi) => {
    const manager = managerRegistry()[Symbol.for("pi-subagents:manager")];
    assert.ok(manager);
    await call(host, context, "subagent_limits", { max_concurrent: 1 });
    const spawn = (label: string) =>
      manager.spawn(pi, context, "implementer", label, {
        description: label,
        isBackground: true,
        isolated: true,
      });
    spawn("occupies the only slot");
    const queuedId = spawn("waits in the queue");
    const queued = manager.getRecord(queuedId);
    assert.equal(queued?.status, "queued");

    const steered = await call(host, context, "agent_message", {
      to: queuedId,
      message: "use the other approach",
    });
    assert.equal(isErrorResult(steered), false, resultText(steered));
    assert.match(resultText(steered), /held for/);
    assert.equal(queued?.pendingSteers?.length, 1);

    await manager.waitForAll();
    assert.notEqual(queued?.status, "running");
    assert.notEqual(queued?.status, "queued");
    const settled = await call(host, context, "agent_message", {
      to: queuedId,
      message: "too late",
    });
    assert.equal(isErrorResult(settled), true);
    assert.match(resultText(settled), /already finished/);
  });
});

test("root Agent schema rejects an unknown thinking level", async (t) => {
  await withRootTools(t, "tool-error-thinking", (host) =>
    promiseFrom(() => {
      const schema = tool(host, "Agent").parameters;
      const base = { prompt: "p", description: "d", subagent_type: "implementer" };
      const accepts = compile(schema).check;
      assert.equal(accepts({ ...base, thinking: "high" }), true);
      assert.equal(accepts({ ...base, thinking: "extreme" }), false);
    }),
  );
});

function nestedRecord(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    type: "general-purpose",
    description: id,
    status: "running",
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...overrides,
  };
}

async function nestedTools(t: TestContext, records: AgentRecord[]) {
  const { pi } = await modellessHost(t);
  const byId = new Map(records.map((record) => [record.id, record]));
  const manager: NestedAgentManager = {
    spawn: () => assert.fail("must not spawn"),
    spawnAndWait: () => assert.fail("must not spawn and wait"),
    getRecord: (id) => byId.get(id),
    listAgents: () => records,
    getActiveCount: () => 0,
    getScheduledActiveCount: () => 0,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
  };
  return createNestedSubagentTools({
    manager,
    pi,
    parentAgentId: "parent",
    depth: 1,
    maxSubagentDepth: 3,
    allowedSubagents: "all",
    configCwd: process.cwd(),
  });
}

test("nested Agent schema rejects an unknown thinking level", async (t) => {
  const agent = (await nestedTools(t, [nestedRecord("parent")])).find(
    (definition) => definition.name === "Agent",
  );
  assert.ok(agent);
  const base = { prompt: "p", description: "d", subagent_type: "general" };
  const accepts = compile(agent.parameters).check;
  assert.equal(accepts({ ...base, thinking: "max" }), true);
  assert.equal(accepts({ ...base, thinking: "extreme" }), false);
});
