import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, JsonObject, Message, Model } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJsonValue } from "@choco-pi/shared/json";
import { requestBodyText, requestUrl } from "./request-body.ts";

import type {
  FrozenSnapshot,
  PreparationBudget,
  PreparedCheckpoint,
  PrepareFailure,
  ProviderScope,
} from "../src/background/contract.ts";
import { mapXaiWireToEntries, parseXaiWireBody, type XaiWireCapture } from "../src/xai/capture.ts";
import { XAI_BACKEND_ID } from "../src/xai/backend.ts";
import { createXaiCapabilityGate } from "../src/xai/capability.ts";
import { placeholderSummary, XAI_STRATEGY } from "../src/xai/details.ts";
import { createXaiNativeBackend, type XaiBackendDeps } from "../src/xai/native-backend.ts";

const MODEL: Model<Api> = {
  id: "grok-4",
  name: "Grok 4",
  api: "openai-responses",
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 500_000,
  maxTokens: 128_000,
};

const SCOPE: ProviderScope = {
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
  model: MODEL.id,
  authMode: "api-key",
};

const API_KEY = "xai-test-key";
const ITEM = { type: "compaction", encrypted_content: "xai-encrypted-item" };

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage,
    stopReason: "stop",
    timestamp: 0,
  };
}

const TRANSCRIPT: readonly Message[] = [
  { role: "user", content: "NATIVE-A", timestamp: 0 },
  assistantMessage("NATIVE-B"),
  { role: "user", content: "NATIVE-C", timestamp: 0 },
  assistantMessage("NATIVE-D"),
];

function entriesOf(messages: readonly Message[]): SessionEntry[] {
  return messages.map((message, index) => ({
    type: "message",
    id: `e${index + 1}`,
    parentId: index === 0 ? null : `e${index}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    message,
  }));
}

function syntheticCapture(entries: readonly SessionEntry[]): XaiWireCapture {
  const body = parseXaiWireBody(
    JSON.stringify({
      model: MODEL.id,
      input: [
        { role: "user", content: "NATIVE-A" },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "NATIVE-B" }],
        },
        { role: "user", content: "NATIVE-C" },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "NATIVE-D" }],
        },
      ],
    }),
  );
  assert.ok(body);
  const projection: ProjectedSessionEntry[] = entries.map((entry) => ({
    sourceEntry: entry,
    messages: entry.type === "message" ? [entry.message] : [],
  }));
  return {
    schemaVersion: 1,
    sessionId: "xai-native-synthetic",
    sequence: 1,
    capturedAt: 0,
    provider: MODEL.provider,
    modelId: MODEL.id,
    baseUrl: MODEL.baseUrl,
    endpoint: "responses",
    status: 200,
    bodyText: JSON.stringify(body),
    body,
    mapping: mapXaiWireToEntries(body.input, projection),
  };
}

function snapshot(overrides: Partial<FrozenSnapshot> = {}): FrozenSnapshot {
  const entries = entriesOf(TRANSCRIPT);
  return {
    cutEntryId: "e2",
    prefixFingerprint: "xai-native-fingerprint",
    priorCheckpointId: null,
    priorCheckpointVersion: null,
    ownerKey: "xai-native-synthetic",
    ownerGeneration: 1,
    providerScope: SCOPE,
    entries,
    splitTurn: false,
    governingUserRequest: null,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    tokenEstimate: 100,
    capturedAt: 0,
    backendCapture: syntheticCapture(entries),
    ...overrides,
  };
}

function budget(overrides: Partial<PreparationBudget> = {}): PreparationBudget {
  return {
    maxInputTokens: 200_000,
    maxOutputTokens: 2_048,
    maxResultBytes: 1_048_576,
    deadlineMs: Date.now() + 10_000,
    maxAttempts: 2,
    ...overrides,
  };
}

function deps(overrides: Partial<XaiBackendDeps> = {}): XaiBackendDeps {
  return {
    gate: createXaiCapabilityGate({ cooldownMs: 60_000 }),
    resolveModel: (scope) =>
      scope.provider === "xai" && scope.model === MODEL.id ? MODEL : undefined,
    resolveAuth: (_model) => Promise.resolve({ ok: true, apiKey: API_KEY }),
    findCapture: () => undefined,
    ...overrides,
  };
}

function isPrepared(result: PreparedCheckpoint | PrepareFailure): boolean {
  return !("ok" in result);
}

interface Recorded {
  readonly url: string;
  readonly body: JsonObject;
}

function recordingFetch(respond: () => Response) {
  const calls: Recorded[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const raw = parseJsonValue(requestBodyText(init));
    calls.push({ url: requestUrl(input), body: isJsonObject(raw) ? raw : {} });
    return Promise.resolve(respond());
  };
  return { fetch, calls };
}

function compactResponse(): Response {
  return new Response(
    JSON.stringify({
      object: "response.compaction",
      id: "cmp_test",
      output: [ITEM],
      usage: { input_tokens: 90, output_tokens: 30, dropped_message_count: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

test("capability follows the shared gate and the disabled sessions", async () => {
  const backend = createXaiNativeBackend(deps());
  assert.deepEqual(await backend.capability(SCOPE), { supported: true });
  assert.deepEqual(await backend.capability({ ...SCOPE, provider: "acme" }), {
    supported: false,
    reason: "unsupported",
  });
  const disabled = createXaiNativeBackend(deps({ disabled: () => true }));
  assert.deepEqual(await disabled.capability(SCOPE), {
    supported: false,
    reason: "unsupported",
  });
});

test("isLegalCut refuses a missing capture, a foreign scope and an uncaptured cut", () => {
  const backend = createXaiNativeBackend(deps());
  assert.deepEqual(backend.isLegalCut(snapshot({ backendCapture: undefined })), {
    legal: false,
    reason: "incompatible",
    detail: "no-capture",
  });
  assert.deepEqual(
    backend.isLegalCut(snapshot({ providerScope: { ...SCOPE, baseUrl: "https://acme.test/v1" } })),
    { legal: false, reason: "incompatible", detail: "scope-mismatch" },
  );
  assert.deepEqual(backend.isLegalCut(snapshot({ cutEntryId: "not-captured" })), {
    legal: false,
    reason: "incompatible",
    detail: "cut-not-captured",
  });
  assert.deepEqual(backend.isLegalCut(snapshot()), { legal: true });
});

test("prepare runs one /responses/compact and drafts a placeholder checkpoint", async () => {
  const lane = recordingFetch(compactResponse);
  const backend = createXaiNativeBackend(deps({ fetch: lane.fetch }));
  const result = await backend.prepare(snapshot(), {
    signal: new AbortController().signal,
    budget: budget(),
    candidateId: "xai-candidate",
  });
  assert.ok(isPrepared(result));
  if (!("ok" in result)) {
    assert.equal(result.candidateId, "xai-candidate");
    assert.equal(result.backendId, XAI_BACKEND_ID);
    assert.equal(result.draft.type, "compaction");
    assert.equal(result.draft.firstKeptEntryId, "e3");
    assert.equal(result.draft.summary, placeholderSummary(2));
    assert.deepEqual(result.details.cut, { cutEntryId: "e2", firstKeptEntryId: "e3" });
    assert.equal(result.details.strategy, XAI_STRATEGY);
    assert.deepEqual(result.details.item, ITEM);
    assert.deepEqual(result.usage, { input: 90, output: 30 });
    assert.deepEqual(result.reasonCodes, ["prepared"]);
  }
  assert.equal(lane.calls.length, 1);
  assert.equal(lane.calls[0]?.url, "https://api.x.ai/v1/responses/compact");
  assert.deepEqual(lane.calls[0]?.body.input, [
    { role: "user", content: "NATIVE-A" },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "NATIVE-B" }],
    },
  ]);
});

test("prepare refuses unregistered models, failed auth and aborted signals", async () => {
  const unregistered = createXaiNativeBackend(
    deps({ resolveModel: () => undefined, fetch: recordingFetch(compactResponse).fetch }),
  );
  assert.deepEqual(
    await unregistered.prepare(snapshot(), {
      signal: new AbortController().signal,
      budget: budget(),
      candidateId: "c",
    }),
    { ok: false, reason: "unsupported", retryable: false, detail: "model-not-registered" },
  );

  const refused = createXaiNativeBackend(
    deps({ resolveAuth: () => Promise.resolve({ ok: false, error: "no credentials" }) }),
  );
  assert.deepEqual(
    await refused.prepare(snapshot(), {
      signal: new AbortController().signal,
      budget: budget(),
      candidateId: "c",
    }),
    { ok: false, reason: "auth", retryable: false },
  );

  const aborted = createXaiNativeBackend(
    deps({
      resolveAuth: (model) =>
        Promise.resolve(model ? { ok: true, apiKey: API_KEY } : { ok: false, error: "" }),
      fetch: recordingFetch(compactResponse).fetch,
    }),
  );
  const signal = AbortSignal.abort();
  const canceled = await aborted.prepare(snapshot(), {
    signal,
    budget: budget(),
    candidateId: "c",
  });
  assert.ok("ok" in canceled);
  if ("ok" in canceled) assert.equal(canceled.reason, "canceled");
});
