import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type {
  AssistantImages,
  ImageModel,
  ImageApi,
  ImagesContext,
  Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionToolContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { reinterpretHostValue } from "@choco-pi/shared/runtime-values";
import { codeModeHostBinaryPath } from "../src/tools/code-mode/binary.ts";
import { CodeModeHostClient } from "../src/tools/code-mode/host-client.ts";
import {
  CodeModeModelCalls,
  MAX_CONCURRENT_MODEL_CALLS,
} from "../src/tools/code-mode/model-globals.ts";
import type { RuntimeResponse } from "../src/tools/code-mode/types.ts";
import { createToolContextFixture } from "./tool-context-fixture.ts";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const IMAGE_MODEL = {
  type: "image",
  provider: "acme",
  id: "painter",
  name: "Painter",
  api: "pi-image",
  input: ["text"],
  output: ["image"],
  headers: { authorization: "secret" },
};
const CHAT_MODEL = {
  provider: "acme",
  id: "talker",
  name: "Talker",
  api: "openai-completions",
  input: ["text"],
};

interface ImagesCall {
  context: ImagesContext;
  aspectRatio?: string | undefined;
  size?: string | undefined;
  signal?: AbortSignal | undefined;
}

function usage(total: number): Usage {
  return {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

function imagesResult(stopReason: AssistantImages["stopReason"] = "stop"): AssistantImages {
  return {
    api: "pi-image",
    provider: "acme",
    model: "painter",
    output: stopReason === "stop" ? [{ type: "image", data: PIXEL, mimeType: "image/png" }] : [],
    usage: usage(0.5),
    stopReason,
    timestamp: 0,
  };
}

function fakeRegistry(generate: (call: ImagesCall) => Promise<AssistantImages>) {
  const calls: ImagesCall[] = [];
  const registry = reinterpretHostValue<ModelRegistry>({
    getModelsOfType: (type: string) =>
      type === "image" ? [IMAGE_MODEL] : type === "chat" ? [CHAT_MODEL] : [],
    getAvailableOfType: async (
      type: string,
      _provider: string | undefined,
      options: { signal?: AbortSignal },
    ) => {
      assert.ok(options.signal instanceof AbortSignal);
      return type === "image" ? [IMAGE_MODEL] : [];
    },
    getModelOfType: (type: string, provider: string, id: string) => {
      if (type === "image" && provider === "acme" && id === "painter") return IMAGE_MODEL;
      if (type === "chat" && provider === "acme" && id === "talker") return CHAT_MODEL;
      return undefined;
    },
    generateImages: (
      _model: ImageModel<ImageApi>,
      context: ImagesContext,
      options: Omit<ImagesCall, "context">,
    ) => {
      const call = { context, ...options };
      calls.push(call);
      return generate(call);
    },
  });
  return { registry, calls };
}

async function runCell(
  t: TestContext,
  registry: ModelRegistry,
  source: string,
): Promise<RuntimeResponse> {
  const client = new CodeModeHostClient({ binary: codeModeHostBinaryPath(), tools: [] });
  t.after(() => client.shutdown());
  const extensionContext = createToolContextFixture({
    modelRegistry: registry,
    sessionManager: reinterpretHostValue<ExtensionToolContext["sessionManager"]>({}),
  });
  const response = await client.execute(`// @exec: {"yield_time_ms":20000}\n${source}`, {
    cwd: process.cwd(),
    toolCallId: "models-test",
    extensionContext,
  });
  assert.equal(response.kind, "result");
  return response;
}

function texts(response: RuntimeResponse): string[] {
  return response.contentItems.flatMap((item) =>
    item.type === "input_text" && item.text !== undefined ? [item.text] : [],
  );
}

function scriptError(response: RuntimeResponse): string {
  return response.kind === "result" ? (response.errorText ?? "") : "";
}

test("models discovery mirrors the registry, strips headers, and hides the transport", async (t) => {
  const { registry } = fakeRegistry(async () => imagesResult());
  const response = await runCell(
    t,
    registry,
    [
      'const listed = await models.getModelsOfType("image");',
      'const available = await models.getAvailableOfType("image", null);',
      'const found = await models.getModelOfType("image", "acme", "painter");',
      'const missing = await models.getModelOfType("image", "acme", "nope");',
      'text(JSON.stringify({ listed, available, found, missing: missing === undefined, hidden: !Object.keys(tools).includes("__pi_models") }));',
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  const { headers: _headers, ...visible } = IMAGE_MODEL;
  assert.deepEqual(JSON.parse(texts(response)[0] ?? "{}"), {
    listed: [visible],
    available: [visible],
    found: visible,
    missing: true,
    hidden: true,
  });
});

test("models.generateImages rejects malformed context, options, and model types before dispatch", async (t) => {
  const { registry, calls } = fakeRegistry(async () => imagesResult());
  const cases: Array<[string, RegExp]> = [
    [
      'await models.generateImages({provider: "acme", id: "painter"}, {prompt: "cat"})',
      /context\.input must be a non-empty array of blocks, got undefined/,
    ],
    [
      'await models.generateImages({provider: "acme", id: "painter"}, {input: [{type: "text", text: "cat"}]}, {apiKey: "x"})',
      /does not accept options\.apiKey/,
    ],
    [
      'await models.generateImages({provider: "acme", id: "talker"}, {input: [{type: "text", text: "cat"}]})',
      /"acme\/talker" is a chat model, not an image model/,
    ],
    [
      "await models.generateImages(undefined, {input: []})",
      /returns undefined for an unknown provider or id/,
    ],
    ['await models.getModelOfType("image", "acme/painter")', /expects three strings/],
  ];
  for (const [source, expected] of cases)
    assert.match(scriptError(await runCell(t, registry, source)), expected);
  assert.equal(calls.length, 0);
});

test("models.generateImages dispatches trimmed options, aggregates usage, and records a model-only trace", async (t) => {
  const { registry, calls } = fakeRegistry(async () => imagesResult());
  const response = await runCell(
    t,
    registry,
    [
      'const model = (await models.getAvailableOfType("image"))[0];',
      'const input = [{type: "text", text: "a red pixel"}];',
      'const results = await Promise.all([models.generateImages(model, {input}, {aspectRatio: " 1:1 "}), models.generateImages(model, {input})]);',
      "for (const result of results) image(result.output[0]);",
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.aspectRatio, "1:1");
  assert.deepEqual(calls[0]?.context, { input: [{ type: "text", text: "a red pixel" }] });
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal));
  assert.equal(response.contentItems.filter((item) => item.type === "input_image").length, 2);
  assert.equal(response.usage?.cost.total, 1);
  assert.equal(response.usage?.totalTokens, 6);
  assert.deepEqual(
    response.traces?.map(({ name, input, status }) => ({ name, input, status })),
    [
      { name: "models.generateImages", input: "acme/painter", status: "done" },
      { name: "models.generateImages", input: "acme/painter", status: "done" },
    ],
  );
  assert.equal(
    texts(response).some((text) => text.includes("did not show")),
    false,
  );
});

test("a cell that never shows its generated images gets a reminder", async (t) => {
  const { registry } = fakeRegistry(async () => imagesResult());
  const response = await runCell(
    t,
    registry,
    'await models.generateImages({provider: "acme", id: "painter"}, {input: [{type: "text", text: "cat"}]});',
  );
  assert.match(
    texts(response).at(-1) ?? "",
    /returned 1 image that the script did not show\. Show each image block of result\.output with image\(block\) or generatedImage\(block\)/,
  );
});

test("model calls run at most four at once per cell and pass cancellation through", async () => {
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const { registry } = fakeRegistry(({ signal }) => {
    active += 1;
    peak = Math.max(peak, active);
    return new Promise((resolve) => {
      const finish = (stopReason: AssistantImages["stopReason"]) => {
        active -= 1;
        resolve(imagesResult(stopReason));
      };
      releases.push(() => finish("stop"));
      if (signal?.aborted) finish("aborted");
      else signal?.addEventListener("abort", () => finish("aborted"), { once: true });
    });
  });
  const calls = new CodeModeModelCalls();
  const outcomes: string[] = [];
  const request = {
    method: "generateImages",
    args: [{ provider: "acme", id: "painter" }, { input: [{ type: "text", text: "cat" }] }],
  };
  const controller = new AbortController();
  const pending = Array.from({ length: 6 }, () =>
    calls.invoke(
      "cell",
      registry,
      request,
      controller.signal,
      () => (outcome) => outcomes.push(outcome.status),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(active, MAX_CONCURRENT_MODEL_CALLS);
  releases.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(active, MAX_CONCURRENT_MODEL_CALLS);
  controller.abort();
  await Promise.all(pending);
  assert.equal(peak, MAX_CONCURRENT_MODEL_CALLS);
  assert.deepEqual(outcomes.toSorted(), [
    "cancelled",
    "cancelled",
    "cancelled",
    "cancelled",
    "cancelled",
    "ok",
  ]);
  const attached = calls.attach({ kind: "result", cellId: "cell", contentItems: [] });
  assert.equal(attached.usage?.cost.total, 3);
});
