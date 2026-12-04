import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import subagentsExtension from "../src/index.ts";
import { claimSubagentResultRead } from "../src/result-read.ts";
import type { AgentRecord } from "../src/types.ts";
import { loadExtensionHost } from "./fixtures/extension-host.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { useProfileAgents } from "./fixtures/profile-agents.ts";
import { reasonValidator } from "./fixtures/json-shapes.ts";
import { parseJson } from "./fixtures/parse-json.ts";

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

async function fixture(t: TestContext, sessionId: string) {
  const missedNotifications = { count: 0 };
  const noop = () => undefined;
  const host = await loadExtensionHost(t, subagentsExtension, {
    sessionId,
    overrides: {
      events: { emit: noop, on: () => noop },
      appendEntry: noop,
      sendMessage() {
        missedNotifications.count += 1;
        throw new Error("notification UI unavailable");
      },
    },
  });
  return { ...host, missedNotifications };
}

function resultText(result: Awaited<ReturnType<ToolDefinition["execute"]>>): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

test("top-level get_subagent_result refuses repeated generation reads and retains missed results", async (t) => {
  const key = Symbol.for("pi-subagents:manager");
  // SAFETY: This test reads only the package's documented process-global manager slot.
  const registry = globalThis as typeof globalThis & {
    [registryKey: symbol]: GlobalManagerEntry | undefined;
  };
  const root = await fixture(t, "result-generation-probe");
  const manager = registry[key];
  assert.ok(manager);
  const resultTool = root.tool("get_subagent_result");
  assert.ok(resultTool);

  try {
    const context = root.ctx;
    await root.start();
    const id = manager.spawn(root.pi, context, "implementer", "generation probe", {
      description: "generation probe",
      isBackground: true,
      isolated: true,
    });

    const first = await resultTool.execute(
      "active-first",
      { agent_id: id },
      undefined,
      undefined,
      toolContext(context),
    );
    assert.match(resultText(first), /Status: running/);

    const repeated = await resultTool.execute(
      "active-repeated",
      { agent_id: id },
      undefined,
      undefined,
      toolContext(context),
    );
    assert.equal(
      parseJson(resultText(repeated), reasonValidator).reason,
      "active_generation_already_read",
    );

    await manager.waitForAll();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    assert.equal(
      root.missedNotifications.count,
      1,
      "completion notification was attempted and missed",
    );

    const terminal = await resultTool.execute(
      "terminal-first",
      { agent_id: id },
      undefined,
      undefined,
      toolContext(context),
    );
    assert.match(resultText(terminal), new RegExp(`Agent: ${id}`));
    assert.match(resultText(terminal), /Status: error/);

    const consumed = await resultTool.execute(
      "terminal-repeated",
      { agent_id: id },
      undefined,
      undefined,
      toolContext(context),
    );
    assert.equal(
      parseJson(resultText(consumed), reasonValidator).reason,
      "terminal_generation_already_consumed",
    );
  } finally {
    await root.shutdown();
  }
  assert.equal(registry[key], undefined);
});

test("top-level get_subagent_result treats an aborted wait as benign and releases its claim", async (t) => {
  const key = Symbol.for("pi-subagents:manager");
  // SAFETY: This test reads only the package's documented process-global manager slot.
  const registry = globalThis as typeof globalThis & {
    [registryKey: symbol]: GlobalManagerEntry | undefined;
  };
  const root = await fixture(t, "result-abort-probe");
  const manager = registry[key];
  assert.ok(manager);
  try {
    const context = root.ctx;
    await root.start();
    const resultTool = root.tool("get_subagent_result");
    assert.ok(resultTool);
    const id = manager.spawn(root.pi, context, "implementer", "abort probe", {
      description: "abort probe",
      isBackground: true,
      isolated: true,
    });
    const controller = new AbortController();
    const wait = resultTool.execute(
      "active-cancelled",
      { agent_id: id, wait: true },
      controller.signal,
      undefined,
      toolContext(context),
    );
    controller.abort(new Error("user cancelled tool call"));
    const cancelled = await wait;
    assert.equal("isError" in cancelled && cancelled.isError === true, false);
    assert.match(resultText(cancelled), /cancelled/);
    const record = manager.getRecord(id);
    assert.ok(record);
    assert.match(claimSubagentResultRead(record).kind, /^(active|terminal)$/);
  } finally {
    await root.shutdown();
  }
  assert.equal(registry[key], undefined);
});

test("get_workflow_result treats an aborted wait as benign and leaves the workflow unconsumed", async (t) => {
  await useProfileAgents(t);
  const root = await fixture(t, "workflow-abort-probe");
  const context = root.ctx;
  await root.start();
  try {
    const runTool = root.tool("workflow_run");
    const resultTool = root.tool("get_workflow_result");
    assert.ok(runTool);
    assert.ok(resultTool);
    const started = await runTool.execute(
      "workflow-start",
      {
        name: "abort probe",
        steps: [{ id: "probe", subagent_type: "implementer", prompt: "wait for cancellation" }],
      },
      undefined,
      undefined,
      toolContext(context),
    );
    const workflowId = /Workflow ID: (\S+)/.exec(resultText(started))?.[1];
    assert.ok(workflowId);

    const controller = new AbortController();
    const wait = resultTool.execute(
      "workflow-wait",
      { workflow_id: workflowId, wait: true },
      controller.signal,
      undefined,
      toolContext(context),
    );
    controller.abort(new Error("user cancelled tool call"));
    const cancelled = await wait;
    assert.equal("isError" in cancelled && cancelled.isError === true, false);
    assert.match(resultText(cancelled), /cancelled/);

    const stillAvailable = await resultTool.execute(
      "workflow-read-again",
      { workflow_id: workflowId },
      undefined,
      undefined,
      toolContext(context),
    );
    assert.match(resultText(stillAvailable), new RegExp(workflowId));
  } finally {
    await root.shutdown();
  }
});
