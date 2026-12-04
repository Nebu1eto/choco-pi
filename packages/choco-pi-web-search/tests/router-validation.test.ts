import assert from "node:assert/strict";
import { test } from "node:test";

import { isSearchError, search, type SearchRequest } from "../index.ts";

async function rejection(request: SearchRequest): Promise<[string, string]> {
  const outcome = await search(request).then(
    () => null,
    (cause: unknown) => cause,
  );
  assert.ok(isSearchError(outcome), "search must reject without a bound session");
  return [outcome.kind, outcome.message];
}

const UNBOUND: [string, string] = ["stale-context", "Search requires a live bound session"];

const CASES: Array<[SearchRequest, [string, string]]> = [
  [{}, ["invalid-request", "Search requires query or queries"]],
  [{ action: "image" }, ["invalid-request", "Image search requires image_query or query"]],
  [{ action: "image", query: "q" }, UNBOUND],
  [{ imageQuery: "cat" }, UNBOUND],
  [{ action: "open" }, ["invalid-request", "open requires an http(s) URL or owned reference"]],
  [{ action: "open", reference: { id: "r" } }, UNBOUND],
  [{ action: "click" }, ["invalid-request", "click requires an owned reference"]],
  [{ action: "find" }, ["invalid-request", "find requires an owned reference"]],
  [
    { query: "q", url: "not a url" },
    ["invalid-request", "url must be a valid absolute http(s) URL"],
  ],
  [
    { query: "q", url: "ftp://x.test/" },
    ["invalid-request", "url must be an http(s) URL without embedded credentials"],
  ],
  [
    { query: "q", url: "https://u:p@x.test/" },
    ["invalid-request", "url must be an http(s) URL without embedded credentials"],
  ],
  [
    { query: "q", url: "https://u@x.test/" },
    ["invalid-request", "url must be an http(s) URL without embedded credentials"],
  ],
  [
    { query: "q", domainFilter: ["bad domain"] },
    ["invalid-request", "domain_filter contains an invalid domain: bad domain"],
  ],
  [{ query: "q", domainFilter: ["-ok.test", "ok.test"] }, UNBOUND],
  [{ query: "q", lineno: 3 }, ["invalid-request", "lineno is only valid for open"]],
  [{ action: "open", url: "https://x.test/", lineno: 2 }, UNBOUND],
  [{ queries: ["a"] }, UNBOUND],
];

test("search validates request semantics before resolving the session", async () => {
  for (const [request, expected] of CASES) {
    assert.deepEqual(await rejection(request), expected, JSON.stringify(request));
  }
});
