import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  createExtensionRuntime,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import googleAntigravityProvider, {
  googleAntigravityProviderConfig,
  registerGoogleAntigravityProvider,
} from "../extensions/provider/index.ts";
import { buildAntigravityUserAgent } from "../src/config.ts";
import { parseAntigravityErrorMessage } from "../src/errors.ts";
import { collect, testModel, transcript } from "./fixtures/stream/harness.ts";

test("the retired provider extension registers no provider and no handlers", async () => {
  const runtime = createExtensionRuntime();
  const extension = await loadExtensionFromFactory(
    googleAntigravityProvider,
    "/tmp/choco-pi-google-provider-registration",
    createEventBus(),
    runtime,
    "<inline:google-antigravity>",
  );
  assert.deepEqual(runtime.pendingProviderRegistrations, []);
  assert.deepEqual(runtime.pendingNativeProviderRegistrations, []);
  assert.equal(extension.handlers.size, 0);
  assert.equal(extension.tools.size, 0);
  assert.equal(extension.commands.size, 0);
});

test("the provider registers as google with oauth, fallback models and its own transport", () => {
  const registered: [string, ProviderConfig][] = [];
  registerGoogleAntigravityProvider((name, config) => {
    registered.push([name, config]);
  });
  const [name, config] = registered[0] ?? [];
  assert.equal(name, "google");
  assert.equal(config?.name, "Google");
  assert.equal(config?.api, "google-generative-ai");
  assert.equal(config?.oauth?.name, "Google Antigravity");
  assert.equal(config?.oauth?.isSubscription, true);
  assert.ok(config?.streamSimple !== undefined && config.refreshModels !== undefined);
  assert.ok(config.images?.["google-antigravity-images"]);
  assert.deepEqual(
    config?.models?.map((model) => model.id),
    [
      "gemini-4-neon",
      "gemini-3.8-flash",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gemini-3.1-flash-image",
    ],
  );
});

test("the registered transport refuses a Gemini API key before any request", async () => {
  let requests = 0;
  const fetch: typeof globalThis.fetch = () => {
    requests += 1;
    return Promise.resolve(new Response("", { status: 500 }));
  };
  const stream = googleAntigravityProviderConfig().streamSimple?.(
    testModel(),
    transcript({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
    { apiKey: "AIzaFAKE-gemini-api-key-for-tests", fetch },
  );
  assert.ok(stream);
  const { result } = await collect(stream);
  assert.equal(result.stopReason, "error");
  assert.equal(parseAntigravityErrorMessage(result.errorMessage ?? "")?.kind, "auth");
  assert.match(result.errorMessage ?? "", /\/login google and choose Google Antigravity/u);
  assert.doesNotMatch(result.errorMessage ?? "", /AIza/u);
  assert.equal(requests, 0);
});

test("the user agent mirrors agy 1.5.14 with the real OS and architecture", () => {
  assert.equal(
    buildAntigravityUserAgent({ platform: "darwin", arch: "arm64" }),
    "antigravity/cli/1.5.14 (aidev_client; os_type=darwin; arch=arm64; cl=1026970498; auth_method=consumer)",
  );
  assert.match(
    buildAntigravityUserAgent({ platform: "linux", arch: "x64" }),
    /os_type=linux; arch=amd64/u,
  );
  assert.match(buildAntigravityUserAgent({ platform: "win32", arch: "arm64" }), /os_type=windows/u);
});
