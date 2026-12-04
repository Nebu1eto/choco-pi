import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  compactContinuationPrompt,
  compactionContextPrompt,
  continuationGoalIdFromPrompt,
} from "./prompts.ts";
import {
  recoveryPhaseBlocksContinuation,
  type GoalRecoveryMachineState,
} from "./recovery-machine.ts";
import { isRecoveryPendingAttention } from "./recovery.ts";
import { CONTINUATION_RETRY_MS } from "./runtime-config.ts";
import type { StaleQueuedWorkGuard } from "./stale-queued-work-guard.ts";
import { CUSTOM_ENTRY_TYPE, type ThreadGoal } from "./types.ts";

interface ContinuationSchedulerDeps {
  pi: Pick<ExtensionAPI, "sendMessage">;
  getGoal: () => ThreadGoal | null;
  getRecoveryState: () => GoalRecoveryMachineState;
  staleQueuedWorkGuard: StaleQueuedWorkGuard;
  getCurrentTurnIndex: () => number | null;
  getAgentRunSequence: () => number;
  isBackgroundBusy: () => boolean;
}

interface PostCompactContinuationOptions {
  turnIndex: number | null;
  agentRunSequence: number;
  prepareContinuation?: () => boolean;
}

export function createContinuationScheduler(deps: ContinuationSchedulerDeps) {
  let continuationQueuedFor: string | null = null;
  let continuationScheduledFor: string | null = null;
  let continuationScheduledDelayMs: number | null = null;
  let continuationTimer: ReturnType<typeof setTimeout> | null = null;
  let postCompactContinuationTimer: ReturnType<typeof setTimeout> | null = null;
  let compactionContextGoalId: string | null = null;
  let compactionContextTimer: ReturnType<typeof setTimeout> | null = null;
  let passthroughContinuationInput: { text: string; turnIndex: number | null } | null = null;

  const clearContinuationTimer = (): void => {
    if (continuationTimer) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
    continuationScheduledFor = null;
    continuationScheduledDelayMs = null;
  };

  const clearPostCompactContinuationFallback = (): void => {
    if (!postCompactContinuationTimer) {
      return;
    }
    clearTimeout(postCompactContinuationTimer);
    postCompactContinuationTimer = null;
  };

  const clearCompactionContext = (): void => {
    compactionContextGoalId = null;
    if (compactionContextTimer) {
      clearTimeout(compactionContextTimer);
      compactionContextTimer = null;
    }
  };

  const clearContinuationState = (): void => {
    clearContinuationTimer();
    continuationQueuedFor = null;
  };

  const clearContinuationStateFor = (goalId: string): void => {
    if (continuationQueuedFor === goalId) {
      continuationQueuedFor = null;
    }
    if (continuationScheduledFor === goalId) {
      clearContinuationTimer();
    }
  };

  const markContinuationQueued = (goalId: string): void => {
    continuationQueuedFor = goalId;
  };

  const clearPassthroughContinuationInput = (): void => {
    passthroughContinuationInput = null;
  };

  const bindPassthroughContinuationInputToTurn = (turnIndex: number): void => {
    if (!passthroughContinuationInput) {
      return;
    }
    if (passthroughContinuationInput.turnIndex === null) {
      passthroughContinuationInput = { ...passthroughContinuationInput, turnIndex };
      return;
    }
    if (passthroughContinuationInput.turnIndex !== turnIndex) {
      clearPassthroughContinuationInput();
    }
  };

  const isPassthroughContinuationInput = (text: string): boolean => {
    if (!passthroughContinuationInput || passthroughContinuationInput.text !== text) {
      return false;
    }
    const currentTurnIndex = deps.getCurrentTurnIndex();
    return (
      passthroughContinuationInput.turnIndex === null ||
      passthroughContinuationInput.turnIndex === currentTurnIndex
    );
  };

  const continuationGoalIdFromRuntimePrompt = (prompt: string): string | null => {
    if (isPassthroughContinuationInput(prompt)) {
      return null;
    }
    return continuationGoalIdFromPrompt(prompt);
  };

  const notePassthroughContinuationInput = (text: string): void => {
    passthroughContinuationInput = { text, turnIndex: null };
  };

  const hasPendingRecoveryAttention = (): boolean => {
    const goal = deps.getGoal();
    return Boolean(
      goal?.status === "active" && isRecoveryPendingAttention(deps.getRecoveryState().attention),
    );
  };

  const sendContinuation = (goalToContinue: ThreadGoal): void => {
    continuationQueuedFor = goalToContinue.goalId;
    if (compactionContextGoalId === goalToContinue.goalId) {
      clearCompactionContext();
    }
    deps.pi.sendMessage(
      {
        customType: CUSTOM_ENTRY_TYPE,
        content: compactContinuationPrompt(goalToContinue),
        display: false,
        details: { kind: "continuation", goalId: goalToContinue.goalId },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  const canPlanContinuationFor = (goal: ThreadGoal | null): goal is ThreadGoal => {
    return Boolean(
      !deps.staleQueuedWorkGuard.isBlockingContinuation() &&
      goal &&
      goal.status === "active" &&
      continuationQueuedFor !== goal.goalId &&
      !hasPendingRecoveryAttention() &&
      !recoveryPhaseBlocksContinuation(deps.getRecoveryState().phase) &&
      !deps.isBackgroundBusy(),
    );
  };

  const scheduleContinuationCheck = (
    goalId: string,
    ctx: ExtensionContext,
    delayMs: number,
  ): void => {
    if (continuationTimer && continuationScheduledFor === goalId) {
      if (continuationScheduledDelayMs !== null && delayMs >= continuationScheduledDelayMs) {
        return;
      }
      clearContinuationTimer();
    } else if (continuationTimer) {
      clearContinuationTimer();
    }

    continuationScheduledFor = goalId;
    continuationScheduledDelayMs = delayMs;
    continuationTimer = setTimeout(() => {
      continuationTimer = null;
      continuationScheduledFor = null;
      continuationScheduledDelayMs = null;
      maybeContinue(ctx);
    }, delayMs);
    continuationTimer.unref?.();
  };

  const maybeContinue = (ctx: ExtensionContext): void => {
    const goal = deps.getGoal();
    if (!canPlanContinuationFor(goal)) {
      return;
    }

    const goalId = goal.goalId;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      scheduleContinuationCheck(goalId, ctx, CONTINUATION_RETRY_MS);
      return;
    }

    clearContinuationTimer();
    const currentGoal = deps.getGoal();
    if (!currentGoal || currentGoal.status !== "active" || currentGoal.goalId !== goalId) {
      return;
    }
    sendContinuation(currentGoal);
  };

  const maybeContinueAfterCurrentEvent = (ctx: ExtensionContext): void => {
    const goal = deps.getGoal();
    if (!canPlanContinuationFor(goal)) {
      return;
    }
    scheduleContinuationCheck(goal.goalId, ctx, 0);
  };

  const canSchedulePostCompactFallbackFor = (
    goal: ThreadGoal | null,
    prepareContinuation?: () => boolean,
  ): goal is ThreadGoal => {
    return Boolean(
      !deps.staleQueuedWorkGuard.isBlockingContinuation() &&
      goal &&
      goal.status === "active" &&
      continuationQueuedFor !== goal.goalId &&
      !hasPendingRecoveryAttention() &&
      (prepareContinuation || !recoveryPhaseBlocksContinuation(deps.getRecoveryState().phase)) &&
      !deps.isBackgroundBusy(),
    );
  };

  const maybeContinueAfterPostCompactFallback = (
    ctx: ExtensionContext,
    options: PostCompactContinuationOptions,
  ): void => {
    clearPostCompactContinuationFallback();
    const goal = deps.getGoal();
    if (!canSchedulePostCompactFallbackFor(goal, options.prepareContinuation)) {
      return;
    }

    const goalId = goal.goalId;
    const runFallback = (): void => {
      postCompactContinuationTimer = null;
      const currentGoal = deps.getGoal();
      if (!currentGoal || currentGoal.status !== "active" || currentGoal.goalId !== goalId) {
        return;
      }
      if (deps.getCurrentTurnIndex() !== options.turnIndex) {
        return;
      }
      if (deps.getAgentRunSequence() !== options.agentRunSequence) {
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        postCompactContinuationTimer = setTimeout(runFallback, CONTINUATION_RETRY_MS);
        postCompactContinuationTimer.unref?.();
        return;
      }
      if (options.prepareContinuation && !options.prepareContinuation()) {
        return;
      }
      maybeContinue(ctx);
    };

    postCompactContinuationTimer = setTimeout(runFallback, CONTINUATION_RETRY_MS);
    postCompactContinuationTimer.unref?.();
  };

  const scheduleCompactionContextFlush = (ctx: ExtensionContext, delayMs: number): void => {
    if (compactionContextTimer) {
      clearTimeout(compactionContextTimer);
    }
    compactionContextTimer = setTimeout(() => {
      compactionContextTimer = null;
      flushCompactionContext(ctx);
    }, delayMs);
    compactionContextTimer.unref?.();
  };

  const flushCompactionContext = (ctx: ExtensionContext): void => {
    const goalId = compactionContextGoalId;
    if (goalId === null) {
      return;
    }
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active" || goal.goalId !== goalId) {
      clearCompactionContext();
      return;
    }
    if (!ctx.isIdle()) {
      scheduleCompactionContextFlush(ctx, CONTINUATION_RETRY_MS);
      return;
    }
    if (!ctx.hasPendingMessages() && canPlanContinuationFor(goal)) {
      clearContinuationTimer();
      sendContinuation(goal);
      return;
    }
    clearCompactionContext();
    deps.pi.sendMessage(
      {
        customType: CUSTOM_ENTRY_TYPE,
        content: compactionContextPrompt(goal, {
          backgroundWorkOutstanding: deps.isBackgroundBusy(),
        }),
        display: false,
        details: { kind: "compaction_context", goalId: goal.goalId },
      },
      { deliverAs: "steer" },
    );
  };

  const requestCompactionContext = (
    ctx: ExtensionContext,
    options: { deferUntilIdle: boolean },
  ): void => {
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active") {
      clearCompactionContext();
      return;
    }
    compactionContextGoalId = goal.goalId;
    scheduleCompactionContextFlush(ctx, options.deferUntilIdle ? CONTINUATION_RETRY_MS : 0);
  };

  return {
    bindPassthroughContinuationInputToTurn,
    clearCompactionContext,
    clearContinuationState,
    clearContinuationStateFor,
    clearContinuationTimer,
    clearPostCompactContinuationFallback,
    clearPassthroughContinuationInput,
    continuationGoalIdFromRuntimePrompt,
    markContinuationQueued,
    maybeContinue,
    maybeContinueAfterCurrentEvent,
    maybeContinueAfterPostCompactFallback,
    notePassthroughContinuationInput,
    requestCompactionContext,
  };
}
