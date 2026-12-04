import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createSyntheticSourceInfo, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { isJsonObject, type BoundaryValue } from "../src/adapter/runtime-values.ts";
import { isBoundaryArray } from "../src/tools/boundary.ts";
import { hostParams } from "../src/schema-bridge.ts";
import {
  CATALOG_TOOL_NAME,
  catalogBridgeToolDefinition,
  catalogGlobalPreamble,
  computeHiddenDeclarations,
  reachesToolsFromSource,
} from "../src/tools/code-mode/codemode-catalog.ts";
import {
  buildCodeModeToolsPrompt,
  DEFAULT_INLINE_TOKEN_BUDGET,
  EXEC_DESCRIPTION,
} from "../src/tools/code-mode/custom-tool-prompt.ts";
import { scopeAllToolsToDeferredCustom } from "../src/tools/code-mode/tool-source.ts";
import type { ProgrammaticCodeModeToolDefinition } from "../src/tools/code-mode/types.ts";

function makeTool(
  name: string,
  overrides: Partial<ProgrammaticCodeModeToolDefinition> = {},
): ProgrammaticCodeModeToolDefinition {
  return {
    name,
    usage: `await tools.${name}({})`,
    description: `Tool ${name} description.`,
    deferLoading: true,
    kind: "function",
    inputSchema: hostParams(obj({ query: str(), limit: opt(str()) }, { open: true })),
    invoke() {
      return Promise.resolve("ok");
    },
    ...overrides,
  };
}

function fakeAgentTool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: hostParams(obj({}, { open: true })),
    execute() {
      return Promise.resolve({ content: [{ type: "text", text: "" }], details: undefined });
    },
  };
}

test("catalogGlobalPreamble is single-line and delegates to tools.__pi_catalog", async () => {
  const preamble = catalogGlobalPreamble();
  assert.equal(preamble.includes("\n"), false);
  assert.equal(preamble.includes("\r"), false);

  const calls: BoundaryValue[] = [];
  const sandbox = {
    tools: {
      [CATALOG_TOOL_NAME]: (request: BoundaryValue) => {
        calls.push(request);
        return Promise.resolve(request);
      },
    },
  };
  runInNewContext(preamble, sandbox);
  await runInNewContext(
    `Promise.all([searchTools("docs", { limit: 3, namespace: "docs" }), describeTool("read"), describeNamespace("docs")])`,
    sandbox,
  );
  assert.deepEqual(structuredClone(calls), [
    { action: "search", query: "docs", limit: 3, namespace: "docs" },
    { action: "describe_tool", name: "read" },
    { action: "describe_namespace", name: "docs" },
  ]);
});

test("catalogBridgeToolDefinition serves search, describe_tool, and describe_namespace", async () => {
  const docsNs = {
    name: "mcp__docs",
    aliases: ["docs"],
    description: "Docs server",
    instructions: "Always query docs first.",
  };
  const tools: ProgrammaticCodeModeToolDefinition[] = [
    makeTool("mcp__docs__search", {
      description: "Search reference documentation articles.",
      namespace: docsNs,
      exposure: "deferred",
      promptGuidelines: ["Prefer narrow search terms."],
      outputSchema: { type: "object", properties: { hits: { type: "number" } } },
    }),
    makeTool("mcp__docs__get", {
      description: "Fetch one documentation page by id.",
      namespace: docsNs,
      exposure: "deferred",
    }),
    makeTool("hidden_internal", {
      description: "Hidden internal tool.",
      exposure: "hidden",
    }),
  ];
  const catalog = catalogBridgeToolDefinition(() => [...tools, catalog]);
  assert.deepEqual(catalog.inputSchema, { type: "object", additionalProperties: true });
  const ctx = { cwd: "/tmp" };
  const signal = new AbortController().signal;

  const searchResults = await catalog.invoke(
    { action: "search", query: "documentation articles", namespace: "docs", limit: 5 },
    ctx,
    signal,
  );
  assert.ok(isBoundaryArray(searchResults));
  const firstHit = searchResults[0];
  assert.ok(isJsonObject(firstHit));
  assert.equal(firstHit.name, "mcp__docs__search");

  const toolDesc = await catalog.invoke(
    { action: "describe_tool", name: "mcp__docs__search" },
    ctx,
    signal,
  );
  assert.ok(isJsonObject(toolDesc));
  assert.equal(toolDesc.name, "mcp__docs__search");
  assert.equal(toolDesc.namespace, "mcp__docs");
  assert.deepEqual(toolDesc.prompt_guidelines, ["Prefer narrow search terms."]);
  assert.deepEqual(toolDesc.output_schema, {
    type: "object",
    properties: { hits: { type: "number" } },
  });

  assert.equal(
    await catalog.invoke({ action: "describe_tool", name: "hidden_internal" }, ctx, signal),
    null,
  );
  assert.equal(
    await catalog.invoke({ action: "describe_tool", name: CATALOG_TOOL_NAME }, ctx, signal),
    null,
  );

  const nsDesc = await catalog.invoke({ action: "describe_namespace", name: "docs" }, ctx, signal);
  assert.ok(isJsonObject(nsDesc));
  assert.equal(nsDesc.name, "mcp__docs");
  assert.equal(nsDesc.instructions, "Always query docs first.");
  assert.equal(Array.isArray(nsDesc.tools) ? nsDesc.tools.length : 0, 2);

  await assert.rejects(
    catalog.invoke({ action: "unknown" }, ctx, signal),
    /Invalid __pi_catalog request/,
  );
});

test("reachesToolsFromSource extracts static tool references and ignores comments/strings", () => {
  assert.deepEqual(
    reachesToolsFromSource(
      [
        "// searchTools() tools.secret()",
        'const s = "ALL_TOOLS tools.other()";',
        "const r = /describeNamespace/;",
        "await tools.read({ path: 'a' });",
        "await tools.read({ path: 'b' });",
        'await tools["mcp__docs__search"]({ query: "x" });',
        "await tools?.['mcp__docs__get']({ id: '1' });",
        "const { grep, module_report: mod } = tools;",
        "const meta = { searchTools: 1, tools: 2 };",
        "await globalThis.tools.find({ pattern: '*.ts' });",
        'await globalThis["tools"].ls({});',
        'await globalThis["tools"]["mcp__docs__extra"]({});',
        "const { web_search } = globalThis.tools;",
        'const { bash } = globalThis["tools"];',
      ].join("\n"),
    ),
    [
      "read",
      "mcp__docs__search",
      "mcp__docs__get",
      "grep",
      "module_report",
      "find",
      "ls",
      "mcp__docs__extra",
      "web_search",
      "bash",
    ],
  );
});

test("reachesToolsFromSource returns all for discovery globals, dynamic keys, or aliased tools", () => {
  for (const source of [
    "await searchTools('docs');",
    "await describeTool('read');",
    "await describeNamespace('docs');",
    "const list = ALL_TOOLS;",
    "const k = 'read'; await tools[k]({});",
    "await tools['mcp__' + name]({});",
    "const t = tools; await t.read({});",
    "const { read, ...rest } = tools;",
    "Object.keys(tools);",
    "await globalThis.searchTools('docs');",
    "await globalThis.describeTool('read');",
    "await globalThis.describeNamespace('docs');",
    "const all = globalThis.ALL_TOOLS;",
    'await globalThis["searchTools"]("docs");',
    'await globalThis["describeNamespace"]("docs");',
    "const k = 'read'; await globalThis.tools[k]({});",
    'const k = "read"; await globalThis["tools"][k]({});',
    "const t = globalThis.tools;",
    'const t = globalThis["tools"];',
    'await Promise.all([tools.find({}), searchTools("x")]);',
    'text("go");\ndescribeNamespace("demo_mcp");',
    'if (ok) { searchTools("x"); }',
  ]) {
    assert.equal(reachesToolsFromSource(source), "all", source);
  }
});

test("computeHiddenDeclarations hides callable non-excluded tools only in only mode", () => {
  const loadout: ToolLoadout = {
    declared: [
      fakeAgentTool("exec"),
      fakeAgentTool("wait"),
      fakeAgentTool("tool_search"),
      fakeAgentTool("Agent"),
      fakeAgentTool("read"),
      fakeAgentTool("grep"),
      fakeAgentTool("edit"),
      fakeAgentTool("write"),
      fakeAgentTool("observe_ui"),
      fakeAgentTool("direct_only_not_callable"),
    ],
    callable: [
      fakeAgentTool("exec"),
      fakeAgentTool("tool_search"),
      fakeAgentTool("Agent"),
      fakeAgentTool("read"),
      fakeAgentTool("grep"),
      fakeAgentTool("edit"),
      fakeAgentTool("write"),
      fakeAgentTool("observe_ui"),
      fakeAgentTool("mcp__docs__search"),
    ],
    registered: [],
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  };
  assert.deepEqual(computeHiddenDeclarations(loadout, "on"), []);
  assert.deepEqual(computeHiddenDeclarations(loadout, "only"), ["read", "grep", "observe_ui"]);
  assert.deepEqual(
    computeHiddenDeclarations(loadout, "only", { excludeEditWrite: true, hasUI: false }),
    ["read", "grep"],
  );
  assert.deepEqual(
    computeHiddenDeclarations(loadout, "only", { excludeEditWrite: false, hasUI: true }),
    ["read", "grep", "edit", "write", "observe_ui"],
  );
});

test("buildCodeModeToolsPrompt excludes deferred tools, budgets round-robin across namespaces, and emits summary", () => {
  assert.equal(DEFAULT_INLINE_TOKEN_BUDGET, 3000);
  const nsA = { name: "alpha" };
  const nsB = { name: "beta" };
  const deferredNs = { name: "mcp__github" };
  const tools: ProgrammaticCodeModeToolDefinition[] = [
    makeTool("read", {
      exposure: "direct",
      summary: "Read file contents.",
      promptGuidelines: ["Use offset/limit for large files."],
    }),
    makeTool("alpha_one", { exposure: "codemode", namespace: nsA, summary: "Alpha one." }),
    makeTool("alpha_two", {
      exposure: "codemode",
      namespace: nsA,
      summary: "Alpha two with a longer description.",
    }),
    makeTool("beta_one", { exposure: "codemode", namespace: nsB, summary: "Beta one." }),
    makeTool("beta_two", {
      exposure: "codemode",
      namespace: nsB,
      summary: "Beta two with a longer description.",
    }),
    makeTool("mcp__github__list_prs", {
      exposure: "deferred",
      namespace: deferredNs,
      summary: "List pull requests.",
    }),
    makeTool("mcp__github__get_pr", {
      exposure: "deferred",
      namespace: deferredNs,
      summary: "Get pull request.",
    }),
    makeTool(CATALOG_TOOL_NAME, { exposure: "hidden" }),
  ];

  const prompt = buildCodeModeToolsPrompt(tools, undefined, "", {
    inlineBudget: 45,
    mode: "only",
  });
  assert.doesNotMatch(prompt, /mcp__github__list_prs/);
  assert.doesNotMatch(prompt, /mcp__github__get_pr/);
  assert.doesNotMatch(prompt, /__pi_catalog/);
  assert.doesNotMatch(prompt, /Code Mode has no read or grep tool/);
  assert.match(prompt, /alpha_one/);
  assert.match(prompt, /beta_one/);
  assert.match(prompt, /mcp__github \(2\)/);
  assert.match(prompt, /searchTools\(query, \{ namespace \}\)/);
  assert.match(prompt, /Use offset\/limit for large files\./);
});

test("buildCodeModeToolsPrompt emits guidelines for codemode tools in on mode and charges guideline tokens against inlineBudget", () => {
  const tools: ProgrammaticCodeModeToolDefinition[] = [
    makeTool("direct_tool", {
      exposure: "direct",
      summary: "Direct tool.",
      promptGuidelines: ["Direct guideline only for only mode."],
    }),
    makeTool("codemode_tool", {
      exposure: "codemode",
      namespace: { name: "docs" },
      summary: "Codemode tool.",
      promptGuidelines: ["Codemode guideline must appear in on mode."],
    }),
  ];
  const onPrompt = buildCodeModeToolsPrompt(tools, undefined, "", {
    inlineBudget: 500,
    mode: "on",
  });
  assert.match(onPrompt, /Codemode guideline must appear in on mode\./);
  assert.doesNotMatch(onPrompt, /Direct guideline only for only mode\./);

  const onlyPrompt = buildCodeModeToolsPrompt(tools, undefined, "", {
    inlineBudget: 500,
    mode: "only",
  });
  assert.match(onlyPrompt, /Codemode guideline must appear in on mode\./);
  assert.match(onlyPrompt, /Direct guideline only for only mode\./);

  const heavyTools: ProgrammaticCodeModeToolDefinition[] = [
    makeTool("small_tool", {
      exposure: "codemode",
      namespace: { name: "alpha" },
      summary: "Small tool.",
    }),
    makeTool("heavy_guideline_tool", {
      exposure: "codemode",
      namespace: { name: "beta" },
      summary: "Short.",
      promptGuidelines: ["G".repeat(400)],
    }),
  ];
  const budgetedPrompt = buildCodeModeToolsPrompt(heavyTools, undefined, "", {
    inlineBudget: 30,
    mode: "on",
  });
  assert.match(budgetedPrompt, /small_tool/);
  assert.doesNotMatch(budgetedPrompt, /heavy_guideline_tool/);
  assert.doesNotMatch(budgetedPrompt, /GGGGGGGG/);
  assert.match(budgetedPrompt, /beta \(1\)/);
});

test("EXEC_DESCRIPTION documents Pi 1.7.0 globals and model capabilities", () => {
  assert.match(EXEC_DESCRIPTION, /searchTools/);
  assert.match(EXEC_DESCRIPTION, /describeTool/);
  assert.match(EXEC_DESCRIPTION, /describeNamespace/);
  assert.match(EXEC_DESCRIPTION, /models\.classify/);
  assert.match(EXEC_DESCRIPTION, /models\.generateImages/);
  assert.match(EXEC_DESCRIPTION, /console\.\*/);
  assert.match(EXEC_DESCRIPTION, /top-level return/);
  assert.match(EXEC_DESCRIPTION, /store\(key, value\) and load\(key\)/);
});

test("scopeAllToolsToDeferredCustom uses allTools to exclude hidden and populate direct_only", () => {
  const sourceInfo = createSyntheticSourceInfo("test", { source: "test" });
  const allTools = [
    {
      name: "read",
      description: "Read",
      parameters: hostParams(obj({}, { open: true })),
      exposure: "direct" as const,
      sourceInfo,
    },
    {
      name: "model_only_tool",
      description: "Direct only",
      parameters: hostParams(obj({}, { open: true })),
      exposure: "model-only" as const,
      sourceInfo,
    },
    {
      name: "Agent",
      description: "Agent",
      parameters: hostParams(obj({}, { open: true })),
      exposure: "direct" as const,
      sourceInfo,
    },
    {
      name: "secret_hidden",
      description: "Hidden",
      parameters: hostParams(obj({}, { open: true })),
      exposure: "hidden" as const,
      sourceInfo,
    },
  ];
  const wrapped = scopeAllToolsToDeferredCustom(
    "ALL_TOOLS.direct_only;",
    [makeTool("read"), makeTool(CATALOG_TOOL_NAME, { exposure: "hidden" })],
    undefined,
    undefined,
    allTools,
  );
  const sandbox = {
    ALL_TOOLS: [{ name: "read" }, { name: CATALOG_TOOL_NAME }],
    tools: { read: () => "ok" },
  };
  const directOnly: unknown = runInNewContext(wrapped, sandbox);
  assert.deepEqual(structuredClone(directOnly), ["Agent", "model_only_tool"]);
  assert.deepEqual(structuredClone(sandbox.ALL_TOOLS), [{ name: "read" }]);
});
