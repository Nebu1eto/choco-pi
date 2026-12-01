import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticSourceInfo, type ToolExposure } from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { hostParams } from "../src/schema-bridge.ts";
import {
  BRIDGE_EXCLUDED_TOOLS,
  catalogToolNames,
  collectBridgedToolsFromPi,
  directOnlyToolNames,
  type ToolCatalogEntry,
} from "../src/tools/code-mode/registered-tool-bridge.ts";

function catalogEntry(
  name: string,
  exposure: ToolExposure,
  extra: Partial<ToolCatalogEntry> = {},
): ToolCatalogEntry {
  return {
    name,
    description: `Description for ${name}.`,
    parameters: hostParams(obj({ input: str() }, { open: true })),
    exposure,
    sourceInfo: createSyntheticSourceInfo("test", { source: "test" }),
    ...extra,
  };
}

test("read-only subagent tree tools bridge while consume-once result stays direct-only", () => {
  assert.deepEqual(
    ["subagent_tree", "get_subagent_status", "get_subagent_result"].map((name) =>
      BRIDGE_EXCLUDED_TOOLS.has(name),
    ),
    [false, false, true],
  );
});

test("collectBridgedToolsFromPi filters exposure, exclusions, edit/write, and preserves metadata", () => {
  const docsNamespace = {
    name: "mcp__docs",
    aliases: ["docs"],
    description: "Documentation search",
    instructions: "Use docs search before browsing.",
  };
  const outputSchema = { type: "object", properties: { matches: { type: "number" } } };
  const entries: ToolCatalogEntry[] = [
    catalogEntry("read", "direct", { promptGuidelines: ["Prefer read over shell cat."] }),
    catalogEntry("grep", "direct"),
    catalogEntry("edit", "direct"),
    catalogEntry("write", "direct"),
    catalogEntry("Agent", "direct"),
    catalogEntry("secret_hidden", "hidden"),
    catalogEntry("model_only_tool", "model-only"),
    catalogEntry("observe_ui", "direct"),
    catalogEntry("codemode_tool", "codemode", {
      namespace: docsNamespace,
      promptGuidelines: ["Pass concise queries."],
      outputSchema,
    }),
    catalogEntry("mcp__docs__search", "deferred", {
      namespace: docsNamespace,
      outputSchema,
    }),
  ];
  const pi = { getAllTools: () => entries };

  const bridged = collectBridgedToolsFromPi(pi, { hasUI: false });
  assert.deepEqual(
    bridged.map((tool) => tool.name),
    ["read", "grep", "codemode_tool", "mcp__docs__search"],
  );
  const readTool = bridged.find((tool) => tool.name === "read");
  assert.equal(readTool?.exposure, "direct");
  assert.deepEqual(readTool?.promptGuidelines, ["Prefer read over shell cat."]);

  const codemodeTool = bridged.find((tool) => tool.name === "codemode_tool");
  assert.equal(codemodeTool?.exposure, "codemode");
  assert.deepEqual(codemodeTool?.namespace, docsNamespace);
  assert.deepEqual(codemodeTool?.outputSchema, outputSchema);

  const deferredTool = bridged.find((tool) => tool.name === "mcp__docs__search");
  assert.equal(deferredTool?.exposure, "deferred");
  assert.equal(deferredTool?.deferLoading, true);
  assert.deepEqual(deferredTool?.namespace, docsNamespace);
  assert.deepEqual(deferredTool?.outputSchema, outputSchema);

  const withEditWrite = collectBridgedToolsFromPi(pi, { hasUI: true, excludeEditWrite: false });
  assert.deepEqual(
    withEditWrite.map((tool) => tool.name),
    ["read", "grep", "edit", "write", "observe_ui", "codemode_tool", "mcp__docs__search"],
  );

  assert.equal(catalogToolNames(pi).includes("secret_hidden"), false);
  assert.deepEqual(
    directOnlyToolNames(
      pi,
      bridged.map((tool) => tool.name),
    ),
    ["Agent", "model_only_tool"],
  );
});
