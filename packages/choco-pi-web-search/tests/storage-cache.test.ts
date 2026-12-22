import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, symlink, unlink, utimes, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { StoredSearchData } from "../storage.ts";
import { loadToolHarness } from "./tool-harness.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-storage-cache-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const storage = await import("../storage.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const harness = await loadToolHarness({ after }, () => undefined);
const results = storage.createResultStore();
const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => {
  storage.clearResults(results, "unknown");
});

function fetchData(id: string, content = "cached body") {
  return {
    id,
    type: "fetch" as const,
    timestamp: Date.now(),
    urls: [
      { url: "https://cache.test/" + id, title: "T " + id, content, error: null, status: 200 },
    ],
  };
}

function cachePath(id: string): string {
  return join(storage.getFetchCacheDir(), id + ".json");
}

function restore(entries: StoredSearchData[]): void {
  for (const entry of entries) {
    harness.sessionManager.appendCustomEntry("web-search-results", entry);
  }
  storage.restoreFromSession(results, harness.context(), "session_tree");
}

async function urlErrors(id: string): Promise<Array<string | null>> {
  const result = await storage.getResult(results, id);
  assert.ok(result?.urls);
  return result.urls.map((url) => url.error);
}

async function storeFetched(id: string, content?: string): Promise<StoredSearchData> {
  const session = await storage.storeFetchedContentResult(results, id, fetchData(id, content));
  assert.ok(session);
  return session;
}

test("fetch cache entries restored from the session are read back from disk", async () => {
  const session = await storeFetched("cachehit", "disk body");
  assert.equal(session.urls, undefined);
  restore([session]);
  const result = await storage.getResult(results, "cachehit");
  assert.equal(result?.urls?.[0]?.content, "disk body");
  assert.deepEqual(result?.fetchCache, session.fetchCache);
});

test("unreadable fetch cache entries degrade to per-URL errors", async () => {
  const corrupt = await storeFetched("cachecorrupt");
  const wrongId = await storeFetched("cachewrongid");
  const missing = await storeFetched("cachemissing");
  await writeFile(cachePath("cachecorrupt"), "{not json", { mode: 0o600 });
  await writeFile(cachePath("cachewrongid"), JSON.stringify(fetchData("someoneelse")), {
    mode: 0o600,
  });
  await unlink(cachePath("cachemissing"));
  restore([corrupt, wrongId, missing]);
  const [corruptError] = await urlErrors("cachecorrupt");
  assert.match(corruptError ?? "", /^Cached fetched content could not be read: /);
  assert.deepEqual(await urlErrors("cachewrongid"), ["Cached fetched content is invalid"]);
  assert.deepEqual(await urlErrors("cachemissing"), [
    "Cached fetched content is missing or expired",
  ]);
});

function metadataOnly(id: string, extra: Partial<StoredSearchData> = {}): StoredSearchData {
  return {
    id,
    type: "fetch",
    timestamp: Date.now(),
    urlMetadata: [
      {
        url: "https://m.test/" + id,
        title: "M",
        error: null,
        contentLength: 4,
        mimeType: "text/plain",
        status: 201,
      },
    ],
    ...extra,
  };
}

test("metadata-only fetch entries explain why content is unavailable", async () => {
  storage.storeResult(results, "nocache", metadataOnly("nocache"));
  storage.storeResult(
    results,
    "cacheerror",
    metadataOnly("cacheerror", { fetchCacheError: "disk full" }),
  );
  storage.storeResult(
    results,
    "badkey",
    metadataOnly("badkey", { fetchCache: { version: 1, key: "../escape", storedAt: 1 } }),
  );
  storage.storeResult(
    results,
    "expired",
    metadataOnly("expired", { timestamp: Date.now() - 2 * HOUR_MS }),
  );
  assert.deepEqual(await urlErrors("nocache"), ["Cached fetched content is unavailable"]);
  assert.deepEqual(await urlErrors("cacheerror"), ["disk full"]);
  assert.deepEqual(await urlErrors("badkey"), ["Cached fetched content is missing or expired"]);
  assert.deepEqual(await urlErrors("expired"), ["Cached fetched content is missing or expired"]);
  const unavailable = (await storage.getResult(results, "nocache"))?.urls?.[0];
  assert.deepEqual(unavailable, {
    url: "https://m.test/nocache",
    title: "M",
    content: "",
    error: "Cached fetched content is unavailable",
    mimeType: "text/plain",
    status: 201,
  });
});

test("an unsafe or missing cache directory makes cached content unavailable", async () => {
  const session = await storeFetched("cachedir");
  const dir = storage.getFetchCacheDir();
  const moved = dir + ".moved";
  await rename(dir, moved);
  restore([session]);
  assert.deepEqual(await urlErrors("cachedir"), ["Cached fetched content is missing or expired"]);
  await symlink(moved, dir);
  storage.clearResults(results, "unknown");
  restore([session]);
  assert.deepEqual(await urlErrors("cachedir"), [
    "Cached fetched content could not be read: Fetched content cache path is not a safe directory",
  ]);
  await unlink(dir);
  await rename(moved, dir);
});

test("resolveStoredResult reads valid disk entries and reports misses and expiry", async () => {
  await storeFetched("diskhit", "from disk");
  await storeFetched("diskold");
  await storeFetched("diskwrong");
  await writeFile(cachePath("diskwrong"), JSON.stringify(fetchData("other")), { mode: 0o600 });
  const old = new Date(Date.now() - 2 * HOUR_MS);
  await utimes(cachePath("diskold"), old, old);
  storage.clearResults(results, "session_start");
  const hit = await storage.resolveStoredResult(results, "diskhit");
  assert.equal(hit.data?.urls?.[0]?.content, "from disk");
  assert.equal("cached" in hit && hit.cached, true);
  const expectations: Array<[string, string]> = [
    ["diskold", "expired"],
    ["diskwrong", "miss"],
    ["bad/id", "miss"],
    ["absent", "miss"],
  ];
  for (const [id, disk] of expectations) {
    const lookup = await storage.resolveStoredResult(results, id);
    assert.equal(lookup.data, null, id);
    assert.equal("disk" in lookup ? lookup.disk : undefined, disk, id);
  }
});

test("pruning removes expired entries and evicts the oldest beyond the limits", async () => {
  await storage.pruneExpiredFetchCache(Date.now() + 2 * HOUR_MS);
  for (const id of ["prune1", "prune2", "prune3", "prune4"]) {
    await storeFetched(id);
  }
  const base = Date.now() / 1000;
  for (const [index, id] of ["prune1", "prune2", "prune3", "prune4"].entries()) {
    await utimes(cachePath(id), base - 100 + index, base - 100 + index);
  }
  await writeFile(join(storage.getFetchCacheDir(), "orphan.json.1.2.tmp"), "x", { mode: 0o600 });
  await writeFile(join(storage.getFetchCacheDir(), "ignored.txt"), "x", { mode: 0o600 });
  await storage.pruneExpiredFetchCache(Date.now(), { maxEntries: 2 });
  const remaining = (await readdir(storage.getFetchCacheDir())).filter((name) =>
    name.startsWith("prune"),
  );
  assert.deepEqual(remaining.sort(), ["prune3.json", "prune4.json"]);
  await storage.pruneExpiredFetchCache(Date.now() + 2 * HOUR_MS);
  const afterExpiry = (await readdir(storage.getFetchCacheDir())).sort();
  assert.deepEqual(afterExpiry, ["ignored.txt"]);
  await assert.rejects(
    storage.pruneExpiredFetchCache(Date.now(), { maxEntries: 0 }),
    /Fetched content cache limits must be finite positive integers/,
  );
});

const VALID_QUERY = {
  query: "q",
  answer: "a",
  results: [{ title: "t", url: "https://r.test/", snippet: "s" }],
  error: null,
  provider: "exa",
  backend: "exa",
  adapterId: "exa.search",
  transport: "exa",
  billing: "api",
  warnings: ["w"],
  attempts: [
    {
      adapterId: "exa.search",
      family: "exa",
      transport: "exa",
      outcome: "error",
      errorKind: "quota",
      reason: "r",
    },
  ],
  providerErrors: [{ provider: "exa", error: "e", kind: "quota" }],
  references: [{ id: "ref", kind: "page", adapterId: "exa.search", transport: "exa" }],
};

function searchEntry(id: string, query: RuntimeValue, summary: RuntimeValue = "sum") {
  return { id, type: "search", timestamp: Date.now(), queries: [query], summary };
}

const RESTORE_CASES: Array<[string, RuntimeValue, boolean]> = [
  ["validsearch", searchEntry("validsearch", VALID_QUERY), true],
  [
    "minimalsearch",
    searchEntry("minimalsearch", { query: "q", answer: "", results: [], error: "boom" }),
    true,
  ],
  [
    "badfamily",
    searchEntry("badfamily", {
      ...VALID_QUERY,
      attempts: [{ ...VALID_QUERY.attempts[0], family: "nope" }],
    }),
    false,
  ],
  [
    "badoutcome",
    searchEntry("badoutcome", {
      ...VALID_QUERY,
      attempts: [{ ...VALID_QUERY.attempts[0], outcome: "maybe" }],
    }),
    false,
  ],
  [
    "badkind",
    searchEntry("badkind", {
      ...VALID_QUERY,
      providerErrors: [{ provider: "exa", error: "e", kind: "weird" }],
    }),
    false,
  ],
  ["badbilling", searchEntry("badbilling", { ...VALID_QUERY, billing: "credit" }), false],
  ["badwarning", searchEntry("badwarning", { ...VALID_QUERY, warnings: [1] }), false],
  [
    "badreference",
    searchEntry("badreference", { ...VALID_QUERY, references: [{ id: "x" }] }),
    false,
  ],
  [
    "undefinedprovider",
    searchEntry("undefinedprovider", { ...VALID_QUERY, provider: undefined }),
    true,
  ],
  ["badresult", searchEntry("badresult", { ...VALID_QUERY, results: [{ title: "t" }] }), false],
  ["badsummary", searchEntry("badsummary", VALID_QUERY, 3), false],
  ["noqueries", { id: "noqueries", type: "search", timestamp: Date.now() }, false],
  ["research", { id: "research", type: "research", timestamp: Date.now(), artifact: {} }, true],
  [
    "researcharray",
    { id: "researcharray", type: "research", timestamp: Date.now(), artifact: [] },
    false,
  ],
  [
    "inlinefetch",
    {
      id: "inlinefetch",
      type: "fetch",
      timestamp: Date.now(),
      urls: [
        {
          url: "u",
          title: "t",
          content: "c",
          error: null,
          thumbnail: { data: "d", mimeType: "image/png" },
          mimeType: "text/plain",
          status: 200,
        },
      ],
    },
    true,
  ],
  [
    "badthumbnail",
    {
      id: "badthumbnail",
      type: "fetch",
      timestamp: Date.now(),
      urls: [{ url: "u", title: "t", content: "c", error: null, thumbnail: { data: 1 } }],
    },
    false,
  ],
  [
    "badstatus",
    {
      id: "badstatus",
      type: "fetch",
      timestamp: Date.now(),
      urls: [{ url: "u", title: "t", content: "c", error: null, status: "200" }],
    },
    false,
  ],
  [
    "metadatafetch",
    {
      id: "metadatafetch",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 0 }],
      fetchCache: { version: 1, key: "metadatafetch.json", storedAt: 1 },
    },
    true,
  ],
  [
    "metadataerror",
    {
      id: "metadataerror",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [],
      fetchCacheError: "x",
    },
    true,
  ],
  [
    "metadatabaderror",
    {
      id: "metadatabaderror",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [],
      fetchCacheError: 1,
    },
    false,
  ],
  [
    "badversion",
    {
      id: "badversion",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [],
      fetchCache: { version: 2, key: "badversion.json", storedAt: 1 },
    },
    false,
  ],
  [
    "badcachekey",
    {
      id: "badcachekey",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [],
      fetchCache: { version: 1, key: "a/b.json", storedAt: 1 },
    },
    false,
  ],
  [
    "negativelength",
    {
      id: "negativelength",
      type: "fetch",
      timestamp: Date.now(),
      urlMetadata: [{ url: "u", title: "t", error: null, contentLength: -1 }],
    },
    false,
  ],
  ["nometadata", { id: "nometadata", type: "fetch", timestamp: Date.now() }, false],
  ["", { id: "", type: "search", timestamp: Date.now(), queries: [] }, false],
  ["badtimestamp", { id: "badtimestamp", type: "search", timestamp: "now", queries: [] }, false],
  ["badtype", { id: "badtype", type: "other", timestamp: Date.now() }, false],
  [
    "staleentry",
    { id: "staleentry", type: "search", timestamp: Date.now() - 2 * HOUR_MS, queries: [] },
    false,
  ],
];

test("session restore keeps only well-formed stored results", () => {
  for (const [, entry] of RESTORE_CASES) {
    harness.sessionManager.appendCustomEntry("web-search-results", entry);
  }
  harness.sessionManager.appendCustomEntry("other-entry", RESTORE_CASES[0][1]);
  storage.restoreFromSession(results, harness.context(), "session_tree");
  for (const [id, , kept] of RESTORE_CASES) {
    assert.equal(
      storage.getAllResults(results).some((data) => data.id === id && id !== ""),
      kept,
      id,
    );
  }
});
