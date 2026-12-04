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

export function createSessionEventHandlers(deps: GoalRuntimeSessionHandlerContext) {
  const {
    runtimeState,
    stateController,
    continuation,
    goalAccounting,
    recoveryRuntime,
    status,
    resetErrorRecovery,
  } = deps;

  const schedulePostCompactContinuationFallback = (
    ctx: ExtensionContext,
    options: { clearHostOverflowRecovery: boolean },
  ): void => {
    const fallbackOptions = {
      turnIndex: runtimeState.currentTurnIndex,
      agentRunSequence: runtimeState.agentRunSequence,
    };
    continuation.maybeContinueAfterPostCompactFallback(
      ctx,
      options.clearHostOverflowRecovery
        ? {
            ...fallbackOptions,
            prepareContinuation: () => clearHostOverflowRecoveryForContinuation(deps, ctx),
          }
        : fallbackOptions,
    );
  };

  const afterCompaction = (ctx: ExtensionContext, willRetry: boolean): void => {
    if (runStaleQueuedWorkPlan(runtimeState.staleQueuedWorkGuard.planSessionCompact(), ctx, deps)) {
      return;
    }

    const activeGoal = stateController.getGoal();
    if (activeGoal?.status === "active") {
      continuation.clearContinuationStateFor(activeGoal.goalId);
    }
    stateController.flushGoalPersistence("runtime");
    const wasRecoveringFromHostOverflow = recoveryPhaseBlocksContinuation(
      runtimeState.recoveryState.phase,
    );
    recoveryRuntime.onSessionCompact();
    status.refreshUi(ctx);
    if (willRetry) {
      schedulePostCompactContinuationFallback(ctx, {
        clearHostOverflowRecovery: wasRecoveringFromHostOverflow,
      });
      continuation.requestCompactionContext(ctx, { deferUntilIdle: true });
      return;
    }
    if (
      recoveryPhaseBlocksContinuation(runtimeState.recoveryState.phase) &&
      wasRecoveringFromHostOverflow
    ) {
      schedulePostCompactContinuationFallback(ctx, { clearHostOverflowRecovery: true });
      continuation.requestCompactionContext(ctx, { deferUntilIdle: true });
      return;
    }
    continuation.requestCompactionContext(ctx, { deferUntilIdle: false });
  };

  let adoptionSubscription: { readonly sessionId: string; readonly stop: () => void } | undefined;
  const handledEntryIds = new Set<string>();

  const afterCompactionOnce = (entryId: string, ctx: ExtensionContext, willRetry: boolean) => {
    if (handledEntryIds.has(entryId)) return;
    handledEntryIds.add(entryId);
    afterCompaction(ctx, willRetry);
  };

  const stopAdoptionRelay = (): void => {
    const current = adoptionSubscription;
    adoptionSubscription = undefined;
    handledEntryIds.clear();
    current?.stop();
  };

  const startAdoptionRelay = (ctx: ExtensionContext): void => {
    stopAdoptionRelay();
    const signal = resolveAdoptionSignal();
    if (signal === undefined) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const listener: AdoptionListener = (notice, noticeCtx) => {
      if (adoptionSubscription?.sessionId !== sessionId) return;
      if (!isAdoptionNotice(notice) || notice.sessionId !== sessionId) return;
      if (notice.route === "recovered") return;
      afterCompactionOnce(notice.committedEntryId, noticeCtx, false);
    };
    const unsubscribe = signal.subscribe(listener);
    if (!isUnsubscribe(unsubscribe)) return;
    adoptionSubscription = { sessionId, stop: () => unsubscribe() };
  };

  let sessionGeneration = 0;

  return {
    onSessionStart: (async (event, ctx) => {
      const generation = ++sessionGeneration;
      const isCurrent = (): boolean => generation === sessionGeneration;
      startAdoptionRelay(ctx);
      continuation.clearPostCompactContinuationFallback();
      continuation.clearCompactionContext();
      deps.providerLimitAutoResume.clear();
      runtimeState.userInputs.clear();
      stateController.reloadFromSession(ctx);
      goalAccounting.beginAccounting();
      if (await confirmPausedGoalResume(deps, event, ctx, isCurrent)) return;
      if (!isCurrent()) return;
      continuation.maybeContinue(ctx);
    }) satisfies ExtensionHandler<SessionStartEvent>,

    onSessionTree: (async (_event, ctx) => {
      continuation.clearPostCompactContinuationFallback();
      continuation.clearCompactionContext();
      deps.providerLimitAutoResume.clear();
      runtimeState.userInputs.clear();
      stateController.reloadFromSession(ctx);
      goalAccounting.beginAccounting();
      continuation.maybeContinue(ctx);
    }) satisfies ExtensionHandler<SessionTreeEvent>,

    onSessionBeforeCompact: (async (_event, ctx) => {
      if (
        runStaleQueuedWorkPlan(
          runtimeState.staleQueuedWorkGuard.planSessionBeforeCompact(),
          ctx,
          deps,
        )
      ) {
        return;
      }

      goalAccounting.accountProgress(ctx);
      stateController.flushGoalPersistence("runtime");
    }) satisfies ExtensionHandler<SessionBeforeCompactEvent>,

    onSessionCompact: (async (event, ctx) => {
      if (adoptionSubscription === undefined) afterCompaction(ctx, event.willRetry);
      else afterCompactionOnce(event.compactionEntry.id, ctx, event.willRetry);
    }) satisfies ExtensionHandler<SessionCompactEvent>,

    onSessionShutdown: (async (_event, ctx) => {
      sessionGeneration++;
      stopAdoptionRelay();
      continuation.clearPostCompactContinuationFallback();
      continuation.clearCompactionContext();
      deps.providerLimitAutoResume.clear();
      continuation.clearPassthroughContinuationInput();
      continuation.clearContinuationTimer();
      applyStaleQueuedWorkEffects(
        runtimeState.staleQueuedWorkGuard.planSessionShutdown().effects,
        ctx,
        deps,
      );

      goalAccounting.accountProgress(ctx);
      stateController.flushGoalPersistence("runtime");
      if (hasPendingRecoveryAttention(deps)) {
        pauseForPendingRecoveryShutdown(ctx, deps);
      } else {
        resetErrorRecovery();
      }
      status.stopStatusRefresh();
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
