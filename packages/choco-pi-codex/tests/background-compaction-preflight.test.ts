import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  Backend,
  BackendFactoryContext,
  FrozenSnapshot,
  LegalityVerdict,
  ProviderScope,
} from "../../choco-pi-compaction/src/background/contract.ts";
import {
  freezeSnapshot,
  isSnapshotRefusal,
} from "../../choco-pi-compaction/src/background/snapshot.ts";
import {
  MAX_CANONICAL_SESSIONS,
  canonicalCompactionRequestBody,
  captureCanonicalSessionToken,
  clearCanonicalSessions,
  preflightCanonicalCompactionState,
  recordCanonicalSessionResponse,
  resolveCanonicalCompactionPromptInput,
} from "../src/providers/openai-codex/session-continuity.ts";
import { resolveCodexWebSocketUrl } from "../src/providers/openai-codex/headers.ts";
import type { ResponsesBody } from "../src/providers/openai-codex/types.ts";
import { codexBackgroundAccountScope } from "../src/adapter/compaction/background-v2.ts";
import { serializeActiveSessionToResponsesInput } from "../src/adapter/compaction/serializer.ts";
import {
  codexBackgroundOwnerKey,
  createCapturedCodexBackend,
  type CodexBackgroundBinding,
  type CodexBackgroundContext,
} from "../src/extension/background-compaction.ts";

const originalFetch = globalThis.fetch;
globalThis.fetch = () => {
  throw new Error("NETWORK FORBIDDEN");
};
afterEach(() => {
  clearCanonicalSessions();
});
after(() => {
  globalThis.fetch = originalFetch;
});

const model: Model<"openai-codex-responses"> = {
  id: "gpt-6-luna",
  name: "Fixture",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};
const account = "synthetic-preflight-account";
const url = resolveCodexWebSocketUrl(model.baseUrl);
const identity = { url, accountId: account };
const scope: ProviderScope = {
  provider: model.provider,
  model: model.id,
  baseUrl: model.baseUrl,
  authMode: "oauth",
  accountScope: codexBackgroundAccountScope(account),
};

function body(input: ResponsesBody["input"], modelId = model.id): ResponsesBody {
  return {
    model: modelId,
    input,
    instructions: "Frozen instructions",
    stream: true,
    store: false,
    text: { verbosity: "low" },
    include: ["reasoning.encrypted_content"],
    tool_choice: "auto",
    parallel_tool_calls: false,
  };
}

function record(sessionId: string, input: ResponsesBody["input"] = [], modelId = model.id): void {
  recordCanonicalSessionResponse({
    sessionId,
    url,
    accountId: account,
    requestBody: body(input, modelId),
    responseItems: [],
  });
}

function countClones<T>(run: () => T) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "structuredClone");
  assert.ok(descriptor);
  const original = globalThis.structuredClone;
  let clones = 0;
  const spy = <V>(value: V, options?: Parameters<typeof structuredClone>[1]): V => {
    clones += 1;
    return original(value, options);
  };
  Object.defineProperty(globalThis, "structuredClone", { ...descriptor, value: spy });
  try {
    const result = run();
    return { result, clones };
  } finally {
    Object.defineProperty(globalThis, "structuredClone", descriptor);
  }
}

async function registry(): Promise<ModelRegistry> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  return new ModelRegistry(runtime);
}

async function bindingFor(
  manager: SessionManager,
  isCurrent: () => boolean = () => true,
): Promise<CodexBackgroundBinding> {
  const ctx: CodexBackgroundContext = {
    sessionManager: manager,
    model,
    modelRegistry: await registry(),
    cwd: process.cwd(),
    isProjectTrusted: () => false,
    ui: { notify: () => {} },
  };
  return {
    sessionId: manager.getSessionId(),
    ctx,
    model,
    scope,
    accountId: account,
    state: {},
    blockImages: false,
    cleanup: new Set(),
    isCurrent,
    runtime: {
      provider: model.provider,
      api: model.api,
      apiFamily: model.api,
      codexTransport: true,
      model: model.id,
      baseUrl: model.baseUrl,
      apiKey: "synthetic-unused-key",
      currentModel: model,
    },
    fetch: () => Promise.reject(new Error("NETWORK FORBIDDEN")),
    onInstalled: () => assert.fail("no adoption in preflight tests"),
  };
}

function contextFor(manager: SessionManager): BackendFactoryContext {
  return {
    ownerKey: codexBackgroundOwnerKey(manager.getSessionId()),
    ownerGeneration: 1,
    providerScope: scope,
  };
}

function refused(detail: string) {
  return { legal: false, reason: "no-legal-cut", detail };
}

function preflightOf(backend: Backend, candidate: ProviderScope): LegalityVerdict | undefined {
  return backend.preflight?.(candidate);
}

test("canonical continuity keeps at most MAX_CANONICAL_SESSIONS sessions and lanes, least recent first", () => {
  assert.equal(MAX_CANONICAL_SESSIONS, 64);
  const id = (index: number): string => "lru-" + index;
  const staleToken = captureCanonicalSessionToken(id(0));
  for (let index = 0; index < MAX_CANONICAL_SESSIONS; index++) record(id(index));
  record(id(0));
  record(id(MAX_CANONICAL_SESSIONS));
  assert.equal(preflightCanonicalCompactionState(id(0), model.id, identity), undefined);
  assert.equal(preflightCanonicalCompactionState(id(1), model.id, identity), "no_state");
  for (let index = 2; index <= MAX_CANONICAL_SESSIONS; index++)
    assert.equal(preflightCanonicalCompactionState(id(index), model.id, identity), undefined);
  assert.equal(captureCanonicalSessionToken(id(1))?.requestSequence, 1, "evicted lane restarts");

  for (let index = 0; index < MAX_CANONICAL_SESSIONS; index++)
    captureCanonicalSessionToken("lane-" + index);
  assert.ok(staleToken);
  recordCanonicalSessionResponse({
    sessionId: id(0),
    url,
    accountId: account,
    requestBody: body([], "rewritten-model"),
    responseItems: [],
    token: staleToken,
  });
  assert.equal(
    preflightCanonicalCompactionState(id(0), model.id, identity),
    "no_state",
    "lane pressure evicts the paired canonical state too",
  );
  assert.equal(captureCanonicalSessionToken(id(0))?.requestSequence, 1, "no orphan lane survives");
});

for (const read of [resolveCanonicalCompactionPromptInput, canonicalCompactionRequestBody]) {
  for (const insert of [record, captureCanonicalSessionToken]) {
    test(`${read.name} protects the active session from eviction by ${insert.name}`, () => {
      for (let index = 0; index < MAX_CANONICAL_SESSIONS; index++) {
        captureCanonicalSessionToken(String(index));
        record(String(index));
      }
      assert.ok(read("0", model.id, identity));
      read("1", "other-model", identity);
      insert(String(MAX_CANONICAL_SESSIONS));
      assert.equal(preflightCanonicalCompactionState("1", model.id, identity), "no_state");
      assert.equal(preflightCanonicalCompactionState("0", model.id, identity), undefined);
      assert.deepEqual(canonicalCompactionRequestBody("0", model.id, identity), body([]));
    });
  }
}

test("captured backend preflight refuses with kebab-case details without cloning", async () => {
  const manager = SessionManager.inMemory();
  const sessionId = manager.getSessionId();
  let current = true;
  const backend = createCapturedCodexBackend(
    contextFor(manager),
    await bindingFor(manager, () => current),
  );
  const { baseUrl: _baseUrl, ...withoutBaseUrl } = scope;
  const early = countClones(() => [
    preflightOf(backend, scope),
    preflightOf(backend, withoutBaseUrl),
    preflightOf(backend, { ...scope, authMode: "api-key" }),
    preflightOf(backend, {
      ...scope,
      accountScope: codexBackgroundAccountScope("another-account"),
    }),
  ]);
  assert.deepEqual(early.result, [
    refused("no-state"),
    refused("no-base-url"),
    refused("unsupported-scope"),
    refused("account-scope-mismatch"),
  ]);
  assert.equal(early.clones, 0);

  const heavy = Array.from({ length: 200 }, (_, index) => ({
    role: "user",
    content: [{ type: "input_text", text: "turn " + index + " " + "x".repeat(1_000) }],
  }));
  record(sessionId, heavy, "gpt-other");
  const mismatched = countClones(() => preflightOf(backend, scope));
  assert.deepEqual(mismatched.result, refused("model-mismatch"));
  assert.equal(mismatched.clones, 0);
  recordCanonicalSessionResponse({
    sessionId,
    url: "wss://elsewhere.invalid/codex/responses",
    accountId: account,
    requestBody: body(heavy),
    responseItems: [],
  });
  assert.deepEqual(preflightOf(backend, scope), refused("identity-mismatch"));
  record(sessionId, heavy);
  const passing = countClones(() => preflightOf(backend, scope));
  assert.equal(passing.result, undefined);
  assert.equal(passing.clones, 0);
  current = false;
  assert.deepEqual(preflightOf(backend, scope), refused("owner-changed"));
});

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function appendAssistant(manager: SessionManager, text: string, timestamp: number): void {
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "stop",
    timestamp,
  });
}

function appendToolTurn(
  manager: SessionManager,
  call: { readonly id: string; readonly toolName: string; readonly timestamp: number },
  details: Record<string, string | { encrypted_output: string }>,
): void {
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: call.id, name: call.toolName, arguments: { path: call.id } }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "toolUse",
    timestamp: call.timestamp,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.toolName,
    content: [{ type: "text", text: "result " + call.id }],
    details,
    isError: false,
    timestamp: call.timestamp,
  });
}

function payloadBranch(): SessionManager {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "please read and search", timestamp: 1 });
  appendToolTurn(
    manager,
    { id: "call-read", toolName: "read", timestamp: 2 },
    {
      traces: "t".repeat(10_000),
    },
  );
  manager.appendCustomEntry("codemode-store", { blob: "s".repeat(10_000) });
  appendToolTurn(
    manager,
    { id: "call-web", toolName: "web_run", timestamp: 3 },
    {
      traces: "w".repeat(10_000),
      webRun: { encrypted_output: "SYNTHETIC-SEALED-OUTPUT" },
    },
  );
  appendAssistant(manager, "done", 4);
  manager.appendMessage({ role: "user", content: "next request", timestamp: 5 });
  appendAssistant(manager, "ok", 6);
  manager.appendMessage({ role: "user", content: "latest request", timestamp: 7 });
  return manager;
}

function withoutToolDetails(snapshot: FrozenSnapshot): FrozenSnapshot {
  return {
    ...snapshot,
    entries: snapshot.entries.map((entry) => {
      if (entry.type !== "message" || entry.message.role !== "toolResult") return entry;
      const { details: _details, ...message } = entry.message;
      return { ...entry, message };
    }),
  };
}

test("snapshot payload stripping keeps the Codex canonical prefix identical", async () => {
  const manager = payloadBranch();
  const branch = manager.getBranch();
  const fullInput = serializeActiveSessionToResponsesInput({
    model,
    entries: [...branch],
    options: { blockImages: false },
  });
  assert.ok(JSON.stringify(fullInput).includes("SYNTHETIC-SEALED-OUTPUT"));
  record(manager.getSessionId(), fullInput);
  const context = contextFor(manager);
  const snapshot = freezeSnapshot(branch, {
    ownerKey: context.ownerKey,
    ownerGeneration: context.ownerGeneration,
    providerScope: scope,
    capturedAt: 0,
    keepRecentTokens: 1,
  });
  assert.ok(!isSnapshotRefusal(snapshot));
  assert.ok(snapshot.entries.length < branch.length);
  const results = snapshot.entries.flatMap((entry) =>
    entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
  );
  assert.equal(results.length, 2, "the cut covers both tool results");
  assert.equal("details" in (results[0] ?? {}), false, "trace-only details are stripped");
  assert.deepEqual(results[1]?.details, {
    traces: "w".repeat(10_000),
    webRun: { encrypted_output: "SYNTHETIC-SEALED-OUTPUT" },
  });
  const store = snapshot.entries.find((entry) => entry.type === "custom");
  assert.ok(store, "the codemode-store entry stays on the frozen prefix");
  assert.equal("data" in store, false, "custom payloads are stripped");

  const backend = createCapturedCodexBackend(context, await bindingFor(manager));
  assert.equal(preflightOf(backend, scope), undefined);
  assert.deepEqual(backend.isLegalCut(snapshot), { legal: true });
  assert.deepEqual(
    backend.isLegalCut(withoutToolDetails(snapshot)),
    refused("request-prefix-mismatch"),
    "dropping details.webRun would break the canonical prefix",
  );
});
