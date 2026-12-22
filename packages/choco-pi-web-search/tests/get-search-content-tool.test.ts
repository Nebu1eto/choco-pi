import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { QueryResultData } from "../storage.ts";
import {
  loadToolHarness,
  renderToolCall,
  renderToolResult,
  taggedTheme,
  toolText,
} from "./tool-harness.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-get-search-content-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { registerGetSearchContentTool } = await import("../tools/get-search-content-tool.ts");
const { DEFAULT_TOOL_NAMES } = await import("../extension-config.ts");
const { storeFetchedContentResult, storeResult } = await import("../storage.ts");
const { sessionScope } = await import("../session-scope.ts");
const { storeResearchArtifact } = await import("../source-check.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const harness = await loadToolHarness({ after }, (pi) => {
  registerGetSearchContentTool(
    pi,
    { maxInlineContentChars: 40 },
    DEFAULT_TOOL_NAMES,
    "web_search or fetch_content",
    "query desc",
  );
});
const tool = harness.tool("get_search_content");
const { results } = sessionScope(harness.context());
const theme = taggedTheme();

type Params = Record<string, string | number | string[]>;

function searchResults(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    title: `Result ${index}`,
    url: `https://r${index}.test/`,
    snippet: `snippet ${index} needle`,
  }));
}

function storeResearchFixtures(): void {
  storeResearchArtifact(results, {
    id: "research1",
    type: "research",
    timestamp: 1,
    query: "q",
    sources: [],
    passages: [],
    summary: "a summary of findings for slicing beyond forty characters",
  });
  storeResult(results, "researchbad", {
    id: "researchbad",
    type: "research",
    timestamp: 1,
    artifact: "bogus",
  });
}

function storeSearchFixtures(): void {
  const alpha: QueryResultData = {
    query: "alpha",
    answer: "Alpha answer needle",
    results: searchResults(2),
    error: null,
    provider: "exa",
  };
  const beta: QueryResultData = {
    query: "beta",
    answer: "",
    results: [],
    error: "Beta failed",
    provider: "openai",
    warnings: ["w1"],
    attempts: [
      {
        adapterId: "openai.search",
        transport: "openai",
        family: "openai",
        outcome: "error",
        errorKind: "transient",
        reason: "Beta failed",
      },
    ],
  };
  const alphaSingle = { ...alpha, provider: undefined, results: searchResults(1) };
  storeResult(results, "search1", {
    id: "search1",
    type: "search",
    timestamp: 1,
    queries: [alpha],
  });
  storeResult(results, "search0", { id: "search0", type: "search", timestamp: 1, queries: [] });
  storeResult(results, "searchN", {
    id: "searchN",
    type: "search",
    timestamp: 1,
    queries: [alphaSingle, beta],
  });
  storeResult(results, "badsearch", { id: "badsearch", type: "search", timestamp: 1 });
}

async function storeFetchFixtures(): Promise<void> {
  const urls = [
    {
      url: "https://a.test/doc",
      title: "Doc A",
      content: "0123456789".repeat(10) + " needle tail",
      error: null,
    },
    { url: "https://b.test/x", title: "", content: "", error: "HTTP 404: Not Found" },
    { url: "https://c.test/short", title: "", content: "short body", error: null },
  ];
  await storeFetchedContentResult(results, "fetch1", {
    id: "fetch1",
    type: "fetch",
    timestamp: Date.now(),
    urls,
  });
  await storeFetchedContentResult(results, "fetch0", {
    id: "fetch0",
    type: "fetch",
    timestamp: Date.now(),
    urls: [],
  });
}

storeResearchFixtures();
storeSearchFixtures();
await storeFetchFixtures();

function observe(result: AgentToolResult<unknown>) {
  return {
    text: toolText(result),
    details: result.details,
    collapsed: renderToolResult(tool, theme, result, { expanded: false }),
    expanded: renderToolResult(tool, theme, result, { expanded: true }),
  };
}

async function run(params: Params) {
  try {
    return observe(
      await tool.execute("characterization", params, undefined, undefined, harness.context()),
    );
  } catch (error) {
    return { throws: error instanceof Error ? error.message : String(error) };
  }
}

async function snapshotCases(t: TestContext, cases: Array<[string, Params]>): Promise<void> {
  for (const [name, params] of cases) {
    t.assert.snapshot({ name, params, observed: await run(params) });
  }
}

test("get_search_content rejects invalid option combinations and unknown ids", async (t) => {
  await snapshotCases(t, [
    ["incompatible", { response_id: "search1", find_text: "x", offset: 1 }],
    ["incompatibleLimit", { response_id: "search1", find_text: "x", limit: 3 }],
    ["modeWithoutText", { response_id: "search1", find_mode: "fuzzy" }],
    ["notFound", { response_id: "missing" }],
    ["invalidData", { response_id: "badsearch" }],
    ["legacy", { response_id: "search1", responseId: "x" }],
  ]);
});

test("get_search_content slices stored research artifacts", async (t) => {
  await snapshotCases(t, [
    ["researchMissing", { response_id: "researchbad" }],
    ["researchDefault", { response_id: "research1" }],
    ["researchSlice", { response_id: "research1", offset: 10, limit: 20 }],
    ["researchBadOffset", { response_id: "research1", offset: -1 }],
    ["researchFracOffset", { response_id: "research1", offset: 1.5 }],
    ["researchBadLimit", { response_id: "research1", limit: 0 }],
    ["researchBigLimit", { response_id: "research1", limit: 41 }],
    ["researchOffsetRange", { response_id: "research1", offset: 100000 }],
    ["researchTail", { response_id: "research1", offset: 180 }],
  ]);
});

test("get_search_content selects stored search queries", async (t) => {
  await snapshotCases(t, [
    ["queryFound", { response_id: "search1", query: "alpha" }],
    ["queryMissing", { response_id: "search1", query: "gamma" }],
    ["queryIndex", { response_id: "searchN", query_index: 0 }],
    ["queryIndexError", { response_id: "searchN", query_index: 1 }],
    ["queryIndexRange", { response_id: "searchN", query_index: 5 }],
    ["queryIndexRangeEmpty", { response_id: "search0", query_index: 0 }],
    ["queryMissingEmpty", { response_id: "search0", query: "x" }],
    ["singleImplicit", { response_id: "search1" }],
    ["noQueries", { response_id: "search0" }],
    [
      "queryFind",
      { response_id: "search1", query: "alpha", find_text: "needle", find_mode: "fuzzy" },
    ],
    ["queryFindBad", { response_id: "search1", query: "alpha", find_text: [" "] }],
  ]);
});

test("get_search_content combines multiple stored queries", async (t) => {
  await snapshotCases(t, [
    ["combined", { response_id: "searchN" }],
    ["combinedSlice", { response_id: "searchN", offset: 5, limit: 30 }],
    ["combinedTail", { response_id: "searchN", offset: 130 }],
    ["combinedFind", { response_id: "searchN", find_text: "needle" }],
    [
      "combinedFindExact",
      { response_id: "searchN", find_text: ["Needle", "Beta"], find_mode: "exact" },
    ],
    ["combinedFindBad", { response_id: "searchN", find_text: "   " }],
  ]);
});

test("get_search_content selects stored fetched URLs", async (t) => {
  await snapshotCases(t, [
    ["urlFound", { response_id: "fetch1", url: "https://a.test/doc" }],
    ["urlMissing", { response_id: "fetch1", url: "https://z.test/" }],
    ["urlMissingEmpty", { response_id: "fetch0", url: "https://z.test/" }],
    ["urlNone", { response_id: "fetch1" }],
    ["urlNoneEmpty", { response_id: "fetch0" }],
    ["urlIndexRange", { response_id: "fetch1", url_index: 9 }],
    ["urlIndexRangeEmpty", { response_id: "fetch0", url_index: 0 }],
    ["urlError", { response_id: "fetch1", url_index: 1 }],
  ]);
});

test("get_search_content finds and slices fetched content", async (t) => {
  await snapshotCases(t, [
    ["urlFind", { response_id: "fetch1", url_index: 0, find_text: "needle" }],
    ["urlFindUntitled", { response_id: "fetch1", url_index: 2, find_text: "short" }],
    ["urlFindBad", { response_id: "fetch1", url_index: 0, find_text: " " }],
    ["urlBadOffset", { response_id: "fetch1", url_index: 0, offset: -2 }],
    ["urlBadLimit", { response_id: "fetch1", url_index: 0, limit: 100 }],
    ["urlOffsetRange", { response_id: "fetch1", url_index: 0, offset: 500 }],
    ["urlMiddle", { response_id: "fetch1", url_index: 0, offset: 20, limit: 30 }],
    ["urlLast", { response_id: "fetch1", url_index: 0, offset: 100 }],
    ["urlShort", { response_id: "fetch1", url_index: 2 }],
    ["urlShortOffset", { response_id: "fetch1", url_index: 2, offset: 3 }],
  ]);
});

test("get_search_content renders synthetic error and empty details", (t) => {
  const details = [
    { error: "Bad thing", title: "Resource T" },
    { error: "Bad thing", query: "q", url: "https://u.test/", title: "ignored" },
    {},
    { matchCount: 3, query: "q" },
    { query: "q" },
    { title: "", offset: 0, nextOffset: null, contentLength: 5 },
    { title: "T", offset: 2, contentLength: 9 },
    undefined,
  ];
  for (const detail of details) {
    const result = { content: [{ type: "text" as const, text: "x".repeat(600) }], details: detail };
    t.assert.snapshot({ detail, observed: observe(result) });
  }
});

test("get_search_content renders call targets", (t) => {
  const calls: Params[] = [
    { response_id: "abcdefghijk" },
    { response_id: "r", query: "q", offset: 3 },
    { response_id: "r", query_index: 2, find_text: ["a", "b"] },
    { response_id: "r", url: "https://example.com/very/long/path/name" },
    { response_id: "r", url: "https://short" },
    { response_id: "r", url_index: 1, offset: 0 },
    { response_id: "r", offset: 7 },
    { response_id: "r", find_text: "x" },
  ];
  for (const args of calls)
    t.assert.snapshot({ args, rendered: renderToolCall(tool, theme, args) });
  assert.ok(calls.length > 0);
});
