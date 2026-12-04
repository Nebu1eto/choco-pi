import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext, SessionCompactEvent } from "@earendil-works/pi-coding-agent";

import { createGoal, applyUsage } from "../src/state.ts";
import { safeContextWindow } from "../src/goal-runtime-event-utils.ts";
import { createSessionEventHandlers } from "../src/goal-runtime-session-handlers.ts";
import type { GoalRuntimeSessionHandlerContext } from "../src/goal-runtime-event-handler-types.ts";
import { createGoalUserInputRecord } from "../src/goal-user-input-record.ts";
import { createGoalRecoveryMachine } from "../src/recovery-machine.ts";
import { createStaleQueuedWorkGuard } from "../src/stale-queued-work-guard.ts";

type RuntimeValue = {} | null | undefined;

function hostFixture<Target>(value: RuntimeValue): Target {
  // SAFETY: Callers pass partial fixtures covering every member the code under test reads.
  return value as Target;
}

test("context-window detection uses only a safe active-model bound", () => {
  assert.equal(safeContextWindow(200_000), 200_000);
  assert.equal(safeContextWindow(Number.NaN), 0);
  assert.equal(safeContextWindow(-1), 0);
});

test("compaction keeps the active goal and its time usage and requests goal context", async () => {
  const created = createGoal(null, "Continue after compaction");
  const createdGoal = created.goal;
  assert.ok(createdGoal);
  const goal = applyUsage(createdGoal, 12).goal;
  assert.ok(goal);

  const cleared: string[] = [];
  const contextRequests: boolean[] = [];
  let postCompactFallbacks = 0;
  let compactCalls = 0;
  const recoveryState = createGoalRecoveryMachine();
  const deps = {
    runtimeState: {
      currentTurnIndex: 4,
      agentRunSequence: 7,
      recoveryState,
      staleQueuedWorkGuard: createStaleQueuedWorkGuard(),
      userInputs: createGoalUserInputRecord(),
    },
    stateController: {
      getGoal: () => goal,
      flushGoalPersistence: () => false,
      reloadFromSession: () => {},
      applyGoalTransition: () => {
        throw new Error("not used by compact handler");
      },
    },
    continuation: {
      clearContinuationStateFor: (goalId: string) => cleared.push(goalId),
      requestCompactionContext: (_ctx: ExtensionContext, options: { deferUntilIdle: boolean }) => {
        contextRequests.push(options.deferUntilIdle);
      },
      clearCompactionContext: () => {},
      maybeContinueAfterPostCompactFallback: () => {
        postCompactFallbacks += 1;
      },
      clearContinuationTimer: () => {},
      clearPostCompactContinuationFallback: () => {},
      clearPassthroughContinuationInput: () => {},
      maybeContinue: () => {},
    },
    goalAccounting: {
      accountProgress: () => {},
      beginAccounting: () => {},
      syncAccounting: () => {},
    },
    recoveryRuntime: {
      onSessionCompact: () => {
        compactCalls += 1;
      },
    },
    status: { refreshUi: () => {}, stopStatusRefresh: () => {} },
    clearActiveAccounting: () => {},
    providerLimitAutoResume: { clear: () => {} },
    resetErrorRecovery: () => {},
    resumeGoalWithContinuation: () => {
      throw new Error("not used by compact handler");
    },
  } satisfies GoalRuntimeSessionHandlerContext;
  const handlers = createSessionEventHandlers(deps);

  const ctx = hostFixture<ExtensionContext>({});
  const withoutRetry = hostFixture<SessionCompactEvent>({ willRetry: false });
  const withRetry = hostFixture<SessionCompactEvent>({ willRetry: true });
  await handlers.onSessionCompact(withoutRetry, ctx);
  await handlers.onSessionCompact(withRetry, ctx);

  assert.deepEqual(cleared, [goal.goalId, goal.goalId]);
  assert.deepEqual(contextRequests, [false, true]);
  assert.equal(postCompactFallbacks, 1);
  assert.equal(compactCalls, 2);
  assert.equal(goal.status, "active");
  assert.equal(goal.usage.activeSeconds, 12);
});
