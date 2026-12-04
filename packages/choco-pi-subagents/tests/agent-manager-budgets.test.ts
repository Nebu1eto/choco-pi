import assert from "node:assert/strict";
import test, { after } from "node:test";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import type { RunOptions } from "../src/agent-runner.ts";
import { claimSubagentResultRead } from "../src/result-read.ts";
import { issueExemptTicket } from "../src/review-rounds.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { createModellessSdk } from "./sdk-fixture.ts";

interface PendingRun {
  options: RunOptions;
  resolve(): void;
}

const hosts: Awaited<ReturnType<typeof createModellessSdk>>[] = [];

async function host() {
  const created = await createModellessSdk();
  hosts.push(created);
  return created;
}

after(() => {
  for (const created of hosts) created.session.dispose();
});

type BudgetLimits = {
  timeoutMs?: number;
  maxToolCalls?: number;
  maxTokens?: number;
  idleTimeoutMs?: number;
};
type ForcedStatus = "budget_exceeded" | "watchdog_stopped";
type ModellessHost = Awaited<ReturnType<typeof createModellessSdk>>;
type AgentRecordOf = NonNullable<ReturnType<AgentManager["getRecord"]>>;

function pendingRunner(
  session: ModellessHost["session"],
  pending: Map<string, PendingRun>,
): AgentManagerRunner {
  return {
    runAgent(_ctx, _type, prompt, options) {
      return new Promise((resolve) => {
        const settle = () => {
          resolve({
            responseText: `partial:${prompt}`,
            session,
            aborted: options.signal?.aborted ?? false,
            steered: false,
          });
        };
        pending.set(prompt, { options, resolve: settle });
        options.onSessionCreated?.(session);
      });
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
}

async function assertHeldUntilUnwind(
  manager: AgentManager,
  active: AgentRecordOf,
  queuedId: string,
): Promise<void> {
  assert.equal(active.status, "running", "budget cancellation does not fake settlement");
  assert.equal(active.terminalResultGeneration, undefined);
  assert.equal(manager.getRecord(queuedId)?.status, "queued", "slot remains owned until unwind");
  assert.equal(
    await manager.resume(active.id, "too soon", undefined, {
      name: "mutated",
      reviewTicket: issueExemptTicket("user-mention"),
    }),
    undefined,
  );
  assert.notEqual(active.alias, "mutated");
}

function assertForcedSettlement(
  manager: AgentManager,
  forced: AgentRecordOf,
  expectedStatus: ForcedStatus,
  queuedId: string,
): void {
  assert.equal(forced.status, expectedStatus);
  assert.equal(
    forced.cancellation?.cause,
    expectedStatus === "watchdog_stopped" ? "watchdog" : "budget",
  );
  assert.equal(forced.error, forced.cancellation?.reason);
  assert.equal(forced.result, "partial:forced");
  assert.equal(forced.terminalResultGeneration, forced.resultGeneration);
  assert.equal(claimSubagentResultRead(forced).kind, "terminal");
  assert.equal(claimSubagentResultRead(forced).kind, "terminal-refused");
  assert.equal(
    manager.getRecord(queuedId)?.status,
    "running",
    "terminal settlement releases the pool slot",
  );
}

async function runForcedCase(
  budgets: BudgetLimits,
  expectedStatus: ForcedStatus,
  trigger: (run: PendingRun) => Promise<void> | void,
): Promise<{ steers: string[] }> {
  const pending = new Map<string, PendingRun>();
  const steers: string[] = [];
  const { session, pi, ctx } = await host();
  session.steer = (message: string) =>
    promiseFrom(() => {
      steers.push(message);
      return "queued";
    });
  const manager = new AgentManager(
    undefined,
    1,
    undefined,
    undefined,
    pendingRunner(session, pending),
  );
  const base = { description: "budget transition", isBackground: true, isolated: true };

  try {
    const forcedId = manager.spawn(pi, ctx, "reviewer", "forced", {
      ...base,
      budgets,
      reviewTicket: issueExemptTicket("user-mention"),
    });
    const queuedId = manager.spawn(pi, ctx, "reviewer", "queued", {
      ...base,
      reviewTicket: issueExemptTicket("user-mention"),
    });
    assert.equal(manager.getRecord(queuedId)?.status, "queued");
    const forcedRun = pending.get("forced");
    assert.ok(forcedRun);
    const active = manager.getRecord(forcedId);
    assert.ok(active);
    assert.equal(claimSubagentResultRead(active).kind, "active");
    assert.equal(claimSubagentResultRead(active).kind, "active-refused");

    await trigger(forcedRun);
    while (!forcedRun.options.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await assertHeldUntilUnwind(manager, active, queuedId);

    forcedRun.resolve();
    await manager.getRecord(forcedId)?.promise;

    const forced = manager.getRecord(forcedId);
    assert.ok(forced);
    assertForcedSettlement(manager, forced, expectedStatus, queuedId);

    pending.get("queued")?.resolve();
    await manager.getRecord(queuedId)?.promise;
    return { steers };
  } finally {
    manager.dispose();
  }
}

test("wall-clock budget publishes budget_exceeded once and releases its slot", async () => {
  await runForcedCase({ timeoutMs: 10 }, "budget_exceeded", () => undefined);
});

test("tool-call budget stops after the capped call completes", async () => {
  await runForcedCase({ maxToolCalls: 1 }, "budget_exceeded", (run) => {
    run.options.onToolActivity?.({ type: "start", toolName: "read" });
    run.options.onToolActivity?.({ type: "end", toolName: "read" });
  });
});

test("token budget uses reported input, output, and cache-write deltas", async () => {
  await runForcedCase({ maxTokens: 10 }, "budget_exceeded", (run) => {
    run.options.onAssistantUsage?.({ input: 3, output: 4, cacheWrite: 3 });
  });
});

test("idle watchdog steers exactly once, then publishes watchdog_stopped and releases its slot", async () => {
  const result = await runForcedCase({ idleTimeoutMs: 10 }, "watchdog_stopped", async () => {
    await Promise.resolve();
  });
  assert.equal(result.steers.length, 1);
  assert.match(result.steers[0] ?? "", /conclude now/i);
});

test("later user stop preserves the first budget cancellation cause", async () => {
  let resolveRun: (() => void) | undefined;
  const { session, pi, ctx } = await host();
  const runner: AgentManagerRunner = {
    runAgent(_ctx, _type, _prompt, options) {
      return new Promise((resolve) => {
        resolveRun = () => {
          resolve({ responseText: "partial", session, aborted: true, steered: false });
        };
        options.onSessionCreated?.(session);
      });
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const id = manager.spawn(pi, ctx, "reviewer", "forced", {
    description: "immutable cancellation",
    reviewTicket: issueExemptTicket("user-mention"),
    isBackground: true,
    budgets: { timeoutMs: 5 },
  });
  const record = manager.getRecord(id);
  assert.ok(record);
  while (!record.abortController?.signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const first = record.cancellation;
  assert.equal(first?.cause, "budget");
  assert.equal(manager.abort(id), true);
  assert.deepEqual(record.cancellation, first);
  resolveRun?.();
  await record.promise;
  assert.equal(record.status, "stopped");
  assert.equal(record.error, first?.reason);
  manager.dispose();
});

test("disposing the manager cancels the run once and disarms budget timers", async () => {
  let aborts = 0;
  const runner: AgentManagerRunner = {
    runAgent(_ctx, _type, _prompt, options) {
      options.signal?.addEventListener("abort", () => aborts++, { once: true });
      return new Promise(() => undefined);
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
  const manager = new AgentManager(undefined, 1, undefined, undefined, runner);
  const { pi, ctx } = await host();
  manager.spawn(pi, ctx, "reviewer", "dispose", {
    description: "dispose timers",
    reviewTicket: issueExemptTicket("user-mention"),
    isBackground: true,
    budgets: { timeoutMs: 10, idleTimeoutMs: 10 },
  });
  manager.dispose();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(aborts, 1);
});
