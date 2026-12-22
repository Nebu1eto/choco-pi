import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonObject } from "@choco-pi/shared/json";
import { type OpenAIResolvedAuth, searchWithResolvedOpenAIAuth } from "../openai-search.ts";

const AUTH: OpenAIResolvedAuth = {
  provider: "openai",
  providerId: "openai",
  transport: "responses-api",
  billing: "api",
  apiKey: "test-key",
  model: "gpt-test",
  headers: {},
  responsesUrl: "https://api.openai.invalid/v1/responses",
};

const OVER_ARGUMENT_LIMIT = 150_000;

function respondWith(body: JsonObject): () => Promise<Response> {
  const text = JSON.stringify(body);
  return () => Promise.resolve(new Response(text, { status: 200 }));
}

test("OpenAI extraction reads response arrays larger than the call argument limit", async (t) => {
  const spreadArguments = Array.from({ length: OVER_ARGUMENT_LIMIT }, () => "");
  assert.throws(() => [""].push(...spreadArguments), RangeError);
  const content = Array.from({ length: OVER_ARGUMENT_LIMIT }, (_, index) => ({
    type: "output_text",
    text: index === 0 ? "answer" : "",
  }));
  const sources = Array.from({ length: OVER_ARGUMENT_LIMIT }, (_, index) => ({
    url: `https://example.com/${index}`,
    title: `Source ${index}`,
  }));
  t.mock.method(
    globalThis,
    "fetch",
    respondWith({
      output: [
        { type: "message", content },
        { type: "web_search_call", action: { sources } },
      ],
    }),
  );
  const response = await searchWithResolvedOpenAIAuth("query", { numResults: 3 }, AUTH);
  assert.equal(response.answer, "answer");
  assert.deepEqual(
    response.results.map((result) => result.url),
    ["https://example.com/0", "https://example.com/1", "https://example.com/2"],
  );
});

test("OpenAI extraction lists citations before search-call sources without duplicates", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    respondWith({
      output: [
        {
          type: "web_search_call",
          action: { sources: [{ url: "https://b.example/" }] },
          results: [{ url: "https://a.example/" }],
        },
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: "See A.",
              annotations: [
                {
                  type: "url_citation",
                  url: "https://a.example/",
                  title: "A",
                  start_index: 4,
                  end_index: 5,
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  const response = await searchWithResolvedOpenAIAuth("query", {}, AUTH);
  assert.equal(response.answer, "See A.");
  assert.deepEqual(
    response.results.map((result) => [result.url, result.title]),
    [
      ["https://a.example/", "A"],
      ["https://b.example/", "https://b.example/"],
    ],
  );
});
