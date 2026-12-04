import assert from "node:assert/strict";
import test from "node:test";
import { isString } from "@choco-pi/shared/value-guards";
import type { ImageApi, ImageModel, ImagesOptions, ProviderResponse } from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/pi-ai";
import { googleAntigravityProviderConfig } from "../extensions/provider/index.ts";
import { costForAntigravityModel } from "../src/catalog/pricing.ts";
import { parseAntigravityErrorMessage } from "../src/errors.ts";
import { generateAntigravityImagesWith } from "../src/images/index.ts";
import { API_KEY, FAKE_TOKEN, PROJECT_ID, at, parseJson } from "./fixtures/stream/harness.ts";

const DAILY = "https://daily-cloudcode-pa.googleapis.com";
const PROD = "https://cloudcode-pa.googleapis.com";

function imageModel(): ImageModel<ImageApi> {
  return {
    type: "image",
    id: "gemini-3.1-flash-image",
    name: "Gemini 3.1 Flash Image",
    api: "google-antigravity-images",
    provider: "google",
    baseUrl: DAILY,
    input: ["text", "image"],
    output: ["text", "image"],
    cost: costForAntigravityModel("gemini-3.1-flash-image", "gemini"),
  };
}

interface Call {
  url: string;
  body: string;
  headers: Headers;
}

function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  return input instanceof URL ? input.href : input.url;
}

function recorder(route: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    const call = {
      url: requestUrl(input),
      body: isString(init?.body) ? init.body : "",
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    return route(call, calls.length - 1);
  };
  return { fetch, calls };
}

function jsonResponse(status: number, value: JsonValue): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SUCCESS: JsonValue = {
  response: {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            { text: "draft thought", thought: true },
            { inlineData: { data: "VEhPVUdIVA==", mimeType: "image/png" }, thought: true },
            { text: "Here is the cat." },
            { inlineData: { data: "RkFLRS1QTkc=", mimeType: "image/png" } },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 300,
      candidatesTokenCount: 1300,
      totalTokenCount: 1600,
      candidatesTokensDetails: [
        { modality: "TEXT", tokenCount: 10 },
        { modality: "IMAGE", tokenCount: 1290 },
      ],
    },
    responseId: "resp-1",
  },
  traceId: "trace-1",
};

const noSleep = () => Promise.resolve();

test("an image request carries text, input images, aspect ratio and size, and parses the response", async () => {
  const { fetch, calls } = recorder(() => jsonResponse(200, SUCCESS));
  const payloads: unknown[] = [];
  const responses: ProviderResponse[] = [];
  const options: ImagesOptions = {
    apiKey: API_KEY,
    fetch,
    aspectRatio: "16:9",
    size: "2K",
    onPayload: (payload) => {
      payloads.push(payload);
      return undefined;
    },
    onResponse: (response) => {
      responses.push(response);
    },
  };
  const result = await generateAntigravityImagesWith(
    imageModel(),
    {
      input: [
        { type: "text", text: "Make the cat wear a hat" },
        { type: "image", data: "SU5QVVQ=", mimeType: "image/jpeg" },
      ],
    },
    options,
    { requestId: () => "req-1", sleep: noSleep },
  );
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, `${DAILY}/v1internal:generateContent`);
  assert.equal(call.headers.get("authorization"), `Bearer ${FAKE_TOKEN}`);
  assert.match(call.headers.get("user-agent") ?? "", /^antigravity\/cli\//u);
  const expected = {
    project: PROJECT_ID,
    requestId: "req-1",
    request: {
      contents: [
        {
          role: "user",
          parts: [
            { text: "Make the cat wear a hat" },
            { inlineData: { data: "SU5QVVQ=", mimeType: "image/jpeg" } },
          ],
        },
      ],
      generationConfig: {
        candidateCount: 1,
        imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
      },
    },
    model: "gemini-3.1-flash-image",
    userAgent: "antigravity",
    requestType: "image_gen",
  };
  assert.deepEqual(parseJson(call.body), expected);
  assert.deepEqual(payloads, [expected]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200],
  );
  assert.equal(result.stopReason, "stop");
  assert.equal(result.errorMessage, undefined);
  assert.equal(result.api, "google-antigravity-images");
  assert.equal(result.responseId, "resp-1");
  assert.deepEqual(result.output, [
    { type: "text", text: "Here is the cat." },
    { type: "image", data: "RkFLRS1QTkc=", mimeType: "image/png" },
  ]);
  assert.equal(result.usage?.input, 300);
  assert.equal(result.usage?.output, 1300);
  assert.equal(result.usage?.imageOutput, 1290);
  assert.ok((result.usage?.cost.total ?? 0) > 0);
});

test("a text-only request omits imageConfig and onPayload can replace the envelope", async () => {
  const { fetch, calls } = recorder(() => jsonResponse(200, SUCCESS));
  const result = await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "A lighthouse" }] },
    { apiKey: API_KEY, fetch, onPayload: () => ({ replaced: true }) },
    { sleep: noSleep },
  );
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(parseJson(calls[0]?.body ?? ""), { replaced: true });
  const unreplaced = recorder(() => jsonResponse(200, SUCCESS));
  await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "A lighthouse" }] },
    { apiKey: API_KEY, fetch: unreplaced.fetch },
    { sleep: noSleep },
  );
  const body = parseJson(unreplaced.calls[0]?.body ?? "");
  assert.deepEqual(at(body, "request", "generationConfig"), { candidateCount: 1 });
});

test("a safety finish reason resolves as a classified error without retrying", async () => {
  const { fetch, calls } = recorder(() =>
    jsonResponse(200, { response: { candidates: [{ finishReason: "IMAGE_SAFETY" }] } }),
  );
  const result = await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "x" }] },
    { apiKey: API_KEY, fetch },
    { sleep: noSleep },
  );
  assert.equal(calls.length, 1);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(result.output, []);
  assert.equal(parseAntigravityErrorMessage(result.errorMessage ?? "")?.kind, "invalid_request");
  assert.match(result.errorMessage ?? "", /IMAGE_SAFETY/u);
});

test("a 503 falls back to the next endpoint and reports every response", async () => {
  const { fetch, calls } = recorder((_call, index) =>
    index === 0
      ? jsonResponse(503, { error: { code: 503, status: "UNAVAILABLE" } })
      : jsonResponse(200, SUCCESS),
  );
  const statuses: number[] = [];
  const result = await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "x" }] },
    { apiKey: API_KEY, fetch, onResponse: (response) => void statuses.push(response.status) },
    { sleep: noSleep },
  );
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${DAILY}/v1internal:generateContent`, `${PROD}/v1internal:generateContent`],
  );
  assert.deepEqual(statuses, [503, 200]);
});

test("an aborted request resolves as aborted and a foreign key never reaches the network", async () => {
  const controller = new AbortController();
  const pending = recorder(
    (_call) =>
      new Promise<Response>((_resolve, reject) => {
        setImmediate(() => {
          controller.abort();
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  );
  const aborted = await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "x" }] },
    { apiKey: API_KEY, fetch: pending.fetch, signal: controller.signal },
    { sleep: noSleep },
  );
  assert.equal(aborted.stopReason, "aborted");
  assert.equal(aborted.errorMessage, "Request was aborted");
  assert.equal(pending.calls.length, 1);
  const offline = recorder(() => jsonResponse(200, SUCCESS));
  const refused = await generateAntigravityImagesWith(
    imageModel(),
    { input: [{ type: "text", text: "x" }] },
    { apiKey: "AIzaFAKE-gemini-api-key-for-tests", fetch: offline.fetch },
    { sleep: noSleep },
  );
  assert.equal(refused.stopReason, "error");
  assert.equal(parseAntigravityErrorMessage(refused.errorMessage ?? "")?.kind, "auth");
  assert.equal(offline.calls.length, 0);
});

test("the provider registers image models and a lazy google-antigravity-images implementation", async () => {
  const config = googleAntigravityProviderConfig();
  const image = config.models?.find((model) => model.type === "image");
  assert.deepEqual(image && { ...image, cost: undefined }, {
    type: "image",
    id: "gemini-3.1-flash-image",
    name: "Gemini 3.1 Flash Image",
    api: "google-antigravity-images",
    input: ["text", "image"],
    output: ["text", "image"],
    cost: undefined,
  });
  const implementation = config.images?.["google-antigravity-images"];
  assert.ok(implementation);
  const { fetch, calls } = recorder(() => jsonResponse(200, SUCCESS));
  const result = await implementation.generateImages(
    imageModel(),
    { input: [{ type: "text", text: "x" }] },
    { apiKey: API_KEY, fetch },
  );
  assert.equal(result.stopReason, "stop");
  assert.equal(calls.length, 1);
});
