import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  isBackgroundWorkChanged,
  type BackgroundWorkChanged,
} from "@choco-pi/shared/background-work";
import { createBackgroundWait, describeBackgroundWait } from "./background-wait.ts";
import { registerGoalCommand } from "./commands.ts";
import { createContinuationScheduler } from "./continuation-scheduler.ts";
import { createGoalAccounting } from "./goal-accounting.ts";
import { createGoalPersistence } from "./goal-persistence.ts";
import { createGoalRuntimeAccessPublisher } from "./goal-runtime-access.ts";
import {
  createGoalRuntimeEventHandlers,
  type GoalRuntimeEventHandlers,
} from "./goal-runtime-event-handlers.ts";
import { registerGoalRuntimeEvents } from "./goal-runtime-events.ts";
import { createGoalRuntimeState } from "./goal-runtime-state.ts";
import { createGoalRuntimeStatus, type StatusContext } from "./goal-runtime-status.ts";
import { createGoalStateController } from "./goal-state-controller.ts";
import { createProviderLimitAutoResumeScheduler } from "./provider-limit-auto-resume.ts";
import { compactContinuationPrompt } from "./prompts.ts";
import { createGoalRecoveryOwnershipPublisher } from "./recovery-ownership.ts";
import { createGoalRecoveryRuntime } from "./recovery-runtime.ts";
import {
  clearActiveHostOverflowRecovery,
  goalStartTurnStrategy,
  resetRecoveryMachine,
  setRecoveryPausedAttention,
  type GoalStartTurnStrategy,
} from "./recovery-machine.ts";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import { STOPPED_PAUSE_REASON } from "./goal-transition.ts";
import { amendGoalObjective, goalWithLiveUsage, updateGoalStatus } from "./state.ts";
import {
  isRevokeRequest,
  STOP_CONTROL_REPORT_CHANNEL,
  STOP_CONTROL_REVOKE_CHANNEL,
  type RevokeRequest,
  type StopReport,
} from "@choco-pi/shared/stop-control";
import { registerGoalTools } from "./tools.ts";
import type { GoalAmendedBy, GoalEntrySource, GoalResult, ThreadGoal } from "./types.ts";

export interface GoalRuntimeController extends GoalRuntimeEventHandlers {
  getGoalForDisplay(): ThreadGoal | null;
  getGoalStartTurnStrategy(): GoalStartTurnStrategy;
  setGoal(goal: ThreadGoal, source: GoalEntrySource, ctx: ExtensionContext): void;
  clearGoal(source: GoalEntrySource, ctx: ExtensionContext): void;
  completeGoal(source: GoalEntrySource, ctx: ExtensionContext): GoalResult;
  amendGoalObjective(objective: string, amendedBy: GoalAmendedBy, ctx: StatusContext): GoalResult;
  amendObjectiveForAgent(objective: string, userRequest: string, ctx: StatusContext): GoalResult;
  pauseGoalForAgent(reason: string, ctx: StatusContext): GoalResult;
  cancelProviderLimitAutoResume(goalId: string, ctx: StatusContext): void;
  resumeGoalWithContinuation(
    goalId: string,
    source: GoalEntrySource,
    ctx: StatusContext,
  ): GoalResult;
}

export interface GoalRuntimeControllerOptions {
  now?: () => number;
  statusRefreshIntervalMs?: number;
}

const DEFAULT_STATUS_REFRESH_INTERVAL_MS = 1_000;

export function createGoalRuntimeController(
  pi: ExtensionAPI,
  options: GoalRuntimeControllerOptions = {},
): GoalRuntimeController {
  const now = options.now ?? Date.now;
  const runtimeState = createGoalRuntimeState();
  const persistence = createGoalPersistence({ pi });
  let recoveryOwnershipOwner: string | undefined;
  let latestCtx: ExtensionContext | null = null;
  let unsubscribeRevoke: (() => void) | undefined;
  let unsubscribeBackgroundWork: (() => void) | undefined;

  const backgroundWait = createBackgroundWait({
    getOwnerSessionId: () => recoveryOwnershipOwner,
    isGoalActive: () => persistence.getGoal()?.status === "active",
    now,
  });

  const clearActiveAccounting = (): void => {
    runtimeState.accounting.activeGoalId = null;
    runtimeState.accounting.lastAccountedAt = null;
    runtimeState.accounting.carriedMs = 0;
  };

  const resetErrorRecovery = (): void => {
    resetRecoveryMachine(runtimeState.recoveryState);
  };

  const goalForDisplay = () =>
    goalWithLiveUsage(
      persistence.getGoal(),
      runtimeState.accounting.activeGoalId,
      runtimeState.accounting.lastAccountedAt,
      now(),
    );

  let autoResumeContext: ExtensionContext | null = null;
  const providerLimitAutoResume = createProviderLimitAutoResumeScheduler({
    onTimer(goalId) {
      if (
        !autoResumeContext ||
        !autoResumeContext.isIdle() ||
        autoResumeContext.hasPendingMessages()
      ) {
        return false;
      }
      resumeGoalWithContinuation(goalId, "runtime", autoResumeContext);
      return true;
    },
  });

  const status = createGoalRuntimeStatus({
    getGoalForDisplay: goalForDisplay,
    getGoalStatus: () => persistence.getGoal()?.status ?? null,
    getRecoveryAttention: () => runtimeState.recoveryState.attention,
    isProviderLimitAutoResumeScheduled: providerLimitAutoResume.isScheduledFor,
    describeBackgroundWait: () => describeBackgroundWait(backgroundWait.read(), now()),
    onRefreshTick: () => reconcileBackgroundWait({ refreshUi: false }),
    refreshIntervalMs: options.statusRefreshIntervalMs ?? DEFAULT_STATUS_REFRESH_INTERVAL_MS,
  });

  const continuation = createContinuationScheduler({
    pi,
    getGoal: () => persistence.getGoal(),
    getRecoveryState: () => runtimeState.recoveryState,
    staleQueuedWorkGuard: runtimeState.staleQueuedWorkGuard,
    getCurrentTurnIndex: () => runtimeState.currentTurnIndex,
    getAgentRunSequence: () => runtimeState.agentRunSequence,
    isBackgroundBusy: backgroundWait.isHolding,
  });

  const stateController = createGoalStateController({
    pi,
    persistence,
    getRecoveryState: () => runtimeState.recoveryState,
    transitionEffectHandlers: {
      clearContinuation: continuation.clearContinuationState,
      clearActiveAccounting,
      resetRecovery: resetErrorRecovery,
      clearHostOverflowRecovery: () => {
        clearActiveHostOverflowRecovery(runtimeState.recoveryState);
      },
      setRecoveryPausedAttention: (reason: string) => {
        setRecoveryPausedAttention(runtimeState.recoveryState, reason);
      },
      markContinuationQueued: continuation.markContinuationQueued,
      stopStatusRefresh: () => status.stopStatusRefresh(),
    },
    refreshUi: (ctx) => status.refreshUi(ctx),
  });

  const goalAccounting = createGoalAccounting({
    getGoal: () => stateController.getGoal(),
    getAccounting: () => runtimeState.accounting,
    shouldAccrue: () => runtimeState.agentRunning || backgroundWait.isBusy(),
    now,
    applyRuntimeAccountingTransition(ctx, nextGoal) {
      stateController.applyGoalTransition({ kind: "runtime_accounting", nextGoal }, ctx);
    },
  });

  const recoveryRuntime = createGoalRecoveryRuntime({
    getGoal: () => stateController.getGoal(),
    getRecoveryState: () => runtimeState.recoveryState,
    getOwnerSessionId: ownerSessionId,
    clearContinuationState: continuation.clearContinuationState,
    pauseGoalForRecovery(ctx, recoveryReason) {
      stateController.pauseForRecovery(ctx, recoveryReason);
    },
    refreshUi: status.refreshUi,
    maybeContinue: continuation.maybeContinue,
    scheduleProviderLimitAutoResume(goalId, ctx) {
      autoResumeContext = ctx;
      providerLimitAutoResume.schedule(goalId);
      status.refreshUi(ctx);
    },
  });

  const resumeGoalWithContinuation = (
    goalId: string,
    _source: GoalEntrySource,
    ctx: StatusContext,
  ): GoalResult => {
    const result = updateGoalStatus(stateController.getGoal(), "active");
    if (!result.ok || !result.goal || result.goal.goalId !== goalId) {
      return result;
    }
    providerLimitAutoResume.clear();
    stateController.resumePausedGoal(ctx);
    const resumedGoal = stateController.getGoal();
    if (
      resumedGoal?.status === "active" &&
      resumedGoal.goalId === goalId &&
      !backgroundWait.isHolding()
    ) {
      pi.sendUserMessage(compactContinuationPrompt(resumedGoal), { deliverAs: "followUp" });
    }
    return result;
  };

  const eventHandlers = createGoalRuntimeEventHandlers({
    pi,
    runtimeState,
    stateController,
    continuation,
    goalAccounting,
    recoveryRuntime,
    status,
    providerLimitAutoResume,
    clearActiveAccounting,
    resetErrorRecovery,
    resumeGoalWithContinuation,
  });

  function reconcileBackgroundWait(reconcileOptions: { refreshUi: boolean }): void {
    const ctx = latestCtx;
    if (ctx === null) return;
    try {
      const observation = backgroundWait.observe();
      goalAccounting.syncAccounting(ctx);
      stateController.maybeFlushRuntimePersistence("runtime");
      if (observation.noticeDue) {
        const waitingOn = describeBackgroundWait(observation.snapshot, now());
        if (waitingOn !== null) {
          ctx.ui.notify(`Goal still waiting on ${waitingOn}.`, "info");
        }
      }
      if (observation.settled) {
        continuation.maybeContinueAfterCurrentEvent(ctx);
      }
      if (reconcileOptions.refreshUi) {
        status.refreshUi(ctx);
      }
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
    }
  }

  const handleBackgroundWorkChanged = (change: BackgroundWorkChanged): void => {
    if (recoveryOwnershipOwner === undefined || change.rootSessionId !== recoveryOwnershipOwner) {
      return;
    }
    reconcileBackgroundWait({ refreshUi: true });
  };

  const emitStopReport = (report: StopReport): void => {
    try {
      pi.events.emit(STOP_CONTROL_REPORT_CHANNEL, report);
    } catch (error) {
      if (isStaleContextError(error)) return;
      throw error;
    }
  };

  const handleRevoke = (request: RevokeRequest): void => {
    const ctx = latestCtx;
    if (request.scope !== "all" || ctx === null) return;
    if (request.rootSessionId !== recoveryOwnershipOwner) return;
    const wasActive = stateController.getGoal()?.status === "active";
    try {
      providerLimitAutoResume.clear();
      if (wasActive) {
        goalAccounting.accountProgress(ctx);
        stateController.pauseForAbort(ctx, STOPPED_PAUSE_REASON);
      } else {
        status.refreshUi(ctx);
      }
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
      emitStopReport({
        requestId: request.requestId,
        participant: "goal",
        phase: "acknowledged",
        detail: "not active",
      });
      emitStopReport({
        requestId: request.requestId,
        participant: "goal",
        phase: "failed",
        detail: "goal pause failed: session context is stale",
      });
      return;
    }
    const detail = wasActive ? "paused" : "not active";
    emitStopReport({
      requestId: request.requestId,
      participant: "goal",
      phase: "acknowledged",
      detail,
    });
    emitStopReport({ requestId: request.requestId, participant: "goal", phase: "settled", detail });
  };
  const recoveryOwnership = createGoalRecoveryOwnershipPublisher({
    getOwnerSessionId: () => recoveryOwnershipOwner,
    getGoal: () => persistence.getGoal(),
    isProviderLimitAutoResumeScheduled: providerLimitAutoResume.isScheduledFor,
  });

  const completeGoal = (source: GoalEntrySource, ctx: ExtensionContext): GoalResult => {
    providerLimitAutoResume.clear();
    goalAccounting.accountProgress(ctx);
    return stateController.completeGoal(source, ctx);
  };

  const amendObjective = (
    objective: string,
    amendedBy: GoalAmendedBy,
    ctx: StatusContext,
  ): GoalResult => {
    goalAccounting.accountProgress(ctx);
    const result = amendGoalObjective(stateController.getGoal(), objective, amendedBy);
    if (!result.ok || !result.goal) {
      return result;
    }
    providerLimitAutoResume.clear();
    stateController.applyGoalTransition(
      { kind: "set", nextGoal: result.goal, source: amendedBy === "user" ? "command" : "tool" },
      ctx,
    );
    return { ...result, goal: stateController.getGoal() };
  };

  const amendObjectiveForAgent = (
    objective: string,
    userRequest: string,
    ctx: StatusContext,
  ): GoalResult => {
    const goal = stateController.getGoal();
    if (!goal || goal.status === "complete") {
      return amendGoalObjective(goal, objective, "agent");
    }
    if (!runtimeState.userInputs.matches(goal, userRequest)) {
      return {
        ok: false,
        message:
          "objective change rejected: user_request must be a verbatim quote, exactly as written, of a message the user sent since the current objective revision; messages from before that revision do not count. Change the objective only when the user explicitly asks; otherwise keep pursuing the current objective.",
        goal,
      };
    }
    return amendObjective(objective, "agent", ctx);
  };

  const pauseGoalForAgent = (reason: string, ctx: StatusContext): GoalResult => {
    goalAccounting.accountProgress(ctx);
    const result = updateGoalStatus(stateController.getGoal(), "paused", {
      pausedBy: "agent",
      reason,
    });
    if (!result.ok || !result.goal) {
      return result;
    }
    providerLimitAutoResume.clear();
    stateController.applyGoalTransition(
      { kind: "set", nextGoal: result.goal, source: "tool" },
      ctx,
    );
    return { ...result, goal: stateController.getGoal() };
  };

  const runtimeAccess = createGoalRuntimeAccessPublisher({
    getGoal: goalForDisplay,
    completeGoal,
  });

  return {
    getGoalForDisplay: goalForDisplay,
    getGoalStartTurnStrategy: () => goalStartTurnStrategy(runtimeState.recoveryState.phase),
    setGoal(nextGoal, source, ctx) {
      providerLimitAutoResume.clear();
      stateController.applyGoalTransition({ kind: "set", nextGoal, source }, ctx);
    },
    clearGoal(source, ctx) {
      providerLimitAutoResume.clear();
      stateController.applyGoalTransition({ kind: "clear", source }, ctx);
    },
    cancelProviderLimitAutoResume(_goalId, ctx) {
      providerLimitAutoResume.clear();
      status.refreshUi(ctx);
    },
    completeGoal,
    amendGoalObjective: amendObjective,
    amendObjectiveForAgent,
    pauseGoalForAgent,
    resumeGoalWithContinuation,
    ...eventHandlers,
    onAgentStart(event, ctx) {
      latestCtx = ctx;
      return eventHandlers.onAgentStart(event, ctx);
    },
    onSessionStart(event, ctx) {
      latestCtx = ctx;
      recoveryOwnershipOwner = ownerSessionId(ctx);
      backgroundWait.reset();
      runtimeState.agentRunning = false;
      unsubscribeRevoke ??= pi.events.on(STOP_CONTROL_REVOKE_CHANNEL, (data) => {
        if (isRevokeRequest(data)) handleRevoke(data);
      });
      unsubscribeBackgroundWork ??= pi.events.on(BACKGROUND_WORK_CHANGED_CHANNEL, (data) => {
        if (isBackgroundWorkChanged(data)) handleBackgroundWorkChanged(data);
      });
      recoveryOwnership.install();
      runtimeAccess.install(recoveryOwnershipOwner);
      return eventHandlers.onSessionStart(event, ctx);
    },
    async onSessionShutdown(event, ctx) {
      runtimeAccess.dispose();
      latestCtx = null;
      unsubscribeRevoke?.();
      unsubscribeRevoke = undefined;
      unsubscribeBackgroundWork?.();
      unsubscribeBackgroundWork = undefined;
      backgroundWait.reset();
      try {
        return await eventHandlers.onSessionShutdown(event, ctx);
      } finally {
        recoveryOwnership.dispose();
        recoveryOwnershipOwner = undefined;
      }
    },
  };
}

function ownerSessionId(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

export function registerGoalRuntimeController(
  pi: ExtensionAPI,
  options: GoalRuntimeControllerOptions = {},
): void {
  const controller = createGoalRuntimeController(pi, options);
  registerGoalTools(pi, {
    getGoal: () => controller.getGoalForDisplay(),
    setGoal: controller.setGoal.bind(controller),
    completeGoal: controller.completeGoal.bind(controller),
    pauseGoalForAgent: controller.pauseGoalForAgent.bind(controller),
    amendObjectiveForAgent: controller.amendObjectiveForAgent.bind(controller),
  });
  registerGoalCommand(pi, {
    getGoal: () => controller.getGoalForDisplay(),
    getGoalStartTurnStrategy: controller.getGoalStartTurnStrategy.bind(controller),
    setGoal: controller.setGoal.bind(controller),
    clearGoal: controller.clearGoal.bind(controller),
    amendGoalObjective: controller.amendGoalObjective.bind(controller),
    cancelProviderLimitAutoResume: controller.cancelProviderLimitAutoResume.bind(controller),
    resumeGoalWithContinuation: controller.resumeGoalWithContinuation.bind(controller),
  });
  registerGoalRuntimeEvents(pi, controller);
}
