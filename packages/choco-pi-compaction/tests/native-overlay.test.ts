import assert from "node:assert/strict";
import test from "node:test";

import {
  type Api,
  type AssistantImages,
  type ClassifierResult,
  createAssistantMessageEventStream,
  type ImageApi,
  type ImageModel,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";

import { overlayNativeProvider } from "../src/shared/native-overlay.ts";

const CHAT: Model<Api> = {
  id: "chat-1",
  name: "Chat",
  api: "openai-responses",
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};

const IMAGE: ImageModel<ImageApi> = {
  id: "image-1",
  name: "Image",
  type: "image",
  api: "xai-images",
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
  input: ["text"],
  output: ["image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

class NativeProvider implements Provider {
  readonly id = "xai";
  readonly name = "Native";
  readonly auth = {
    apiKey: { name: "Key", resolve: () => Promise.resolve({ auth: {}, source: "test" }) },
  };
  readonly #owner = "native";
  getModels(): readonly Model<Api>[] {
    return [CHAT];
  }
  getAllModels(): readonly (Model<Api> | ImageModel<ImageApi>)[] {
    return [CHAT, IMAGE];
  }
  stream(): ReturnType<Provider["stream"]> {
    return createAssistantMessageEventStream();
  }
  streamSimple(): ReturnType<Provider["streamSimple"]> {
    return createAssistantMessageEventStream();
  }
  generateImages(model: ImageModel<ImageApi>): Promise<AssistantImages> {
    return Promise.resolve({
      api: model.api,
      provider: this.id,
      model: `${this.#owner}:${model.id}`,
      output: [],
      stopReason: "stop",
      timestamp: 0,
    });
  }
  classify(): Promise<ClassifierResult> {
    return Promise.reject(new Error(this.#owner));
  }
}

test("a native overlay replaces only streams and keeps image and classifier operations", async () => {
  const native = new NativeProvider();
  const streams = {
    stream: () => createAssistantMessageEventStream(),
    streamSimple: () => createAssistantMessageEventStream(),
  };
  const wrapper = overlayNativeProvider(native, streams);
  const overlaid: { readonly stream: unknown; readonly streamSimple: unknown } = wrapper;
  assert.equal(overlaid.stream, streams.stream);
  assert.equal(overlaid.streamSimple, streams.streamSimple);
  assert.equal(wrapper.id, native.id);
  assert.deepEqual(wrapper.getAllModels?.(), [CHAT, IMAGE]);
  assert.ok(wrapper.generateImages !== undefined && wrapper.classify !== undefined);
  const images = await wrapper.generateImages(IMAGE, { input: [] });
  assert.equal(images.model, "native:image-1", "bound to the native provider");
  await assert.rejects(
    wrapper.classify(
      { ...IMAGE, type: "classifier", api: "typesafe-system-one", contextWindow: 1 },
      { state: {}, questions: {} },
    ),
    /native/,
  );
});
