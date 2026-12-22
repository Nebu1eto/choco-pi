import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { AgentSession } from "@earendil-works/pi-coding-agent";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import type { QueuedInputDisposition } from "../src/agent-message.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { modellessHost } from "./sdk-fixture.ts";

test("pre-aborted foreground resume records cancellation instead of false completion", async (t) => {
  const { session, pi, ctx } = await modellessHost(t);
  session.dispose = () => undefined;
  const runner: AgentManagerRunner = {
    runAgent() {
      return promiseFrom(() => {
        return { responseText: "ready", session, aborted: false, steered: false };
      });
    },
    resumeAgent(_session, _prompt, options) {
      return promiseFrom(() => {
        assert.ok(options);
        assert.equal(options.signal?.aborted, true);
        return { text: "" };
      });
    },
  };
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const id = manager.spawn(pi, ctx, "implementer", "initial", {
    description: "pre-aborted resume",
    isBackground: false,
  });
  await manager.getRecord(id)?.promise;
  const signal = new AbortController();
  signal.abort(new Error("parent gone"));

  const resumed = await manager.resume(id, "resume", signal.signal);
  assert.equal(resumed?.status, "stopped");
  assert.equal(resumed?.cancellation?.cause, "parent_signal");
  assert.equal(resumed?.error, resumed?.cancellation?.reason);
  assert.equal(resumed?.terminalResultGeneration, resumed?.resultGeneration);
  manager.dispose();
});

test("foreground resume owns the current promise until cancelled runner settlement", async (t) => {
  let resolveResume: ((value: { text: string }) => void) | undefined;
  const { session, pi, ctx } = await modellessHost(t);
  session.dispose = () => undefined;
  const runner: AgentManagerRunner = {
    runAgent() {
      return promiseFrom(() => {
        return { responseText: "ready", session, aborted: false, steered: false };
      });
    },
    resumeAgent() {
      return new Promise((resolve) => {
        resolveResume = resolve;
      });
    },
  };
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const id = manager.spawn(pi, ctx, "implementer", "initial", {
    description: "foreground ownership",
    isBackground: false,
  });
  const record = manager.getRecord(id);
  assert.ok(record?.promise);
  await record.promise;
  const previousPromise = record.promise;
  const resumeResult = manager.resume(id, "delayed");
  assert.notEqual(
    record.promise,
    previousPromise,
    "new generation replaces the settled owner promise",
  );
  assert.equal(manager.abort(id), true);

  let waitSettled = false;
  const waiting = manager.waitForAll().then(() => {
    waitSettled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    waitSettled,
    false,
    "waitForAll remains pending while the cancelled runner owns cleanup",
  );

  resolveResume?.({ text: "partial resume" });
  await resumeResult;
  await waiting;
  assert.equal(waitSettled, true);
  assert.equal(record.status, "stopped");
  assert.equal(record.result, "partial resume");
  assert.equal(record.terminalResultGeneration, record.resultGeneration);
  manager.dispose();
});

test("budget-cancelled startup discards queued steering and refuses new messages", async (t) => {
  let createSession: ((session: AgentSession) => void) | undefined;
  let resolveRun:
    | ((value: {
        responseText: string;
        session: AgentSession;
        aborted: boolean;
        steered: boolean;
      }) => void)
    | undefined;
  const steers: string[] = [];
  const { session, pi, ctx } = await modellessHost(t);
  session.sessionManager.getSessionFile = () => undefined;
  session.steer = (message: string): Promise<QueuedInputDisposition> =>
    promiseFrom(() => {
      steers.push(message);
      return "queued";
    });
  session.dispose = () => undefined;
  const runner: AgentManagerRunner = {
    runAgent(_ctx, _type, _prompt, options) {
      createSession = options.onSessionCreated;
      return new Promise((resolve) => {
        resolveRun = resolve;
      });
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const id = manager.spawn(pi, ctx, "implementer", "run", {
    description: "cancel startup",
    isBackground: true,
    budgets: { timeoutMs: 5 },
  });
  assert.equal(manager.steer(id, "before session"), true);
  assert.deepEqual(manager.getRecord(id)?.pendingSteers, ["before session"]);
  while (!manager.getRecord(id)?.abortController?.signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(manager.getRecord(id)?.status, "running");
  assert.equal(manager.getRecord(id)?.cancellation?.cause, "budget");
  assert.equal(
    manager.getRecord(id)?.pendingSteers,
    undefined,
    "cancellation discards queued steering",
  );
  assert.equal(manager.steer(id, "after budget"), false);
  createSession?.(session);
  assert.deepEqual(steers, []);
  resolveRun?.({ responseText: "partial", session, aborted: true, steered: false });
  await manager.getRecord(id)?.promise;
  assert.equal(manager.getRecord(id)?.result, "partial");
  manager.dispose();
});

type Cancellation = "user" | "budget" | "shutdown";
type Settlement = "resolve" | "reject";
type RunResult = Awaited<ReturnType<AgentManagerRunner["runAgent"]>>;
type AgentRecordOf = NonNullable<ReturnType<AgentManager["getRecord"]>>;

const CANCELLED_CHILD_FILE = "/tmp/child-session.jsonl";

interface OwnershipCounters {
  callbacks: number;
  completions: number;
  disposals: number;
  outputFlushes: number;
  steers: string[];
}

function instrumentCancelledChild(session: AgentSession, counters: OwnershipCounters): void {
  const baseStats = session.getSessionStats();
  session.sessionManager.getSessionFile = () => CANCELLED_CHILD_FILE;
  session.sessionManager.getSessionId = () => "cancelled-child";
  session.getSessionStats = () => ({ ...baseStats, sessionId: "cancelled-child", cost: 2 });
  session.steer = (message: string): Promise<QueuedInputDisposition> =>
    promiseFrom(() => {
      counters.steers.push(message);
      return "queued";
    });
  session.dispose = () => {
    counters.disposals++;
  };
}

function cancelStartup(
  manager: AgentManager,
  id: string,
  cancellation: Cancellation,
  t: TestContext,
): void {
  if (cancellation === "shutdown") manager.dispose();
  else if (cancellation === "budget") t.mock.timers.tick(5);
  else assert.equal(manager.abort(id), true);
}

function assertCancelledBeforeCreation(manager: AgentManager, record: AgentRecordOf): void {
  assert.equal(record.abortController?.signal.aborted, true);
  assert.equal(record.cancellation?.generation, record.resultGeneration);
  assert.notEqual(record.terminalResultGeneration, record.resultGeneration);
  assert.equal(record.pendingSteers, undefined);
  assert.equal(manager.steer(record.id, "after cancellation"), false);
}

function assertSessionCaptured(
  record: AgentRecordOf,
  session: AgentSession,
  counters: OwnershipCounters,
  cancellation: Cancellation,
): void {
  assert.equal(record.session, session, "capture the owned session before settlement");
  assert.equal(record.sessionFile, CANCELLED_CHILD_FILE);
  assert.deepEqual(record.sessionCostBaseline, { sessionId: "cancelled-child", cost: 2 });
  assert.equal(counters.callbacks, cancellation === "shutdown" ? 0 : 1);
  assert.deepEqual(counters.steers, []);
  assert.equal(counters.disposals, 0, "runner still owns session until unwind");
}

function assertSettledOwnership(
  manager: AgentManager,
  record: AgentRecordOf,
  counters: OwnershipCounters,
  cases: { cancellation: Cancellation; settlement: Settlement },
): void {
  const shutdown = cases.cancellation === "shutdown";
  assert.equal(counters.callbacks, shutdown ? 0 : 1);
  assert.equal(
    counters.outputFlushes,
    counters.callbacks,
    "observational transcript wiring flushes once",
  );
  assert.equal(counters.completions, shutdown ? 0 : 1);
  if (shutdown) {
    assert.notEqual(record.terminalResultGeneration, record.resultGeneration);
    assert.equal(manager.getRecord(record.id), undefined);
    return;
  }
  assert.equal(record.terminalResultGeneration, record.resultGeneration);
  assert.equal(counters.disposals, 0);
  if (cases.settlement === "resolve") assert.equal(record.result, "partial");
}

function assertExactOnceCleanup(
  manager: AgentManager,
  id: string,
  counters: OwnershipCounters,
): void {
  manager.dispose();
  assert.equal(counters.disposals, 1);
  assert.equal(manager.getRecord(id), undefined);
  assert.equal(
    manager.listTombstones().find((entry) => entry.id === id)?.sessionFile,
    CANCELLED_CHILD_FILE,
  );
  manager.dispose();
  assert.equal(counters.disposals, 1, "cleanup is exact-once");
}

for (const cancellation of ["user", "budget", "shutdown"] as const) {
  for (const settlement of ["resolve", "reject"] as const) {
    test(
      `${cancellation}-cancelled startup retains child ownership on ${settlement}`,
      { timeout: 2_000 },
      async (t) => {
        const { session, pi, ctx } = await modellessHost(t);
        t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
        const run = Promise.withResolvers<RunResult>();
        let createSession: ((session: AgentSession) => void) | undefined;
        const counters: OwnershipCounters = {
          callbacks: 0,
          completions: 0,
          disposals: 0,
          outputFlushes: 0,
          steers: [],
        };
        instrumentCancelledChild(session, counters);
        const runner: AgentManagerRunner = {
          runAgent(_ctx, _type, _prompt, options) {
            createSession = options.onSessionCreated;
            return run.promise;
          },
          resumeAgent() {
            return promiseFrom(() => {
              return { text: "unused" };
            });
          },
        };
        const manager = new AgentManager(
          () => counters.completions++,
          1,
          undefined,
          undefined,
          runner,
        );
        const id = manager.spawn(pi, ctx, "implementer", "run", {
          description: "late child ownership",
          isBackground: true,
          budgets: cancellation === "budget" ? { timeoutMs: 5 } : undefined,
          mainSessionFork: {
            sessionManager: session.sessionManager,
            systemPrompt: "fork",
            model: undefined,
            thinkingLevel: undefined,
            capturedAt: Date.now(),
          },
          onSessionCreated(created) {
            assert.equal(created, session);
            counters.callbacks++;
            const current = manager.getRecord(id);
            assert.ok(current);
            current.outputCleanup = () => counters.outputFlushes++;
          },
        });
        const record = manager.getRecord(id);
        assert.ok(record?.promise);
        try {
          assert.equal(manager.steer(id, "queued before creation"), true);
          cancelStartup(manager, id, cancellation, t);
          assertCancelledBeforeCreation(manager, record);
          assert.ok(createSession);
          createSession(session);
          assertSessionCaptured(record, session, counters, cancellation);
          if (settlement === "reject") run.reject(new Error("startup failed after creation"));
          else run.resolve({ responseText: "partial", session, aborted: true, steered: false });
          await record.promise;
          assertSettledOwnership(manager, record, counters, { cancellation, settlement });
          assertExactOnceCleanup(manager, id, counters);
        } finally {
          run.resolve({ responseText: "cleanup", session, aborted: true, steered: false });
          await record.promise;
          manager.dispose();
        }
      },
    );
  }
}

test("shutdown disposes settled sessions now and pending sessions only after unwind", async (t) => {
  let resolvePending:
    | ((value: {
        responseText: string;
        session: AgentSession;
        aborted: boolean;
        steered: boolean;
      }) => void)
    | undefined;
  let settledDisposals = 0;
  let pendingDisposals = 0;
  const { session: settledSession, pi, ctx } = await modellessHost(t);
  const { session: pendingSession } = await modellessHost(t);
  settledSession.sessionManager.getSessionFile = () => undefined;
  settledSession.dispose = () => {
    settledDisposals++;
  };
  pendingSession.sessionManager.getSessionFile = () => undefined;
  pendingSession.dispose = () => {
    pendingDisposals++;
  };
  const completions: string[] = [];
  const runner: AgentManagerRunner = {
    runAgent(_ctx, _type, prompt, options) {
      const session = prompt === "settled" ? settledSession : pendingSession;
      options.onSessionCreated?.(session);
      if (prompt === "settled") {
        return Promise.resolve({ responseText: "done", session, aborted: false, steered: false });
      }
      return new Promise((resolve) => {
        resolvePending = resolve;
      });
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
  const manager = new AgentManager(
    (record) => completions.push(record.id),
    2,
    undefined,
    undefined,
    runner,
  );
  const options = { description: "shutdown boundary", isBackground: true };
  const settledId = manager.spawn(pi, ctx, "implementer", "settled", options);
  await manager.getRecord(settledId)?.promise;
  assert.equal(completions.length, 1);
  const pendingId = manager.spawn(pi, ctx, "implementer", "pending", options);
  const pendingRecord = manager.getRecord(pendingId);
  assert.ok(pendingRecord);

  manager.dispose();
  assert.equal(settledDisposals, 1);
  assert.equal(pendingDisposals, 0);
  assert.equal(pendingRecord.cancellation?.cause, "shutdown");

  resolvePending?.({
    responseText: "late",
    session: pendingSession,
    aborted: true,
    steered: false,
  });
  await pendingRecord.promise;
  assert.equal(pendingDisposals, 1);
  assert.equal(completions.length, 1, "shutdown suppresses late completion callbacks");
  assert.equal(manager.getRecord(pendingId), undefined);
});
