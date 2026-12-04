import assert from "node:assert/strict";
import test from "node:test";

import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import { resetProviderHealth } from "../src/provider-health.ts";
import type { UsageLimitPolicy } from "../src/usage-limit-seam.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { createModellessSdk, createSdkFixture, makeExtensionContext } from "./sdk-fixture.ts";
import { testModel } from "../../../tests/helpers/host-fixtures.ts";

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve(value: Value): void;
}

function deferred<Value>(): Deferred<Value> {
  let resolvePromise: (value: Value) => void = () => undefined;
  const promise = new Promise<Value>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

type RunResult = {
  responseText: string;
  session: AgentSession;
  aborted: boolean;
  steered: boolean;
  failure?: string;
};
type ResumeResult = { text: string; failure?: string };
type ModellessSdk = Awaited<ReturnType<typeof createModellessSdk>>;

const BACKGROUND = { description: "generation race", isBackground: true, isolated: true };

interface GenerationRace {
  sdk: ModellessSdk;
  manager: AgentManager;
  runs: Map<string, Deferred<RunResult>>;
  resumed: Deferred<ResumeResult>;
  starts: string[];
  completions: string[];
}

function generationRace(sdk: ModellessSdk): GenerationRace {
  const runs = new Map(
    ["initial", "nested", "queued", "later-one", "later-two"].map((prompt) => [
      prompt,
      deferred<RunResult>(),
    ]),
  );
  const resumed = deferred<ResumeResult>();
  const starts: string[] = [];
  const completions: string[] = [];
  const runner: AgentManagerRunner = {
    runAgent(_ctx, _type, prompt, options) {
      const run = runs.get(prompt);
      assert.ok(run, `unexpected prompt: ${prompt}`);
      starts.push(prompt);
      options.onSessionCreated?.(sdk.session);
      return run.promise;
    },
    resumeAgent(_session, prompt) {
      assert.equal(prompt, "resumed");
      starts.push(`resume:${prompt}`);
      return resumed.promise;
    },
  };
  const manager = new AgentManager(
    (record) => completions.push(`${record.id}:${record.resultGeneration}`),
    1,
    undefined,
    undefined,
    runner,
  );
  return { sdk, manager, runs, resumed, starts, completions };
}

function runOf(race: GenerationRace, prompt: string): Deferred<RunResult> {
  const run = race.runs.get(prompt);
  assert.ok(run, prompt);
  return run;
}

async function stopWithPendingSettlement(race: GenerationRace) {
  const { manager, sdk } = race;
  const agentId = manager.spawn(sdk.pi, sdk.ctx, "implementer", "initial", BACKGROUND);
  const stalePromise = manager.getRecord(agentId)?.promise;
  assert.ok(stalePromise);
  const childId = manager.spawn(sdk.pi, sdk.ctx, "implementer", "nested", {
    ...BACKGROUND,
    parentAgentId: agentId,
    depth: 2,
  });

  const stoppedRecord = manager.getRecord(agentId);
  assert.ok(stoppedRecord);
  stoppedRecord.resultConsumed = true;
  assert.equal(manager.abort(agentId), true, "stop_subagent reaches this manager abort boundary");
  const prematureResume = await manager.resume(agentId, "resumed", undefined, {
    isBackground: true,
    name: "must-not-mutate",
  });
  assert.equal(prematureResume, undefined);
  assert.equal(manager.hasRunning(), true, "pending cancellation remains active until settlement");
  assert.equal(manager.getActiveCount(), 2, "the stopped parent and live child still own runs");
  assert.equal(stoppedRecord.resultGeneration, 1);
  assert.notEqual(stoppedRecord.alias, "must-not-mutate");
  return { agentId, childId, stalePromise, stoppedRecord };
}

async function settleStoppedRun(
  race: GenerationRace,
  stopped: Awaited<ReturnType<typeof stopWithPendingSettlement>>,
): Promise<string> {
  const { manager, sdk, starts } = race;
  const queuedId = manager.spawn(sdk.pi, sdk.ctx, "implementer", "queued", BACKGROUND);
  assert.equal(manager.getRecord(queuedId)?.status, "queued");
  assert.doesNotMatch(starts.join(","), /queued/);

  runOf(race, "initial").resolve({
    responseText: "stale result",
    session: sdk.session,
    aborted: true,
    steered: false,
  });
  await stopped.stalePromise;

  const { stoppedRecord, agentId, childId } = stopped;
  assert.equal(stoppedRecord.terminalResultGeneration, 1);
  assert.equal(stoppedRecord.result, "stale result");
  assert.equal(stoppedRecord.cancellation?.cause, "user_stop");
  assert.deepEqual(race.completions, [`${agentId}:1`]);
  assert.equal(manager.getRecord(childId)?.status, "stopped");
  assert.equal(manager.getRecord(childId)?.abortController?.signal.aborted, true);
  assert.equal(manager.getRecord(queuedId)?.status, "running");
  assert.match(starts.join(","), /queued/);
  return queuedId;
}

async function runLaterPair(race: GenerationRace): Promise<void> {
  const { manager, sdk } = race;
  manager.setMaxConcurrent(2);
  const laterOneId = manager.spawn(sdk.pi, sdk.ctx, "implementer", "later-one", BACKGROUND);
  const laterTwoId = manager.spawn(sdk.pi, sdk.ctx, "implementer", "later-two", BACKGROUND);
  assert.equal(manager.getRecord(laterOneId)?.status, "running");
  assert.equal(manager.getRecord(laterTwoId)?.status, "running");

  const session = sdk.session;
  runOf(race, "later-one").resolve({
    responseText: "one",
    session,
    aborted: false,
    steered: false,
  });
  runOf(race, "later-two").resolve({
    responseText: "two",
    session,
    aborted: false,
    steered: false,
  });
  await Promise.all([
    manager.getRecord(laterOneId)?.promise,
    manager.getRecord(laterTwoId)?.promise,
  ]);
}

test("a stopped run rejects resume until settlement, then starts a fresh generation", async (t) => {
  const sdk = await createModellessSdk();
  t.after(() => {
    sdk.session.dispose();
  });
  const race = generationRace(sdk);
  const { manager } = race;
  const session = sdk.session;

  try {
    const stopped = await stopWithPendingSettlement(race);
    const queuedId = await settleStoppedRun(race, stopped);
    const agentId = stopped.agentId;

    const resumedRecord = await manager.resume(agentId, "resumed", undefined, {
      isBackground: true,
    });
    assert.equal(resumedRecord?.resultGeneration, 2);
    assert.equal(resumedRecord?.cancellation, undefined);

    race.resumed.resolve({ text: "current result" });
    runOf(race, "queued").resolve({
      responseText: "queued result",
      session,
      aborted: false,
      steered: false,
    });
    runOf(race, "nested").resolve({
      responseText: "partial child",
      session,
      aborted: true,
      steered: false,
    });
    await Promise.all([
      manager.getRecord(agentId)?.promise,
      manager.getRecord(queuedId)?.promise,
      manager.getRecord(stopped.childId)?.promise,
    ]);

    await runLaterPair(race);
  } finally {
    manager.dispose();
  }
});

const PARKED_PROVIDER = "anthropic-generation-usage-limit";
const PARKING_SLOT = Symbol.for("choco-pi.usage-limit-policy");

interface PolicySlot {
  [PARKING_SLOT]?: Map<string, UsageLimitPolicy>;
}

function installParkingPolicy(owner: string): Map<string, UsageLimitPolicy> {
  // SAFETY: The test owns this process-global slot for its duration.
  const slots = globalThis as typeof globalThis & PolicySlot;
  const policies = slots[PARKING_SLOT] ?? new Map<string, UsageLimitPolicy>();
  slots[PARKING_SLOT] = policies;
  policies.set(owner, {
    owner,
    generation: 1,
    preference: () => promiseFrom(() => "auto-resume"),
    classify: () => ({
      kind: "quota",
      provider: PARKED_PROVIDER,
      modelId: "m",
      resetAt: Date.now() + 3_600_000,
      confidence: "structured",
    }),
    corroborate: (classification) => promiseFrom(() => ({ ready: false, classification })),
    pickFallback: () => undefined,
    closeProvider: () => undefined,
    isClosed: () => false,
  });
  return policies;
}

test("a usage-limit-parked record refuses resume until stopped, then resumes as a fresh generation", async (t) => {
  const parkedModel = testModel(PARKED_PROVIDER, "m");
  const host = await createSdkFixture(parkedModel, [], [], undefined);
  const { session } = host;
  t.after(() => {
    session.dispose();
  });
  const initial = deferred<RunResult>();
  const runner: AgentManagerRunner = {
    runAgent: () => initial.promise,
    resumeAgent: () => promiseFrom(() => ({ text: "resumed" })),
  };
  const owner = "generation-usage-limit-owner";
  const policies = installParkingPolicy(owner);
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const ownerSessions = SessionManager.inMemory(process.cwd());
  ownerSessions.getSessionId = () => owner;
  const ctx = makeExtensionContext(host.ctx, {
    cwd: process.cwd(),
    model: parkedModel,
    sessionManager: ownerSessions,
  });
  try {
    const id = manager.spawn(host.pi, ctx, "implementer", "task", {
      description: "parked generation",
      isBackground: true,
      isolated: true,
    });
    const promise = manager.getRecord(id)?.promise;
    initial.resolve({
      responseText: "",
      session,
      aborted: false,
      steered: false,
      failure: "limit",
    });
    await promise;
    const record = manager.getRecord(id);
    assert.equal(record?.status, "waiting_for_reset");
    assert.equal(record?.resultGeneration, 1);
    assert.equal(await manager.resume(id, "again", undefined, { isBackground: true }), undefined);
    assert.equal(record?.resultGeneration, 1, "refused resume does not advance the generation");

    assert.equal(manager.abort(id), true);
    assert.equal(record?.terminalResultGeneration, 1);
    await assert.rejects(
      manager.resume(id, "again", undefined, { isBackground: true }),
      /Provider anthropic-generation-usage-limit unavailable/,
    );
    assert.equal(record?.resultGeneration, 1, "a refused resume changes nothing");
    resetProviderHealth("anthropic-generation-usage-limit");
    const resumed = await manager.resume(id, "again", undefined, { isBackground: true });
    assert.equal(resumed?.resultGeneration, 2);
    assert.equal(resumed?.usageLimit, undefined, "a caller resume starts a new outcome");
    await resumed?.promise;
    assert.equal(record?.status, "completed");
  } finally {
    manager.dispose();
    policies.delete(owner);
    resetProviderHealth("anthropic-generation-usage-limit");
  }
});
