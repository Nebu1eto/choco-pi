import "./helpers/hermetic-agent-dir.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  createExtensionRuntime,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { arr, compile, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";

import { useProfileAgents } from "./helpers/profile-agents.ts";
import { installAgentTools } from "../profile/extensions/session-bridge.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { registerGoalTools, type ToolHost } from "../packages/choco-pi-goal/src/tools.ts";
import { CacheManager } from "../packages/choco-pi-lsp/clients/cache-manager.ts";
import { createLensDiagnosticsTool } from "../packages/choco-pi-lsp/tools/diagnostics-report-registration.ts";
import { createLspDiagnosticsTool } from "../packages/choco-pi-lsp/tools/lsp-diagnostics.ts";
import {
  createModuleReportTool,
  createReadEnclosingTool,
  createReadSymbolTool,
} from "../packages/choco-pi-lsp/tools/module-report.ts";
import { createProjectReportTool } from "../packages/choco-pi-lsp/tools/project-report.ts";
import { createSymbolSearchTool } from "../packages/choco-pi-lsp/tools/symbol-search.ts";
import { loadExtensionFromFactory } from "../packages/choco-pi-codex/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import { importModuleRecord } from "./helpers/runtime-load.ts";

const DESCRIPTION_CHARACTER_LIMIT = 60 * 4;
const PARAMETER_DESCRIPTION_CHARACTER_LIMIT = 25 * 4;
const PROMPT_SNIPPET_WORD_LIMIT = 10;

const JsonSchemaNode = compile(
  obj(
    {
      description: opt(str()),
      properties: opt(map(unknown())),
      items: opt(unknown()),
      anyOf: opt(arr(unknown())),
      oneOf: opt(arr(unknown())),
      allOf: opt(arr(unknown())),
    },
    { open: true },
  ),
);

interface ToolMetadata {
  name: string;
  description: string;
  promptSnippet?: string;
  parameters: RuntimeValue;
}

function schemaNode(value: RuntimeValue) {
  return JsonSchemaNode.check(value) ? value : undefined;
}

function parameterDescriptions(value: RuntimeValue, path = "parameters"): string[] {
  const node = schemaNode(value);
  if (!node) return [];
  const failures: string[] = [];
  if (
    node.description !== undefined &&
    node.description.length > PARAMETER_DESCRIPTION_CHARACTER_LIMIT
  ) {
    failures.push(`${path} description has ${node.description.length} characters`);
  }
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    failures.push(...parameterDescriptions(child, `${path}.${name}`));
  }
  if (node.items !== undefined) failures.push(...parameterDescriptions(node.items, `${path}[]`));
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    node[keyword]?.forEach((child, index) => {
      failures.push(...parameterDescriptions(child, `${path}.${keyword}[${index}]`));
    });
  }
  return failures;
}

function unusedGoalHostMethod(): never {
  throw new Error("the schema budget test never executes goal tools");
}

const UNUSED_GOAL_HOST: ToolHost = {
  getGoal: unusedGoalHostMethod,
  setGoal: unusedGoalHostMethod,
  completeGoal: unusedGoalHostMethod,
  pauseGoalForAgent: unusedGoalHostMethod,
  amendObjectiveForAgent: unusedGoalHostMethod,
};

async function captureRegisteredTools(
  name: string,
  register: (pi: ExtensionAPI) => void,
): Promise<ToolMetadata[]> {
  const extension = await loadExtensionFromFactory(
    register,
    process.cwd(),
    createEventBus(),
    createExtensionRuntime(),
    `schema-budget:${name}`,
  );
  return [...extension.tools.values()].map((registered) => registered.definition);
}

function lspTools(): ToolMetadata[] {
  const root = () => process.cwd();
  return [
    createSymbolSearchTool(root),
    createProjectReportTool(root),
    createModuleReportTool(root),
    createReadSymbolTool(root, () => undefined),
    createReadEnclosingTool(root, () => undefined),
    createLspDiagnosticsTool(),
    createLensDiagnosticsTool(new CacheManager(), root),
  ];
}

async function registeredTools(): Promise<ToolMetadata[]> {
  const sessionTools = await captureRegisteredTools("sessions", installAgentTools);
  const goalTools = await captureRegisteredTools("goal", (pi) => {
    registerGoalTools(pi, UNUSED_GOAL_HOST);
  });
  return [...lspTools(), ...sessionTools, ...goalTools];
}

const FIRST_PARTY_TOOL_INVENTORY = new Map<string, readonly string[]>([
  ["web-search", []],
  ["advisor", ["advisor"]],
  [
    "codex",
    ["exec", "wait", "apply_patch", "exec_command", "write_stdin", "view_image", "web_run"],
  ],
  ["goal", ["get_goal", "create_goal", "update_goal"]],
  [
    "lsp",
    [
      "diagnostics_report",
      "lsp_diagnostics",
      "symbol_search",
      "project_report",
      "module_report",
      "read_symbol",
      "read_enclosing",
      "lsp_activate_tools",
      "ast_grep_search",
      "ast_grep_replace",
      "ast_grep_outline",
      "ast_grep_dump",
      "lsp_navigation",
      "diagnostic_mark",
    ],
  ],
  [
    "mcp-figma",
    [
      "figma_configure_auth",
      "figma_parse_url",
      "figma_get_design_context",
      "figma_find_nodes_by_name",
      "figma_find_nodes_by_text",
      "figma_get_node_summary",
      "figma_extract_text",
      "figma_explain_node",
      "figma_get_implementation_context",
      "figma_get_file",
      "figma_get_nodes",
      "figma_get_node_metadata",
      "figma_get_styles",
      "figma_get_variables",
      "figma_get_components",
      "figma_get_component_sets",
      "figma_search_components",
      "figma_render_nodes",
      "figma_extract_assets",
      "figma_find_code_connect_mapping",
      "figma_get_component_implementation_hints",
    ],
  ],
  ["sessions", ["session_create", "session_send", "session_list", "session_read", "session_wait"]],
  ["shells", ["shell_start", "shell_read", "shell_stop", "shell_list"]],
  [
    "subagents",
    [
      "subagent_limits",
      "agent_message",
      "Agent",
      "workflow_run",
      "workflow_update",
      "get_workflow_result",
      "workflow_cancel",
      "set_subagent_fast_mode",
      "set_subagent_daybreak",
      "subagent_tree",
      "get_subagent_status",
      "get_subagent_result",
      "stop_subagent",
    ],
  ],
  ["web-search", ["web_search", "source_check", "fetch_content", "get_search_content"]],
]);

async function loadFirstPartyTools(): Promise<Map<string, ToolMetadata[]>> {
  const extensionPaths = new Map<string, string>([
    ["web-search", "../packages/choco-pi-web-search/extension.ts"],
    ["advisor", "../packages/choco-pi-advisor/src/index.ts"],
    ["codex", "../packages/choco-pi-codex/src/index.ts"],
    ["goal", "../packages/choco-pi-goal/src/index.ts"],
    ["lsp", "../packages/choco-pi-lsp/index.ts"],
    ["mcp-figma", "../packages/choco-pi-mcp/figma/index.ts"],
    ["sessions", "../profile/extensions/session-bridge.ts"],
    ["shells", "../packages/choco-pi-shells/src/index.ts"],
    ["subagents", "../packages/choco-pi-subagents/src/index.ts"],
  ]);
  const factories = new Map<string, ExtensionFactory>();
  for (const [packageName, path] of extensionPaths) {
    factories.set(packageName, await loadExtensionFactory(path));
  }
  const toolsByPackage = new Map<string, ToolMetadata[]>();
  for (const [packageName, factory] of factories) {
    const extension = await loadExtensionFromFactory(
      factory,
      process.cwd(),
      createEventBus(),
      createExtensionRuntime(),
      `schema-budget:${packageName}`,
    );
    toolsByPackage.set(
      packageName,
      [...extension.tools.values()].map((registered) => registered.definition),
    );
  }
  return toolsByPackage;
}

function isExtensionFactory(value: RuntimeValue): value is ExtensionFactory {
  return isFunction(value);
}

async function loadExtensionFactory(path: string): Promise<ExtensionFactory> {
  const module = await importModuleRecord(new URL(path, import.meta.url).href);
  const factory = module.default;
  if (!isExtensionFactory(factory)) throw new Error(`Extension module ${path} has no default`);
  return factory;
}

test("first-party tool schemas stay within provider prompt budgets", async () => {
  const failures: string[] = [];
  for (const tool of await registeredTools()) {
    if (tool.description.length > DESCRIPTION_CHARACTER_LIMIT) {
      failures.push(`${tool.name} description has ${tool.description.length} characters`);
    }
    const snippetWords = tool.promptSnippet?.trim().split(/\s+/).filter(Boolean).length ?? 0;
    if (snippetWords === 0) failures.push(`${tool.name} has no promptSnippet`);
    if (snippetWords > PROMPT_SNIPPET_WORD_LIMIT) {
      failures.push(`${tool.name} promptSnippet has ${snippetWords} words`);
    }
    failures.push(
      ...parameterDescriptions(tool.parameters).map((failure) => `${tool.name} ${failure}`),
    );
  }
  assert.deepEqual(failures, []);
});

function snippetWordCount(tool: ToolMetadata | undefined): number {
  return tool?.promptSnippet?.trim().split(/\s+/).filter(Boolean).length ?? 0;
}

function catalogSnippetFailures(label: string, tool: ToolMetadata): string[] {
  const snippetWords = snippetWordCount(tool);
  if (snippetWords === 0) return [`${label} has no promptSnippet`];
  if (snippetWords > PROMPT_SNIPPET_WORD_LIMIT) {
    return [`${label} promptSnippet has ${snippetWords} words`];
  }
  return [];
}

function packageTool(
  toolsByPackage: Map<string, ToolMetadata[]>,
  packageName: string,
  toolName: string,
): ToolMetadata | undefined {
  return toolsByPackage.get(packageName)?.find((tool) => tool.name === toolName);
}

function assertShellStartForbidsPolling(toolsByPackage: Map<string, ToolMetadata[]>): void {
  const description = packageTool(toolsByPackage, "shells", "shell_start")?.description ?? "";
  assert.match(description, /Exit is delivered as a shell-completion notification/);
  assert.match(description, /do not poll/i);
}

function assertAgentTypeCatalog(agentDescription: string): void {
  assert.match(agentDescription, /Available types:\n/);
  const typeLines = agentDescription
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => /^- ([a-z-]+): model \S+, thinking \S+, definition \S+$/.exec(line)?.[1]);
  assert.deepEqual(
    typeLines,
    ["explore", "general", "handoff", "implementer", "planner", "reviewer", "verifier"],
    "each type is one `- name: model X, thinking Y, definition <path>` line",
  );
}

function assertAgentBackgroundParameters(agent: ToolMetadata | undefined): void {
  const agentParameters = schemaNode(agent?.parameters);
  const runInBackground = schemaNode(agentParameters?.properties?.run_in_background);
  const schedule = schemaNode(agentParameters?.properties?.schedule);
  assert.equal(
    runInBackground?.description,
    "Default true: return an ID and notify on completion. false blocks until the agent finishes; use it only when the user asks. Applies unless the agent definition pins it.",
  );
  assert.match(schedule?.description ?? "", /refused with run_in_background:false/);
  assert.match(schedule?.description ?? "", /incompatible with inherit_context\/resume/);
}

function assertAgentToolCatalog(toolsByPackage: Map<string, ToolMetadata[]>): void {
  const agent = packageTool(toolsByPackage, "subagents", "Agent");
  assertAgentTypeCatalog(agent?.description ?? "");
  const agentSnippetWords = snippetWordCount(agent);
  assert.ok(agentSnippetWords > 0 && agentSnippetWords <= PROMPT_SNIPPET_WORD_LIMIT);
  assertAgentBackgroundParameters(agent);
}

test("every first-party package tool has a bounded catalog snippet", async (t) => {
  await useProfileAgents(t);
  const toolsByPackage = await loadFirstPartyTools();
  const failures: string[] = [];
  for (const [packageName, expectedNames] of FIRST_PARTY_TOOL_INVENTORY) {
    const tools = toolsByPackage.get(packageName) ?? [];
    assert.deepEqual(
      tools.map((tool) => tool.name),
      expectedNames,
      `${packageName} tool inventory changed`,
    );
    for (const tool of tools) {
      failures.push(...catalogSnippetFailures(`${packageName}.${tool.name}`, tool));
    }
  }
  assertShellStartForbidsPolling(toolsByPackage);
  assertAgentToolCatalog(toolsByPackage);
  assert.deepEqual(failures, []);
});
