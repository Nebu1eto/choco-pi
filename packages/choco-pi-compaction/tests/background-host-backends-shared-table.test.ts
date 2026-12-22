import assert from "node:assert/strict";
import test from "node:test";
import { type Api, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  type BackendOwnerSpec,
  resolveBackends,
  selectBackendId,
} from "../src/background-host/backends.ts";
import type { Backend } from "../src/background/contract.ts";
import { CODEX_BACKEND_SETTING_ID, parseBackgroundSettings } from "../src/background/settings.ts";
import { TEXT_BACKEND_ID } from "../src/background/text-backend-factory.ts";
import { XAI_BACKEND_ID } from "../src/xai/backend.ts";
import type { CodexCompactionSnapshot } from "../src/ownership.ts";
import { isFunction, readProperty, type RuntimeValue } from "../src/guards.ts";

interface BackendsModule {
  readonly resolveBackends: typeof resolveBackends;
}

function isBackendsModule(value: RuntimeValue): value is BackendsModule {
  return isFunction(readProperty(value, "resolveBackends"));
}

const MODEL: Model<Api> = {
  id: "claude-haiku-5-5",
  name: "Claude Haiku 5.5",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
};

test("a second module copy resolves the text backend registered by the first", async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  const reports: string[] = [];
  const spec: BackendOwnerSpec = {
    ownerKey: "subagent-child:test",
    ownerGeneration: 1,
    sessionId: "session-test",
    model: MODEL,
    modelRegistry: new ModelRegistry(runtime),
    thinkingLevel: "off",
    retryPolicy: undefined,
    codexCompaction: undefined,
    settings: parseBackgroundSettings(
      JSON.stringify({ enabled: true, text: true, codexNative: false, anthropicNative: false }),
      "test",
    ).settings,
    scope: {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "claude-haiku-5-5",
      authMode: "oauth",
    },
    allowAnthropic: false,
    allowForeign: false,
    allowXai: false,
    xaiServerSide: false,
    report: (message) => reports.push(message),
  };
  const options = { createTextSummarizer: () => undefined };

  await resolveBackends(spec, options);
  const copy: unknown = await import(`../src/background-host/backends.ts?copy=${Date.now()}`);
  if (!isBackendsModule(copy)) assert.fail("the module copy exports resolveBackends");
  const backends = await copy.resolveBackends(spec, options);

  assert.deepEqual(reports, []);
  assert.ok(backends.has(TEXT_BACKEND_ID));
});

function stubBackend(id: string, supported = false): Backend {
  return {
    id,
    capability: () =>
      supported
        ? Promise.resolve({ supported: true })
        : Promise.resolve({ supported: false, reason: "unsupported" }),
    isLegalCut: () => ({ legal: false, reason: "unsupported" }),
    prepare: () => Promise.resolve({ ok: false, reason: "unsupported", retryable: false }),
  };
}

const CODEX_MODEL: Model<Api> = {
  ...MODEL,
  id: "gpt-test",
  name: "GPT Test",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
};

test("a Codex transport selects the text lane with native off and the Codex lane with native on", async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  const reports: string[] = [];
  const specFor = (codexCompaction: CodexCompactionSnapshot | undefined): BackendOwnerSpec => ({
    ownerKey: "main-session:test",
    ownerGeneration: 1,
    sessionId: "session-test",
    model: CODEX_MODEL,
    modelRegistry: new ModelRegistry(runtime),
    thinkingLevel: "off",
    retryPolicy: undefined,
    codexCompaction,
    settings: parseBackgroundSettings(
      JSON.stringify({ enabled: true, text: true, codexNative: true, anthropicNative: false }),
      "test",
    ).settings,
    scope: {
      provider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      model: "gpt-test",
      authMode: "oauth",
    },
    allowAnthropic: false,
    allowForeign: true,
    allowXai: false,
    xaiServerSide: false,
    report: (message) => reports.push(message),
  });
  const both = new Map<string, Backend>([
    [TEXT_BACKEND_ID, stubBackend(TEXT_BACKEND_ID)],
    [CODEX_BACKEND_SETTING_ID, stubBackend(CODEX_BACKEND_SETTING_ID)],
  ]);
  const textOnly = new Map<string, Backend>([[TEXT_BACKEND_ID, stubBackend(TEXT_BACKEND_ID)]]);
  const off = { responsesCompaction: false, additionalProviders: [] };
  const on = { responsesCompaction: true, additionalProviders: [] };

  assert.equal(await selectBackendId(specFor(off), both), TEXT_BACKEND_ID);
  assert.equal(await selectBackendId(specFor(off), textOnly), TEXT_BACKEND_ID);
  assert.equal(await selectBackendId(specFor(on), both), CODEX_BACKEND_SETTING_ID);
  assert.equal(
    await selectBackendId(specFor(on), textOnly),
    undefined,
    "Codex's handler would replace a text checkpoint, so no other lane applies",
  );
  assert.equal(
    await selectBackendId(specFor(undefined), both),
    CODEX_BACKEND_SETTING_ID,
    "no loaded Codex configuration keeps the Codex abstention",
  );
  assert.deepEqual(reports, []);
});

const GROK_MODEL: Model<Api> = {
  ...MODEL,
  id: "grok-4.7",
  name: "Grok 4.7",
  api: "openai-responses",
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
};

test("an xAI server-side session selects the xai-native lane when supported, else falls back", async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  const reports: string[] = [];
  const specFor = (xaiServerSide: boolean): BackendOwnerSpec => ({
    ownerKey: "main-session:xai-test",
    ownerGeneration: 1,
    sessionId: "session-xai-test",
    model: GROK_MODEL,
    modelRegistry: new ModelRegistry(runtime),
    thinkingLevel: "off",
    retryPolicy: undefined,
    codexCompaction: undefined,
    settings: parseBackgroundSettings(
      JSON.stringify({ enabled: true, text: true, anthropicNative: false, xaiNative: true }),
      "test",
    ).settings,
    scope: {
      provider: "xai",
      baseUrl: "https://api.x.ai/v1",
      model: "grok-4.7",
      authMode: "oauth",
    },
    allowAnthropic: false,
    allowForeign: true,
    allowXai: true,
    xaiServerSide,
    report: (message) => reports.push(message),
  });
  const lanes = new Map<string, Backend>([
    [TEXT_BACKEND_ID, stubBackend(TEXT_BACKEND_ID)],
    [XAI_BACKEND_ID, stubBackend(XAI_BACKEND_ID, true)],
  ]);
  assert.equal(await selectBackendId(specFor(true), lanes), XAI_BACKEND_ID);
  assert.equal(
    await selectBackendId(specFor(false), lanes),
    TEXT_BACKEND_ID,
    "choco-pi mode keeps the local background lane",
  );
  const cooling = new Map<string, Backend>([
    [TEXT_BACKEND_ID, stubBackend(TEXT_BACKEND_ID)],
    [XAI_BACKEND_ID, stubBackend(XAI_BACKEND_ID)],
  ]);
  assert.equal(
    await selectBackendId(specFor(true), cooling),
    TEXT_BACKEND_ID,
    "an unsupported xAI lane falls back to the text lane",
  );
  assert.deepEqual(reports, []);
});
