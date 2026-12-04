import { requestUrl } from "./request-url.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ImageApi, ImageModel, ImagesOptions } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../src/adapter/activation/config.ts";
import {
  GPT_IMAGE_MODEL_ID,
  GPT_IMAGE_TRANSPARENT_MODEL_ID,
  OPENAI_CODEX_IMAGES_API,
  OPENAI_IMAGES_API,
  registerOpenAIPlatformImages,
} from "../src/images/openai-image-models.ts";
import {
  imageSizeForAspectRatio,
  openAICodexImages,
  openAIImages,
} from "../src/images/openai-images.ts";
import { registerCodeModeProxyProvider } from "../src/providers/code-mode-proxy-provider.ts";

const PNG = Buffer.from("png-bytes").toString("base64");

function imageModel(provider: string, api: ImageApi, baseUrl: string): ImageModel<ImageApi> {
  return {
    type: "image",
    id: GPT_IMAGE_MODEL_ID,
    name: GPT_IMAGE_MODEL_ID,
    api,
    provider,
    baseUrl,
    input: ["text", "image"],
    output: ["image"],
    cost: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0, imageOutput: 32 },
  };
}

function codexToken(accountId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  ).toString("base64url");
  return `e30.${payload}.sig`;
}

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: string;
}

function fetchReturning(
  status: number,
  body: string,
  requests: CapturedRequest[],
): NonNullable<ImagesOptions["fetch"]> {
  return async (input, init) => {
    requests.push({
      url: requestUrl(input),
      headers: new Headers(init?.headers),
      body: await new Response(init?.body).text(),
    });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  };
}

test("openai-codex-images generates through the Codex backend with Codex headers", async () => {
  const requests: CapturedRequest[] = [];
  const payloads: unknown[] = [];
  const statuses: number[] = [];
  const result = await openAICodexImages.generateImages(
    imageModel("openai-codex", OPENAI_CODEX_IMAGES_API, "https://chatgpt.com/backend-api"),
    { input: [{ type: "text", text: "a red fox" }] },
    {
      apiKey: codexToken("acct-1"),
      aspectRatio: "16:9",
      fetch: fetchReturning(
        200,
        JSON.stringify({ created: 1, data: [{ b64_json: PNG, generation_id: "gen-1" }] }),
        requests,
      ),
      onPayload: (payload) => {
        payloads.push(payload);
        return undefined;
      },
      onResponse: (response) => {
        statuses.push(response.status);
      },
    },
  );
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result.output, [{ type: "image", data: PNG, mimeType: "image/png" }]);
  assert.equal(result.responseId, "gen-1");
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.url, "https://chatgpt.com/backend-api/codex/images/generations");
  assert.deepEqual(JSON.parse(request.body), {
    model: GPT_IMAGE_MODEL_ID,
    prompt: "a red fox",
    n: 1,
    size: "1536x1024",
  });
  assert.equal(request.headers.get("chatgpt-account-id"), "acct-1");
  assert.equal(request.headers.get("originator"), "codex_cli_rs");
  assert.ok(request.headers.get("version"));
  assert.match(request.headers.get("authorization") ?? "", /^Bearer e30\./);
  assert.equal(payloads.length, 1);
  assert.deepEqual(statuses, [200]);
});

test("openai-images edits on the OpenAI Platform with data URL inputs and usage cost", async () => {
  const requests: CapturedRequest[] = [];
  const result = await openAIImages.generateImages(
    imageModel("openai", OPENAI_IMAGES_API, "https://api.openai.com/v1/"),
    {
      input: [
        { type: "text", text: "make it blue" },
        { type: "image", data: PNG, mimeType: "image/png" },
      ],
    },
    {
      apiKey: "sk-test",
      size: "1024x1024",
      fetch: fetchReturning(
        200,
        JSON.stringify({
          output_format: "webp",
          data: [{ b64_json: PNG }],
          usage: { input_tokens: 100, output_tokens: 1000, total_tokens: 1100 },
        }),
        requests,
      ),
    },
  );
  assert.equal(result.stopReason, "stop");
  assert.equal(result.output[0]?.type === "image" ? result.output[0].mimeType : "", "image/webp");
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.url, "https://api.openai.com/v1/images/edits");
  assert.deepEqual(JSON.parse(request.body), {
    model: GPT_IMAGE_MODEL_ID,
    prompt: "make it blue",
    n: 1,
    size: "1024x1024",
    images: [{ image_url: `data:image/png;base64,${PNG}` }],
  });
  assert.equal(request.headers.get("authorization"), "Bearer sk-test");
  assert.equal(request.headers.has("chatgpt-account-id"), false);
  assert.equal(result.usage?.totalTokens, 1100);
  assert.equal(result.usage.cost.output, 0.032);
});

test("aspect ratios map to supported image sizes", () => {
  assert.equal(imageSizeForAspectRatio("1:1"), "1024x1024");
  assert.equal(imageSizeForAspectRatio("3:2"), "1536x1024");
  assert.equal(imageSizeForAspectRatio("16:9"), "1536x1024");
  assert.equal(imageSizeForAspectRatio("2:3"), "1024x1536");
  assert.equal(imageSizeForAspectRatio("9:16"), "1024x1536");
  assert.equal(imageSizeForAspectRatio("4:3"), "auto");
  assert.equal(imageSizeForAspectRatio(undefined), undefined);
});

test("image requests resolve with error and aborted results instead of rejecting", async () => {
  const model = imageModel("openai", OPENAI_IMAGES_API, "https://api.openai.com/v1");
  const context = { input: [{ type: "text" as const, text: "a cat" }] };
  const statuses: number[] = [];
  const failed = await openAIImages.generateImages(model, context, {
    apiKey: "sk-test",
    fetch: fetchReturning(400, JSON.stringify({ error: { message: "bad prompt" } }), []),
    onResponse: (response) => {
      statuses.push(response.status);
    },
  });
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "HTTP 400: bad prompt");
  assert.deepEqual(statuses, [400]);

  const missingKey = await openAIImages.generateImages(model, context, {});
  assert.equal(missingKey.stopReason, "error");

  const controller = new AbortController();
  controller.abort();
  const aborted = await openAIImages.generateImages(model, context, {
    apiKey: "sk-test",
    signal: controller.signal,
    fetch: (_input, init) =>
      new Promise<Response>((resolve) => {
        init?.signal?.throwIfAborted();
        resolve(new Response("{}"));
      }),
  });
  assert.equal(aborted.stopReason, "aborted");
  assert.deepEqual(aborted.output, []);
});

test("openai image registration keeps chat models and survives the Code Mode proxy", async () => {
  const registry = new ModelRegistry(
    await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null }),
  );
  const chatIds = registry.getModelsOfType("chat", "openai").map((model) => model.id);
  assert.ok(chatIds.length > 0);
  const register = registry.registerProvider.bind(registry);
  assert.equal(registerOpenAIPlatformImages(register, registry), true);
  assert.equal(registerOpenAIPlatformImages(register, registry), false);
  assert.deepEqual(
    registry.getModelsOfType("chat", "openai").map((model) => model.id),
    chatIds,
  );
  assert.deepEqual(
    registry.getModelsOfType("image", "openai").map((model) => model.id),
    [GPT_IMAGE_MODEL_ID, GPT_IMAGE_TRANSPARENT_MODEL_ID],
  );

  const config = {
    ...DEFAULT_CODEX_CONVERSION_CONFIG,
    executionMode: "code" as const,
    scope: { ...DEFAULT_CODEX_CONVERSION_CONFIG.scope, additionalProviders: ["openai"] },
    openai: { ...DEFAULT_CODEX_CONVERSION_CONFIG.openai, proxyResponsesLite: true },
  };
  const proxy = registerCodeModeProxyProvider(registry, () => config);
  proxy.applyConfig(config, registry);
  assert.ok(registry.getRegisteredProviderConfig("openai")?.streamSimple);
  proxy.shutdown();
  const restored = registry.getRegisteredProviderConfig("openai");
  assert.equal(restored?.streamSimple, undefined);
  assert.ok(restored?.images?.[OPENAI_IMAGES_API]);
  assert.ok(registry.getModelOfType("image", "openai", GPT_IMAGE_MODEL_ID));
  assert.ok(registry.getModelOfType("image", "openai", GPT_IMAGE_TRANSPARENT_MODEL_ID));
  assert.deepEqual(
    registry.getModelsOfType("chat", "openai").map((model) => model.id),
    chatIds,
  );
});
