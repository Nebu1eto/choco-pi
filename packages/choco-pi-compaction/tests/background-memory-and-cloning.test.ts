import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { type Api, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import {
  ModelRegistry,
  ModelRuntime,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

import type { ChildCoordinatorContext } from "../../choco-pi-subagents/src/child-compaction-bridge.ts";
import {
  type AppendRecord,
  type Backend,
  type CapabilityVerdict,
  DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
  type FrozenSnapshot,
  type LegalityVerdict,
  type ProviderScope,
  type TokenCounter,
} from "../src/background/contract.ts";
import { createCoordinator } from "../src/background/coordinator.ts";
import { ownedReasonOf } from "../src/background/lane-journal.ts";
import type { LaneRecordInput } from "../src/background/lane-journal.ts";
import { getRegistry, registerBackendFactory } from "../src/background/registry.ts";
import type { SchedulerClock } from "../src/background/scheduler.ts";
import { CODEX_BACKEND_SETTING_ID } from "../src/background/settings.ts";
import {
  fingerprintEntries,
  findPrefixInvalidation,
  freezeSnapshot,
  isSnapshotRefusal,
  type PrefixSnapshot,
} from "../src/background/snapshot.ts";
import { ownerTokenCounter } from "../src/background-host/backends.ts";
import { childOwnerSpec, type ChildSpecRuntime } from "../src/background-host/child-provider.ts";
import { createOwnerCore, type OwnerCore } from "../src/background-host/owner-core.ts";
import type { CompactionSessionState } from "../src/session-state.ts";
import { createXaiCapabilityGate } from "../src/xai/capability.ts";
import { hasProperty } from "../src/guards.ts";
import { buildCheckpoint, deferred, FakeBackend, seededToolPairs } from "./background-fakes.ts";

const originalFetch = globalThis.fetch;
globalThis.fetch = () => {
  throw new Error("NETWORK FORBIDDEN");
};
afterEach(() => {
  getRegistry().backendFactories.delete(CODEX_BACKEND_SETTING_ID);
});
test.after(() => {
  globalThis.fetch = originalFetch;
});

const CODEX: Model<Api> = {
  id: "gpt-6-sol",
  name: "gpt-6-sol",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};

const STATE: CompactionSessionState = {
  generation: 1,
  retryPolicy: { enabled: false, maxRetries: 0, baseDelayMs: 0, maxAgentDelayMs: 0 },
  codexCompaction: { responsesCompaction: true, additionalProviders: [] },
  compactionPolicy: () => ({ keepRecentTokens: 1, reserveTokens: 0 }),
};

const HIGH_USAGE = { tokens: 190_000, contextWindow: 200_000, percent: 95 };
const LOW_USAGE = { tokens: 1_000, contextWindow: 200_000, percent: 1 };

class RefusingLane implements Backend {
  readonly id = CODEX_BACKEND_SETTING_ID;
  capabilityCalls = 0;
  legalityCalls = 0;
  verdict: CapabilityVerdict = { supported: true };
  legality: LegalityVerdict = { legal: false, reason: "no-legal-cut", detail: "no_state" };
  preflightVerdict: LegalityVerdict | undefined;
  readonly seen: WeakRef<FrozenSnapshot>[] = [];
  readonly retained: FrozenSnapshot[] = [];
  retain = false;
  capability(): Promise<CapabilityVerdict> {
    this.capabilityCalls += 1;
    return Promise.resolve(this.verdict);
  }
  preflight(): LegalityVerdict | undefined {
    return this.preflightVerdict;
  }
  isLegalCut(snapshot: FrozenSnapshot): LegalityVerdict {
    this.legalityCalls += 1;
    this.seen.push(new WeakRef(snapshot));
    if (this.retain) this.retained.push(snapshot);
    return this.legality;
  }
  prepare(): ReturnType<Backend["prepare"]> {
    return Promise.resolve({ ok: false, reason: "unsupported", retryable: false });
  }
}

function manualClock(): SchedulerClock & { advance(ms: number): void } {
  let at = 1_000_000;
  return {
    now: () => at,
    setTimer: () => () => {},
    advance: (ms) => {
      at += ms;
    },
  };
}

function appendAssistant(session: SessionManager, text: string, timestamp: number): void {
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    api: CODEX.api,
    provider: CODEX.provider,
    model: CODEX.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  });
}

function appendHeavyTurn(session: SessionManager, label: string, timestamp: number): void {
  const callId = "call-" + label;
  session.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: label } }],
    api: CODEX.api,
    provider: CODEX.provider,
    model: CODEX.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp,
  });
  session.appendMessage({
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text: "ok " + label }],
    details: { traces: "t".repeat(1_000_000) },
    isError: false,
    timestamp,
  });
  session.appendCustomEntry("codemode-store", { blob: "s".repeat(2_000_000) });
  appendAssistant(session, label + "-REPLY", timestamp);
  session.appendMessage({ role: "user", content: label, timestamp: timestamp + 1 });
}

function childContext(session: SessionManager): ChildCoordinatorContext {
  const sessionId = session.getSessionId();
  return {
    ownerKey: "subagent-child:" + sessionId,
    ownerGeneration: 1,
    childSessionId: sessionId,
    parentSessionId: "parent-session",
    mainSessionFork: false,
    readOnly: false,
    isolated: false,
    sessionManager: session,
    model: CODEX,
    appendRecord: () => {},
    appendAnchor: () => "",
    signal: new AbortController().signal,
  };
}

interface Rig {
  readonly core: OwnerCore;
  readonly session: SessionManager;
  readonly records: LaneRecordInput[];
}

async function rig(lane: RefusingLane, cooldownMs: number, clock?: SchedulerClock): Promise<Rig> {
  registerBackendFactory(lane.id, () => lane);
  const session = SessionManager.inMemory();
  session.appendMessage({ role: "user", content: "START-A", timestamp: 1 });
  appendAssistant(session, "START-B", 2);
  session.appendMessage({ role: "user", content: "START-C", timestamp: 3 });
  const records: LaneRecordInput[] = [];
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    refreshOnCreate: false,
    modelsPath: null,
  });
  const rt: ChildSpecRuntime = {
    loaded: {
      settings: {
        ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
        enabled: true,
        text: true,
        codexNative: true,
        cooldownMs,
        countTokens: false,
      },
      source: undefined,
      diagnostic: undefined,
    },
    xaiMode: "server-side",
    xaiGate: createXaiCapabilityGate({ cooldownMs: 0 }),
    journal: (record) => {
      records.push(record);
    },
  };
  const scope: ProviderScope = {
    provider: CODEX.provider,
    model: CODEX.id,
    baseUrl: CODEX.baseUrl,
  };
  const core = await createOwnerCore(
    childOwnerSpec(rt, {
      host: { modelRegistry: new ModelRegistry(modelRuntime), state: STATE },
      child: childContext(session),
      model: CODEX,
      scope,
      report: (message) => assert.fail(message),
    }),
    {
      clock,
      createTextSummarizer: () => ({
        scope,
        summarize: () => Promise.reject(new Error("a Codex-owned model never uses the text lane")),
      }),
    },
  );
  assert.ok(core);
  assert.equal(core.backendId, lane.id);
  return { core, session, records };
}

async function threshold(core: OwnerCore): Promise<void> {
  core.observeUsage(HIGH_USAGE);
  await core.coordinator.waitForPreparation();
}

async function settleJobs(): Promise<void> {
  for (let turn = 0; turn < 3; turn++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function collectGarbage(): void {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc()");
}

async function countEntryClones(run: () => Promise<void>): Promise<number> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "structuredClone");
  assert.ok(descriptor);
  const original = globalThis.structuredClone;
  let count = 0;
  const spy = <T>(value: T, options?: StructuredSerializeOptions): T => {
    if (Array.isArray(value) || hasProperty(value, "entries")) count += 1;
    return original(value, options);
  };
  Object.defineProperty(globalThis, "structuredClone", { ...descriptor, value: spy });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "structuredClone", descriptor);
  }
  return count;
}

test("repeated no-legal-cut refusals on heavy sessions retain no frozen snapshot", async () => {
  const lane = new RefusingLane();
  const { core, session } = await rig(lane, 0);
  try {
    for (let heavy = 0; heavy < 5; heavy++)
      appendHeavyTurn(session, "HEAVY-" + heavy, 10 + heavy * 2);
    await settleJobs();
    collectGarbage();
    const baseline = process.memoryUsage().heapUsed;
    for (let cycle = 0; cycle < 25; cycle++) {
      appendAssistant(session, "TURN-" + cycle + "-REPLY", 100 + cycle * 2);
      session.appendMessage({ role: "user", content: "TURN-" + cycle, timestamp: 101 + cycle * 2 });
      await threshold(core);
      assert.equal(core.coordinator.status().state, "failed", "cycle " + cycle);
    }
    assert.equal(lane.legalityCalls, 25, "every cycle froze a new prefix");
    const cuts = new Set(
      lane.seen.map((ref) => ref.deref()?.cutEntryId).filter((id) => id !== undefined),
    );
    assert.ok(cuts.size > 1, "the cut advanced across cycles");
    await settleJobs();
    collectGarbage();
    await settleJobs();
    collectGarbage();
    const retained = lane.seen.filter((ref) => ref.deref() !== undefined).length;
    assert.equal(retained, 0, "retained " + retained + " of 25 frozen snapshots");
    const growth = process.memoryUsage().heapUsed - baseline;
    assert.ok(growth < 40_000_000, "heap grew " + growth + " bytes over 25 refused cuts");
  } finally {
    core.dispose();
  }
});

test("a refused cut costs at most one prefix clone; capability and preflight refusals cost none", async () => {
  const refused = new RefusingLane();
  refused.retain = true;
  const legal = await rig(refused, 0);
  try {
    appendHeavyTurn(legal.session, "CLONE", 10);
    const clones = await countEntryClones(() => threshold(legal.core));
    assert.equal(refused.legalityCalls, 1);
    assert.equal(clones, 1, "one prefix clone for the refused cut");
    const snapshot = refused.retained[0];
    assert.ok(snapshot);
    assert.ok(
      snapshot.entries.every((entry) => entry.type !== "custom" || !("data" in entry)),
      "custom payloads are not cloned into the snapshot",
    );
  } finally {
    legal.core.dispose();
  }
  getRegistry().backendFactories.delete(CODEX_BACKEND_SETTING_ID);

  const unsupported = new RefusingLane();
  unsupported.verdict = { supported: false, reason: "unsupported" };
  const blocked = await rig(unsupported, 0);
  try {
    const clones = await countEntryClones(() => threshold(blocked.core));
    assert.equal(unsupported.capabilityCalls, 1);
    assert.equal(blocked.core.coordinator.status().reason, "unsupported");
    assert.equal(clones, 0);
    assert.equal(unsupported.legalityCalls, 0);
  } finally {
    blocked.core.dispose();
  }
  getRegistry().backendFactories.delete(CODEX_BACKEND_SETTING_ID);

  const preflighted = new RefusingLane();
  preflighted.preflightVerdict = { legal: false, reason: "no-legal-cut", detail: "no_state" };
  const early = await rig(preflighted, 0);
  try {
    const clones = await countEntryClones(() => threshold(early.core));
    const status = early.core.coordinator.status();
    assert.deepEqual(
      [status.state, status.reason, status.detail],
      ["failed", "no-legal-cut", "no_state"],
    );
    assert.equal(clones, 0);
    assert.equal(preflighted.legalityCalls, 0, "a preflight refusal never freezes a snapshot");
    assert.equal(early.records.at(-1)?.detail, "no-state");
  } finally {
    early.core.dispose();
  }
});

function prefixCoordinator(
  backend: Backend,
  entries: SessionEntry[],
  options?: {
    afterFreeze?: () => void;
    refuseCut?: () => void;
    counter?: TokenCounter;
    appendRecord?: AppendRecord;
  },
) {
  return createCoordinator({
    ownerKey: "clone-owner",
    ownerGeneration: 1,
    isOwnerCurrent: () => true,
    isBackendEnabled: () => true,
    port: {
      getBranch: () => entries,
      getBranchKey: () => "branch",
      getProviderScope: () => ({ provider: "fixture", model: "fixture" }),
      getLatestCompactionEntry: () => null,
      appendAnchor: () => "anchor",
      proposeDraft: () => {},
      findCommittedCandidate: () => undefined,
    },
    backends: new Map([[backend.id, backend]]),
    appendRecord: options?.appendRecord ?? (() => {}),
    settings: {
      ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
      countTokens: options?.counter !== undefined,
    },
    tokenCounter: options?.counter && { model: CODEX, counter: options.counter },
    createCandidateId: () => "candidate-1",
    freezeSnapshot: (context) => {
      if (options?.refuseCut) {
        options.refuseCut();
        return { refused: true, detail: "no-legal-cut" };
      }
      const selected = freezeSnapshot(context.entries, {
        ownerKey: context.ownerKey,
        ownerGeneration: context.ownerGeneration,
        providerScope: context.providerScope,
        capturedAt: context.capturedAt,
        keepRecentTokens: 0,
      });
      if (isSnapshotRefusal(selected)) return { refused: true, detail: selected.detail };
      if (options?.afterFreeze) queueMicrotask(options.afterFreeze);
      return selected;
    },
  });
}

for (const phase of ["preflight", "freeze"]) {
  test(`cancel during ${phase} leaves the unchanged branch eligible for retry`, async () => {
    let freezes = 0;
    class CancelingBackend extends FakeBackend {
      preflight(): LegalityVerdict {
        if (phase === "preflight") {
          queueMicrotask(() => {
            coordinator.cancel();
          });
        }
        return { legal: true };
      }
    }
    const coordinator = prefixCoordinator(new CancelingBackend(), seededToolPairs(1, 1), {
      refuseCut: () => {
        freezes++;
        if (phase === "freeze") coordinator.cancel();
      },
    });
    try {
      const request = { trigger: "threshold" } as const;
      assert.equal((await coordinator.requestPreparation(request)).accepted, true);
      await coordinator.waitForPreparation();
      await settleJobs();
      assert.equal(coordinator.status().state, "canceled");
      assert.equal(freezes, phase === "preflight" ? 0 : 1);
      assert.equal(coordinator.status().recentFailures?.length ?? 0, 0);
      assert.equal((await coordinator.requestPreparation(request)).accepted, true);
    } finally {
      coordinator.dispose();
    }
  });
}

test("Codex skips prompt counting unless the owner injects a counter", async (t) => {
  const spec = {
    model: CODEX,
    modelRegistry: {
      getApiKeyAndHeaders: () => {
        throw new Error("unexpected auth lookup");
      },
    },
    settings: { ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS, countTokens: true },
  };
  for (const injected of [false, true]) {
    const hook = ownerTokenCounter(
      spec,
      injected ? { tokenCounter: { countTokens: () => Promise.resolve(42) } } : {},
    );
    assert.ok(hook);
    const count = t.mock.method(hook.counter, "countTokens");
    const backend = new FakeBackend({ id: CODEX_BACKEND_SETTING_ID });
    const sources: string[] = [];
    const coordinator = prefixCoordinator(backend, seededToolPairs(1, 1), {
      counter: hook.counter,
      appendRecord: (record) => {
        if (record.admission) sources.push(record.admission.source);
      },
    });
    try {
      await coordinator.requestPreparation();
      await coordinator.waitForPreparation();
      assert.equal(coordinator.status().state, "ready");
      assert.equal(count.mock.callCount(), injected ? 1 : 0);
      assert.deepEqual(sources, [injected ? "counted" : "chars"]);
    } finally {
      coordinator.dispose();
    }
  }
});

test("immediate dispatch rejects a mutated prefix before counting tokens", async () => {
  const entries = seededToolPairs(1, 1);
  const first = entries[0];
  assert.ok(first?.type === "message" && first.message.role === "user");
  const user = first.message;
  let calls = 0;
  const coordinator = prefixCoordinator(new FakeBackend(), entries, {
    afterFreeze: () => {
      user.content = "changed after snapshot";
    },
    counter: {
      countTokens: () => {
        calls += 1;
        return Promise.resolve(1);
      },
    },
  });
  try {
    await coordinator.requestPreparation();
    await coordinator.waitForPreparation();
    const status = coordinator.status();
    assert.deepEqual([status.state, status.reason], ["discarded-stale", "stale-prefix"]);
    assert.equal(calls, 0);
  } finally {
    coordinator.dispose();
  }
});

test("revalidation after a preparation await clones no branch", async () => {
  const backend = new FakeBackend({ controlled: true });
  const coordinator = prefixCoordinator(backend, seededToolPairs(1, 1));
  try {
    const started = deferred<void>();
    const capability = backend.capability.bind(backend);
    backend.capability = (scope) => {
      started.resolve();
      return capability(scope);
    };
    await coordinator.requestPreparation();
    await started.promise;
    for (let turn = 0; turn < 30; turn++) await Promise.resolve();
    assert.equal(backend.pending.length, 1);
    const clones = await countEntryClones(async () => {
      backend.pending[0]?.resolve(buildCheckpoint("candidate-1"));
      await coordinator.waitForPreparation();
    });
    assert.equal(coordinator.status().state, "ready");
    assert.equal(clones, 0, "validate reads the live branch without cloning it");
  } finally {
    coordinator.dispose();
  }
});

const AT = "2026-01-01T00:00:00.000Z";

const ASSISTANT = {
  api: CODEX.api,
  provider: CODEX.provider,
  model: CODEX.id,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  timestamp: 0,
};

function toolResultEntry(
  details: Record<string, string | { encrypted_output: string }>,
): SessionEntry {
  return {
    type: "message",
    id: "t3",
    parentId: "a2",
    timestamp: AT,
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
      details,
      nestedCalls: {
        calls: [{ id: "nested-1", name: "edit", arguments: { path: "b.ts" }, status: "ok" }],
        complete: true,
      },
      isError: false,
      timestamp: 0,
    },
  };
}

function projectionTail(): SessionEntry[] {
  return [
    {
      type: "custom",
      id: "x4",
      parentId: "t3",
      timestamp: AT,
      customType: "codemode-store",
      data: { blob: "s".repeat(10_000) },
    },
    {
      type: "message",
      id: "a5",
      parentId: "x4",
      timestamp: AT,
      message: {
        ...ASSISTANT,
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
      },
    },
    {
      type: "message",
      id: "u6",
      parentId: "a5",
      timestamp: AT,
      message: { role: "user", content: "next request", timestamp: 0 },
    },
    {
      type: "message",
      id: "a7",
      parentId: "u6",
      timestamp: AT,
      message: {
        ...ASSISTANT,
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
      },
    },
  ];
}

function projectionBranch(): SessionEntry[] {
  const at = AT;
  const assistant = ASSISTANT;
  return [
    {
      type: "compaction",
      id: "c0",
      parentId: null,
      timestamp: at,
      summary: "earlier work",
      firstKeptEntryId: "u1",
      tokensBefore: 100,
      details: { carried: "compaction-details" },
    },
    {
      type: "message",
      id: "u1",
      parentId: "c0",
      timestamp: at,
      message: { role: "user", content: "please read the file", timestamp: 0 },
    },
    {
      type: "message",
      id: "a2",
      parentId: "u1",
      timestamp: at,
      message: {
        ...assistant,
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
        stopReason: "toolUse",
      },
    },
    toolResultEntry({ traces: "t".repeat(10_000) }),
    ...projectionTail(),
  ];
}

function freezeBranch(branch: readonly SessionEntry[]): PrefixSnapshot {
  const snapshot = freezeSnapshot(branch, {
    ownerKey: "owner",
    ownerGeneration: 1,
    providerScope: { provider: "fixture", model: "fixture" },
    capturedAt: 0,
    keepRecentTokens: 1,
  });
  assert.ok(!isSnapshotRefusal(snapshot), "the projection branch has a legal cut");
  return snapshot;
}

test("canonical snapshots prevent replacement of file operation sets", () => {
  const snapshot = freezeBranch(projectionBranch());
  assert.throws(() => {
    snapshot.fileOps.read = new Set(["unexpected.ts"]);
  }, TypeError);
  assert.equal(Object.isFrozen(snapshot.fileOps), true);
});

test("mixed web results retain only webRun in the snapshot and fingerprint", () => {
  const branch = projectionBranch();
  const details = { webRun: { encrypted_output: "sealed" }, traces: "t".repeat(10_000) };
  branch[3] = toolResultEntry(details);
  const snapshot = freezeBranch(branch);
  const result = snapshot.entries.find((entry) => entry.id === "t3");
  assert.ok(result?.type === "message" && result.message.role === "toolResult");
  assert.deepEqual(result.message.details, { webRun: details.webRun });
  details.traces = "different";
  assert.equal(freezeBranch(branch).prefixFingerprint, snapshot.prefixFingerprint);
  details.webRun.encrypted_output = "changed";
  assert.notEqual(freezeBranch(branch).prefixFingerprint, snapshot.prefixFingerprint);
});

test("snapshots strip non-context payloads but keep compaction details, nested calls and fingerprints", () => {
  const branch = projectionBranch();
  const snapshot = freezeBranch(branch);
  const cut = branch.findIndex((entry) => entry.id === snapshot.cutEntryId);
  assert.ok(cut >= 4, "the cut covers the payload entries");
  assert.equal(snapshot.entries.length, cut + 1);
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.id),
    branch.slice(0, cut + 1).map((entry) => entry.id),
  );
  const custom = snapshot.entries.find((entry) => entry.id === "x4");
  assert.deepEqual(custom, {
    type: "custom",
    id: "x4",
    parentId: "t3",
    timestamp: "2026-01-01T00:00:00.000Z",
    customType: "codemode-store",
  });
  const result = snapshot.entries.find((entry) => entry.id === "t3");
  assert.ok(result?.type === "message" && result.message.role === "toolResult");
  assert.equal("details" in result.message, false, "tool-result UI details are stripped");
  assert.deepEqual(result.message.nestedCalls, {
    calls: [{ id: "nested-1", name: "edit", arguments: { path: "b.ts" }, status: "ok" }],
    complete: true,
  });
  assert.ok(snapshot.fileOps.edited.has("b.ts"), "nested calls still feed file operations");
  const compaction = snapshot.entries[0];
  assert.ok(compaction?.type === "compaction");
  assert.deepEqual(compaction.details, { carried: "compaction-details" });
  assert.equal(snapshot.prefixFingerprint, fingerprintEntries(snapshot.entries));
  assert.equal(snapshot.prefixFingerprint, fingerprintEntries(branch.slice(0, cut + 1)));
  assert.equal(findPrefixInvalidation(snapshot, branch), null);

  const rewrittenPayload = structuredClone(branch);
  const store = rewrittenPayload[4];
  assert.ok(store?.type === "custom");
  store.data = { blob: "different" };
  assert.equal(findPrefixInvalidation(snapshot, rewrittenPayload), null);

  const edited = branch[1];
  assert.ok(edited?.type === "message" && edited.message.role === "user");
  edited.message.content = "edited in place";
  assert.equal(findPrefixInvalidation(snapshot, branch), "stale-prefix");
});

const CODEX_REFUSALS: readonly (readonly [string, string])[] = [
  ["no_state", "no-state"],
  ["empty_cut", "empty-cut"],
  ["model_mismatch", "model-mismatch"],
  ["identity_mismatch", "identity-mismatch"],
  ["input_shorter_than_baseline", "input-shorter-than-baseline"],
  ["request_prefix_mismatch", "request-prefix-mismatch"],
  ["response_prefix_mismatch", "response-prefix-mismatch"],
  ["not_applicable", "not-applicable"],
  ["no-base-url", "no-base-url"],
  ["unsupported-scope", "unsupported-scope"],
  ["account-scope-mismatch", "account-scope-mismatch"],
  ["no-canonical-body", "no-canonical-body"],
  ["capture-shape", "capture-shape"],
  ["illegal-input-item", "illegal-input-item"],
];

test("every Codex capture refusal journals as its own reason; unknown codes stay provider-error", () => {
  for (const [code, owned] of CODEX_REFUSALS) {
    assert.equal(ownedReasonOf(code), owned, code);
    assert.equal(ownedReasonOf(owned), owned, owned);
  }
  assert.equal(ownedReasonOf("unknown-vendor-code"), "provider-error");
  assert.equal(ownedReasonOf("unknown_vendor_code"), "provider-error");
});

async function backoffRig() {
  const clock = manualClock();
  const cooldownMs = 60_000;
  const lane = new RefusingLane();
  const { core, session } = await rig(lane, cooldownMs, clock);
  let turn = 0;
  const nextPosition = (): void => {
    turn += 1;
    appendAssistant(session, "BACKOFF-" + turn + "-REPLY", 100 + turn * 2);
    session.appendMessage({ role: "user", content: "BACKOFF-" + turn, timestamp: 101 + turn * 2 });
  };
  const expectWait = async (delayMs: number, label: string): Promise<void> => {
    const before = lane.capabilityCalls;
    clock.advance(delayMs - 1);
    nextPosition();
    await threshold(core);
    assert.equal(lane.capabilityCalls, before, label + ": still backing off 1ms early");
    clock.advance(1);
    await threshold(core);
    assert.equal(
      lane.capabilityCalls,
      before + 1,
      label + ": one candidate after " + delayMs + "ms",
    );
    core.observeUsage(HIGH_USAGE);
  };
  return { core, lane, cooldownMs, expectWait };
}

test("a timeout breaks a cut-refusal streak on the same lane", async () => {
  const { core, lane, cooldownMs, expectWait } = await backoffRig();
  try {
    await threshold(core);
    assert.equal(core.coordinator.status().reason, "no-legal-cut");
    core.observeUsage(HIGH_USAGE);
    const refusal = lane.legality;
    lane.legality = { legal: true };
    lane.prepare = () => Promise.resolve({ ok: false, reason: "timeout", retryable: false });
    await expectWait(cooldownMs, "first refusal");
    assert.equal(core.coordinator.status().reason, "timeout");
    lane.legality = refusal;
    await expectWait(cooldownMs, "timeout");
    assert.equal(core.coordinator.status().reason, "no-legal-cut");
    await expectWait(cooldownMs, "first refusal after timeout");
  } finally {
    core.dispose();
  }
});

test("consecutive cut refusals back off exponentially and reset once usage recovers", async () => {
  const { core, lane, cooldownMs, expectWait } = await backoffRig();
  try {
    await threshold(core);
    assert.equal(lane.capabilityCalls, 1);
    core.observeUsage(HIGH_USAGE);
    await expectWait(cooldownMs, "first refusal");
    await expectWait(cooldownMs * 2, "second refusal");
    await expectWait(cooldownMs * 4, "third refusal");
    core.observeUsage(LOW_USAGE);
    await expectWait(cooldownMs * 8, "fourth refusal keeps its scheduled delay");
    core.observeUsage(LOW_USAGE);
    await expectWait(cooldownMs, "the count restarts after usage recovered");
  } finally {
    core.dispose();
  }
});
