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

const OBJECTIVE_CHANGE_REJECTED =
  "objective change rejected: user_request must be a verbatim quote, exactly as written, of a message the user sent since the current objective revision; messages from before that revision do not count. Change the objective only when the user explicitly asks; otherwise keep pursuing the current objective.";

class GoalRuntime {
  private readonly pi: ExtensionAPI;
  private readonly now: () => number;
  private readonly runtimeState: ReturnType<typeof createGoalRuntimeState>;
  private readonly persistence: ReturnType<typeof createGoalPersistence>;
  private readonly backgroundWait: ReturnType<typeof createBackgroundWait>;
  private readonly providerLimitAutoResume: ReturnType<
    typeof createProviderLimitAutoResumeScheduler
  >;
  private readonly status: ReturnType<typeof createGoalRuntimeStatus>;
  private readonly continuation: ReturnType<typeof createContinuationScheduler>;
  private readonly stateController: ReturnType<typeof createGoalStateController>;
  private readonly goalAccounting: ReturnType<typeof createGoalAccounting>;
  private readonly recoveryRuntime: ReturnType<typeof createGoalRecoveryRuntime<ExtensionContext>>;
  private readonly eventHandlers: GoalRuntimeEventHandlers;
  private readonly recoveryOwnership: ReturnType<typeof createGoalRecoveryOwnershipPublisher>;
  private readonly runtimeAccess: ReturnType<typeof createGoalRuntimeAccessPublisher>;
  private recoveryOwnershipOwner: string | undefined;
  private latestCtx: ExtensionContext | null = null;
  private unsubscribeRevoke: (() => void) | undefined;
  private unsubscribeBackgroundWork: (() => void) | undefined;
  private autoResumeContext: ExtensionContext | null = null;

  constructor(pi: ExtensionAPI, options: GoalRuntimeControllerOptions) {
    this.pi = pi;
    this.now = options.now ?? Date.now;
    this.runtimeState = createGoalRuntimeState();
    this.persistence = createGoalPersistence({ pi });
    this.backgroundWait = createBackgroundWait({
      getOwnerSessionId: () => this.recoveryOwnershipOwner,
      isGoalActive: () => this.persistence.getGoal()?.status === "active",
      now: this.now,
    });
    this.providerLimitAutoResume = createProviderLimitAutoResumeScheduler({
      onTimer: (goalId) => this.resumeFromProviderLimit(goalId),
    });
    this.status = this.createStatus(
      options.statusRefreshIntervalMs ?? DEFAULT_STATUS_REFRESH_INTERVAL_MS,
    );
    this.continuation = this.createContinuation();
    this.stateController = this.createStateController();
    this.goalAccounting = this.createGoalAccounting();
    this.recoveryRuntime = this.createRecoveryRuntime();
    this.eventHandlers = this.createEventHandlers();
    this.recoveryOwnership = createGoalRecoveryOwnershipPublisher({
      getOwnerSessionId: () => this.recoveryOwnershipOwner,
      getGoal: () => this.persistence.getGoal(),
      isProviderLimitAutoResumeScheduled: this.providerLimitAutoResume.isScheduledFor,
    });
    this.runtimeAccess = createGoalRuntimeAccessPublisher({
      getGoal: () => this.goalForDisplay(),
      completeGoal: (source: GoalEntrySource, ctx: ExtensionContext) =>
        this.completeGoal(source, ctx),
    });
  }

  private createStatus(refreshIntervalMs: number): ReturnType<typeof createGoalRuntimeStatus> {
    return createGoalRuntimeStatus({
      getGoalForDisplay: () => this.goalForDisplay(),
      getGoalStatus: () => this.persistence.getGoal()?.status ?? null,
      getRecoveryAttention: () => this.runtimeState.recoveryState.attention,
      isProviderLimitAutoResumeScheduled: this.providerLimitAutoResume.isScheduledFor,
      describeBackgroundWait: () => describeBackgroundWait(this.backgroundWait.read(), this.now()),
      onRefreshTick: () => {
        this.reconcileBackgroundWait({ refreshUi: false });
      },
      refreshIntervalMs,
    });
  }

  private createContinuation(): ReturnType<typeof createContinuationScheduler> {
    const runtimeState = this.runtimeState;
    return createContinuationScheduler({
      pi: this.pi,
      getGoal: () => this.persistence.getGoal(),
      getRecoveryState: () => runtimeState.recoveryState,
      staleQueuedWorkGuard: runtimeState.staleQueuedWorkGuard,
      getCurrentTurnIndex: () => runtimeState.currentTurnIndex,
      getAgentRunSequence: () => runtimeState.agentRunSequence,
      isBackgroundBusy: this.backgroundWait.isHolding,
    });
  }

  private createStateController(): ReturnType<typeof createGoalStateController> {
    const runtimeState = this.runtimeState;
    const continuation = this.continuation;
    return createGoalStateController({
      pi: this.pi,
      persistence: this.persistence,
      getRecoveryState: () => runtimeState.recoveryState,
      transitionEffectHandlers: {
        clearContinuation: continuation.clearContinuationState,
        clearActiveAccounting: () => {
          this.clearActiveAccounting();
        },
        resetRecovery: () => {
          this.resetErrorRecovery();
        },
        clearHostOverflowRecovery: () => {
          clearActiveHostOverflowRecovery(runtimeState.recoveryState);
        },
        setRecoveryPausedAttention: (reason: string) => {
          setRecoveryPausedAttention(runtimeState.recoveryState, reason);
        },
        markContinuationQueued: continuation.markContinuationQueued,
        stopStatusRefresh: () => {
          this.status.stopStatusRefresh();
        },
      },
      refreshUi: (ctx) => {
        this.status.refreshUi(ctx);
      },
    });
  }

  private createGoalAccounting(): ReturnType<typeof createGoalAccounting> {
    return createGoalAccounting({
      getGoal: () => this.stateController.getGoal(),
      getAccounting: () => this.runtimeState.accounting,
      shouldAccrue: () => this.runtimeState.agentRunning || this.backgroundWait.isBusy(),
      now: this.now,
      applyRuntimeAccountingTransition: (ctx, nextGoal) => {
        this.stateController.applyGoalTransition({ kind: "runtime_accounting", nextGoal }, ctx);
      },
    });
  }

  private createRecoveryRuntime(): ReturnType<typeof createGoalRecoveryRuntime<ExtensionContext>> {
    return createGoalRecoveryRuntime<ExtensionContext>({
      getGoal: () => this.stateController.getGoal(),
      getRecoveryState: () => this.runtimeState.recoveryState,
      getOwnerSessionId: ownerSessionId,
      clearContinuationState: this.continuation.clearContinuationState,
      pauseGoalForRecovery: (ctx, recoveryReason) => {
        this.stateController.pauseForRecovery(ctx, recoveryReason);
      },
      refreshUi: this.status.refreshUi,
      maybeContinue: this.continuation.maybeContinue,
      scheduleProviderLimitAutoResume: (goalId, ctx) => {
        this.autoResumeContext = ctx;
        this.providerLimitAutoResume.schedule(goalId);
        this.status.refreshUi(ctx);
      },
    });
  }

  private createEventHandlers(): GoalRuntimeEventHandlers {
    return createGoalRuntimeEventHandlers({
      pi: this.pi,
      runtimeState: this.runtimeState,
      stateController: this.stateController,
      continuation: this.continuation,
      goalAccounting: this.goalAccounting,
      recoveryRuntime: this.recoveryRuntime,
      status: this.status,
      providerLimitAutoResume: this.providerLimitAutoResume,
      clearActiveAccounting: () => {
        this.clearActiveAccounting();
      },
      resetErrorRecovery: () => {
        this.resetErrorRecovery();
      },
      resumeGoalWithContinuation: (goalId, source, ctx) =>
        this.resumeGoalWithContinuation(goalId, source, ctx),
    });
  }

  private clearActiveAccounting(): void {
    const accounting = this.runtimeState.accounting;
    accounting.activeGoalId = null;
    accounting.lastAccountedAt = null;
    accounting.carriedMs = 0;
  }

  private resetErrorRecovery(): void {
    resetRecoveryMachine(this.runtimeState.recoveryState);
  }

  goalForDisplay(): ThreadGoal | null {
    return goalWithLiveUsage(
      this.persistence.getGoal(),
      this.runtimeState.accounting.activeGoalId,
      this.runtimeState.accounting.lastAccountedAt,
      this.now(),
    );
  }

  private resumeFromProviderLimit(goalId: string): boolean {
    const ctx = this.autoResumeContext;
    if (!ctx || !ctx.isIdle() || ctx.hasPendingMessages()) {
      return false;
    }
    this.resumeGoalWithContinuation(goalId, "runtime", ctx);
    return true;
  }

  resumeGoalWithContinuation(
    goalId: string,
    _source: GoalEntrySource,
    ctx: StatusContext,
  ): GoalResult {
    const result = updateGoalStatus(this.stateController.getGoal(), "active");
    if (!result.ok || !result.goal || result.goal.goalId !== goalId) {
      return result;
    }
    this.providerLimitAutoResume.clear();
    this.stateController.resumePausedGoal(ctx);
    const resumedGoal = this.stateController.getGoal();
    if (
      resumedGoal?.status === "active" &&
      resumedGoal.goalId === goalId &&
      !this.backgroundWait.isHolding()
    ) {
      this.pi.sendUserMessage(compactContinuationPrompt(resumedGoal), { deliverAs: "followUp" });
    }
    return result;
  }

  private notifyBackgroundWaitNotice(
    ctx: ExtensionContext,
    observation: ReturnType<ReturnType<typeof createBackgroundWait>["observe"]>,
  ): void {
    if (!observation.noticeDue) return;
    const waitingOn = describeBackgroundWait(observation.snapshot, this.now());
    if (waitingOn !== null) {
      ctx.ui.notify(`Goal still waiting on ${waitingOn}.`, "info");
    }
  }

  private reconcileBackgroundWait(reconcileOptions: { refreshUi: boolean }): void {
    const ctx = this.latestCtx;
    if (ctx === null) return;
    try {
      const observation = this.backgroundWait.observe();
      this.goalAccounting.syncAccounting(ctx);
      this.stateController.maybeFlushRuntimePersistence("runtime");
      this.notifyBackgroundWaitNotice(ctx, observation);
      if (observation.settled) {
        this.continuation.maybeContinueAfterCurrentEvent(ctx);
      }
      if (reconcileOptions.refreshUi) {
        this.status.refreshUi(ctx);
      }
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
    }
  }

  private handleBackgroundWorkChanged(change: BackgroundWorkChanged): void {
    const owner = this.recoveryOwnershipOwner;
    if (owner === undefined || change.rootSessionId !== owner) {
      return;
    }
    this.reconcileBackgroundWait({ refreshUi: true });
  }

  private emitStopReport(report: StopReport): void {
    try {
      this.pi.events.emit(STOP_CONTROL_REPORT_CHANNEL, report);
    } catch (error) {
      if (isStaleContextError(error)) return;
      throw error;
    }
  }

  private emitRevokeReports(
    requestId: string,
    acknowledgedDetail: string,
    outcome: { phase: "settled" | "failed"; detail: string },
  ): void {
    this.emitStopReport({
      requestId,
      participant: "goal",
      phase: "acknowledged",
      detail: acknowledgedDetail,
    });
    this.emitStopReport({ requestId, participant: "goal", ...outcome });
  }

  private pauseForRevoke(ctx: ExtensionContext, wasActive: boolean): void {
    this.providerLimitAutoResume.clear();
    if (wasActive) {
      this.goalAccounting.accountProgress(ctx);
      this.stateController.pauseForAbort(ctx, STOPPED_PAUSE_REASON);
    } else {
      this.status.refreshUi(ctx);
    }
  }

  private handleRevoke(request: RevokeRequest): void {
    const ctx = this.latestCtx;
    if (request.scope !== "all" || ctx === null) return;
    if (request.rootSessionId !== this.recoveryOwnershipOwner) return;
    const wasActive = this.stateController.getGoal()?.status === "active";
    try {
      this.pauseForRevoke(ctx, wasActive);
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
      this.emitRevokeReports(request.requestId, "not active", {
        phase: "failed",
        detail: "goal pause failed: session context is stale",
      });
      return;
    }
    const detail = wasActive ? "paused" : "not active";
    this.emitRevokeReports(request.requestId, detail, { phase: "settled", detail });
  }

  completeGoal(source: GoalEntrySource, ctx: ExtensionContext): GoalResult {
    this.providerLimitAutoResume.clear();
    this.goalAccounting.accountProgress(ctx);
    return this.stateController.completeGoal(source, ctx);
  }

  private applyAcceptedGoal(
    result: GoalResult,
    source: GoalEntrySource,
    ctx: StatusContext,
  ): GoalResult {
    if (!result.ok || !result.goal) {
      return result;
    }
    this.providerLimitAutoResume.clear();
    this.stateController.applyGoalTransition({ kind: "set", nextGoal: result.goal, source }, ctx);
    return { ...result, goal: this.stateController.getGoal() };
  }

  amendObjective(objective: string, amendedBy: GoalAmendedBy, ctx: StatusContext): GoalResult {
    this.goalAccounting.accountProgress(ctx);
    const result = amendGoalObjective(this.stateController.getGoal(), objective, amendedBy);
    return this.applyAcceptedGoal(result, amendedBy === "user" ? "command" : "tool", ctx);
  }

  amendObjectiveForAgent(objective: string, userRequest: string, ctx: StatusContext): GoalResult {
    const goal = this.stateController.getGoal();
    if (!goal || goal.status === "complete") {
      return amendGoalObjective(goal, objective, "agent");
    }
    if (!this.runtimeState.userInputs.matches(goal, userRequest)) {
      return { ok: false, message: OBJECTIVE_CHANGE_REJECTED, goal };
    }
    return this.amendObjective(objective, "agent", ctx);
  }

  pauseGoalForAgent(reason: string, ctx: StatusContext): GoalResult {
    this.goalAccounting.accountProgress(ctx);
    const result = updateGoalStatus(this.stateController.getGoal(), "paused", {
      pausedBy: "agent",
      reason,
    });
    return this.applyAcceptedGoal(result, "tool", ctx);
  }

  private subscribeRuntimeChannels(): void {
    this.unsubscribeRevoke ??= this.pi.events.on(STOP_CONTROL_REVOKE_CHANNEL, (data) => {
      if (isRevokeRequest(data)) this.handleRevoke(data);
    });
    this.unsubscribeBackgroundWork ??= this.pi.events.on(
      BACKGROUND_WORK_CHANGED_CHANNEL,
      (data) => {
        if (isBackgroundWorkChanged(data)) this.handleBackgroundWorkChanged(data);
      },
    );
  }

  startSession(ctx: ExtensionContext): void {
    this.latestCtx = ctx;
    this.recoveryOwnershipOwner = ownerSessionId(ctx);
    this.backgroundWait.reset();
    this.runtimeState.agentRunning = false;
    this.subscribeRuntimeChannels();
    this.recoveryOwnership.install();
    this.runtimeAccess.install(this.recoveryOwnershipOwner);
  }

  private releaseSession(): void {
    this.runtimeAccess.dispose();
    this.latestCtx = null;
    this.unsubscribeRevoke?.();
    this.unsubscribeRevoke = undefined;
    this.unsubscribeBackgroundWork?.();
    this.unsubscribeBackgroundWork = undefined;
    this.backgroundWait.reset();
  }

  private releaseRecoveryOwnership(): void {
    this.recoveryOwnership.dispose();
    this.recoveryOwnershipOwner = undefined;
  }

  controller(): GoalRuntimeController {
    const eventHandlers = this.eventHandlers;
    return {
      getGoalForDisplay: () => this.goalForDisplay(),
      getGoalStartTurnStrategy: () => goalStartTurnStrategy(this.runtimeState.recoveryState.phase),
      setGoal: (nextGoal, source, ctx) => {
        this.providerLimitAutoResume.clear();
        this.stateController.applyGoalTransition({ kind: "set", nextGoal, source }, ctx);
      },
      clearGoal: (source, ctx) => {
        this.providerLimitAutoResume.clear();
        this.stateController.applyGoalTransition({ kind: "clear", source }, ctx);
      },
      cancelProviderLimitAutoResume: (_goalId, ctx) => {
        this.providerLimitAutoResume.clear();
        this.status.refreshUi(ctx);
      },
      completeGoal: (source, ctx) => this.completeGoal(source, ctx),
      amendGoalObjective: (objective, amendedBy, ctx) =>
        this.amendObjective(objective, amendedBy, ctx),
      amendObjectiveForAgent: (objective, userRequest, ctx) =>
        this.amendObjectiveForAgent(objective, userRequest, ctx),
      pauseGoalForAgent: (reason, ctx) => this.pauseGoalForAgent(reason, ctx),
      resumeGoalWithContinuation: (goalId, source, ctx) =>
        this.resumeGoalWithContinuation(goalId, source, ctx),
      ...eventHandlers,
      onAgentStart: (event, ctx) => {
        this.latestCtx = ctx;
        return eventHandlers.onAgentStart(event, ctx);
      },
      onSessionStart: (event, ctx) => {
        this.startSession(ctx);
        return eventHandlers.onSessionStart(event, ctx);
      },
      onSessionShutdown: async (event, ctx) => {
        this.releaseSession();
        try {
          return await eventHandlers.onSessionShutdown(event, ctx);
        } finally {
          this.releaseRecoveryOwnership();
        }
      },
    };
  }
}

export function createGoalRuntimeController(
  pi: ExtensionAPI,
  options: GoalRuntimeControllerOptions = {},
): GoalRuntimeController {
  return new GoalRuntime(pi, options).controller();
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
