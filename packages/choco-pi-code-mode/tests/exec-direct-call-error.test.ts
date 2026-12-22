import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createEventBus,
  createExtensionRuntime,
  type ExtensionAPI,
  SettingsManager,
  type ToolExposure,
} from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import { hostParams } from "../src/schema-bridge.ts";
import { registerCodeModeTools } from "../src/tools/code-mode/tools.ts";
import type { ProgrammaticCodeModeToolDefinition } from "../src/tools/code-mode/types.ts";
import { parseViewImageParams } from "../src/tools/view-image/tool.ts";
import { makeToolLoadout } from "./host-fixtures.ts";

function namedAgentTool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: hostParams(obj({}, { open: true })),
    execute: () => Promise.resolve({ content: [], details: undefined }),
  };
}

const nativeProbe: ProgrammaticCodeModeToolDefinition = {
  name: "native_probe",
  usage: "await tools.native_probe({})",
  deferLoading: false,
  kind: "function",
  invoke: () => Promise.resolve(null),
};

const EXPOSURES: ReadonlyMap<string, ToolExposure> = new Map([
  ["exec", "model-only"],
  ["Agent", "model-only"],
  ["mcp__docs__get_page", "codemode"],
  ["docs-lookup", "deferred"],
  ["activated_tool", "deferred"],
]);

test("exec directCallError points script-only tools at exec and leaves the rest to Pi", async () => {
  const runtime = createExtensionRuntime();
  runtime.getSettings = () =>
    SettingsManager.inMemory({ codemode: { mode: "only" } }).getSettings();
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        providesRenderers: true,
        getTools: () => [nativeProbe],
      });
    },
    process.cwd(),
    createEventBus(),
    runtime,
    "code-mode-direct-call-error",
  );
  try {
    const directCallError = extension.tools.get("exec")?.definition.directCallError;
    assert.ok(directCallError);
    const registered = [
      "exec",
      "Agent",
      "mcp__docs__get_page",
      "docs-lookup",
      "activated_tool",
      "inactive_direct",
      "edit",
    ].map(namedAgentTool);
    const loadout = makeToolLoadout({
      declared: ["exec", "Agent", "activated_tool"].map(namedAgentTool),
      callable: ["mcp__docs__get_page", "docs-lookup", "activated_tool", "edit"].map(
        namedAgentTool,
      ),
      registered,
      getExposure: (name) => EXPOSURES.get(name) ?? "direct",
    });

    assert.equal(
      directCallError("mcp__docs__get_page", loadout),
      "Tool mcp__docs__get_page is not available as a direct tool call: call it from an exec script, as `await tools.mcp__docs__get_page(args)`",
    );
    assert.equal(
      directCallError("docs-lookup", loadout),
      'Tool docs-lookup is not available as a direct tool call: call it from an exec script, as `await tools["docs-lookup"](args)`',
    );
    assert.equal(
      directCallError("native_probe", loadout),
      "Tool native_probe is not available as a direct tool call: call it from an exec script, as `await tools.native_probe(args)`",
    );
    assert.equal(directCallError("activated_tool", loadout), undefined);
    assert.equal(directCallError("Agent", loadout), undefined);
    assert.equal(directCallError("inactive_direct", loadout), undefined);
    assert.equal(directCallError("edit", loadout), undefined);
    assert.equal(directCallError("never_registered", loadout), undefined);
  } finally {
    await registration?.shutdown();
  }
});

test("view_image keeps a leading @ in the path it was given", () => {
  assert.deepEqual(parseViewImageParams({ path: "@assets/shot.png" }), {
    path: "@assets/shot.png",
  });
  assert.deepEqual(parseViewImageParams({ path: "@types/global.d.ts" }), {
    path: "@types/global.d.ts",
  });
});
