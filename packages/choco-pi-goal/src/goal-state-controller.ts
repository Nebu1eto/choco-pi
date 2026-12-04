import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { GoalPersistence } from "./goal-persistence.ts";
import type { StatusContext } from "./goal-runtime-status.ts";
import {
  ABORTED_PAUSE_REASON,
  applyGoalTransitionEffects,
  planGoalTransition,
  reloadGoalRuntimeEffects,
  type GoalTransitionEffectHandlers,
  type GoalTransitionRequest,
} from "./goal-transition.ts";
import {
  applyHostOverflowUserResetPersistence,
  beginHostOverflowRecovery,
  requireHostOverflowUserReset,
  syncHostOverflowUserResetFromSession,
  type GoalRecoveryMachineState,
} from "./recovery-machine.ts";
import {
  goalsEquivalent,
  hostOverflowCapResetEntry,
  reconstructGoal,
  reconstructHostOverflowCapNeedsUserReset,
  updateGoalStatus,
} from "./state.ts";
import {
  CUSTOM_ENTRY_TYPE,
  type GoalEntrySource,
  type GoalResult,
  type ThreadGoal,
} from "./types.ts";

interface GoalStateControllerDeps {
  pi: Pick<ExtensionAPI, "appendEntry">;
  persistence: GoalPersistence;
  getRecoveryState: () => GoalRecoveryMachineState;
  transitionEffectHandlers: GoalTransitionEffectHandlers;
  refreshUi: (ctx: StatusContext) => void;
}

export interface GoalStateController {
  applyGoalTransition: (request: GoalTransitionRequest, ctx: StatusContext | null) => boolean;
  beginOverflowRecovery: (ctx: StatusContext) => void;
  completeGoal: (source: GoalEntrySource, ctx: ExtensionContext) => GoalResult;
  flushGoalPersistence: GoalPersistence["flushGoalPersistence"];
  getGoal: () => ThreadGoal | null;
  isCurrentActiveGoalId: (goalId: string) => boolean;
  maybeFlushRuntimePersistence: GoalPersistence["maybeFlushRuntimePersistence"];
  pauseForAbort: (ctx: ExtensionContext, reason?: string) => void;
  pauseForRecovery: (ctx: ExtensionContext, recoveryReason: string) => void;
  persistHostOverflowUserReset: (needsReset: boolean) => void;
  reloadFromSession: (ctx: SessionReloadContext) => void;
  resumePausedGoal: (ctx: StatusContext) => void;
}

export type SessionReloadContext = StatusContext & {
  sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">;
};

type GoalTransitionPlan = ReturnType<typeof planGoalTransition>;

function currentGoal(deps: GoalStateControllerDeps): ThreadGoal | null {
  return deps.persistence.getGoal();
}

function persistGoalTransition(deps: GoalStateControllerDeps, plan: GoalTransitionPlan): boolean {
  if (plan.persist === "clear") {
    const clearedGoalId = currentGoal(deps)?.goalId ?? null;
    deps.persistence.appendClearEntry(clearedGoalId, plan.source);
    applyGoalTransitionEffects(plan.afterPersist, deps.transitionEffectHandlers);
    return true;
  }
  if (plan.persist === "skip") {
    applyGoalTransitionEffects(plan.afterPersist, deps.transitionEffectHandlers);
    return false;
  }
  if (plan.persist === "defer") {
    deps.persistence.setGoalSnapshot(plan.nextGoal);
    return false;
  }
  deps.persistence.setGoalSnapshot(plan.nextGoal);
  const persisted = deps.persistence.flushGoalPersistence(plan.source);
  applyGoalTransitionEffects(plan.afterPersist, deps.transitionEffectHandlers);
  return persisted;
}

function applyGoalTransition(
  deps: GoalStateControllerDeps,
  request: GoalTransitionRequest,
  ctx: StatusContext | null,
): boolean {
  const plan = planGoalTransition(currentGoal(deps), request);
  applyGoalTransitionEffects(plan.beforePersist, deps.transitionEffectHandlers);
  const persisted = persistGoalTransition(deps, plan);
  if (ctx) {
    deps.refreshUi(ctx);
  }
  return persisted;
}

function persistHostOverflowUserReset(deps: GoalStateControllerDeps, needsReset: boolean): void {
  if (!applyHostOverflowUserResetPersistence(deps.getRecoveryState(), needsReset)) {
    return;
  }
  deps.pi.appendEntry(CUSTOM_ENTRY_TYPE, hostOverflowCapResetEntry(needsReset));
}

function beginOverflowRecovery(deps: GoalStateControllerDeps, ctx: StatusContext): void {
  const hasActiveGoal = currentGoal(deps)?.status === "active";
  let shouldPersist: boolean;

  if (hasActiveGoal) {
    applyGoalTransitionEffects([{ type: "clearContinuation" }], deps.transitionEffectHandlers);
    const { persistHostOverflowCapReset } = beginHostOverflowRecovery(deps.getRecoveryState());
    shouldPersist = persistHostOverflowCapReset;
    deps.refreshUi(ctx);
  } else {
    shouldPersist = requireHostOverflowUserReset(deps.getRecoveryState());
  }

  if (shouldPersist) {
    deps.pi.appendEntry(CUSTOM_ENTRY_TYPE, hostOverflowCapResetEntry(true));
  }
}

function reloadFromSession(deps: GoalStateControllerDeps, ctx: SessionReloadContext): void {
  const previousGoal = currentGoal(deps);
  const previousGoalId = previousGoal?.goalId ?? null;
  const branch = ctx.sessionManager.getBranch();
  const reconstructed = reconstructGoal(branch).goal;
  deps.persistence.setGoalSnapshot(reconstructed);
  deps.persistence.syncPersistedSnapshot(reconstructed);
  if (!sameGoalState(previousGoal, reconstructed)) {
    deps.persistence.emitGoalChanged(reconstructed);
  }
  syncHostOverflowUserResetFromSession(
    deps.getRecoveryState(),
    reconstructHostOverflowCapNeedsUserReset(branch),
  );
  applyGoalTransitionEffects(
    reloadGoalRuntimeEffects(previousGoalId, reconstructed),
    deps.transitionEffectHandlers,
  );
  deps.refreshUi(ctx);
}

function transitionWhenStatus(
  deps: GoalStateControllerDeps,
  status: ThreadGoal["status"],
  request: GoalTransitionRequest,
  ctx: StatusContext,
): void {
  if (currentGoal(deps)?.status !== status) {
    return;
  }
  applyGoalTransition(deps, request, ctx);
}

function completeGoal(
  deps: GoalStateControllerDeps,
  source: GoalEntrySource,
  ctx: ExtensionContext,
): GoalResult {
  const goal = currentGoal(deps);
  const result = updateGoalStatus(goal, "complete");
  if (!result.ok || !result.goal) {
    return result;
  }
  if (goal && goalsEquivalent(goal, result.goal)) {
    return result;
  }
  applyGoalTransition(deps, { kind: "set", nextGoal: result.goal, source }, ctx);
  return result;
}

export function createGoalStateController(deps: GoalStateControllerDeps) {
  const controller: GoalStateController = {
    applyGoalTransition: (request, ctx) => applyGoalTransition(deps, request, ctx),
    beginOverflowRecovery: (ctx) => {
      beginOverflowRecovery(deps, ctx);
    },
    completeGoal: (source, ctx) => completeGoal(deps, source, ctx),
    flushGoalPersistence: deps.persistence.flushGoalPersistence,
    getGoal: () => currentGoal(deps),
    isCurrentActiveGoalId: (goalId) => {
      const goal = currentGoal(deps);
      return goal?.goalId === goalId && goal.status === "active";
    },
    maybeFlushRuntimePersistence: deps.persistence.maybeFlushRuntimePersistence,
    pauseForAbort: (ctx, reason = ABORTED_PAUSE_REASON) => {
      transitionWhenStatus(deps, "active", { kind: "abort_pause", reason }, ctx);
    },
    pauseForRecovery: (ctx, recoveryReason) => {
      transitionWhenStatus(deps, "active", { kind: "recovery_pause", recoveryReason }, ctx);
    },
    persistHostOverflowUserReset: (needsReset) => {
      persistHostOverflowUserReset(deps, needsReset);
    },
    reloadFromSession: (ctx) => {
      reloadFromSession(deps, ctx);
    },
    resumePausedGoal: (ctx) => {
      transitionWhenStatus(deps, "paused", { kind: "resume_active" }, ctx);
    },
  };

  return controller;
}

function sameGoalState(left: ThreadGoal | null, right: ThreadGoal | null): boolean {
  if (!left || !right) {
    return left === right;
  }
  return goalsEquivalent(left, right);
}
