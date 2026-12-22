import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { compile, nullable, opt, str } from "@earendil-works/pi-schema";
import { loadToolHarness } from "./tool-harness.ts";
import { openObject } from "./test-support.ts";

const root = await mkdtemp(join(tmpdir(), "choco-pi-search-runtime-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const { saveWebSearchConfig } = await import("../config-loader.ts");
const { DEFAULT_TOOL_NAMES } = await import("../extension-config.ts");
const { createSearchRuntime } = await import("../search-runtime.ts");
const { beginSessionRun, sessionScope } = await import("../session-scope.ts");
const { PREFERRED_SUMMARY_MODELS } = await import("../summary-model-scope.ts");
type SearchRuntime = ReturnType<typeof createSearchRuntime>;
type SummaryContext = Parameters<SearchRuntime["loadSummaryModelChoices"]>[0];
type ReturnOptions = Parameters<SearchRuntime["buildSearchReturn"]>[1];

after(async () => {
  await rm(root, { recursive: true, force: true });
});

let registeredRuntime: SearchRuntime | undefined;
const harness = await loadToolHarness({ after }, (pi) => {
  registeredRuntime = createSearchRuntime(pi, DEFAULT_TOOL_NAMES);
});

function searchRuntime(): SearchRuntime {
  assert.ok(registeredRuntime);
  return registeredRuntime;
}

const isReturnIds = compile(
  openObject({ searchId: opt(str()), fetchId: opt(nullable(str())) }),
).check;

function normalizeIds(text: string, ids: Array<string | null | undefined>): string {
  let normalized = text;
  for (const [index, id] of ids.entries()) {
    if (id) normalized = normalized.replaceAll(id, "<id" + String(index) + ">");
  }
  return normalized.replace(/(timestamp|storedAt)(\\*"):\d+/g, "$1$2:0");
}

function fixtureModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: "openai-responses",
    baseUrl: "https://models.test",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8_192,
  };
}

const QUERY_OK = {
  query: "first",
  answer: "An answer.",
  results: [{ title: "Doc", url: "https://doc.test/a", snippet: "snippet" }],
  error: null,
  provider: "exa",
};
const QUERY_FAILED = {
  query: "second",
  answer: "",
  results: [],
  error: "Provider exploded",
  provider: "kagi",
  adapterId: "kagi.search",
  transport: "http",
  attempts: [
    {
      adapterId: "brave.search",
      family: "brave" as const,
      transport: "http",
      outcome: "error" as const,
      errorKind: "quota" as const,
      reason: "limit",
    },
  ],
};
const QUERY_BARE_FAILURE = { query: "third", answer: "", results: [], error: "plain" };

test("buildSearchReturn renders results, summaries, stored content, and details", async (t) => {
  const variants: ReturnOptions[] = [
    { queryList: ["first"], results: [QUERY_OK], urls: [], includeContent: false },
    {
      queryList: ["first", "second", "third"],
      results: [QUERY_OK, QUERY_FAILED, QUERY_BARE_FAILURE],
      urls: [],
      includeContent: false,
    },
    {
      queryList: ["first", "second"],
      results: [QUERY_OK, QUERY_FAILED],
      urls: [],
      includeContent: false,
      workflow: "auto-summary",
      approvedSummary: "  Approved summary.  ",
      summaryMeta: {
        model: "anthropic/claude",
        durationMs: 12,
        tokenEstimate: 34,
        fallbackUsed: true,
        fallbackReason: "timeout",
        edited: false,
      },
    },
    {
      queryList: ["first"],
      results: [QUERY_OK],
      urls: [],
      includeContent: false,
      approvedSummary: "Summary only.",
      getSearchContentEnabled: false,
    },
    {
      queryList: ["first"],
      results: [QUERY_OK],
      urls: ["https://doc.test/a"],
      includeContent: true,
      workflow: "auto-summary",
      approvedSummary: "Summary without meta.",
      inlineContent: [{ url: "https://doc.test/a", title: "Doc", content: "Body", error: null }],
    },
    {
      queryList: ["first"],
      results: [QUERY_OK],
      urls: [],
      includeContent: true,
      approvedSummary: "   ",
    },
  ];
  const outcomes = [];
  for (const variant of variants) {
    const payloadStart = harness.appendedPayloads.length;
    const result = await searchRuntime().buildSearchReturn(
      beginSessionRun(sessionScope(harness.context())),
      variant,
    );
    const entries = harness.appendedPayloads.slice(payloadStart);
    const details = result.details;
    assert.ok(isReturnIds(details));
    outcomes.push(
      normalizeIds(JSON.stringify({ result, entries }), [details.searchId, details.fetchId]),
    );
  }
  t.assert.snapshot(outcomes);
});

test("loadSummaryModelChoices scopes available models and picks defaults", async (t) => {
  const available = [
    fixtureModel("openai", "gpt-6-luna"),
    fixtureModel("anthropic", "claude-haiku-5-5"),
    fixtureModel("openrouter", "google/gemini-3.6-flash"),
  ];
  const cwd = join(root, "project");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const context = (model: SummaryContext["model"], trusted: boolean): SummaryContext => ({
    model,
    cwd,
    isProjectTrusted: () => trusted,
    modelRegistry: {
      getAvailable: () => available,
      find: (provider: string, id: string) =>
        provider === "custom" ? fixtureModel("openai", id) : undefined,
      getApiKeyAndHeaders: () => Promise.resolve({ ok: true, apiKey: "k" }),
    },
  });
  const runtime = searchRuntime();
  const outcomes = [];
  outcomes.push(await runtime.loadSummaryModelChoices(context(undefined, false)));
  outcomes.push(
    await runtime.loadSummaryModelChoices(context({ provider: "xai", id: "grok" }, false)),
  );
  await writeFile(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ enabledModels: ["anthropic/*", "google/*"] }),
  );
  outcomes.push(
    await runtime.loadSummaryModelChoices(context({ provider: "anthropic", id: "x" }, true)),
  );
  await saveWebSearchConfig({ summaryModel: "google/gemini-3.6-flash:low" });
  outcomes.push(await runtime.loadSummaryModelChoices(context(undefined, true)));
  await saveWebSearchConfig({ summaryModel: "anthropic/claude-haiku-5-5" });
  outcomes.push(await runtime.loadSummaryModelChoices(context(undefined, true)));
  await saveWebSearchConfig({ summaryModel: "nope" });
  outcomes.push(await runtime.loadSummaryModelChoices(context(undefined, false)));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: "bad" }));
  outcomes.push(
    await runtime.loadSummaryModelChoices(context({ provider: "openai", id: "gpt" }, true)),
  );
  t.assert.snapshot(outcomes);
  assert.equal(outcomes.length, 7);
});

async function bundledSyntheticModelIds(): Promise<string[]> {
  const catalogue = new URL(
    "../../choco-pi-provider-synthetic/extensions/provider/models.ts",
    import.meta.url,
  );
  const source = await readFile(catalogue, "utf8");
  return [...source.matchAll(/^ {4}id: "([^"]+)",$/gmu)].map(([, id = ""]) => id);
}

test("the bundled Synthetic catalogue alone offers a default summary model", async () => {
  const bundled = (await bundledSyntheticModelIds()).map((id) => fixtureModel("synthetic", id));
  const choices = await searchRuntime().loadSummaryModelChoices({
    model: undefined,
    cwd: root,
    isProjectTrusted: () => false,
    modelRegistry: {
      getAvailable: () => bundled,
      find: (provider, id) =>
        bundled.find((model) => model.provider === provider && model.id === id),
      getApiKeyAndHeaders: () => Promise.resolve({ ok: true, apiKey: "k" }),
    },
  });
  assert.match(choices.defaultSummaryModel ?? "", /^synthetic\/hf:/u);
});

test("every preferred Synthetic summary model is in the bundled catalogue", async () => {
  const bundled = new Set(await bundledSyntheticModelIds());
  const preferred = PREFERRED_SUMMARY_MODELS.filter(({ provider }) => provider === "synthetic");
  assert.ok(preferred.length > 0);
  assert.deepEqual(
    preferred.filter(({ id }) => !bundled.has(id)),
    [],
  );
});
