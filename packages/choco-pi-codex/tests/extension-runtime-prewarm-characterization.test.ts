import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
  FixtureModelRegistry,
  makeExtensionAPI,
  makeExtensionContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
} from "../../../tests/helpers/host-fixtures.ts";
import { makeCodexModel } from "./codex-host-fixtures.ts";
import {
  createCodexExtensionRuntime,
  type CodexExtensionRuntime,
} from "../src/extension/runtime.ts";

type AuthResult = Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;

const SESSION_ID = "prewarm-session";
const KEEPALIVE_INTERVAL_MS = 5;

class ScriptedAuthRegistry extends FixtureModelRegistry {
  calls = 0;
  readonly #answer: () => Promise<AuthResult>;

  constructor(answer: () => Promise<AuthResult>) {
    super([]);
    this.#answer = answer;
  }

  override getApiKeyAndHeaders(): Promise<AuthResult> {
    this.calls += 1;
    return this.#answer();
  }
}

interface PrewarmFixture {
  runtime: CodexExtensionRuntime;
  ctx: ExtensionContext;
  registry: ScriptedAuthRegistry;
  notices: string[];
}

interface FixtureOptions {
  model?: Model<Api> | undefined;
  answer?: () => Promise<AuthResult>;
  forceCachedWebSockets?: boolean;
  idle?: boolean;
}

function denied(): Promise<AuthResult> {
  return Promise.resolve({ ok: false, error: "credential denied" });
}

function prewarmFixture(options: FixtureOptions = {}): PrewarmFixture {
  const runtime = createCodexExtensionRuntime(makeExtensionAPI({ getThinkingLevel: () => "off" }), {
    cacheKeepaliveIntervalMs: KEEPALIVE_INTERVAL_MS,
  });
  runtime.state.config.voiceFeaturesOnly = false;
  runtime.state.config.openai.forceCachedWebSockets = options.forceCachedWebSockets ?? true;
  runtime.state.config.openai.cacheKeepalive = true;
  const registry = new ScriptedAuthRegistry(options.answer ?? denied);
  const notices: string[] = [];
  const ctx = makeExtensionContext({
    model: "model" in options ? options.model : makeCodexModel(),
    modelRegistry: registry,
    isIdle: () => options.idle ?? true,
    getSystemPrompt: () => "Base system prompt.",
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => SESSION_ID,
      getBranch: () => [],
    }),
    ui: makeExtensionUIContext({
      notify: (message, level) => {
        notices.push(`${level ?? "info"}: ${message}`);
      },
    }),
  });
  runtime.resetTransport(SESSION_ID);
  return { runtime, ctx, registry, notices };
}

interface DeferredAuth {
  answer: () => Promise<AuthResult>;
  resolve: (value: AuthResult) => void;
}

function deferredAuth(): DeferredAuth {
  let resolve: (value: AuthResult) => void = () => undefined;
  const pending = new Promise<AuthResult>((settle) => {
    resolve = settle;
  });
  return { answer: () => pending, resolve };
}

function statusOf(result: Awaited<ReturnType<CodexExtensionRuntime["startPrewarm"]>>): string {
  if (result === undefined) return "none";
  if (result.status === "failed") return `failed: ${result.error.message}`;
  return result.status;
}

test("prewarm is skipped without a Codex WebSocket model or cached WebSockets", () => {
  const withoutModel = prewarmFixture({ model: undefined });
  assert.equal(withoutModel.runtime.startPrewarm(withoutModel.ctx), undefined);
  assert.equal(withoutModel.runtime.prewarmIdentity(withoutModel.ctx, "prompt"), undefined);

  const uncached = prewarmFixture({ forceCachedWebSockets: false });
  assert.equal(uncached.runtime.startPrewarm(uncached.ctx), undefined);
  assert.equal(uncached.registry.calls, 0);
});

test("prewarm identity names the model, prompt, tools, and transport settings", () => {
  const { runtime, ctx } = prewarmFixture();
  const identity = runtime.prewarmIdentity(ctx, "Prepared prompt.");
  assert.ok(identity);
  const parsed: unknown = JSON.parse(identity);
  assert.ok(isJsonObject(parsed));
  assert.deepEqual(Object.keys(parsed), [
    "model",
    "systemPrompt",
    "tools",
    "reasoning",
    "openai",
    "compaction",
    "executionMode",
  ]);
  assert.equal(runtime.prewarmIdentity(ctx, "Prepared prompt."), identity);
  assert.notEqual(runtime.prewarmIdentity(ctx, "Another prompt."), identity);
});

test("prewarm reports credential failures and retries the same identity later", async () => {
  const { runtime, ctx, registry } = prewarmFixture();
  assert.equal(
    statusOf(await runtime.startPrewarm(ctx, "Prompt.", true)),
    "failed: credential denied",
  );
  assert.equal(
    statusOf(await runtime.startPrewarm(ctx, "Prompt.", true)),
    "failed: credential denied",
  );
  assert.equal(registry.calls, 2);

  const keyless = prewarmFixture({ answer: () => Promise.resolve({ ok: true }) });
  assert.equal(
    statusOf(await keyless.runtime.startPrewarm(keyless.ctx, "Prompt.", true)),
    'failed: No API key found for "openai-codex"',
  );
});

test("a pending prewarm is shared and a transport reset aborts it", async () => {
  const auth = deferredAuth();
  const { runtime, ctx, registry } = prewarmFixture({ answer: auth.answer });
  const first = runtime.startPrewarm(ctx, "Prompt.", true);
  const second = runtime.startPrewarm(ctx, "Prompt.", true);
  assert.ok(first);
  assert.equal(second, first);
  runtime.resetTransport(SESSION_ID);
  auth.resolve({ ok: false, error: "late" });
  assert.equal(statusOf(await first), "aborted");
  assert.equal(registry.calls, 1);
});

test("compaction and keepalive prewarms reuse the current context", async () => {
  const { runtime, ctx, registry } = prewarmFixture();
  assert.equal(statusOf(await runtime.startCompactionPrewarm(ctx)), "failed: credential denied");
  assert.equal(statusOf(await runtime.startKeepalivePrewarm(ctx)), "failed: credential denied");
  runtime.captureCacheKeepaliveRequest({
    model: "gpt-6-astra",
    store: false,
    stream: true,
    input: [],
    text: { verbosity: "low" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
    client_metadata: { session_id: SESSION_ID },
  });
  assert.equal(statusOf(await runtime.startKeepalivePrewarm(ctx)), "failed: credential denied");
  assert.equal(registry.calls, 3);
});

test("an armed keepalive warns on failure, re-arms, and stops when cancelled", async () => {
  const { runtime, ctx, notices } = prewarmFixture();
  runtime.armCacheKeepalive(ctx);
  await delay(KEEPALIVE_INTERVAL_MS * 12);
  runtime.cancelCacheKeepalive();
  const warned = notices.length;
  assert.ok(warned >= 2);
  assert.deepEqual(
    new Set(notices),
    new Set(["warning: Codex cache keepalive failed: credential denied"]),
  );
  await delay(KEEPALIVE_INTERVAL_MS * 6);
  assert.equal(notices.length, warned);
});

test("a busy session skips the keepalive without prewarming", async () => {
  const { runtime, ctx, registry, notices } = prewarmFixture({ idle: false });
  runtime.armCacheKeepalive(ctx);
  await delay(KEEPALIVE_INTERVAL_MS * 6);
  runtime.cancelCacheKeepalive();
  assert.equal(registry.calls, 0);
  assert.deepEqual(notices, []);
});
