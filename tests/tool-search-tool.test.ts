import assert from "node:assert/strict";
import test from "node:test";
import type { ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { RuntimeRecord } from "@choco-pi/shared/runtime-values";
import {
  closeToolNames,
  createToolSearchToolDefinition,
  DISABLED_TOOL_NAMES,
  normalizeToolQuery,
  searchTools,
  type ToolSearchHost,
} from "../profile/extensions/lib/tool-search-tool.ts";
import { defaultExtensionToolContext } from "./helpers/host-fixtures.ts";
import { makeToolInfo } from "./test-fixtures.ts";

interface CatalogItem {
  name: string;
  description: string;
  exposure?: ToolExposure;
  sourceInfo?: { source: string; path: string };
  parameters?: RuntimeRecord;
  promptGuidelines?: string[];
  namespace?: ToolNamespace;
}

const CATALOG: CatalogItem[] = [
  { name: "exec", description: "Run JavaScript source only; no JSON/fences" },
  {
    name: "wait",
    description: "Resume or terminate a yielded exec JavaScript cell in this session.",
  },
  { name: "tool_search", description: "Find tools by name or capability." },
  { name: "web_run", description: "Search the web and open result pages." },
  { name: "apply_patch", description: "Edit files with a patch." },
  {
    name: "exec_command",
    description: "Runs a command in a PTY, returning output or a session ID.",
  },
  { name: "symbol_search", description: "Find relevant files by identifier." },
  { name: "read_symbol", description: "Read one symbol's body instead of the whole file." },
  { name: "read_enclosing", description: "Read the enclosing symbol or callback body for a line." },
  { name: "module_report", description: "Inspect a module's symbols and relationships." },
  {
    name: "session_read",
    description: "Read recent messages from another persisted conversation.",
  },
  { name: "session_send", description: "Steer another live project conversation." },
  { name: "session_list", description: "List persisted project conversations." },
  { name: "shell_stop", description: "Stop a managed shell process." },
  { name: "shell_start", description: "Start a managed long-running background process." },
  { name: "Agent", description: "Launch a child-safe nested subagent for bounded delegated work." },
  {
    name: "lsp_diagnostics",
    description: "Check files or directories for language-server diagnostics.",
  },
  {
    name: "grep",
    description: "Search file contents for a pattern.",
    sourceInfo: { source: "builtin", path: "builtin:grep" },
  },
  {
    name: "read",
    description: "Read the contents of a file.",
    sourceInfo: { source: "builtin", path: "builtin:read" },
  },
  {
    name: "write",
    description: "Write content to a file.",
    sourceInfo: { source: "builtin", path: "builtin:write" },
  },
  {
    name: "mcp__docs__read_page",
    description: "Read a documentation page.",
    sourceInfo: { source: "builtin", path: "builtin:mcp" },
  },
  {
    name: "mcp__notion__search",
    description: "Search the Notion workspace for pages and databases.",
    exposure: "deferred",
  },
  {
    name: "mcp__github__search_code",
    description: "Search code across GitHub repositories.",
    exposure: "deferred",
  },
];

interface FakeHost extends ToolSearchHost {
  commits: string[][];
}

function host(active: string[], catalog: readonly CatalogItem[] = CATALOG): FakeHost {
  const state = { active: [...active] };
  const commits: string[][] = [];
  return {
    commits,
    getAllTools: () =>
      catalog.map((tool) => {
        const info = makeToolInfo(tool.name, {
          description: tool.description,
          parameters: tool.parameters ?? {},
          promptGuidelines: tool.promptGuidelines,
          namespace: tool.namespace,
          exposure: tool.exposure ?? "direct",
        });
        if (tool.sourceInfo) info.sourceInfo = { ...info.sourceInfo, ...tool.sourceInfo };
        return info;
      }),
    getActiveTools: () => [...state.active],
    setActiveTools: (names: string[]) => {
      commits.push([...names]);
      state.active = [...names];
    },
  };
}

const CODE_MODE = ["exec", "wait", "tool_search"];
const NORMAL = ["read", "bash", "edit", "write", "tool_search"];

test("query normalization strips operators, tools. prefixes, and splits names", () => {
  assert.deepEqual(normalizeToolQuery("+read +grep").terms, ["read", "grep"]);
  assert.deepEqual(normalizeToolQuery("tools.symbol_search").exact, "symbol_search");
  assert.deepEqual(normalizeToolQuery("mcp__github__searchCode").terms, [
    "mcp",
    "github",
    "search",
    "code",
  ]);
});

for (const query of ["+read file", "+read +grep", "+read +write +grep"]) {
  test(`Code Mode: ${JSON.stringify(query)} from the session logs gets tools or guidance, never a bare empty result`, () => {
    const outcome = searchTools({ host: host(CODE_MODE) }, query, 8);
    assert.doesNotMatch(outcome.output, /^No matching tools found\.$/);
    assert.doesNotMatch(outcome.output, /Code Mode has no read or grep/);
    assert.match(
      outcome.output,
      /In Code Mode, edit and write use tools\.apply_patch; tools\.read, tools\.grep, and tools\.exec_command are callable inside exec\. Default to tools\.ast_grep_search for code search \(definitions, call sites, syntax patterns, symbols\) rather than tools\.grep or shell grep\/rg; navigate and read code with tools\.symbol_search, tools\.lsp_navigation, tools\.ast_grep_outline, tools\.read_symbol, and tools\.read_enclosing before whole-file reads; use tools\.read and tools\.grep for small files, plain-text, literal, log, config, or non-code searches\./,
      "names the Code Mode file tools",
    );
    assert.ok(
      !outcome.tools.some((tool) => tool.name === "write"),
      "builtin write is replaced by apply_patch and is not offered in Code Mode",
    );
  });
}

test("Code Mode search returns tools.grep(...) and tools.read(...) inside exec", () => {
  const grepOutcome = searchTools({ host: host(CODE_MODE) }, "grep", 8);
  const grepEntry = grepOutcome.tools.find((tool) => tool.name === "grep");
  assert.ok(grepEntry, "grep is discoverable in Code Mode");
  assert.match(grepEntry.call, /^tools\.grep\(.*\) inside exec$/);
  assert.doesNotMatch(grepOutcome.output, /Code Mode has no read or grep/);

  const readOutcome = searchTools({ host: host(CODE_MODE) }, "read", 8);
  const readEntry = readOutcome.tools.find((tool) => tool.name === "read");
  assert.ok(readEntry, "read is discoverable in Code Mode");
  assert.match(readEntry.call, /^tools\.read\(.*\) inside exec$/);
  assert.doesNotMatch(readOutcome.output, /Code Mode has no read or grep/);
});

test("Code Mode bridges builtin read, grep, bash, powershell, find, ls while excluding edit and write", () => {
  const custom: CatalogItem[] = [
    { name: "exec", description: "Run JavaScript" },
    {
      name: "read",
      description: "Read a file.",
      sourceInfo: { source: "builtin", path: "builtin:read" },
    },
    {
      name: "grep",
      description: "Search files.",
      sourceInfo: { source: "builtin", path: "builtin:grep" },
    },
    {
      name: "bash",
      description: "Run bash commands.",
      sourceInfo: { source: "builtin", path: "builtin:bash" },
    },
    {
      name: "powershell",
      description: "Run powershell commands.",
      sourceInfo: { source: "builtin", path: "builtin:powershell" },
    },
    {
      name: "find",
      description: "Find files by glob.",
      sourceInfo: { source: "builtin", path: "builtin:find" },
    },
    {
      name: "ls",
      description: "List directory contents.",
      sourceInfo: { source: "builtin", path: "builtin:ls" },
    },
    {
      name: "edit",
      description: "Edit a file.",
      sourceInfo: { source: "builtin", path: "builtin:edit" },
    },
    {
      name: "write",
      description: "Write a file.",
      sourceInfo: { source: "builtin", path: "builtin:write" },
    },
    { name: "shell_start", description: "Start a managed shell." },
  ];
  const fake = host([...CODE_MODE, "shell_start"], custom);
  for (const name of ["read", "grep", "bash", "powershell", "find", "ls"]) {
    const outcome = searchTools({ host: fake }, name, 8);
    const match = outcome.tools.find((tool) => tool.name === name);
    assert.ok(match, name + " is bridged in Code Mode");
    assert.equal(match.call, "tools." + name + "(...) inside exec");
  }
  for (const excluded of ["edit", "write"]) {
    const outcome = searchTools({ host: fake }, excluded, 8);
    assert.ok(!outcome.tools.some((tool) => tool.name === excluded), excluded + " stays excluded");
  }
  const direct = searchTools({ host: fake }, "shell_start", 8);
  assert.equal(direct.tools[0]?.name, "shell_start");
  assert.equal(direct.tools[0]?.call, "declared tool; call it directly");
});

test("Code Mode search keeps tools from built-in extensions such as MCP", () => {
  const outcome = searchTools({ host: host(CODE_MODE) }, "documentation page", 5);
  const page = outcome.tools.find((tool) => tool.name === "mcp__docs__read_page");
  assert.ok(page, "the MCP tool is found");
  assert.match(page.call, /tools\.mcp__docs__read_page\(/);
});

test("an exact name ranks first and MCP tools do not outrank it", () => {
  const outcome = searchTools({ host: host(CODE_MODE) }, "symbol_search", 8);
  assert.equal(outcome.tools[0]?.name, "symbol_search");
  assert.equal(outcome.tools[0]?.call, "tools.symbol_search(...) inside exec");
  assert.equal(
    searchTools({ host: host(CODE_MODE) }, "tools.symbol_search", 8).tools[0]?.name,
    "symbol_search",
  );
});

test("capability words find session_read", () => {
  const names = searchTools({ host: host(CODE_MODE) }, "session read transcript", 8).tools.map(
    (tool) => tool.name,
  );
  assert.ok(names.slice(0, 3).includes("session_read"), names.join(", "));
});

test("tool_search definition sets exposure model-only and reachesTools all", () => {
  const fake = host(NORMAL);
  const def = createToolSearchToolDefinition({ host: fake });
  assert.equal(def.exposure, "model-only");
  assert.equal(def.reachesTools?.({}), "all");
  assert.equal(DISABLED_TOOL_NAMES.has("grep"), false);
});

test("grep is no longer disabled and is discoverable in normal mode", () => {
  const fake = host(NORMAL);
  const outcome = searchTools({ host: fake }, "grep", 8);
  assert.equal(outcome.tools[0]?.name, "grep");
  assert.ok(outcome.loaded.includes("grep"));
  assert.ok(fake.getActiveTools().includes("grep"));
});

test("BM25 ranking: name words outrank description words, and rare IDF terms beat common terms", () => {
  const custom: CatalogItem[] = [
    { name: "zeta", description: "search things" },
    { name: "beta_search", description: "other" },
    { name: "alpha", description: "search more" },
  ];
  const nameFirst = searchTools({ host: host(CODE_MODE, custom) }, "search", 5);
  assert.deepEqual(
    nameFirst.tools.map((tool) => tool.name),
    ["beta_search", "alpha", "zeta"],
  );

  const idfCatalog: CatalogItem[] = [
    { name: "item_a", description: "sync data item" },
    { name: "item_b", description: "sync data item" },
    { name: "item_c", description: "sync data item" },
    { name: "item_d", description: "sync telemetry histogram" },
  ];
  const idfOutcome = searchTools({ host: host(CODE_MODE, idfCatalog) }, "sync histogram", 4);
  assert.equal(idfOutcome.tools[0]?.name, "item_d");
});

test("BM25 indexes recursive $ref parameter schemas, namespace metadata, and CJK text", async () => {
  const custom: CatalogItem[] = [
    {
      name: "mcp__tracker__create_ticket",
      description: "Create a work item.",
      exposure: "deferred",
      namespace: {
        name: "mcp__tracker",
        aliases: ["tracker", "issues"],
        description: "Linear issue tracking workspace",
        instructions: "Always include triage priority labels",
      },
      parameters: {
        type: "object",
        $defs: {
          milestoneRef: {
            type: "object",
            properties: {
              sprint_cadence: { type: "string", description: "Quarterly milestone cadence" },
            },
          },
        },
        properties: {
          milestone: { $ref: "#/$defs/milestoneRef" },
        },
      },
    },
    {
      name: "mcp__docs__search_cn",
      description: "搜索中文技术文档和知识库",
      exposure: "deferred",
      namespace: {
        name: "mcp__docs",
        aliases: ["docs"],
        description: "Documentation server",
      },
    },
  ];

  const refOutcome = searchTools({ host: host(CODE_MODE, custom) }, "sprint_cadence", 5);
  assert.equal(refOutcome.tools[0]?.name, "mcp__tracker__create_ticket");
  assert.equal(refOutcome.tools[0]?.namespace, "mcp__tracker");
  assert.match(refOutcome.output, /mcp__tracker__create_ticket \[mcp__tracker\]/);

  const nsOutcome = searchTools({ host: host(CODE_MODE, custom) }, "triage priority", 5);
  assert.equal(nsOutcome.tools[0]?.name, "mcp__tracker__create_ticket");

  const cjkOutcome = searchTools({ host: host(CODE_MODE, custom) }, "知识库", 5);
  assert.equal(cjkOutcome.tools[0]?.name, "mcp__docs__search_cn");

  const aliasFiltered = searchTools({ host: host(CODE_MODE, custom) }, "search", 5, "docs");
  assert.deepEqual(
    aliasFiltered.tools.map((tool) => tool.name),
    ["mcp__docs__search_cn"],
  );

  const def = createToolSearchToolDefinition({ host: host(CODE_MODE, custom) });
  const execResult = await def.execute(
    "call-1",
    { query: "work item", namespace: "issues" },
    undefined,
    undefined,
    defaultExtensionToolContext(),
  );
  assert.equal(execResult.details.tools[0]?.name, "mcp__tracker__create_ticket");
  assert.deepEqual(execResult.details.loaded, []);
});

test("Code Mode search is a lookup: the active tools never change", () => {
  const fake = host(CODE_MODE);
  const outcome = searchTools({ host: fake }, "notion search", 8);
  assert.equal(outcome.mode, "code");
  assert.ok(outcome.tools.some((tool) => tool.name === "mcp__notion__search"));
  assert.deepEqual(outcome.loaded, []);
  assert.deepEqual(fake.commits, []);
  assert.deepEqual(fake.getActiveTools(), CODE_MODE);
});

test("Code Mode search leaves out direct-only tools that are not declared", () => {
  const outcome = searchTools({ host: host(CODE_MODE) }, "shell", 8);
  const names = outcome.tools.map((tool) => tool.name);
  assert.ok(names.includes("shell_stop"));
  assert.ok(!names.includes("shell_start"), "shell_start is direct-only and not active");
});

test("Code Mode search names the native exec call for a tool code mode renames", () => {
  const outcome = searchTools({ host: host(CODE_MODE) }, "web_run", 3);
  const web = outcome.tools.find((tool) => tool.name === "web_run");
  assert.ok(web, "web_run is found");
  assert.match(web.call, /tools\.web__run\(/);
});

test("normal-mode search activates a direct tool the lean surface withholds, additively", () => {
  const fake = host(NORMAL);
  const activated: string[] = [];
  const outcome = searchTools(
    { host: fake, onActivate: (names) => activated.push(...names) },
    "symbol_search",
    8,
  );
  assert.equal(outcome.mode, "normal");
  assert.deepEqual(outcome.loaded[0], "symbol_search");
  assert.deepEqual(fake.getActiveTools().slice(0, NORMAL.length), NORMAL);
  assert.ok(fake.getActiveTools().includes("symbol_search"));
  assert.deepEqual(activated, outcome.loaded);
});

test("normal-mode search loads no tool whose nested schema property name providers reject", () => {
  const catalog: CatalogItem[] = [
    ...CATALOG,
    {
      name: "mcp__atlas__aggregate",
      description: "Aggregate atlas pipelines.",
      exposure: "codemode",
      parameters: {
        type: "object",
        properties: {
          stage: { type: "object", properties: { $vectorSearch: { type: "object" } } },
        },
      },
    },
    {
      name: "atlas_direct_pipeline",
      description: "Run atlas pipelines directly.",
      parameters: { type: "object", properties: { "StartTime<": { type: "string" } } },
    },
    {
      name: "mcp__atlas__match",
      description: "Match atlas pipelines by operator.",
      exposure: "codemode",
      parameters: {
        type: "object",
        properties: { operator: { type: "string", enum: ["$match"], default: "$match" } },
      },
    },
  ];
  const fake = host(NORMAL, catalog);
  const outcome = searchTools({ host: fake }, "atlas pipelines", 8);
  assert.deepEqual(outcome.loaded, ["mcp__atlas__match"]);
  assert.ok(!fake.getActiveTools().includes("mcp__atlas__aggregate"));
  const aggregate = outcome.tools.find((tool) => tool.name === "mcp__atlas__aggregate");
  assert.match(aggregate?.call ?? "", /^not loaded: .* inside exec$/);
  assert.ok(
    !outcome.tools.some((tool) => tool.name === "atlas_direct_pipeline"),
    "an inactive direct tool exec cannot reach is left out",
  );
});

test("an empty result names close tool names, or else the Code Mode way to reach tools", () => {
  const close = searchTools({ host: host(CODE_MODE) }, "symbl_serch", 8);
  assert.deepEqual(close.tools, []);
  assert.match(close.output, /Close names: symbol_search\./);

  const none = searchTools({ host: host(CODE_MODE) }, "qqqq", 8);
  assert.match(none.output, /tools\.<name>\(\.\.\.\) inside exec, and ALL_TOOLS lists them/);
});

test("guidance text is identical for equal inputs", () => {
  const first = searchTools({ host: host(CODE_MODE) }, "+read +grep", 8).output;
  const second = searchTools({ host: host(CODE_MODE) }, "+read +grep", 8).output;
  assert.equal(first, second);
});

test("close names ignore case and separators", () => {
  const names = CATALOG.map((tool) => tool.name);
  assert.equal(closeToolNames("SymbolSearch", names)[0], "symbol_search");
  assert.equal(closeToolNames("tools.Session-Read", names)[0], "session_read");
});
