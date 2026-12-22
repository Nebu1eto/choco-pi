import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import { loadToolHarness, type CommandChoice } from "./tool-harness.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-search-command-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const storage = await import("../storage.ts");
const { sessionScope } = await import("../session-scope.ts");
const { registerWebAccessCommands } = await import("../commands.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const harness = await loadToolHarness({ after }, (pi) => {
  registerWebAccessCommands(pi, {});
});
const { results } = sessionScope(harness.context());
const MINUTE_MS = 60_000;

beforeEach(() => {
  storage.clearResults(results, "unknown");
});

function seedResults(): void {
  const now = Date.now();
  storage.storeResult(results, "s1aaaa", {
    id: "s1aaaa",
    type: "search",
    timestamp: now - 5 * MINUTE_MS - 1000,
    summary: "S".repeat(450),
    queries: Array.from({ length: 12 }, (_, index) => ({
      query: "query " + index,
      answer: "",
      results: [{ title: "t", url: "https://r.test/", snippet: "s" }],
      error: null,
    })),
  });
  storage.storeResult(results, "s2bbbb", {
    id: "s2bbbb",
    type: "search",
    timestamp: now - 1000,
    summary: "short summary",
    queries: [],
  });
  storage.storeResult(results, "f1cccc", {
    id: "f1cccc",
    type: "fetch",
    timestamp: now - 3 * 60 * MINUTE_MS - 1000,
    urls: Array.from({ length: 11 }, (_, index) => ({
      url: "https://example.test/" + "segment/".repeat(index % 2 === 0 ? 1 : 8) + index,
      title: "page",
      content: "x".repeat(index),
      error: index === 3 ? "blocked" : null,
    })),
  });
  storage.storeResult(results, "f2dddd", {
    id: "f2dddd",
    type: "fetch",
    timestamp: now - 2 * MINUTE_MS - 1000,
    urlMetadata: [{ url: "https://meta.test/", title: "m", error: null, contentLength: 42 }],
    fetchCacheError: "cache unavailable",
  });
  storage.storeResult(results, "f3eeee", { id: "f3eeee", type: "fetch", timestamp: now - 1000 });
  storage.storeResult(results, "r1ffff", {
    id: "r1ffff",
    type: "research",
    timestamp: now - 1000,
    artifact: {},
  });
}

function pick(prefix: string): CommandChoice {
  return (options) => options.find((option) => option.startsWith(prefix));
}

function fixed(value: string | undefined): CommandChoice {
  return () => value;
}

test("search command reports an empty store", async () => {
  const transcript = await harness.runCommand("search", []);
  assert.deepEqual(transcript, { prompts: [], notices: ["No stored search results"] });
});

test("search command lists and details every stored result kind", async (t) => {
  seedResults();
  const transcripts = [];
  for (const id of ["s1aaaa", "s2bbbb", "f1cccc", "f2dddd", "f3eeee", "r1ffff"]) {
    transcripts.push(await harness.runCommand("search", [pick("[" + id), fixed("View details")]));
  }
  t.assert.snapshot(transcripts);
});

test("search command deletes the selected result", async (t) => {
  seedResults();
  const transcript = await harness.runCommand("search", [pick("[f2dddd"), fixed("Delete")]);
  t.assert.snapshot(transcript);
  assert.equal(await storage.getResult(results, "f2dddd"), null);
});

test("search command stops on cancelled or unmatched choices", async (t) => {
  seedResults();
  const outcomes = [
    await harness.runCommand("search", [fixed(undefined)]),
    await harness.runCommand("search", [fixed("no id prefix")]),
    await harness.runCommand("search", [fixed("[zzzzzz] missing")]),
    await harness.runCommand("search", [pick("[s1aaaa"), fixed(undefined)]),
  ];
  t.assert.snapshot(outcomes.map((outcome) => outcome.notices));
  assert.equal(storage.getAllResults(results).length, 6);
});
