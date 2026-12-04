import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createEventBus,
  createExtensionRuntime,
  SessionManager,
  type ExtensionAPI,
  type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import { isObjectValue, isStringValue, type BoundaryValue } from "../src/tools/boundary.ts";
import { hostParams } from "../src/schema-bridge.ts";
import { registerCodeModeTools } from "../src/tools/code-mode/tools.ts";
import type { CodeModeToolDefinition } from "../src/tools/code-mode/types.ts";
import { createToolContextFixture } from "./tool-context-fixture.ts";

test("before_agent_start keeps <code_mode_tools> stable after prepareLoadout until session_start", async () => {
  const runtime = createExtensionRuntime();
  runtime.getSettings = () => ({ codemode: { mode: "on" } });
  const registeredTool: AgentTool = {
    name: "late_registered",
    label: "Late",
    description: "Late registered tool",
    parameters: hostParams(obj({})),
    execute() {
      return Promise.resolve({ content: [], details: undefined });
    },
  };
  const probe = (registered?: readonly AgentTool[]): CodeModeToolDefinition => ({
    name: "probe",
    usage: `await tools.probe() // registered=${(registered ?? []).map((tool) => tool.name).join(",")}`,
    deferLoading: false,
    kind: "function",
    invoke() {
      return Promise.resolve(null);
    },
  });
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        getTools: (_ctx, registered) => [probe(registered)],
      });
    },
    process.cwd(),
    createEventBus(),
    runtime,
    "code-mode-prompt-lock",
  );
  try {
    const execTool = extension.tools.get("exec")?.definition;
    assert.ok(execTool?.prepareLoadout);
    const ctx = createToolContextFixture({
      cwd: process.cwd(),
      sessionManager: SessionManager.inMemory(process.cwd()),
    });
    const emit = async (type: string): Promise<string | undefined> => {
      let systemPrompt: string | undefined;
      for (const handler of extension.handlers.get(type) ?? []) {
        const result: BoundaryValue = await handler({ type, systemPrompt: "BASE" }, ctx);
        if (isObjectValue(result) && "systemPrompt" in result && isStringValue(result.systemPrompt))
          systemPrompt = result.systemPrompt;
      }
      return systemPrompt;
    };
    await emit("session_start");
    const turn1 = await emit("before_agent_start");
    assert.ok(turn1?.includes("registered=\n"));
    const loadout: ToolLoadout = {
      declared: [],
      callable: [],
      registered: [registeredTool],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    };
    execTool.prepareLoadout(loadout);
    assert.equal(await emit("before_agent_start"), turn1);
    await emit("session_start");
    const nextSession = await emit("before_agent_start");
    assert.ok(nextSession?.includes("registered=late_registered\n"));
    assert.equal(await emit("before_agent_start"), nextSession);
  } finally {
    await registration?.shutdown();
  }
});
