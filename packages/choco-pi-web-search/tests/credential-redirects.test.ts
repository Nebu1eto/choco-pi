import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fetchWithCredentialRedirects } from "../utils.ts";
import { requestUrl } from "./test-support.ts";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  hasBody: boolean;
}

function redirect(status: number, location?: string): Response {
  const headers = new Headers();
  if (location !== undefined) headers.set("location", location);
  return new Response(null, { status, headers });
}

function scriptFetch(t: TestContext, responses: Response[]): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    recorded.push({
      url: requestUrl(input),
      method: init?.method ?? "GET",
      headers: [...new Headers(init?.headers).entries()],
      hasBody: init?.body !== undefined,
    });
    assert.equal(init?.redirect, "manual");
    const next = responses.shift();
    assert.ok(next, "unexpected extra request");
    return Promise.resolve(next);
  });
  return recorded;
}

const POST_INIT: RequestInit = {
  method: "post",
  headers: { "x-api-key": "secret", "content-type": "application/json", accept: "json" },
  body: "{}",
};

test("non-redirect responses and redirects without a location are returned as-is", async (t) => {
  const recorded = scriptFetch(t, [new Response("ok"), redirect(302)]);
  const direct = await fetchWithCredentialRedirects("https://api.test/a", POST_INIT, ["x-api-key"]);
  assert.equal(await direct.text(), "ok");
  const bare = await fetchWithCredentialRedirects("https://api.test/b", POST_INIT, ["x-api-key"]);
  assert.equal(bare.status, 302);
  assert.equal(recorded.length, 2);
});

test("redirect method and header rewriting follows fetch semantics", async (t) => {
  const recorded = scriptFetch(t, [
    redirect(307, "/same-origin"),
    redirect(302, "https://api.test/after-302"),
    redirect(308, "https://other.test/cross"),
    new Response("done"),
  ]);
  const response = await fetchWithCredentialRedirects("https://api.test/start", POST_INIT, [
    "x-api-key",
  ]);
  assert.equal(await response.text(), "done");
  t.assert.snapshot(recorded);
});

test("303 turns every method except GET and HEAD into GET, 301 keeps PUT", async (t) => {
  const recorded = scriptFetch(t, [
    redirect(301, "/moved"),
    redirect(303, "/see-other"),
    new Response("put done"),
    redirect(303, "/head-other"),
    new Response("head done"),
  ]);
  const putInit: RequestInit = { method: "PUT", headers: { "content-language": "en" }, body: "x" };
  await fetchWithCredentialRedirects("https://api.test/put", putInit, []);
  await fetchWithCredentialRedirects("https://api.test/head", { method: "HEAD" }, []);
  t.assert.snapshot(recorded);
});

test("unsafe or endless redirects are rejected", async (t) => {
  scriptFetch(t, [redirect(302, "ftp://api.test/file")]);
  await assert.rejects(
    fetchWithCredentialRedirects("https://api.test/x", {}, []),
    /API redirect from https:\/\/api\.test must use HTTP\(S\)/,
  );
  t.mock.restoreAll();
  scriptFetch(
    t,
    Array.from({ length: 6 }, (_, index) => redirect(307, "/loop" + index)),
  );
  await assert.rejects(
    fetchWithCredentialRedirects("https://api.test/loop", {}, []),
    /Too many API redirects from https:\/\/api\.test\/loop/,
  );
});
