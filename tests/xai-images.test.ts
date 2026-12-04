import assert from "node:assert/strict";
import test from "node:test";
import type { ImageModel, ImageApi, ImagesContext } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  generateXaiImages,
  XAI_IMAGES_API,
  XAI_PROVIDER,
  registerXaiPlatformImages,
} from "../profile/extensions/xai-images.ts";
import { bodyText, fetchInputText } from "./helpers/runtime-load.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

const MODEL: ImageModel<ImageApi> = {
  id: "grok-imagine-image-quality",
  name: "Grok Imagine Image (Quality)",
  type: "image",
  api: XAI_IMAGES_API,
  provider: XAI_PROVIDER,
  baseUrl: "https://api.x.ai/v1",
  input: ["text", "image"],
  output: ["image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface Sent {
  readonly url: string;
  readonly body: string;
  readonly authorization: string | null;
}

interface Recorder {
  readonly sent: Sent[];
  readonly fetch: typeof globalThis.fetch;
}

function recordingFetch(response: () => Response): Recorder {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: fetchInputText(input),
      body: bodyText(init?.body),
      authorization: headers.get("authorization"),
    });
    return Promise.resolve(response());
  };
  return { sent, fetch };
}

const ok = (): Response => Response.json({ data: [{ b64_json: PNG }] });

test("text input posts a generation request and returns the decoded image", async () => {
  const { sent, fetch } = recordingFetch(ok);
  const statuses: number[] = [];
  const context: ImagesContext = { input: [{ type: "text", text: "a red fox" }] };
  const result = await generateXaiImages(MODEL, context, {
    apiKey: "key",
    fetch,
    size: "2K",
    onResponse: (response) => {
      statuses.push(response.status);
    },
  });
  assert.equal(result.stopReason, "stop", result.errorMessage ?? "");
  assert.deepEqual(result.output, [{ type: "image", data: PNG, mimeType: "image/png" }]);
  assert.deepEqual(statuses, [200]);
  assert.equal(sent[0]?.url, "https://api.x.ai/v1/images/generations");
  assert.equal(sent[0]?.authorization, "Bearer key");
  assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), {
    model: MODEL.id,
    prompt: "a red fox",
    n: 1,
    aspect_ratio: "auto",
    resolution: "2k",
    response_format: "b64_json",
  });
});

test("image input posts an edit request; invalid references fail without a request", async () => {
  const { sent, fetch } = recordingFetch(ok);
  const image = { type: "image" as const, data: PNG, mimeType: "image/png" };
  const edited = await generateXaiImages(
    MODEL,
    { input: [{ type: "text", text: "make it blue" }, image] },
    { apiKey: "key", fetch, aspectRatio: "1:1" },
  );
  assert.equal(edited.stopReason, "stop", edited.errorMessage ?? "");
  assert.equal(sent[0]?.url, "https://api.x.ai/v1/images/edits");
  assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), {
    model: MODEL.id,
    prompt: "make it blue",
    response_format: "b64_json",
    image: { url: `data:image/png;base64,${PNG}` },
    aspect_ratio: "1:1",
  });

  const webp = await generateXaiImages(
    MODEL,
    {
      input: [
        { type: "text", text: "x" },
        { ...image, mimeType: "image/webp" },
      ],
    },
    { apiKey: "key", fetch },
  );
  const large = await generateXaiImages(
    MODEL,
    {
      input: [
        { type: "text", text: "x" },
        { ...image, data: Buffer.alloc(400 * 1024 + 1).toString("base64") },
      ],
    },
    { apiKey: "key", fetch },
  );
  assert.equal(webp.stopReason, "error");
  assert.match(webp.errorMessage ?? "", /image\/jpeg or image\/png/);
  assert.equal(large.stopReason, "error");
  assert.match(large.errorMessage ?? "", /limit/);
  assert.equal(sent.length, 1, "rejected references send nothing");
});

test("HTTP errors, network failures, and aborts resolve to error results", async () => {
  const context: ImagesContext = { input: [{ type: "text", text: "x" }] };
  const denied = recordingFetch(() => Response.json({ error: "bad key" }, { status: 401 }));
  const failure = await generateXaiImages(MODEL, context, { apiKey: "key", fetch: denied.fetch });
  assert.equal(failure.stopReason, "error");
  assert.match(failure.errorMessage ?? "", /HTTP 401: bad key/);

  const broken: typeof fetch = () => {
    return Promise.reject(new Error("socket closed"));
  };
  const network = await generateXaiImages(MODEL, context, { apiKey: "key", fetch: broken });
  assert.equal(network.errorMessage, "socket closed");

  const controller = new AbortController();
  controller.abort();
  const aborted = await generateXaiImages(MODEL, context, {
    apiKey: "key",
    fetch: broken,
    signal: controller.signal,
  });
  assert.equal(aborted.stopReason, "aborted");
});

test("registering on xai keeps every built-in chat model and survives a capture overlay", async () => {
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  const registry = new ModelRegistry(runtime);
  const registered = registerXaiPlatformImages((name, config) => {
    runtime.registerProvider(name, config);
  }, registry);
  assert.equal(registered, true);
  runtime.registerProvider(XAI_PROVIDER, {
    api: "openai-responses",
    streamSimple: () => {
      throw new Error("not streamed in this test");
    },
  });
  const provider = registry.getProvider(XAI_PROVIDER);
  assert.ok(provider !== undefined);
  const chatIds = provider.getModels().map((model) => model.id);
  assert.deepEqual(
    chatIds.toSorted(),
    getBuiltinModels(XAI_PROVIDER)
      .map((model) => model.id)
      .toSorted(),
  );
  const image = registry.getModelOfType("image", XAI_PROVIDER, MODEL.id);
  assert.equal(image?.api, XAI_IMAGES_API);
  assert.ok(registry.getModelOfType("image", XAI_PROVIDER, "grok-imagine-image"));
  assert.ok(image !== undefined && provider.generateImages !== undefined);
  const { sent, fetch } = recordingFetch(ok);
  const result = await provider.generateImages(
    image,
    { input: [{ type: "text", text: "x" }] },
    { apiKey: "key", fetch },
  );
  assert.equal(result.stopReason, "stop", result.errorMessage ?? "");
  assert.equal(sent.length, 1);
});
