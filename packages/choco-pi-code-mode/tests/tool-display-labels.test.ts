import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createEventBus,
  createExtensionRuntime,
  createSyntheticSourceInfo,
  type ExtensionAPI,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { Container, Text } from "@earendil-works/pi-tui";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import { hostParams } from "../src/schema-bridge.ts";
import {
  type CodeModeToolLabelSource,
  renderExecCall,
} from "../src/tools/code-mode/call-rendering.ts";
import { createCodeModeRenderTracker } from "../src/tools/code-mode/render-tracker.ts";
import {
  collectBridgedTools,
  collectBridgedToolsFromPi,
  type RegisteredToolSource,
  type ToolCatalogEntry,
} from "../src/tools/code-mode/registered-tool-bridge.ts";
import { codeModeToolDisplayName } from "../src/tools/code-mode/tool-identity.ts";
import { registerCodeModeTools } from "../src/tools/code-mode/tools.ts";
import { renderTraceAndOutput } from "../src/tools/code-mode/trace-rendering.ts";
import type {
  CodeModeRenderContext,
  ProgrammaticCodeModeToolDefinition,
  RuntimeToolTrace,
} from "../src/tools/code-mode/types.ts";
import { createToolContextFixture } from "./tool-context-fixture.ts";
import { plainTheme } from "../../../tests/helpers/host-fixtures.ts";
import { makeToolInfo, makeToolLoadout, makeToolRenderContext } from "./host-fixtures.ts";

const PLAIN_THEME = plainTheme();
const PARAMETERS = hostParams(obj({ query: str() }, { open: true }));
const PI_BUILTIN_NAMES = ["read", "find", "ls", "grep", "bash", "powershell"];
const PI_BUILTIN_LABELS = {
  read: "Read file",
  find: "Find files",
  ls: "List directory",
  grep: "Search text",
  bash: "Run Bash command",
  powershell: "Run PowerShell command",
};

function agentTool(name: string, label: string): AgentTool {
  return {
    name,
    label,
    description: `${name} tool`,
    parameters: PARAMETERS,
    execute() {
      return Promise.resolve({ content: [], details: undefined });
    },
  };
}

type Provenance = "builtin" | "extension";

function sourceInfoFor(name: string, provenance: Provenance) {
  if (provenance === "builtin")
    return createSyntheticSourceInfo(`builtin:${name}`, { source: "builtin" });
  return createSyntheticSourceInfo("test", { source: "test" });
}

const CODEMODE_ON_SETTINGS = SettingsManager.inMemory({ codemode: { mode: "on" } }).getSettings();

function catalogEntry(
  name: string,
  label?: string,
  provenance: Provenance = "extension",
): ToolCatalogEntry {
  const entry = makeToolInfo(name, {
    description: `${name} tool`,
    parameters: PARAMETERS,
    sourceInfo: sourceInfoFor(name, provenance),
  });
  return label === undefined ? entry : { ...entry, label };
}

function extensionTool(name: string, label: string): ToolDefinition {
  return {
    name,
    label,
    description: `${name} tool`,
    parameters: PARAMETERS,
    execute() {
      return Promise.resolve({
        content: [{ type: "text", text: "nested output marker" }],
        details: undefined,
      });
    },
  };
}

function syntheticTool(
  name: string,
  label: string,
  renderers: Pick<ProgrammaticCodeModeToolDefinition, "renderCall" | "renderResult"> = {},
): ProgrammaticCodeModeToolDefinition {
  return {
    name,
    label,
    usage: "",
    kind: "function",
    deferLoading: false,
    invoke: () => Promise.resolve(undefined),
    ...renderers,
  };
}

function displayNames(tools: readonly ProgrammaticCodeModeToolDefinition[]) {
  return Object.fromEntries(
    tools.map((tool) => [tool.name, codeModeToolDisplayName(tool.name, tool.label)]),
  );
}

function renderTraces(
  traces: RuntimeToolTrace[],
  tools: ProgrammaticCodeModeToolDefinition[],
  expanded: boolean,
): string[] {
  return renderTraceAndOutput(
    traces,
    0,
    tools,
    new Container(),
    false,
    { expanded, isPartial: false },
    PLAIN_THEME,
    { toolCallId: "call-1", cwd: "/workspace" },
    new Map(),
  )
    .render(240)
    .map((line) => line.trimEnd());
}

function renderPreview(
  code: string,
  labelSource: CodeModeToolLabelSource | undefined,
  context: CodeModeRenderContext = {},
): string {
  const tracker = createCodeModeRenderTracker();
  tracker.finish("call-1");
  return renderExecCall(
    { code },
    PLAIN_THEME,
    { toolCallId: "call-1", isPartial: false, ...context },
    tracker,
    labelSource,
  )
    .render(240)
    .map((line) => line.trimEnd())
    .join("\n");
}

function doneTrace(name: string): RuntimeToolTrace {
  return { id: `trace-${name}`, name, input: {}, status: "done" };
}

function searchTrace(status: RuntimeToolTrace["status"]): RuntimeToolTrace {
  const trace: RuntimeToolTrace = {
    id: "trace-1",
    name: "ast_grep_search",
    input: { pattern: "foo($A)" },
    status,
  };
  if (status !== "running") trace.result = { content: [{ type: "text", text: "match body" }] };
  if (status === "error") trace.error = "pattern failed";
  return trace;
}

test("authored labels stay verbatim while only fallbacks receive technical token casing", () => {
  for (const label of [
    "Search code patterns",
    "AST-Grep Outline",
    "Activate choco-pi-lsp Tools",
    "Outline with ast-grep",
    "GitHub pull requests",
    "1Password item",
    "iOS simulator",
    "macOS dialog",
    "docs/get_page",
    "ast url lookup",
  ])
    assert.equal(codeModeToolDisplayName("some_tool", label), label);
  assert.equal(codeModeToolDisplayName("some_tool", "  docs/get_page  "), "docs/get_page");
  assert.equal(codeModeToolDisplayName("ast_grep_search", "ast_grep_search"), "AST grep search");
  assert.equal(codeModeToolDisplayName("ast_grep_search"), "AST grep search");
  assert.equal(codeModeToolDisplayName("get_url_id", "   "), "Get URL ID");
  assert.equal(codeModeToolDisplayName("mcp__docs__get_page"), "MCP docs get page");
  assert.equal(codeModeToolDisplayName("lsp-api_ui"), "LSP API UI");
  assert.equal(codeModeToolDisplayName("custom_tool"), "Custom tool");
  assert.equal(codeModeToolDisplayName("__"), "__");
});

test("pinned Pi built-in placeholders get readable labels only with built-in provenance", () => {
  const catalog = {
    getAllTools: () => PI_BUILTIN_NAMES.map((name) => catalogEntry(name, undefined, "builtin")),
  };
  const withRawRegistered = collectBridgedToolsFromPi(catalog, {
    registeredTools: PI_BUILTIN_NAMES.map((name) => agentTool(name, name)),
  });
  assert.deepEqual(displayNames(withRawRegistered), PI_BUILTIN_LABELS);
  assert.deepEqual(displayNames(collectBridgedToolsFromPi(catalog)), PI_BUILTIN_LABELS);

  const sameNamed = collectBridgedToolsFromPi(
    {
      getAllTools: () => [
        catalogEntry("read", "read", "extension"),
        catalogEntry("ls", undefined, "extension"),
        {
          ...catalogEntry("grep"),
          sourceInfo: createSyntheticSourceInfo("builtin:grep", { source: "test" }),
        },
      ],
    },
    { registeredTools: [agentTool("read", "read")] },
  );
  assert.deepEqual(displayNames(sameNamed), { read: "Read", ls: "Ls", grep: "Grep" });

  const legacySource: RegisteredToolSource = {
    getAllRegisteredTools: () => [
      { definition: extensionTool("read", "read"), sourceInfo: sourceInfoFor("read", "builtin") },
      { definition: extensionTool("ls", "ls"), sourceInfo: sourceInfoFor("ls", "extension") },
      { definition: extensionTool("find", "find"), sourceInfo: sourceInfoFor("find", "extension") },
    ],
  };
  const legacy = collectBridgedTools(legacySource);
  assert.deepEqual(displayNames(legacy), { read: "Read file", ls: "Ls", find: "Find" });
  const authored = collectBridgedToolsFromPi(
    {
      getAllTools: () => [
        catalogEntry("bash", undefined, "builtin"),
        catalogEntry("read", "Read", "builtin"),
        catalogEntry("custom_raw", "custom_raw"),
      ],
    },
    { registeredTools: [agentTool("bash", "Sandbox shell")] },
  );
  assert.deepEqual(displayNames(authored), {
    bash: "Sandbox shell",
    read: "Read",
    custom_raw: "Custom raw",
  });
});

test("bridged labels prefer the best authored metadata across execute-time and loadout tools", () => {
  const bridged = collectBridgedToolsFromPi(
    {
      getAllTools: () => [
        catalogEntry("web_search"),
        catalogEntry("lsp_diagnostics"),
        catalogEntry("project_report", "Catalog report"),
        catalogEntry("unlabeled_tool"),
      ],
    },
    {
      callableTools: [
        agentTool("web_search", "web_search"),
        agentTool("lsp_diagnostics", "Live diagnostics"),
      ],
      registeredTools: [
        agentTool("web_search", "Search the web"),
        agentTool("lsp_diagnostics", "Get LSP diagnostics"),
        agentTool("project_report", "project_report"),
      ],
    },
  );
  assert.deepEqual(displayNames(bridged), {
    web_search: "Search the web",
    lsp_diagnostics: "Live diagnostics",
    project_report: "Catalog report",
    unlabeled_tool: "Unlabeled tool",
  });
});

test("the exec preview resolves loadout labels on first paint before execute", async () => {
  const eventBus = createEventBus();
  const runtime = createExtensionRuntime();
  runtime.getSettings = () => CODEMODE_ON_SETTINGS;
  const catalog = [catalogEntry("ast_grep_search"), catalogEntry("mcp__docs__get_page")];
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        providesRenderers: true,
        getTools: (_ctx, registeredTools) =>
          collectBridgedToolsFromPi(
            { getAllTools: () => catalog },
            registeredTools ? { registeredTools } : {},
          ),
      });
    },
    process.cwd(),
    eventBus,
    runtime,
    "code-mode-display-labels",
  );
  try {
    const execTool = extension.tools.get("exec")?.definition;
    assert.ok(execTool?.prepareLoadout);
    const renderCall = execTool.renderCall;
    assert.ok(renderCall);
    const paint = () =>
      renderCall(
        {
          code: [
            'await tools.ast_grep_search({ query: "x" });',
            'await tools.mcp__docs__get_page({ query: "y" });',
          ].join("\n"),
        },
        PLAIN_THEME,
        makeToolRenderContext({
          toolCallId: "first-paint",
          expanded: false,
          isPartial: true,
          executionStarted: false,
        }),
      )
        .render(240)
        .join("\n");
    assert.match(paint(), /Calls AST grep search · MCP docs get page/);
    execTool.prepareLoadout(
      makeToolLoadout({
        declared: [agentTool("exec", "Exec")],
        registered: [
          agentTool("ast_grep_search", "Search code patterns"),
          agentTool("mcp__docs__get_page", "docs/get_page"),
        ],
      }),
    );
    assert.match(paint(), /Calls Search code patterns · docs\/get_page/);
  } finally {
    await registration?.shutdown();
  }
});

test("the outer preview matches nested trace labels in source order without duplicates", () => {
  const tools = [
    syntheticTool("ast_grep_search", "Search code patterns"),
    syntheticTool("mcp__docs__get_page", "docs/get_page"),
    syntheticTool("gh_pr_view", "GitHub PR view"),
    syntheticTool("ast_grep_outline", "ast_grep_outline"),
  ];
  let lookups = 0;
  const labelSource = () => {
    lookups += 1;
    return tools;
  };
  const code = [
    "await tools.gh_pr_view({});",
    'await tools["mcp__docs__get_page"]({});',
    "await tools.ast_grep_search({});",
    "await tools.gh_pr_view({});",
    "await tools.ast_grep_outline({});",
    "await tools.unknown_helper({});",
  ].join("\n");
  const names = [
    "gh_pr_view",
    "mcp__docs__get_page",
    "ast_grep_search",
    "ast_grep_outline",
    "unknown_helper",
  ];
  const labels = [
    "GitHub PR view",
    "docs/get_page",
    "Search code patterns",
    "AST grep outline",
    "Unknown helper",
  ];
  assert.ok(renderPreview(code, labelSource).endsWith(`Calls ${labels.join(" · ")}`));
  assert.equal(lookups, 1);
  assert.deepEqual(
    renderTraces(names.map(doneTrace), tools, false),
    labels.map((label, index) => `${index + 1}. • ${label} · completed`),
  );

  renderPreview(`// @description: Inspect code\n${code}`, labelSource);
  renderPreview(code, labelSource, { expanded: true });
  assert.equal(lookups, 1);
  const failing = () => {
    throw new Error("render tools unavailable");
  };
  assert.match(
    renderPreview(code, failing),
    /Calls Gh pr view · MCP docs get page · AST grep search · AST grep outline · Unknown helper$/,
  );
});

test("collapsed, expanded, and renderer-failure traces share one title with neutral status", () => {
  const plain = syntheticTool("ast_grep_search", "Search code patterns");
  const throwing = syntheticTool("ast_grep_search", "Search code patterns", {
    renderCall: () => {
      throw new Error("renderer failed");
    },
  });
  const empty = syntheticTool("ast_grep_search", "Search code patterns", {
    renderCall: () => new Container(),
  });
  const custom = syntheticTool("ast_grep_search", "Search code patterns", {
    renderCall: () => new Text("custom call header", 0, 0),
  });
  for (const [status, statusText] of [
    ["running", "running"],
    ["done", "completed"],
    ["error", "failed"],
  ] as const) {
    const trace = searchTrace(status);
    const title = `1. • Search code patterns · ${statusText}`;
    const collapsed = renderTraces([trace], [plain], false);
    const expanded = renderTraces([trace], [plain], true);
    const fallback = renderTraces([trace], [throwing], true);
    assert.deepEqual(collapsed, [title]);
    assert.equal(expanded[0], title);
    assert.equal(fallback[0], title);
    assert.deepEqual(renderTraces([trace], [empty], true).slice(0, 1), [title]);
    assert.deepEqual(renderTraces([trace], [empty], false), [title]);
    assert.equal(renderTraces([trace], [custom], true)[0], "1. custom call header");
    for (const rendered of [expanded, fallback]) {
      assert.match(rendered.join("\n"), /foo\(\$A\)/);
      if (status !== "running") assert.match(rendered.join("\n"), /match body/);
      if (status === "error") assert.match(rendered.join("\n"), /pattern failed/);
    }
    for (const rendered of [collapsed, expanded, fallback])
      assert.doesNotMatch(rendered.join("\n"), /\b(?:Ran|Running|Failed) |ast_grep_search/);
  }

  const workflow = syntheticTool("workflow_run", "Run workflow");
  const waitFor = syntheticTool("wait_for", "Wait for UI condition");
  assert.deepEqual(
    renderTraces(
      [doneTrace("workflow_run"), { ...doneTrace("wait_for"), status: "error" }],
      [workflow, waitFor],
      false,
    ),
    ["1. • Run workflow · completed", "2. • Wait for UI condition · failed"],
  );
});

interface LiveLabelScenario {
  readonly loadoutLabel: string;
  readonly liveLabel: string;
  readonly lateLabel: string | undefined;
}

const LIVE_LABEL_SCENARIOS: readonly LiveLabelScenario[] = [
  { loadoutLabel: "Get LSP diagnostics", liveLabel: "Live diagnostics", lateLabel: undefined },
  {
    loadoutLabel: "lsp_diagnostics",
    liveLabel: "lsp_diagnostics",
    lateLabel: "Get LSP diagnostics",
  },
];

type LiveExecArgs = { code: string };
type LiveRenderContext = (expanded: boolean) => ReturnType<typeof makeToolRenderContext>;
type ExecToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ExecResultRenderer = NonNullable<ToolDefinition["renderResult"]>;

async function withLiveTraceExecTool(
  run: (execTool: ToolDefinition) => Promise<void>,
): Promise<void> {
  const runtime = createExtensionRuntime();
  runtime.getSettings = () => CODEMODE_ON_SETTINGS;
  const catalog = [catalogEntry("lsp_diagnostics")];
  runtime.getAllTools = () => catalog;
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        providesRenderers: true,
        getTools: (_ctx, registeredTools) =>
          collectBridgedToolsFromPi(
            { getAllTools: () => catalog },
            registeredTools ? { registeredTools } : {},
          ),
      });
    },
    process.cwd(),
    createEventBus(),
    runtime,
    "code-mode-live-trace-labels",
  );
  try {
    const execTool = extension.tools.get("exec")?.definition;
    assert.ok(execTool?.prepareLoadout);
    await run(execTool);
  } finally {
    await registration?.shutdown();
  }
}

function prepareLiveLoadout(execTool: ToolDefinition, tool: AgentTool): void {
  assert.ok(execTool.prepareLoadout);
  execTool.prepareLoadout(
    makeToolLoadout({
      declared: [agentTool("exec", "Exec")],
      callable: [tool],
      registered: [tool],
    }),
  );
}

function liveRenderContext(args: LiveExecArgs): LiveRenderContext {
  return (expanded) =>
    makeToolRenderContext({
      toolCallId: "live-exec",
      args,
      cwd: process.cwd(),
      expanded,
      isPartial: false,
      executionStarted: !expanded,
      showImages: false,
      isError: false,
    });
}

async function executeLiveExec(
  execTool: ToolDefinition,
  args: LiveExecArgs,
  liveTool: AgentTool,
): Promise<{ result: ExecToolResult; calls: string[] }> {
  const calls: string[] = [];
  const context = createToolContextFixture({
    cwd: process.cwd(),
    sessionManager: SessionManager.inMemory(process.cwd()),
    tools: [liveTool],
    executeTool: (name, input) => {
      calls.push(`${name}:${JSON.stringify(input)}`);
      return Promise.resolve({
        toolCall: { type: "toolCall", id: "nested-live", name, arguments: { query: "test" } },
        result: {
          content: [{ type: "text", text: "nested output marker" }],
          details: undefined,
        },
        isError: false,
      });
    },
  });
  const result = await execTool.execute("live-exec", args, undefined, undefined, context);
  return { result, calls };
}

function renderedTraceTitle(
  renderResult: ExecResultRenderer,
  result: ExecToolResult,
  renderContext: LiveRenderContext,
  expanded: boolean,
): string[] {
  return renderResult(result, { expanded, isPartial: false }, PLAIN_THEME, renderContext(expanded))
    .render(120)
    .map((line) => line.trimEnd());
}

function assertExecutedTraceTitles(
  renderResult: ExecResultRenderer,
  result: ExecToolResult,
  renderContext: LiveRenderContext,
  scenario: LiveLabelScenario,
): void {
  const [collapsed, expanded] = [false, true].map((isExpanded) =>
    renderedTraceTitle(renderResult, result, renderContext, isExpanded),
  );
  const title = scenario.lateLabel
    ? "1. • LSP diagnostics · completed"
    : "1. • Live diagnostics · completed";
  assert.equal(
    collapsed?.find((line) => line.startsWith("1. ")),
    title,
  );
  assert.equal(
    expanded?.find((line) => line.startsWith("1. ")),
    title,
  );
  assert.match(expanded.join("\n"), /nested output marker/);
}

function assertLateLoadoutTitles(
  execTool: ToolDefinition,
  renderResult: ExecResultRenderer,
  result: ExecToolResult,
  renderContext: LiveRenderContext,
  lateLabel: string,
): void {
  prepareLiveLoadout(execTool, agentTool("lsp_diagnostics", lateLabel));
  const lateTitles = [false, true].map((expanded) =>
    renderResult(result, { expanded, isPartial: false }, PLAIN_THEME, renderContext(expanded))
      .render(120)
      .map((line) => line.trim())
      .find((line) => line.startsWith("1. ")),
  );
  assert.deepEqual(lateTitles, [
    "1. • Get LSP diagnostics · completed",
    "1. • Get LSP diagnostics · completed",
  ]);
}

async function assertLiveTraceLabels(scenario: LiveLabelScenario): Promise<void> {
  await withLiveTraceExecTool(async (execTool) => {
    const { renderCall, renderResult } = execTool;
    assert.ok(renderCall && renderResult);
    const args = { code: 'await tools.lsp_diagnostics({ query: "test" });' };
    const renderContext = liveRenderContext(args);
    prepareLiveLoadout(execTool, agentTool("lsp_diagnostics", scenario.loadoutLabel));
    assert.match(
      renderCall(args, PLAIN_THEME, renderContext(false)).render(120).join("\n"),
      scenario.lateLabel ? /Calls LSP diagnostics/ : /Calls Get LSP diagnostics/,
    );
    const liveTool = agentTool("lsp_diagnostics", scenario.liveLabel);
    const { result, calls } = await executeLiveExec(execTool, args, liveTool);
    assert.deepEqual(calls, ['lsp_diagnostics:{"query":"test"}']);
    assertExecutedTraceTitles(renderResult, result, renderContext, scenario);
    if (scenario.lateLabel !== undefined) {
      assertLateLoadoutTitles(execTool, renderResult, result, renderContext, scenario.lateLabel);
    }
  });
}

function assertOlderTracesFallBack(): void {
  const loadout = [syntheticTool("lsp_diagnostics", "Get LSP diagnostics")];
  const older = doneTrace("lsp_diagnostics");
  for (const expanded of [false, true]) {
    assert.equal(
      renderTraces([older], loadout, expanded)[0],
      "1. • Get LSP diagnostics · completed",
    );
    assert.equal(
      renderTraces([{ ...older, label: "lsp_diagnostics" }], loadout, expanded)[0],
      "1. • Get LSP diagnostics · completed",
    );
    assert.equal(
      renderTraces([{ ...older, label: "Live diagnostics" }], loadout, expanded)[0],
      "1. • Live diagnostics · completed",
    );
  }
  assert.equal(renderTraces([older], [], false)[0], "1. • LSP diagnostics · completed");
}

test("nested traces keep the execute-time label after a real exec; older traces fall back", async () => {
  for (const scenario of LIVE_LABEL_SCENARIOS) await assertLiveTraceLabels(scenario);
  assertOlderTracesFallBack();
});
