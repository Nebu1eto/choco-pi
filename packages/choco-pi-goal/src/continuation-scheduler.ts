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

type Timer = ReturnType<typeof setTimeout>;

interface PassthroughContinuationInput {
  text: string;
  turnIndex: number | null;
}

class ContinuationScheduler {
  private readonly deps: ContinuationSchedulerDeps;
  private continuationQueuedFor: string | null = null;
  private continuationScheduledFor: string | null = null;
  private continuationScheduledDelayMs: number | null = null;
  private continuationTimer: Timer | null = null;
  private postCompactContinuationTimer: Timer | null = null;
  private compactionContextGoalId: string | null = null;
  private compactionContextTimer: Timer | null = null;
  private passthroughContinuationInput: PassthroughContinuationInput | null = null;

  constructor(deps: ContinuationSchedulerDeps) {
    this.deps = deps;
  }

  clearContinuationTimer(): void {
    if (this.continuationTimer) {
      clearTimeout(this.continuationTimer);
      this.continuationTimer = null;
    }
    this.continuationScheduledFor = null;
    this.continuationScheduledDelayMs = null;
  }

  clearPostCompactContinuationFallback(): void {
    if (!this.postCompactContinuationTimer) {
      return;
    }
    clearTimeout(this.postCompactContinuationTimer);
    this.postCompactContinuationTimer = null;
  }

  clearCompactionContext(): void {
    this.compactionContextGoalId = null;
    if (this.compactionContextTimer) {
      clearTimeout(this.compactionContextTimer);
      this.compactionContextTimer = null;
    }
  }

  clearContinuationState(): void {
    this.clearContinuationTimer();
    this.continuationQueuedFor = null;
  }

  clearContinuationStateFor(goalId: string): void {
    if (this.continuationQueuedFor === goalId) {
      this.continuationQueuedFor = null;
    }
    if (this.continuationScheduledFor === goalId) {
      this.clearContinuationTimer();
    }
  }

  markContinuationQueued(goalId: string): void {
    this.continuationQueuedFor = goalId;
  }

  clearPassthroughContinuationInput(): void {
    this.passthroughContinuationInput = null;
  }

  bindPassthroughContinuationInputToTurn(turnIndex: number): void {
    const input = this.passthroughContinuationInput;
    if (!input) {
      return;
    }
    if (input.turnIndex === null) {
      this.passthroughContinuationInput = { ...input, turnIndex };
      return;
    }
    if (input.turnIndex !== turnIndex) {
      this.clearPassthroughContinuationInput();
    }
  }

  private isPassthroughContinuationInput(text: string): boolean {
    const input = this.passthroughContinuationInput;
    if (!input || input.text !== text) {
      return false;
    }
    const currentTurnIndex = this.deps.getCurrentTurnIndex();
    return input.turnIndex === null || input.turnIndex === currentTurnIndex;
  }

  continuationGoalIdFromRuntimePrompt(prompt: string): string | null {
    if (this.isPassthroughContinuationInput(prompt)) {
      return null;
    }
    return continuationGoalIdFromPrompt(prompt);
  }

  notePassthroughContinuationInput(text: string): void {
    this.passthroughContinuationInput = { text, turnIndex: null };
  }

  private hasPendingRecoveryAttention(): boolean {
    const goal = this.deps.getGoal();
    return (
      goal?.status === "active" &&
      isRecoveryPendingAttention(this.deps.getRecoveryState().attention)
    );
  }

  private sendContinuation(goalToContinue: ThreadGoal): void {
    this.continuationQueuedFor = goalToContinue.goalId;
    if (this.compactionContextGoalId === goalToContinue.goalId) {
      this.clearCompactionContext();
    }
    this.deps.pi.sendMessage(
      {
        customType: CUSTOM_ENTRY_TYPE,
        content: compactContinuationPrompt(goalToContinue),
        display: false,
        details: { kind: "continuation", goalId: goalToContinue.goalId },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  private isContinuationCandidate(goal: ThreadGoal | null): goal is ThreadGoal {
    return (
      !this.deps.staleQueuedWorkGuard.isBlockingContinuation() &&
      goal?.status === "active" &&
      this.continuationQueuedFor !== goal.goalId &&
      !this.hasPendingRecoveryAttention()
    );
  }

  private canPlanContinuationFor(goal: ThreadGoal | null): goal is ThreadGoal {
    return (
      this.isContinuationCandidate(goal) &&
      !recoveryPhaseBlocksContinuation(this.deps.getRecoveryState().phase) &&
      !this.deps.isBackgroundBusy()
    );
  }

  private isScheduledNoLaterThan(goalId: string, delayMs: number): boolean {
    return (
      this.continuationScheduledFor === goalId &&
      this.continuationScheduledDelayMs !== null &&
      delayMs >= this.continuationScheduledDelayMs
    );
  }

  private scheduleContinuationCheck(goalId: string, ctx: ExtensionContext, delayMs: number): void {
    if (this.continuationTimer) {
      if (this.isScheduledNoLaterThan(goalId, delayMs)) {
        return;
      }
      this.clearContinuationTimer();
    }

    this.continuationScheduledFor = goalId;
    this.continuationScheduledDelayMs = delayMs;
    this.continuationTimer = setTimeout(() => {
      this.continuationTimer = null;
      this.continuationScheduledFor = null;
      this.continuationScheduledDelayMs = null;
      this.maybeContinue(ctx);
    }, delayMs);
    this.continuationTimer.unref?.();
  }

  maybeContinue(ctx: ExtensionContext): void {
    const goal = this.deps.getGoal();
    if (!this.canPlanContinuationFor(goal)) {
      return;
    }

    const goalId = goal.goalId;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      this.scheduleContinuationCheck(goalId, ctx, CONTINUATION_RETRY_MS);
      return;
    }

    this.clearContinuationTimer();
    const currentGoal = this.deps.getGoal();
    if (currentGoal?.status !== "active" || currentGoal.goalId !== goalId) {
      return;
    }
    this.sendContinuation(currentGoal);
  }

  maybeContinueAfterCurrentEvent(ctx: ExtensionContext): void {
    const goal = this.deps.getGoal();
    if (!this.canPlanContinuationFor(goal)) {
      return;
    }
    this.scheduleContinuationCheck(goal.goalId, ctx, 0);
  }

  private canSchedulePostCompactFallbackFor(
    goal: ThreadGoal | null,
    prepareContinuation?: () => boolean,
  ): goal is ThreadGoal {
    return (
      this.isContinuationCandidate(goal) &&
      (prepareContinuation !== undefined ||
        !recoveryPhaseBlocksContinuation(this.deps.getRecoveryState().phase)) &&
      !this.deps.isBackgroundBusy()
    );
  }

  private postCompactFallbackStillApplies(
    goalId: string,
    options: PostCompactContinuationOptions,
  ): boolean {
    const currentGoal = this.deps.getGoal();
    if (currentGoal?.status !== "active" || currentGoal.goalId !== goalId) {
      return false;
    }
    if (this.deps.getCurrentTurnIndex() !== options.turnIndex) {
      return false;
    }
    return this.deps.getAgentRunSequence() === options.agentRunSequence;
  }

  private armPostCompactFallback(
    ctx: ExtensionContext,
    goalId: string,
    options: PostCompactContinuationOptions,
  ): void {
    this.postCompactContinuationTimer = setTimeout(() => {
      this.runPostCompactFallback(ctx, goalId, options);
    }, CONTINUATION_RETRY_MS);
    this.postCompactContinuationTimer.unref?.();
  }

  private runPostCompactFallback(
    ctx: ExtensionContext,
    goalId: string,
    options: PostCompactContinuationOptions,
  ): void {
    this.postCompactContinuationTimer = null;
    if (!this.postCompactFallbackStillApplies(goalId, options)) {
      return;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      this.armPostCompactFallback(ctx, goalId, options);
      return;
    }
    if (options.prepareContinuation && !options.prepareContinuation()) {
      return;
    }
    this.maybeContinue(ctx);
  }

  maybeContinueAfterPostCompactFallback(
    ctx: ExtensionContext,
    options: PostCompactContinuationOptions,
  ): void {
    this.clearPostCompactContinuationFallback();
    const goal = this.deps.getGoal();
    if (!this.canSchedulePostCompactFallbackFor(goal, options.prepareContinuation)) {
      return;
    }
    this.armPostCompactFallback(ctx, goal.goalId, options);
  }

  private scheduleCompactionContextFlush(ctx: ExtensionContext, delayMs: number): void {
    if (this.compactionContextTimer) {
      clearTimeout(this.compactionContextTimer);
    }
    this.compactionContextTimer = setTimeout(() => {
      this.compactionContextTimer = null;
      this.flushCompactionContext(ctx);
    }, delayMs);
    this.compactionContextTimer.unref?.();
  }

  private sendCompactionContext(goal: ThreadGoal): void {
    this.deps.pi.sendMessage(
      {
        customType: CUSTOM_ENTRY_TYPE,
        content: compactionContextPrompt(goal, {
          backgroundWorkOutstanding: this.deps.isBackgroundBusy(),
        }),
        display: false,
        details: { kind: "compaction_context", goalId: goal.goalId },
      },
      { deliverAs: "steer" },
    );
  }

  private flushCompactionContext(ctx: ExtensionContext): void {
    const goalId = this.compactionContextGoalId;
    if (goalId === null) {
      return;
    }
    const goal = this.deps.getGoal();
    if (goal?.status !== "active" || goal.goalId !== goalId) {
      this.clearCompactionContext();
      return;
    }
    if (!ctx.isIdle()) {
      this.scheduleCompactionContextFlush(ctx, CONTINUATION_RETRY_MS);
      return;
    }
    if (!ctx.hasPendingMessages() && this.canPlanContinuationFor(goal)) {
      this.clearContinuationTimer();
      this.sendContinuation(goal);
      return;
    }
    this.clearCompactionContext();
    this.sendCompactionContext(goal);
  }

  requestCompactionContext(ctx: ExtensionContext, options: { deferUntilIdle: boolean }): void {
    const goal = this.deps.getGoal();
    if (goal?.status !== "active") {
      this.clearCompactionContext();
      return;
    }
    this.compactionContextGoalId = goal.goalId;
    this.scheduleCompactionContextFlush(ctx, options.deferUntilIdle ? CONTINUATION_RETRY_MS : 0);
  }
}

export function createContinuationScheduler(deps: ContinuationSchedulerDeps) {
  const scheduler = new ContinuationScheduler(deps);
  return {
    bindPassthroughContinuationInputToTurn: (turnIndex: number): void => {
      scheduler.bindPassthroughContinuationInputToTurn(turnIndex);
    },
    clearCompactionContext: (): void => {
      scheduler.clearCompactionContext();
    },
    clearContinuationState: (): void => {
      scheduler.clearContinuationState();
    },
    clearContinuationStateFor: (goalId: string): void => {
      scheduler.clearContinuationStateFor(goalId);
    },
    clearContinuationTimer: (): void => {
      scheduler.clearContinuationTimer();
    },
    clearPostCompactContinuationFallback: (): void => {
      scheduler.clearPostCompactContinuationFallback();
    },
    clearPassthroughContinuationInput: (): void => {
      scheduler.clearPassthroughContinuationInput();
    },
    continuationGoalIdFromRuntimePrompt: (prompt: string): string | null =>
      scheduler.continuationGoalIdFromRuntimePrompt(prompt),
    markContinuationQueued: (goalId: string): void => {
      scheduler.markContinuationQueued(goalId);
    },
    maybeContinue: (ctx: ExtensionContext): void => {
      scheduler.maybeContinue(ctx);
    },
    maybeContinueAfterCurrentEvent: (ctx: ExtensionContext): void => {
      scheduler.maybeContinueAfterCurrentEvent(ctx);
    },
    maybeContinueAfterPostCompactFallback: (
      ctx: ExtensionContext,
      options: PostCompactContinuationOptions,
    ): void => {
      scheduler.maybeContinueAfterPostCompactFallback(ctx, options);
    },
    notePassthroughContinuationInput: (text: string): void => {
      scheduler.notePassthroughContinuationInput(text);
    },
    requestCompactionContext: (
      ctx: ExtensionContext,
      options: { deferUntilIdle: boolean },
    ): void => {
      scheduler.requestCompactionContext(ctx, options);
    },
  };
}
