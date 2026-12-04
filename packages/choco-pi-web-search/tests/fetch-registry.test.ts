import assert from "node:assert/strict";
import test from "node:test";
import { str } from "@earendil-works/pi-schema";
import {
  createWebAccessScope,
  extractContent,
  getWebAccessScope,
  registerContentExtractor,
  registerFetchTransport,
  WEB_ACCESS_SCOPE_SYMBOL,
  type ContentExtractor,
  type FetchTransport,
} from "../extract.ts";
import { decodeJson, openObject, settle } from "./test-support.ts";

const publicLookup = () => settle(() => [{ address: "93.184.216.34", family: 4 }]);

test("getWebAccessScope exposes process-shared scope via Symbol.for", () => {
  const scope = getWebAccessScope();
  assert.strictEqual(
    scope,
    Object.getOwnPropertyDescriptor(globalThis, WEB_ACCESS_SCOPE_SYMBOL)?.value,
  );
  assert.ok(scope.getFetchTransport("http"));
  assert.ok(scope.getFetchTransport("kagi"));
  assert.ok(scope.extractors.has("github"));
  assert.ok(scope.extractors.has("pdf"));
  assert.ok(scope.extractors.has("readability"));
  assert.ok(scope.extractors.has("rsc"));
});

test("custom ContentExtractor dispatches by priority and falls through when returning null", async () => {
  const scope = createWebAccessScope();
  const calls: string[] = [];

  const lowPriority: ContentExtractor = {
    id: "custom.low",
    priority: 5,
    stage: "pre-fetch",
    match: (ctx) => ctx.url.includes("custom-doc.example"),
    extract: (ctx) =>
      settle(() => {
        calls.push("low");
        return {
          url: ctx.url,
          title: "Custom Low Priority Winner",
          content: "Extracted by custom.low",
          error: null,
        };
      }),
  };
  const skipFirst: ContentExtractor = {
    id: "custom.skip",
    priority: 1,
    stage: "pre-fetch",
    match: (ctx) => ctx.url.includes("custom-doc.example"),
    extract: () =>
      settle(() => {
        calls.push("skip");
        return null;
      }),
  };
  const higherNumber: ContentExtractor = {
    id: "custom.later",
    priority: 20,
    stage: "pre-fetch",
    match: () => true,
    extract: () =>
      settle(() => {
        calls.push("later");
        return { url: "", title: "Should not run", content: "", error: null };
      }),
  };

  const unregisterLow = registerContentExtractor(lowPriority, scope);
  registerContentExtractor(skipFirst, scope);
  registerContentExtractor(higherNumber, scope);

  const res = await extractContent("https://custom-doc.example/page", undefined, {
    scope,
    lookup: publicLookup,
  });
  assert.equal(res.error, null);
  assert.equal(res.title, "Custom Low Priority Winner");
  assert.equal(res.content, "Extracted by custom.low");
  assert.deepEqual(calls, ["skip", "low"]);

  unregisterLow();
  const resAfter = await extractContent("https://custom-doc.example/page", undefined, {
    scope,
    lookup: publicLookup,
  });
  assert.equal(resAfter.title, "Should not run");
});

test("custom FetchTransport registers, checks availability, and serves fallback when http fails", async () => {
  const scope = createWebAccessScope();
  const calls: string[] = [];

  const customTransport: FetchTransport = {
    id: "custom-browser",
    hosted: false,
    available: () =>
      settle(() => {
        calls.push("available");
        return true;
      }),
    fetch: (ctx) =>
      settle(() => {
        calls.push("fetch");
        return {
          content: {
            url: ctx.url,
            title: "Rendered by Custom Browser",
            content: "Rendered content body",
            error: null,
          },
        };
      }),
  };
  registerFetchTransport(customTransport, scope);

  assert.throws(() => registerFetchTransport(customTransport, scope), /already registered/);

  const result = await extractContent("https://example.com/spa", undefined, {
    scope,
    lookup: publicLookup,
    fetch: () =>
      settle(
        () =>
          new Response("<html><body><div id='app'></div></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      ),
  });
  assert.equal(result.error, null);
  assert.equal(result.title, "Rendered by Custom Browser");
  assert.equal(result.content, "Rendered content body");
  assert.deepEqual(calls, ["available", "fetch"]);
});

test("scope is shared across separately evaluated fetch-registry module copies", async () => {
  const first = await import("../fetch-registry.ts?instance=1");
  const second = await import("../fetch-registry.ts?instance=2");
  assert.notStrictEqual(first.WebAccessScope, second.WebAccessScope);

  const scope1 = first.getWebAccessScope();
  const scope2 = second.getWebAccessScope();
  assert.strictEqual(scope1, scope2);
  assert.strictEqual(scope1, getWebAccessScope());

  const transport: FetchTransport = {
    id: "cross-copy-transport",
    hosted: false,
    available: () => true,
    fetch: () => settle(() => null),
  };
  const extractor: ContentExtractor = {
    id: "cross-copy-extractor",
    priority: 99,
    match: () => false,
    extract: () => settle(() => null),
  };
  const unregisterTransport = first.registerFetchTransport(transport);
  const unregisterExtractor = first.registerContentExtractor(extractor);
  try {
    const viaSecond = second.getWebAccessScope();
    assert.strictEqual(viaSecond.getFetchTransport("cross-copy-transport"), transport);
    assert.strictEqual(viaSecond.extractors.get("cross-copy-extractor"), extractor);
    assert.ok(viaSecond.getFetchTransport("http"));
    assert.ok(viaSecond.extractors.has("readability"));
  } finally {
    unregisterTransport();
    unregisterExtractor();
  }
});

test("response-stage extractor claims non-HTML responses before the plain-text fallback", async () => {
  const jsonBody = JSON.stringify({ name: "fixture", items: [1, 2] });
  const jsonFetch = () =>
    settle(
      () =>
        new Response(jsonBody, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
    );
  const scope = createWebAccessScope();
  const seen: Array<{ stage: string; mimeType?: string }> = [];
  registerContentExtractor(
    {
      id: "custom.json",
      priority: 1,
      stage: "response",
      match: (ctx) => ctx.mimeType === "application/json",
      extract: async (ctx) => {
        seen.push({ stage: ctx.stage, mimeType: ctx.mimeType });
        const body = ctx.response ? await ctx.response.text() : "";
        const parsed = decodeJson(openObject({ name: str() }), body);
        return { url: ctx.url, title: `JSON ${parsed.name}`, content: "custom json", error: null };
      },
    },
    scope,
  );
  const claimed = await extractContent("https://api.example.com/data.json", undefined, {
    scope,
    lookup: publicLookup,
    fetch: jsonFetch,
  });
  assert.equal(claimed.error, null);
  assert.equal(claimed.title, "JSON fixture");
  assert.equal(claimed.content, "custom json");
  assert.deepEqual(seen, [{ stage: "response", mimeType: "application/json" }]);

  const fallback = await extractContent("https://api.example.com/data.json", undefined, {
    scope: createWebAccessScope(),
    lookup: publicLookup,
    fetch: jsonFetch,
  });
  assert.equal(fallback.error, null);
  assert.equal(fallback.content, jsonBody);
});
