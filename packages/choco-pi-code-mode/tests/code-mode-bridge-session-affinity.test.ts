import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createSyntheticSourceInfo, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { scopeCodeModeToolsToSessionPermissions } from "../src/adapter/code-mode/session-tool-permissions.ts";
import { hostParams } from "../src/schema-bridge.ts";
import {
  collectBridgedToolsFromPi,
  installRegisteredToolCapture,
  registeredToolRunner,
  resetRegisteredToolCapture,
  type ToolCatalogSource,
} from "../src/tools/code-mode/registered-tool-bridge.ts";
import type { ToolExecutionContext } from "../src/tools/code-mode/types.ts";
import { makeExtensionToolContext } from "../../../tests/helpers/host-fixtures.ts";

function makeCatalog(names: readonly string[]): ToolCatalogSource {
  return {
    getAllTools: () =>
      names.map((name) => ({
        name,
        description: `Tool ${name}`,
        parameters: hostParams(obj({ q: str() }, { open: true })),
        exposure: "direct" as const,
        sourceInfo: createSyntheticSourceInfo("test", { source: "test" }),
      })),
  };
}

function makeAgentTool(
  name: string,
  execute: AgentTool["execute"],
  outputSchema?: AgentTool["outputSchema"],
): AgentTool {
  const tool: AgentTool = {
    name,
    label: `Live ${name}`,
    description: `Live tool ${name}`,
    parameters: hostParams(obj({ q: str() }, { open: true })),
    execute,
  };
  if (outputSchema !== undefined) tool.outputSchema = outputSchema;
  return tool;
}

test("installRegisteredToolCapture does not monkey-patch ExtensionRunner.prototype", () => {
  const before = Object.getOwnPropertyDescriptor(
    ExtensionRunner.prototype,
    "getAllRegisteredTools",
  );
  installRegisteredToolCapture();
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(ExtensionRunner.prototype, "getAllRegisteredTools"),
    before,
  );
  assert.equal(registeredToolRunner(), undefined);
  resetRegisteredToolCapture();
});

test("separate Pi catalog sources stay isolated across concurrent sessions", () => {
  const rootPi = makeCatalog(["read", "grep", "module_report"]);
  const childPi = makeCatalog(["read", "symbol_search"]);

  assert.deepEqual(
    collectBridgedToolsFromPi(rootPi).map((tool) => tool.name),
    ["read", "grep", "module_report"],
  );
  assert.deepEqual(
    collectBridgedToolsFromPi(childPi).map((tool) => tool.name),
    ["read", "symbol_search"],
  );
  assert.deepEqual(
    collectBridgedToolsFromPi(rootPi).map((tool) => tool.name),
    ["read", "grep", "module_report"],
  );
});

function catalogInfo(name: string, description: string, exposure: "direct" | "deferred") {
  return {
    name,
    description,
    parameters: hostParams(obj({ q: str() }, { open: true })),
    exposure,
    sourceInfo: createSyntheticSourceInfo("test", { source: "test" }),
  };
}

const LSP_OUTPUT_SCHEMA = { type: "object", properties: { count: { type: "number" } } };

function sessionAffinityTools(calls: string[]) {
  const readTool = makeAgentTool("read", (_id, params) => {
    calls.push(`registered:read:${JSON.stringify(params)}`);
    return Promise.resolve({
      content: [{ type: "text", text: "file contents" }],
      details: undefined,
    });
  });
  const lspTool = makeAgentTool(
    "lsp_diagnostics",
    (_id, params) => {
      calls.push(`registered:lsp_diagnostics:${JSON.stringify(params)}`);
      return Promise.resolve({
        content: [{ type: "text", text: "ok" }],
        details: undefined,
        structuredContent: { count: 0 },
      });
    },
    LSP_OUTPUT_SCHEMA,
  );
  const webSearchTool = makeAgentTool("web_search", () => {
    calls.push("registered:web_search");
    return Promise.resolve({ content: [{ type: "text", text: "fallback" }], details: undefined });
  });
  return { readTool, lspTool, webSearchTool };
}

function sessionAffinityContext(webSearchTool: AgentTool, calls: string[]): ToolExecutionContext {
  const extensionContext = makeExtensionToolContext({
    cwd: process.cwd(),
    hasUI: false,
    tools: [webSearchTool],
    executeTool: (name, args) => {
      calls.push(`executeTool:${name}:${JSON.stringify(args)}`);
      return Promise.resolve({
        toolCall: { type: "toolCall", id: "session-affinity-call", name, arguments: {} },
        isError: false,
        result: { content: [{ type: "text", text: "via-session" }], details: undefined },
      });
    },
  });
  return { cwd: process.cwd(), extensionContext };
}

test("collectBridgedToolsFromPi binds live registeredTools for inactive direct tools while preferring ctx.executeTool for callable tools", async () => {
  const calls: string[] = [];
  const catalog: ToolCatalogSource = {
    getAllTools: () => [
      catalogInfo("read", "Read file", "direct"),
      catalogInfo("lsp_diagnostics", "LSP diagnostics", "direct"),
      catalogInfo("web_search", "Web search", "deferred"),
      catalogInfo("unbound_tool", "Unbound", "direct"),
    ],
  };
  const { readTool, lspTool, webSearchTool } = sessionAffinityTools(calls);

  const bridged = collectBridgedToolsFromPi(catalog, {
    callableTools: [webSearchTool],
    registeredTools: [readTool, lspTool, webSearchTool],
  });
  const byName = new Map(bridged.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("lsp_diagnostics")?.outputSchema, LSP_OUTPUT_SCHEMA);

  const execContext = sessionAffinityContext(webSearchTool, calls);
  const signal = new AbortController().signal;

  assert.equal(
    await byName.get("read")!.invoke({ q: "README.md" }, execContext, signal),
    "file contents",
  );
  assert.deepEqual(
    await byName.get("lsp_diagnostics")!.invoke({ q: "src/" }, execContext, signal),
    {
      count: 0,
    },
  );
  assert.equal(
    await byName.get("web_search")!.invoke({ q: "pi" }, execContext, signal),
    "via-session",
  );
  await assert.rejects(
    () => byName.get("unbound_tool")!.invoke({ q: "x" }, execContext, signal),
    /not_available/,
  );
  assert.deepEqual(calls, [
    'registered:read:{"q":"README.md"}',
    'registered:lsp_diagnostics:{"q":"src/"}',
    'executeTool:web_search:{"q":"pi"}',
  ]);
});

test("scopeCodeModeToolsToSessionPermissions blocks bash, powershell, edit, and write in read-only sessions", () => {
  const tools = [
    { name: "read" },
    { name: "grep" },
    { name: "lsp_diagnostics" },
    { name: "bash" },
    { name: "powershell" },
    { name: "exec_command" },
    { name: "write_stdin" },
    { name: "edit" },
    { name: "write" },
    { name: "apply_patch" },
  ];
  assert.deepEqual(
    scopeCodeModeToolsToSessionPermissions(tools, new Set(["read", "grep"])).map((t) => t.name),
    ["read", "grep", "lsp_diagnostics"],
  );
  assert.deepEqual(
    scopeCodeModeToolsToSessionPermissions(tools, new Set(["read", "bash"])).map((t) => t.name),
    ["read", "grep", "lsp_diagnostics", "bash", "powershell", "exec_command", "write_stdin"],
  );
  assert.deepEqual(
    scopeCodeModeToolsToSessionPermissions(tools, new Set(["read", "write"])).map((t) => t.name),
    ["read", "grep", "lsp_diagnostics", "edit", "write", "apply_patch"],
  );
});
