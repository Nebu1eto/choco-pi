import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createSyntheticSourceInfo,
  type CompactionSettings,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionEntry,
  type SourceInfo,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { renderContext, usageBar } from "../profile/extensions/lib/context-report.ts";
import statusCommands, { tabBody } from "../profile/extensions/status-commands.ts";
import { isString } from "../profile/extensions/lib/runtime-values.ts";
import {
  makeExtensionAPI,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  plainTheme,
  testModel,
} from "./helpers/host-fixtures.ts";
import { hasFunctions, importModuleRecord } from "./helpers/runtime-load.ts";

const GRID_ROWS = 10;
const GRID_COLUMNS = 10;
const GRID_ROW_WIDTH = GRID_COLUMNS * 2 - 1;
const ANSI_STYLE = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");
const MESSAGE_COLOR = new RegExp(String.raw`\u001b\[38;5;110m⛁\u001b\[0m`);
const FREE_SPACE_COLOR = new RegExp(String.raw`\u001b\[38;5;240m⛶\u001b\[0m`);

function strip(value: string): string {
  return value.replace(ANSI_STYLE, "");
}

const categories = [
  { label: "System prompt", tokens: 4_400, marker: "S" },
  { label: "Custom agents", tokens: 1_800, marker: "A" },
  { label: "Messages", tokens: 194_000, marker: "G" },
];

test("colorized grid has 100 equal-width cells and paints segments", () => {
  const grid = usageBar(categories, 379_000, 16_000, 600_000, true);
  const rows = strip(grid).split("\n");
  const cells = rows.flatMap((row) => row.split(" "));

  assert.equal(rows.length, GRID_ROWS);
  assert.ok(rows.every((row) => row.length === GRID_ROW_WIDTH));
  assert.equal(cells.length, GRID_ROWS * GRID_COLUMNS);
  assert.match(grid, MESSAGE_COLOR);
  assert.match(grid, FREE_SPACE_COLOR);
  assert.ok(cells.includes("⛀"), "a cell marks a segment boundary");
});

test("monochrome grid distinguishes used, free, and buffer cells without ANSI", () => {
  const grid = usageBar(categories, 379_000, 16_000, 600_000, false);

  assert.ok(!grid.includes("\u001b"));
  assert.match(grid, /⛁/);
  assert.match(grid, /⛶/);
  assert.match(grid, /⛝/);
});

test("zero window renders a bounded grid", () => {
  const grid = usageBar(categories, 0, 0, 0, true);
  const rows = strip(grid).split("\n");

  assert.equal(rows.length, GRID_ROWS);
  assert.ok(rows.every((row) => row.length === GRID_ROW_WIDTH));
  assert.equal(rows.flatMap((row) => row.split(" ")).length, GRID_ROWS * GRID_COLUMNS);
});

function toolInfo(name: string, description: string, sourceInfo: SourceInfo): ToolInfo {
  return { name, description, parameters: {}, exposure: "direct", sourceInfo };
}

const TOOLS: ToolInfo[] = [
  toolInfo("read", "Read a file", createSyntheticSourceInfo("builtin:read", { source: "builtin" })),
  toolInfo(
    "figma_get_file",
    "Native Figma tool",
    createSyntheticSourceInfo("<inline:choco-pi-mcp>", { source: "choco-pi-mcp" }),
  ),
  ...["mcp__alpha__read", "mcp__alpha__search", "mcp__beta__list", "read_mcp_resource"].map(
    (name) =>
      toolInfo(
        name,
        "Built-in MCP server tool",
        createSyntheticSourceInfo("builtin:mcp", { source: "builtin" }),
      ),
  ),
];

const INVENTORY: Pick<ExtensionAPI, "getAllTools" | "getActiveTools"> = {
  getAllTools: () => TOOLS,
  getActiveTools: () => ["read"],
};

function contextModel(contextWindow: number, provider = "test"): Model<Api> {
  return { ...testModel(provider, "test-model"), contextWindow };
}

function contextEntries(entries: SessionEntry[]): ExtensionContext["sessionManager"] {
  return makeReadonlySessionManager({ buildContextEntries: () => entries });
}

function userEntry(content: string): SessionEntry {
  return {
    type: "message",
    id: "user",
    parentId: null,
    timestamp: "2026-09-01T00:00:00.000Z",
    message: { role: "user", content, timestamp: 0 },
  };
}

function contextTabContext(
  overrides: Partial<ExtensionCommandContext> = {},
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd: process.cwd(),
    mode: "tui",
    model: contextModel(200_000),
    getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
    getSystemPrompt: () => "system prompt",
    getSystemPromptOptions: () => ({
      cwd: process.cwd(),
      contextFiles: [{ path: "AGENTS.md", content: "project policy" }],
      skills: [],
    }),
    sessionManager: contextEntries([]),
    ui: makeExtensionUIContext({ theme: plainTheme() }),
    ...overrides,
  });
}

function usage(totalTokens: number) {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

test("the Context tab is concise by default and expands its inventories on request", async () => {
  statusCommands(makeExtensionAPI({ getThinkingLevel: () => "medium", ...INVENTORY }));
  const ctx = contextTabContext();
  const concise = await tabBody(ctx, "medium", "context", false);
  const expanded = await tabBody(ctx, "medium", "context", false, true);

  assert.match(concise, /^Context Usage\n/);
  assert.match(concise, /^Tools: 1 active · 5 deferred$/m);
  assert.ok(!concise.includes("Active tools"), "inventories wait for the expanded view");

  assert.match(expanded, /^Active tools$/m);
  assert.match(expanded, /^- AGENTS\.md \(/m);
  assert.match(
    expanded,
    /^- MCP: figma_get_file, mcp__alpha__read, mcp__alpha__search, mcp__beta__list, read_mcp_resource$/m,
  );
  assert.match(
    expanded,
    /^- MCP catalog: alpha \(2 tools, \d+ tokens\), beta \(1 tool, \d+ tokens\)$/m,
  );
  assert.match(expanded, /^- Other: none$/m);
});

test("measured usage caps message estimates and keeps categories inside the window", () => {
  const ctx = contextTabContext({
    model: contextModel(20_000),
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 20_000, percent: 5 }),
    sessionManager: contextEntries([userEntry("x".repeat(100_000))]),
  });
  const rendered = renderContext(INVENTORY, ctx, false, false, {
    systemTokens: 100,
    toolsTokens: 60,
    toolCount: 1,
  });

  assert.match(rendered, /1\.0k\/20k tokens/);
  assert.match(rendered, /Messages: 99\d tokens/);
  assert.match(rendered, /Free space: 2\.6k tokens/);
  assert.doesNotMatch(rendered, /\(1\d\d(?:\.\d)?%\)/);
});

type ReserveInventory = {
  getAllTools: () => typeof TOOLS;
  getActiveTools: () => string[];
  getSettings?: () => { compaction: CompactionSettings };
};

test("the compaction reserve follows the effective settings and per-model overrides", () => {
  const ctx = contextTabContext({
    model: contextModel(20_000),
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 20_000, percent: 5 }),
  });
  const render = (compaction?: CompactionSettings) => {
    const inventory: ReserveInventory = {
      getAllTools: () => TOOLS,
      getActiveTools: () => ["read"],
    };
    if (compaction !== undefined) inventory.getSettings = () => ({ compaction });
    return renderContext(inventory, ctx, false, false, {
      systemTokens: 100,
      toolsTokens: 60,
      toolCount: 1,
    });
  };

  assert.match(render(), /Free space: 2\.6k tokens/);
  assert.match(render({ reserveTokens: 10_000 }), /Free space: 9\.0k tokens/);
  assert.match(
    render({
      reserveTokens: 10_000,
      modelOverrides: { "test/test-model": { reserveTokens: 4_000 } },
    }),
    /Free space: 15k tokens/,
  );
  assert.match(render({ reserveTokens: -1 }), /Free space: 2\.6k tokens/);
});

for (const withMetrics of [false, true]) {
  test(`overestimated overhead preserves messages (provider metrics: ${withMetrics})`, () => {
    const ctx = contextTabContext({
      getContextUsage: () => ({ tokens: 100, contextWindow: 20_000, percent: 0.5 }),
      getSystemPrompt: () => "system".repeat(1_000),
      sessionManager: contextEntries([userEntry("hello?")]),
    });
    const rendered = renderContext(
      INVENTORY,
      ctx,
      false,
      false,
      withMetrics ? { systemTokens: 1_500, toolsTokens: 60, toolCount: 1 } : undefined,
    );
    assert.match(rendered, /Messages: [1-9]\d* tokens/);
    const categories = [
      ...rendered.matchAll(
        /(?:System prompt|System tools|MCP tools|Custom agents|Context files|Skills|Messages): (\d+) tokens/g,
      ),
    ];
    assert.equal(categories.length, 7);
    assert.equal(
      categories.reduce((sum, match) => sum + Number(match[1]), 0),
      100,
    );
    assert.match(rendered, /100\/20k tokens/);
  });
}

test("empty unmeasured history has no message tokens", () => {
  const ctx = contextTabContext({ getContextUsage: () => undefined });
  const rendered = renderContext(INVENTORY, ctx, false, false, undefined);
  assert.match(rendered, /Messages: 0 tokens/);
});

test("base system prompt is not reduced by separately listed context files", () => {
  const ctx = contextTabContext({
    getContextUsage: () => ({ tokens: 500, contextWindow: 20_000, percent: 2.5 }),
  });
  const rendered = renderContext(INVENTORY, ctx, false, false, undefined);

  assert.match(rendered, /System prompt: 4 tokens/);
  assert.match(rendered, /Context files: 4 tokens/);
});

test("a measured sample retained across compaction falls back to an estimated total", () => {
  const ctx = contextTabContext({
    sessionManager: contextEntries([
      {
        type: "compaction",
        id: "compact",
        parentId: "old-assistant",
        timestamp: "2026-09-01T00:00:01.000Z",
        summary: "Short compacted context",
        firstKeptEntryId: "old-assistant",
        tokensBefore: 50_000,
      },
      {
        type: "message",
        id: "old-assistant",
        parentId: "old-user",
        timestamp: "2026-09-01T00:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "retained answer" }],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "test-model",
          usage: usage(50_000),
          stopReason: "stop",
          timestamp: 0,
        },
      },
    ]),
  });
  const rendered = renderContext(INVENTORY, ctx, false, false, {
    systemTokens: 100,
    toolsTokens: 60,
    toolCount: 1,
  });

  assert.doesNotMatch(rendered, /50k\/200k tokens/);
  assert.match(rendered, /\/200k tokens \([^\n]*; estimated\)/);
});

test("fresh measured usage after compaction removes the estimated label", () => {
  const ctx = contextTabContext({
    getContextUsage: () => ({ tokens: 12_345, contextWindow: 200_000, percent: 6.2 }),
    sessionManager: contextEntries([
      {
        type: "compaction",
        id: "compact",
        parentId: "old-assistant",
        timestamp: "2026-09-01T00:00:01.000Z",
        summary: "Short compacted context",
        firstKeptEntryId: "old-assistant",
        tokensBefore: 50_000,
      },
      {
        type: "message",
        id: "fresh-assistant",
        parentId: "compact",
        timestamp: "2026-09-01T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "fresh answer" }],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "test-model",
          usage: usage(12_345),
          stopReason: "stop",
          timestamp: 2,
        },
      },
    ]),
  });
  const rendered = renderContext(INVENTORY, ctx, false, false, {
    systemTokens: 100,
    toolsTokens: 60,
    toolCount: 1,
  });

  assert.match(rendered, /12k\/200k tokens \(6\.2%\)/);
  assert.doesNotMatch(rendered, /12k\/200k tokens \([^\n]*estimated/);
});

test("a reloaded status module refreshes the inventory used by an older handler", async () => {
  const moduleUrl = new URL("../profile/extensions/status-commands.ts", import.meta.url).href;
  const older = await importModuleRecord(`${moduleUrl}?context-before-reload`);
  const reloaded = await importModuleRecord(`${moduleUrl}?context-after-reload`);
  assert.ok(hasFunctions(older, ["tabBody"]) && hasFunctions(reloaded, ["default"]));
  reloaded.default({
    on: () => {},
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    getAllTools: () => TOOLS,
    getActiveTools: () => ["read"],
  });
  const body = older.tabBody(contextTabContext(), "medium", "context", false);

  assert.ok(isString(body));
  assert.match(body, /^Context Usage\n/);
  assert.doesNotMatch(body, /unavailable in this session/);
});
