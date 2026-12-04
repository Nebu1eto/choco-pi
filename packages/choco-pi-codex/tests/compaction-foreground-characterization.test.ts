import { isOutputItemCallback } from "./output-item-callback.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { arr, compile, obj, unknown } from "@earendil-works/pi-schema";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
  makeExtensionAPI,
  makeExtensionContext,
  makeExtensionUIContext,
} from "../../../tests/helpers/host-fixtures.ts";
import { handleCodexSessionBeforeCompact } from "../src/adapter/compaction/compaction.ts";
import {
  createNativeCompactionDetails,
  NATIVE_COMPACTION_SHIM_SUMMARY,
} from "../src/adapter/compaction/types.ts";
import { createCodexExtensionRuntime } from "../src/extension/runtime.ts";
import { buildRequestBody } from "../src/providers/openai-codex/request-body.ts";

const PROVIDER = "fixture-compact";

const isRequestBody = compile(obj({ input: arr(unknown()) }, { open: true })).check;

type CompactOutcome = Awaited<ReturnType<typeof handleCodexSessionBeforeCompact>>;

type StreamOutcome =
  | { kind: "compaction" }
  | { kind: "reject"; status: number; message: string }
  | { kind: "abort"; controller: AbortController };

interface HarnessOptions {
  api?: Api;
  apiKey?: string | undefined;
  outcome?: StreamOutcome;
  messages?: readonly string[];
  aborted?: boolean;
  customInstructions?: string;
  checkpointBaseUrl?: string;
}

interface ForegroundRun {
  result: string;
  notices: string[];
  journal: string[];
  payloadInputs: string[];
}

function fixtureModel(api: Api): Model<Api> {
  return {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    api,
    provider: PROVIDER,
    baseUrl: "https://compact.invalid/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  };
}

function assistantMessage(stopReason: "stop" | "error", errorMessage?: string): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: PROVIDER,
    model: "gpt-5.6-sol",
    responseId: "response-1",
    usage: {
      input: 40,
      output: 5,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 55,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return message;
}

async function fixtureRegistry(
  model: Model<Api>,
  apiKey: string | undefined,
  outcome: StreamOutcome,
  payloadInputs: string[],
): Promise<ModelRegistry> {
  const credentials = new InMemoryCredentialStore();
  if (apiKey !== undefined) {
    await credentials.modify(PROVIDER, () => Promise.resolve({ type: "api_key", key: apiKey }));
  }
  const runtime = await ModelRuntime.create({
    credentials,
    refreshOnCreate: false,
    modelsPath: null,
  });
  runtime.registerProvider(PROVIDER, {
    api: "openai-responses",
    models: [model],
    streamSimple: (streamModel, context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const onPayload = options && "onPayload" in options ? options.onPayload : undefined;
        if (!(onPayload instanceof Function)) {
          stream.end();
          return;
        }
        const payload: unknown = await onPayload(buildRequestBody(model, context), streamModel);
        assert.ok(isRequestBody(payload));
        payloadInputs.push(JSON.stringify(payload.input));
        await emitOutcome(stream, outcome, model, options);
      })();
      return stream;
    },
  });
  return new ModelRegistry(runtime);
}

async function emitOutcome(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  outcome: StreamOutcome,
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): Promise<void> {
  if (outcome.kind === "abort") {
    outcome.controller.abort();
    stream.push({ type: "error", reason: "aborted", error: assistantMessage("error", "aborted") });
    stream.end();
    return;
  }
  if (outcome.kind === "reject") {
    await options?.onResponse?.({ status: outcome.status, headers: {} }, model);
    stream.push({
      type: "error",
      reason: "error",
      error: assistantMessage("error", outcome.message),
    });
    stream.end();
    return;
  }
  const onOutputItemDone =
    options && "onOutputItemDone" in options ? options.onOutputItemDone : undefined;
  if (isOutputItemCallback(onOutputItemDone)) {
    onOutputItemDone({ type: "compaction", id: "cmp-1", encrypted_content: "sealed" });
  }
  stream.push({ type: "done", reason: "stop", message: assistantMessage("stop") });
}

function sessionWith(messages: readonly string[], checkpointBaseUrl?: string): SessionManager {
  const manager = SessionManager.inMemory("/project");
  messages.forEach((text, index) => {
    if (index % 2 === 0) {
      manager.appendMessage({ role: "user", content: text, timestamp: index });
      return;
    }
    manager.appendMessage({
      ...assistantMessage("stop"),
      content: [{ type: "text", text }],
      timestamp: index,
    });
  });
  if (checkpointBaseUrl !== undefined) appendCheckpoint(manager, checkpointBaseUrl);
  return manager;
}

function appendCheckpoint(manager: SessionManager, baseUrl: string): void {
  const firstKeptEntryId = manager.getLeafId() ?? "leaf";
  const details = createNativeCompactionDetails({
    provider: PROVIDER,
    api: "openai-responses",
    model: "gpt-5.6-checkpoint",
    baseUrl,
    compactedWindow: [{ type: "compaction", id: "cmp-0", encrypted_content: "earlier" }],
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  manager.appendCompaction(NATIVE_COMPACTION_SHIM_SUMMARY, firstKeptEntryId, 90_000, details);
  manager.appendMessage({ role: "user", content: "After the checkpoint.", timestamp: 9 });
}

function compactEvent(
  manager: SessionManager,
  signal: AbortSignal,
  customInstructions: string | undefined,
): SessionBeforeCompactEvent {
  const event: SessionBeforeCompactEvent = {
    type: "session_before_compact",
    reason: "manual",
    willRetry: false,
    signal,
    branchEntries: manager.getBranch(),
    preparation: {
      tokensBefore: 120_000,
      firstKeptEntryId: manager.getLeafId() ?? "leaf",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    },
  };
  if (customInstructions !== undefined) event.customInstructions = customInstructions;
  return event;
}

function outcomeView(outcome: CompactOutcome): string {
  if (outcome === undefined || "cancel" in outcome) return JSON.stringify(outcome ?? null);
  const { compaction } = outcome;
  return JSON.stringify({
    compaction: {
      ...compaction,
      firstKeptEntryId: "<entry>",
      details: { ...compaction.details, createdAt: "<time>" },
    },
  });
}

function journalView(serialized: string): string {
  return serialized
    .replace(/"at":\d+/, '"at":"<time>"')
    .replace(/"sessionId":"[^"]*"/, '"sessionId":"<session>"');
}

async function runForeground(options: HarnessOptions = {}): Promise<ForegroundRun> {
  const model = fixtureModel(options.api ?? "openai-responses");
  const payloadInputs: string[] = [];
  const controller =
    options.outcome?.kind === "abort" ? options.outcome.controller : new AbortController();
  if (options.aborted) controller.abort();
  const registry = await fixtureRegistry(
    model,
    "apiKey" in options ? options.apiKey : "sk-fixture",
    options.outcome ?? { kind: "compaction" },
    payloadInputs,
  );
  const notices: string[] = [];
  const journal: string[] = [];
  const manager = sessionWith(
    options.messages ?? ["Plan the work.", "Planned.", "Ship it."],
    options.checkpointBaseUrl,
  );
  const ctx = makeExtensionContext({
    model,
    modelRegistry: registry,
    sessionManager: manager,
    getSystemPrompt: () => "System rules.",
    ui: makeExtensionUIContext({
      notify: (message, level) => {
        notices.push(`${level ?? "info"}: ${message}`);
      },
    }),
  });
  const pi = makeExtensionAPI({
    getThinkingLevel: () => "off",
    appendEntry: (customType, data) => {
      journal.push(`${customType} ${journalView(JSON.stringify(data))}`);
    },
  });
  const state = createCodexExtensionRuntime(pi).state;
  state.config = {
    ...state.config,
    voiceFeaturesOnly: false,
    scope: { ...state.config.scope, additionalProviders: [PROVIDER] },
    compaction: { ...state.config.compaction, responsesCompaction: true },
  };
  const event = compactEvent(manager, controller.signal, options.customInstructions);
  const result = await handleCodexSessionBeforeCompact(event, ctx, state, pi);
  return { result: outcomeView(result), notices, journal, payloadInputs };
}

const DEFAULT_TRANSCRIPT_INPUT = [
  userInput("Plan the work."),
  {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Planned.", annotations: [] }],
    status: "completed",
    id: "msg_pi_2",
  },
  userInput("Ship it."),
];

function userInput(text: string) {
  return { role: "user", content: [{ type: "input_text", text }] };
}

function windowMessage(text: string) {
  return { ...userInput(text), type: "message" };
}

interface LaneFields {
  noticeAttempted: boolean;
  to?: string;
}

function laneRecord(event: string, reason: string, fields: LaneFields): string {
  const data = {
    customType: "choco-compaction-lane",
    schemaVersion: 1,
    at: "<time>",
    sessionId: "<session>",
    provider: "codex",
    route: "manual",
    event,
    from: "codex-foreground",
    reason,
    ...fields,
  };
  return `choco-compaction-lane ${JSON.stringify(data)}`;
}

function cancelRecord(reason: string, noticeAttempted: boolean) {
  return laneRecord("cancel", reason, { noticeAttempted });
}

interface CheckpointReuse {
  checkpointReused: boolean;
  checkpointModel?: string;
}

function inputJson(items: readonly object[]): string {
  return JSON.stringify(items);
}

function checkpointResult(
  compactedWindow: readonly object[],
  compactedKeptWindow: boolean,
  checkpoint: CheckpointReuse,
): string {
  return JSON.stringify({
    compaction: {
      summary: "[OpenAI native compaction checkpoint]",
      firstKeptEntryId: "<entry>",
      tokensBefore: 120_000,
      details: {
        strategy: "openai-responses-compaction-v2",
        provider: PROVIDER,
        api: "openai-responses",
        model: "gpt-5.6-sol",
        baseUrl: "https://compact.invalid/v1",
        compactedWindow,
        compactResponseId: "response-1",
        createdAt: "<time>",
        requestMeta: { tokensBefore: 120_000, previousSummaryPresent: false, compactedKeptWindow },
        usage: {
          inputTokens: 50,
          cachedInputTokens: 10,
          cacheWriteInputTokens: 0,
          outputTokens: 5,
          diagnostic: {
            model: "gpt-5.6-sol",
            inputSource: "reconstructed",
            canonicalReplay: "not_applicable",
            ...checkpoint,
            transport: "sse",
            rewrittenToolOutputs: 0,
          },
        },
      },
    },
  });
}

const CANCELLED = JSON.stringify({ cancel: true });

const SEALED = { type: "compaction", id: "cmp-1", encrypted_content: "sealed" };

test("a successful remote compaction returns the native checkpoint for the transcript", async () => {
  const run = await runForeground();
  assert.equal(
    run.result,
    checkpointResult([windowMessage("Plan the work."), windowMessage("Ship it."), SEALED], true, {
      checkpointReused: false,
    }),
  );
  assert.deepEqual(run.notices, []);
  assert.deepEqual(run.journal, []);
  assert.deepEqual(run.payloadInputs, [
    inputJson([...DEFAULT_TRANSCRIPT_INPUT, { type: "compaction_trigger" }]),
  ]);
});

test("a compaction focus is forwarded before the trigger and journaled", async () => {
  const run = await runForeground({ customInstructions: "keep auth notes" });
  assert.equal(
    run.result,
    checkpointResult([windowMessage("Plan the work."), windowMessage("Ship it."), SEALED], true, {
      checkpointReused: false,
    }),
  );
  assert.deepEqual(run.journal, [
    laneRecord("yield", "instructions-forwarded", {
      noticeAttempted: false,
      to: "codex-foreground",
    }),
  ]);
  assert.deepEqual(run.payloadInputs, [
    inputJson([
      ...DEFAULT_TRANSCRIPT_INPUT,
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Compaction focus from the user: keep auth notes" }],
      },
      { type: "compaction_trigger" },
    ]),
  ]);
});

test("a reusable checkpoint replays its window and records the checkpoint model", async () => {
  const run = await runForeground({ checkpointBaseUrl: "https://compact.invalid/v1" });
  assert.equal(
    run.result,
    checkpointResult([windowMessage("After the checkpoint."), SEALED], false, {
      checkpointReused: true,
      checkpointModel: "gpt-5.6-checkpoint",
    }),
  );
  assert.deepEqual(run.notices, []);
  assert.deepEqual(run.payloadInputs, [
    inputJson([
      { type: "compaction", id: "cmp-0", encrypted_content: "earlier" },
      userInput("After the checkpoint."),
      { type: "compaction_trigger" },
    ]),
  ]);
});

test("a checkpoint from another endpoint cancels compaction to keep its history", async () => {
  const run = await runForeground({ checkpointBaseUrl: "https://other.invalid/v1" });
  assert.equal(run.result, CANCELLED);
  assert.deepEqual(run.notices, [
    "error: OpenAI native compaction cannot reuse the latest checkpoint with this provider or endpoint; compaction was cancelled to preserve its encrypted history.",
  ]);
  assert.deepEqual(run.journal, [cancelRecord("scope-mismatch", true)]);
  assert.deepEqual(run.payloadInputs, []);
});

test("a failed remote compaction falls back to Pi with one error notice", async () => {
  const failures = [
    { status: 500, message: "upstream broke", reason: "provider-error" },
    { status: 401, message: "denied", reason: "auth" },
  ];
  for (const failure of failures) {
    const run = await runForeground({
      outcome: { kind: "reject", status: failure.status, message: failure.message },
    });
    assert.equal(run.result, "null");
    assert.deepEqual(run.notices, [
      `error: Responses compaction v2 failed (stream-error): ${failure.message}; Pi compaction will run.`,
    ]);
    assert.deepEqual(run.journal, [
      laneRecord("fallback", failure.reason, { noticeAttempted: true, to: "local" }),
    ]);
    assert.equal(run.payloadInputs.length, 3);
  }
});

test("an abort before or during the request cancels without a notice", async () => {
  const before = await runForeground({ aborted: true });
  const during = await runForeground({
    outcome: { kind: "abort", controller: new AbortController() },
  });
  for (const run of [before, during]) {
    assert.equal(run.result, CANCELLED);
    assert.deepEqual(run.notices, []);
    assert.deepEqual(run.journal, [cancelRecord("canceled", false)]);
  }
  assert.deepEqual(before.payloadInputs, []);
  assert.equal(during.payloadInputs.length, 1);
});

test("missing credentials or an empty transcript cancel with an explanation", async () => {
  const noKey = await runForeground({ apiKey: undefined });
  assert.equal(noKey.result, CANCELLED);
  assert.deepEqual(noKey.notices, [
    "error: OpenAI native compaction is enabled but unavailable (missing-api-key); Pi compaction was not run.",
  ]);
  assert.deepEqual(noKey.journal, [cancelRecord("auth", true)]);

  const empty = await runForeground({ messages: [] });
  assert.equal(empty.result, CANCELLED);
  assert.deepEqual(empty.notices, [
    "error: OpenAI native compaction had no serializable conversation items; Pi compaction was not run.",
  ]);
  assert.deepEqual(empty.journal, [cancelRecord("nothing-to-summarize", true)]);
});

test("a model outside native compaction leaves compaction to Pi untouched", async () => {
  const run = await runForeground({ api: "openai-completions" });
  assert.deepEqual(run, { result: "null", notices: [], journal: [], payloadInputs: [] });
});
