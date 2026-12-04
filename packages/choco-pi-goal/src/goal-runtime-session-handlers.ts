import type {
  ExtensionContext,
  ExtensionHandler,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { compile, lit, obj, str, unknown, type Static } from "@earendil-works/pi-schema";

import {
  clearActiveHostOverflowRecovery,
  recoveryPhaseBlocksContinuation,
} from "./recovery-machine.ts";
import { isRecoveryPendingAttention, reasonFromRecoveryPendingAttention } from "./recovery.ts";
import { applyStaleQueuedWorkEffects, runStaleQueuedWorkPlan } from "./goal-runtime-event-utils.ts";
import type { GoalRuntimeSessionHandlerContext } from "./goal-runtime-event-handler-types.ts";
import type { GoalRecoveryMachineState } from "./recovery-machine.ts";
import type { ThreadGoal } from "./types.ts";

const BACKGROUND_ADOPTION_SIGNAL = Symbol.for("choco-pi:compaction-background-adoption");
const hasAdoptionSignalMembers = compile(
  obj({ version: lit(1), subscribe: unknown() }, { open: true }),
).check;
const AdoptionNoticeSchema = obj(
  {
    sessionId: str({ minLength: 1 }),
    committedEntryId: str({ minLength: 1 }),
    route: str(),
  },
  { open: true },
);
const isAdoptionNotice = compile(AdoptionNoticeSchema).check;

type AdoptionNotice = Static<typeof AdoptionNoticeSchema>;
type AdoptionListener = (notice: AdoptionNotice, ctx: ExtensionContext) => void;
interface AdoptionSignal {
  subscribe(listener: AdoptionListener): () => void;
}

function isAdoptionSignal<T>(value: T): value is T & AdoptionSignal {
  return hasAdoptionSignalMembers(value) && value.subscribe instanceof Function;
}

function isUnsubscribe<T>(value: T): value is T & (() => void) {
  return value instanceof Function;
}

function resolveAdoptionSignal(): AdoptionSignal | undefined {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BACKGROUND_ADOPTION_SIGNAL,
  )?.value;
  return isAdoptionSignal(found) ? found : undefined;
}

type Deps = GoalRuntimeSessionHandlerContext;

function schedulePostCompactContinuationFallback(
  deps: Deps,
  ctx: ExtensionContext,
  options: { clearHostOverflowRecovery: boolean },
): void {
  const fallbackOptions = {
    turnIndex: deps.runtimeState.currentTurnIndex,
    agentRunSequence: deps.runtimeState.agentRunSequence,
  };
  deps.continuation.maybeContinueAfterPostCompactFallback(
    ctx,
    options.clearHostOverflowRecovery
      ? {
          ...fallbackOptions,
          prepareContinuation: () => clearHostOverflowRecoveryForContinuation(deps, ctx),
        }
      : fallbackOptions,
  );
}

function settleCompactedGoal(deps: Deps, ctx: ExtensionContext): boolean {
  const { runtimeState, stateController } = deps;
  const activeGoal = stateController.getGoal();
  if (activeGoal?.status === "active") {
    deps.continuation.clearContinuationStateFor(activeGoal.goalId);
  }
  stateController.flushGoalPersistence("runtime");
  const wasRecoveringFromHostOverflow = recoveryPhaseBlocksContinuation(
    runtimeState.recoveryState.phase,
  );
  deps.recoveryRuntime.onSessionCompact();
  deps.status.refreshUi(ctx);
  return wasRecoveringFromHostOverflow;
}

function requestPostCompactionWork(
  deps: Deps,
  ctx: ExtensionContext,
  willRetry: boolean,
  wasRecoveringFromHostOverflow: boolean,
): void {
  const { continuation } = deps;
  if (willRetry) {
    schedulePostCompactContinuationFallback(deps, ctx, {
      clearHostOverflowRecovery: wasRecoveringFromHostOverflow,
    });
    continuation.requestCompactionContext(ctx, { deferUntilIdle: true });
    return;
  }
  if (
    recoveryPhaseBlocksContinuation(deps.runtimeState.recoveryState.phase) &&
    wasRecoveringFromHostOverflow
  ) {
    schedulePostCompactContinuationFallback(deps, ctx, { clearHostOverflowRecovery: true });
    continuation.requestCompactionContext(ctx, { deferUntilIdle: true });
    return;
  }
  continuation.requestCompactionContext(ctx, { deferUntilIdle: false });
}

function afterCompaction(deps: Deps, ctx: ExtensionContext, willRetry: boolean): void {
  if (
    runStaleQueuedWorkPlan(deps.runtimeState.staleQueuedWorkGuard.planSessionCompact(), ctx, deps)
  ) {
    return;
  }
  const wasRecoveringFromHostOverflow = settleCompactedGoal(deps, ctx);
  requestPostCompactionWork(deps, ctx, willRetry, wasRecoveringFromHostOverflow);
}

class AdoptionRelay {
  private readonly deps: Deps;
  private subscription: { readonly sessionId: string; readonly stop: () => void } | undefined;
  private readonly handledEntryIds = new Set<string>();

  constructor(deps: Deps) {
    this.deps = deps;
  }

  private afterCompactionOnce(entryId: string, ctx: ExtensionContext, willRetry: boolean): void {
    if (this.handledEntryIds.has(entryId)) return;
    this.handledEntryIds.add(entryId);
    afterCompaction(this.deps, ctx, willRetry);
  }

  stop(): void {
    const current = this.subscription;
    this.subscription = undefined;
    this.handledEntryIds.clear();
    current?.stop();
  }

  start(ctx: ExtensionContext): void {
    this.stop();
    const signal = resolveAdoptionSignal();
    if (signal === undefined) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const listener: AdoptionListener = (notice, noticeCtx) => {
      if (this.subscription?.sessionId !== sessionId) return;
      if (!isAdoptionNotice(notice) || notice.sessionId !== sessionId) return;
      if (notice.route === "recovered") return;
      this.afterCompactionOnce(notice.committedEntryId, noticeCtx, false);
    };
    const unsubscribe = signal.subscribe(listener);
    if (!isUnsubscribe(unsubscribe)) return;
    this.subscription = {
      sessionId,
      stop: () => {
        unsubscribe();
      },
    };
  }

  onSessionCompact(event: SessionCompactEvent, ctx: ExtensionContext): void {
    if (this.subscription === undefined) afterCompaction(this.deps, ctx, event.willRetry);
    else this.afterCompactionOnce(event.compactionEntry.id, ctx, event.willRetry);
  }
}

function reloadSessionGoal(deps: Deps, ctx: ExtensionContext): void {
  deps.continuation.clearPostCompactContinuationFallback();
  deps.continuation.clearCompactionContext();
  deps.providerLimitAutoResume.clear();
  deps.runtimeState.userInputs.clear();
  deps.stateController.reloadFromSession(ctx);
  deps.goalAccounting.beginAccounting();
}

function prepareForCompaction(deps: Deps, ctx: ExtensionContext): void {
  if (
    runStaleQueuedWorkPlan(
      deps.runtimeState.staleQueuedWorkGuard.planSessionBeforeCompact(),
      ctx,
      deps,
    )
  ) {
    return;
  }

  deps.goalAccounting.accountProgress(ctx);
  deps.stateController.flushGoalPersistence("runtime");
}

function shutdownSessionGoal(deps: Deps, ctx: ExtensionContext): void {
  const { continuation } = deps;
  continuation.clearPostCompactContinuationFallback();
  continuation.clearCompactionContext();
  deps.providerLimitAutoResume.clear();
  continuation.clearPassthroughContinuationInput();
  continuation.clearContinuationTimer();
  applyStaleQueuedWorkEffects(
    deps.runtimeState.staleQueuedWorkGuard.planSessionShutdown().effects,
    ctx,
    deps,
  );

  deps.goalAccounting.accountProgress(ctx);
  deps.stateController.flushGoalPersistence("runtime");
  if (hasPendingRecoveryAttention(deps)) {
    pauseForPendingRecoveryShutdown(ctx, deps);
  } else {
    deps.resetErrorRecovery();
  }
  deps.status.stopStatusRefresh();
}

export function createSessionEventHandlers(deps: GoalRuntimeSessionHandlerContext) {
  const adoptionRelay = new AdoptionRelay(deps);
  let sessionGeneration = 0;

  return {
    onSessionStart: (async (event, ctx) => {
      const generation = ++sessionGeneration;
      const isCurrent = (): boolean => generation === sessionGeneration;
      adoptionRelay.start(ctx);
      reloadSessionGoal(deps, ctx);
      if (await confirmPausedGoalResume(deps, event, ctx, isCurrent)) return;
      if (!isCurrent()) return;
      deps.continuation.maybeContinue(ctx);
    }) satisfies ExtensionHandler<SessionStartEvent>,

    onSessionTree: ((_event, ctx) => {
      reloadSessionGoal(deps, ctx);
      deps.continuation.maybeContinue(ctx);
    }) satisfies ExtensionHandler<SessionTreeEvent>,

    onSessionBeforeCompact: ((_event, ctx) => {
      prepareForCompaction(deps, ctx);
    }) satisfies ExtensionHandler<SessionBeforeCompactEvent>,

    onSessionCompact: ((event, ctx) => {
      adoptionRelay.onSessionCompact(event, ctx);
    }) satisfies ExtensionHandler<SessionCompactEvent>,

    onSessionShutdown: ((_event, ctx) => {
      sessionGeneration++;
      adoptionRelay.stop();
      shutdownSessionGoal(deps, ctx);
    }) satisfies ExtensionHandler<SessionShutdownEvent>,
  };
}

function clearHostOverflowRecoveryForContinuation(
  { runtimeState, status }: GoalRuntimeSessionHandlerContext,
  ctx: ExtensionContext,
): boolean {
  if (!recoveryPhaseBlocksContinuation(runtimeState.recoveryState.phase)) {
    return false;
  }
  clearActiveHostOverflowRecovery(runtimeState.recoveryState);
  status.refreshUi(ctx);
  return true;
}

async function confirmPausedGoalResume(
  { stateController, goalAccounting, resumeGoalWithContinuation }: GoalRuntimeSessionHandlerContext,
  event: SessionStartEvent,
  ctx: ExtensionContext,
  isCurrent: () => boolean,
): Promise<boolean> {
  const goal = stateController.getGoal();
  const pausedGoal = goal?.status === "paused" ? goal : null;
  if (event.reason !== "resume" || !pausedGoal || !ctx.hasUI) return false;
  const shouldResume = await ctx.ui.confirm("Resume paused goal?", `Goal: ${pausedGoal.objective}`);
  if (!shouldResume || !isCurrent()) return false;
  resumeGoalWithContinuation(pausedGoal.goalId, "runtime", ctx);
  goalAccounting.beginAccounting();
  return true;
}

interface PendingRecoveryShutdownContext {
  recoveryState: Pick<GoalRecoveryMachineState, "attention">;
  getGoal: () => ThreadGoal | null;
}

export function pendingRecoveryShutdownReason({
  recoveryState,
  getGoal,
}: PendingRecoveryShutdownContext): string | null {
  const goal = getGoal();
  if (goal?.status !== "active" || !isRecoveryPendingAttention(recoveryState.attention)) {
    return null;
  }
  return reasonFromRecoveryPendingAttention(recoveryState.attention);
}

function hasPendingRecoveryAttention({
  runtimeState,
  stateController,
}: GoalRuntimeSessionHandlerContext): boolean {
  return (
    pendingRecoveryShutdownReason({
      recoveryState: runtimeState.recoveryState,
      getGoal: stateController.getGoal,
    }) !== null
  );
}

function pauseForPendingRecoveryShutdown(
  ctx: ExtensionContext,
  deps: GoalRuntimeSessionHandlerContext,
): void {
  const { runtimeState, stateController } = deps;
  const reason = pendingRecoveryShutdownReason({
    recoveryState: runtimeState.recoveryState,
    getGoal: stateController.getGoal,
  });
  if (!reason) {
    return;
  }

  stateController.applyGoalTransition(
    {
      kind: "recovery_shutdown_pause",
      recoveryReason: reason,
    },
    ctx,
  );
}
