import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ExtractedContent } from "../extract.ts";
import type { DetailObject } from "../extension-config.ts";
import {
  loadToolHarness,
  renderToolCall,
  renderToolResult,
  taggedTheme,
  toolText,
  type ToolHarness,
} from "./tool-harness.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-fetch-content-tool-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
await writeFile(
  join(agentDir, "settings.json"),
  JSON.stringify({
    chocoPi: {
      webSearch: {
        maxInlineContentChars: 60,
        authFetch: { work: { hosts: ["auth.test"], cache: "off" } },
      },
    },
  }),
);
const { registerFetchContentTool } = await import("../tools/fetch-content-tool.ts");
const { DEFAULT_TOOL_NAMES, isDetailObject } = await import("../extension-config.ts");
const { isStringValue } = await import("../value-guards.ts");
const { getWebAccessScope } = await import("../extract.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const FIXTURE_PAGES = new Map<string, Omit<ExtractedContent, "url">>([
  ["test://short", { title: "Short page", content: "short body", error: null }],
  ["test://long", { title: "Long page", content: "0123456789".repeat(20), error: null }],
  ["test://untitled", { title: "", content: "untitled body", error: null }],
  ["test://error", { title: "", content: "", error: "Fixture failure" }],
  [
    "test://image",
    {
      title: "pixel.png",
      content: "Image fetched (1×1, image/png)",
      error: null,
      thumbnail: { data: "aGk=", mimeType: "image/png" },
      mimeType: "image/png",
      status: 200,
    },
  ],
]);

getWebAccessScope().registerContentExtractor({
  id: "fetch-content-fixture",
  priority: -1,
  stage: "pre-fetch",
  match: (ctx) => FIXTURE_PAGES.has(ctx.url),
  extract: (ctx) => {
    const page = FIXTURE_PAGES.get(ctx.url);
    return Promise.resolve(page ? { url: ctx.url, ...page } : null);
  },
});

function register(getSearchContentEnabled: boolean) {
  return loadToolHarness({ after }, (pi) => {
    registerFetchContentTool(pi, DEFAULT_TOOL_NAMES, getSearchContentEnabled);
  });
}

const retrievable = await register(true);
const unretrievable = await register(false);
const theme = taggedTheme();

type Params = Record<string, string | number | boolean | string[]>;

function responseIdOf(result: AgentToolResult<unknown>): string | undefined {
  const details = result.details;
  if (!isDetailObject(details)) return undefined;
  const responseId = details.responseId;
  return isStringValue(responseId) && responseId ? responseId : undefined;
}

interface Observation {
  text: string;
  details: DetailObject | undefined;
  collapsed: string;
  expanded: string;
}

interface ExecutionObservation extends Observation {
  updates: string[];
  partials: string[];
}

function stableText(text: string, responseId: string | undefined): string {
  return responseId ? text.replaceAll(responseId, "<response-id>") : text;
}

function observe(
  harness: ToolHarness,
  result: AgentToolResult<unknown>,
  responseId?: string,
): Observation {
  const tool = harness.tool("fetch_content");
  const details = isDetailObject(result.details) ? result.details : undefined;
  return {
    text: stableText(toolText(result), responseId),
    details: details && responseId ? { ...details, responseId: "<response-id>" } : details,
    collapsed: stableText(renderToolResult(tool, theme, result, { expanded: false }), responseId),
    expanded: stableText(renderToolResult(tool, theme, result, { expanded: true }), responseId),
  };
}

async function run(
  harness: ToolHarness,
  params: Params,
): Promise<ExecutionObservation | { throws: string }> {
  const tool = harness.tool("fetch_content");
  const updates: AgentToolResult<unknown>[] = [];
  try {
    const result = await tool.execute(
      "characterization",
      params,
      undefined,
      (update) => {
        updates.push(update);
      },
      harness.context(),
    );
    return {
      ...observe(harness, result, responseIdOf(result)),
      updates: updates.map(toolText),
      partials: updates.map((update) =>
        renderToolResult(tool, theme, update, { expanded: false, isPartial: true }),
      ),
    };
  } catch (error) {
    return { throws: error instanceof Error ? error.message : String(error) };
  }
}

async function snapshotCases(
  t: TestContext,
  harness: ToolHarness,
  cases: Array<[string, Params]>,
): Promise<void> {
  for (const [name, params] of cases) {
    t.assert.snapshot({ name, params, observed: await run(harness, params) });
  }
}

test("fetch_content rejects invalid parameter combinations", async (t) => {
  await snapshotCases(t, retrievable, [
    ["noUrl", {}],
    ["badMode", { url: "test://short", mode: "bogus" }],
    ["badAuth", { url: "test://short", auth: 5 }],
    ["answerWithoutPrompt", { url: "test://short", mode: "answer" }],
    ["rawForceClone", { url: "test://short", mode: "raw", force_clone: true }],
    ["rawPrompt", { url: "test://short", mode: "raw", prompt: "p" }],
    ["rawAnswerModel", { url: "test://short", mode: "raw", answer_model: "m" }],
    ["answerModelWithoutAnswer", { url: "test://short", answer_model: "m" }],
    ["answerWithAuth", { url: "test://short", mode: "answer", prompt: "p", auth: true }],
    ["unknownProfile", { url: "test://short", auth: "nobody" }],
    ["legacyName", { url: "test://short", forceClone: true }],
  ]);
});

test("fetch_content returns single URL content inline", async (t) => {
  await snapshotCases(t, retrievable, [
    ["short", { url: "test://short" }],
    ["dedupedUrls", { urls: ["test://short", "test://short"] }],
    ["truncated", { url: "test://long" }],
    ["image", { url: "test://image" }],
    ["error", { url: "test://error" }],
    ["raw", { url: "test://short", mode: "raw" }],
    ["authCacheOff", { url: "test://long", auth: "work" }],
  ]);
  await snapshotCases(t, unretrievable, [["truncatedUnregistered", { url: "test://long" }]]);
});

test("fetch_content summarizes multiple URLs", async (t) => {
  const urls = ["test://short", "test://error", "test://long", "test://untitled"];
  await snapshotCases(t, retrievable, [
    ["multiStored", { urls }],
    ["multiAllFailed", { urls: ["test://error", "test://missing"] }],
    ["multiAuthCacheOff", { urls, auth: "work" }],
  ]);
  await snapshotCases(t, unretrievable, [["multiUnregistered", { urls }]]);
});

test("fetch_content answer mode reports per-page answer failures", async (t) => {
  await snapshotCases(t, retrievable, [
    ["answerSingle", { url: "test://short", mode: "answer", prompt: "What?" }],
    [
      "answerMulti",
      { urls: ["test://image", "test://error", "test://short"], mode: "answer", prompt: "What?" },
    ],
  ]);
});

test("fetch_content renders synthetic partial, error, and success details", (t) => {
  const tool = retrievable.tool("fetch_content");
  const longPrompt = "p".repeat(300);
  const details = [
    { phase: "fetch", progress: 0.55 },
    {},
    {
      error: "Boom",
      urls: Array.from({ length: 10 }, (_, i) => `https://u${i}.test/`),
      urlCount: 10,
      successful: 0,
      responseId: "rid",
    },
    { error: "Boom", successful: 1 },
    { urlCount: 1, title: "", imageCount: 2, totalChars: 5, truncated: true, prompt: longPrompt },
    { urlCount: 1, title: "T", hasImage: true, prompt: "short prompt" },
    { urlCount: 1, title: "T", hasImage: false },
    { urlCount: 3, successful: 0 },
    { urlCount: 3, successful: 2 },
  ];
  for (const detail of details) {
    const result = { content: [{ type: "text" as const, text: "y".repeat(600) }], details: detail };
    const partial = renderToolResult(tool, theme, result, { expanded: false, isPartial: true });
    t.assert.snapshot({ detail, observed: observe(retrievable, result), partial });
  }
  const unregistered = {
    content: [{ type: "text" as const, text: "z" }],
    details: { urlCount: 2, successful: 1 },
  };
  t.assert.snapshot(observe(unretrievable, unregistered));
});

test("fetch_content renders call summaries", (t) => {
  const tool = retrievable.tool("fetch_content");
  const calls: Params[] = [
    {},
    { url: "https://example.com/" + "a".repeat(70) },
    { urls: Array.from({ length: 7 }, (_, i) => `https://u${i}.test/` + "b".repeat(i * 12)) },
    { url: "https://x.test/", mode: "readable" },
    {
      url: "https://x.test/",
      mode: "answer",
      prompt: "q".repeat(260),
      answer_model: "provider/model",
    },
    { url: "https://x.test/", auth: true },
    { url: "https://x.test/", auth: "work", mode: "raw" },
  ];
  for (const args of calls)
    t.assert.snapshot({ args, rendered: renderToolCall(tool, theme, args) });
});
