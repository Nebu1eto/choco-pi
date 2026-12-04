import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { DetailObject } from "../extension-config.ts";
import {
  loadToolHarness,
  renderToolCall,
  renderToolResult,
  taggedTheme,
  toolText,
} from "./tool-harness.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-web-search-tool-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { registerWebSearchTool } = await import("../tools/web-search-tool.ts");
const { createSearchRuntime } = await import("../search-runtime.ts");
const { DEFAULT_TOOL_NAMES } = await import("../extension-config.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const harness = await loadToolHarness({ after }, (pi) => {
  registerWebSearchTool(pi, createSearchRuntime(pi, DEFAULT_TOOL_NAMES), DEFAULT_TOOL_NAMES, true);
});
const tool = harness.tool("web_search");
const theme = taggedTheme();

type Params = Record<string, string | number | boolean | string[]>;

function observe(result: AgentToolResult<unknown>) {
  return {
    text: toolText(result),
    details: result.details,
    collapsed: renderToolResult(tool, theme, result, { expanded: false }),
    expanded: renderToolResult(tool, theme, result, { expanded: true }),
    partial: renderToolResult(tool, theme, result, { expanded: false, isPartial: true }),
  };
}

function syntheticResult(details: DetailObject, text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

test("web_search rejects missing queries and unsupported direct actions", async (t) => {
  const cases: Params[] = [
    {},
    { queries: [] },
    { query: "  " },
    { url: "https://example.com/" },
    { action: "open_page", url: "https://example.com/" },
  ];
  for (const params of cases) {
    const result = await tool.execute(
      "characterization",
      params,
      undefined,
      undefined,
      harness.context(),
    );
    t.assert.snapshot({ params, observed: observe(result) });
  }
});

const PROGRESS_DETAILS: DetailObject[] = [
  { phase: "generating-summary", progress: 1 },
  { phase: "search", progress: 0.33, currentQuery: "short q" },
  { phase: "search", progress: 1, currentQuery: "x".repeat(50) },
  {},
  { phase: "custom" },
];

const ERROR_DETAILS: DetailObject[] = [
  { error: "boom" },
  {
    error: "cancelled search",
    cancelled: true,
    cancelReason: "user",
    browserConnected: false,
    lastHeartbeatAgeMs: 4200,
    queryCount: 3,
    cancelledQueries: [
      { query: "q1", provider: "exa", error: null, resultCount: 1 },
      { query: "q2", provider: null, error: "bad", resultCount: 0 },
    ],
    extraLines: ["a", "b", "c"],
  },
  { error: "partial", extraLines: ["only extra"], browserConnected: true, cancelReason: "timeout" },
  { cancelled: true, queryCount: 1, totalResults: 2 },
];

const SUMMARY = {
  text: "line one\nline two",
  workflow: "auto-summary",
  model: "provider/model",
  durationMs: 5,
  tokenEstimate: 9,
  fallbackUsed: false,
};

const SUCCESS_DETAILS: DetailObject[] = [
  { queryCount: 1, totalResults: 3 },
  {
    queryCount: 2,
    successfulQueries: 1,
    totalResults: 4,
    fetchId: "f1",
    fetchUrls: Array.from({ length: 7 }, (_, i) => `https://u${i}.test/` + "p".repeat(i * 10)),
  },
  { queryCount: 1, totalResults: 1, fetchId: "f2" },
  { queryCount: 1, totalResults: 1, summary: SUMMARY },
  {
    queryCount: 3,
    successfulQueries: 3,
    summary: {
      ...SUMMARY,
      text: "s".repeat(130),
      model: null,
      fallbackUsed: true,
      fallbackReason: "deadline",
    },
  },
  { queryCount: 2, summary: { ...SUMMARY, text: "   " } },
];

const CONTENT_SAMPLES = [
  "[ref]\n# Heading\n---\n**Bold** first line\nsecond line",
  "",
  "plain " + "w".repeat(130) + "\nmore\nlines\nhere",
  Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"),
];

test("web_search renders progress and error details", (t) => {
  for (const details of [...PROGRESS_DETAILS, ...ERROR_DETAILS]) {
    t.assert.snapshot({ details, observed: observe(syntheticResult(details, "body")) });
  }
});

test("web_search renders success summaries and previews", (t) => {
  for (const details of SUCCESS_DETAILS) {
    for (const text of CONTENT_SAMPLES) {
      t.assert.snapshot({ details, text, observed: observe(syntheticResult(details, text)) });
    }
  }
});

test("web_search renders call summaries", (t) => {
  const calls: Params[] = [
    {},
    { queries: [] },
    { query: "short" },
    { query: "q".repeat(70) },
    { queries: ["one", "t".repeat(60), "three", "four", "five", "six", "seven"] },
    { queries: ["a", "b"], query: "ignored" },
  ];
  for (const args of calls)
    t.assert.snapshot({ args, rendered: renderToolCall(tool, theme, args) });
});
