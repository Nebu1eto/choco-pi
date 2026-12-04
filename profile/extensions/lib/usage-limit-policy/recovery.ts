import { formatProviderLabel } from "../../../../packages/choco-pi-ui/extensions/zentui/model-display.ts";
import { isStaleContextError } from "../lifecycle.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { RuntimeValue } from "../runtime-values.ts";
import {
  scopeNote,
  USAGE_LIMIT_PENDING_ENTRY,
  USAGE_LIMIT_RESOLVED_ENTRY,
  type UsageLimitClassification,
  type UsageLimitPendingEntry,
  type UsageLimitResolvedEntry,
} from "../usage-limit-contract.ts";
import { formatReset, latestUnresolvedPending, modelKey, notify } from "./helpers.ts";
import {
  DEFAULT_ACCOUNT_ID,
  MAX_WAIT_MS,
  POLL_INTERVAL_MS,
  POLL_LIMIT_MS,
  REPLAY_GRACE_MS,
  RESET_MARGIN_MS,
  RESUME_MESSAGE,
  USAGE_LIMIT_MESSAGE_TYPE,
  type ControllerState,
  type OwnerSession,
  type Recovery,
  type UsageLimitControllerDeps,
  type UsageLimitHost,
  type UsageLimitHostContext,
  type UsageLimitModel,
} from "./types.ts";

export type RecoveryManager<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = {
  interrupt(): void;
  isCurrent(sessionId: string, generation: number): boolean;
  isCurrentRecovery(recovery: Recovery): boolean;
  resetBudgets(): void;
  resolveRecovery(recovery: Recovery, outcome: UsageLimitResolvedEntry["outcome"]): void;
  cancelRecovery(sessionId?: string): void;
  invalidate(): void;
  accountIdFor(session: OwnerSession<C>, provider: string): string;
  lookupAccountId(session: OwnerSession<C>, provider: string): Promise<void>;
  closeLimitedAccount(
    session: OwnerSession<C>,
    classification: UsageLimitClassification,
    untilMs: number,
  ): void;
  sendContinuation(content: string): void;
  notifyLimit(ctx: C, classification: UsageLimitClassification, suffix: string): void;
  writePending(
    session: OwnerSession<C>,
    classification: UsageLimitClassification,
    attempts: number,
    branchEntryId: string | undefined,
  ): { recoveryId: string; accountId: string };
  arm(
    session: OwnerSession<C>,
    classification: UsageLimitClassification,
    armedModel: string,
    attempts: number,
    branchEntryId: string | undefined,
  ): void;
  replay(session: OwnerSession<C>, ctx: C): Promise<void>;
};

type PendingWrite = { recoveryId: string; accountId: string };

type RecoveryCore<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = {
  pi: UsageLimitHost<M, C>;
  deps: UsageLimitControllerDeps<C>;
  state: ControllerState<M, C>;
};

function isCurrentSession<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  state: ControllerState<M, C>,
  sessionId: string,
  generation: number,
): boolean {
  return state.generation === generation && state.session?.sessionId === sessionId;
}

function isCurrentRecoveryOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  state: ControllerState<M, C>,
  recovery: Recovery,
): boolean {
  return (
    state.recovery === recovery && isCurrentSession(state, recovery.sessionId, recovery.generation)
  );
}

function resetBudgetsOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  state: ControllerState<M, C>,
): void {
  state.fallbackSwitches = 0;
  state.resumeAttempts = 0;
}

function resolveRecoveryOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  recovery: Recovery,
  outcome: UsageLimitResolvedEntry["outcome"],
): void {
  recovery.timer?.cancel();
  recovery.timer = undefined;
  if (core.state.recovery === recovery) core.state.recovery = undefined;
  if (recovery.resolved) return;
  recovery.resolved = true;
  const entry: UsageLimitResolvedEntry = { recoveryId: recovery.recoveryId, outcome };
  core.pi.appendEntry(USAGE_LIMIT_RESOLVED_ENTRY, entry);
}

function cancelRecoveryOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  sessionId: string | undefined,
): void {
  const recovery = core.state.recovery;
  if (!recovery) return;
  if (sessionId === recovery.sessionId) {
    resolveRecoveryOf(core, recovery, "cancelled");
    return;
  }
  recovery.timer?.cancel();
  core.state.recovery = undefined;
}

function invalidateState<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  state: ControllerState<M, C>,
): void {
  state.operation += 1;
  state.generation += 1;
  const recovery = state.recovery;
  recovery?.timer?.cancel();
  state.recovery = undefined;
  state.session?.unregister();
  state.session = undefined;
  state.handledEntryId = undefined;
  state.selfSelecting = undefined;
  state.inFlightSwitch = undefined;
  state.ownTurnPending = false;
  resetBudgetsOf(state);
}

function accountIdOf<C>(session: OwnerSession<C>, provider: string): string {
  return session.accountIds.get(provider) ?? DEFAULT_ACCOUNT_ID;
}

function lookupAccountIdOf<C>(
  deps: UsageLimitControllerDeps<C>,
  session: OwnerSession<C>,
  provider: string,
): Promise<void> {
  const existing = session.accountLookups.get(provider);
  if (existing) return existing;
  const { ctx } = session;
  const forget = (): void => {
    if (session.accountLookups.get(provider) === lookup) session.accountLookups.delete(provider);
  };
  const lookup: Promise<void> = Promise.resolve()
    .then(() => deps.lookupAccountId(ctx, provider))
    .then((accountId) => {
      if (accountId === undefined) forget();
      else session.accountIds.set(provider, accountId);
    }, forget);
  session.accountLookups.set(provider, lookup);
  return lookup;
}

function closeLimitedAccountOf<C>(
  session: OwnerSession<C>,
  classification: UsageLimitClassification,
  untilMs: number,
): void {
  const accountIds = new Set([accountIdOf(session, classification.provider)]);
  if (classification.accountId !== undefined) accountIds.add(classification.accountId);
  for (const accountId of accountIds) {
    session.policy.closeProvider(classification.provider, accountId, untilMs, classification.scope);
  }
}

function sendContinuationOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  content: string,
): void {
  core.state.ownTurnPending = true;
  try {
    core.pi.sendMessage(
      { customType: USAGE_LIMIT_MESSAGE_TYPE, content, display: true },
      { triggerTurn: true },
    );
  } catch (error) {
    core.state.ownTurnPending = false;
    throw error;
  }
}

function reportTimerFailure<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  recovery: Recovery,
  error: RuntimeValue,
): void {
  if (isStaleContextError(error)) return;
  const session = core.state.session;
  if (!session || !isCurrentRecoveryOf(core.state, recovery)) return;
  try {
    const reason = errorMessage(error);
    notify(session.ctx, `Usage-limit auto-resume stopped: ${reason}`, "error");
    resolveRecoveryOf(core, recovery, "cancelled");
  } catch (reportError) {
    if (!isStaleContextError(reportError)) throw reportError;
  }
}

function exhaust<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  recovery: Recovery,
): void {
  resolveRecoveryOf(core, recovery, "exhausted");
  core.state.resumeAttempts = 0;
  notify(
    session.ctx,
    `${formatProviderLabel(recovery.classification.provider)} usage limit did not reset in time; auto-resume stopped. Use /model to switch.`,
    "warning",
  );
}

function scheduleWake<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  recovery: Recovery,
): void {
  const now = core.deps.now();
  if (recovery.resetAt !== undefined && recovery.resetAt > now) {
    recovery.pollDeadline = undefined;
    scheduleWakeIn(core, recovery, Math.min(recovery.resetAt + RESET_MARGIN_MS - now, MAX_WAIT_MS));
    return;
  }
  recovery.pollDeadline ??= now + POLL_LIMIT_MS;
  if (now >= recovery.pollDeadline) {
    recovery.timer?.cancel();
    recovery.timer = undefined;
    exhaust(core, session, recovery);
    return;
  }
  scheduleWakeIn(core, recovery, Math.min(POLL_INTERVAL_MS, recovery.pollDeadline - now));
}

function scheduleWakeIn<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  recovery: Recovery,
  delay: number,
): void {
  recovery.timer?.cancel();
  recovery.timer = undefined;
  recovery.timer = core.deps.schedule(() => {
    recovery.timer = undefined;
    wake(core, recovery).catch((cause: unknown) => {
      reportTimerFailure(core, recovery, cause);
    });
  }, delay);
}

function pollAgain<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  recovery: Recovery,
): void {
  recovery.resetAt = undefined;
  scheduleWake(core, session, recovery);
}

function isQuiet(
  ctx: Pick<UsageLimitHostContext<UsageLimitModel>, "isIdle" | "hasPendingMessages">,
): boolean {
  return ctx.isIdle() && !ctx.hasPendingMessages();
}

function settleStaleWake<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  recovery: Recovery,
): boolean {
  const { ctx } = session;
  if (ctx.sessionManager.getSessionId() !== recovery.sessionId) {
    core.state.recovery = undefined;
    return true;
  }
  if (modelKey(ctx.model) !== recovery.modelKey) {
    resolveRecoveryOf(core, recovery, "cancelled");
    return true;
  }
  if (!isQuiet(ctx)) {
    pollAgain(core, session, recovery);
    return true;
  }
  return false;
}

async function wake<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  recovery: Recovery,
): Promise<void> {
  const { state, deps } = core;
  const session = state.session;
  if (!session || !isCurrentRecoveryOf(state, recovery)) return;
  const operation = state.operation;
  const live = (): boolean => isCurrentRecoveryOf(state, recovery) && state.operation === operation;
  const { ctx, policy } = session;
  if (settleStaleWake(core, session, recovery)) return;
  const preference = await policy.preference();
  if (!live()) return;
  if (preference !== "auto-resume") {
    resolveRecoveryOf(core, recovery, "cancelled");
    return;
  }
  const corroborated = await policy.corroborate({
    ...recovery.classification,
    resetAt: recovery.resetAt,
  });
  if (!live()) return;
  if (!corroborated.ready) {
    const resetAt = corroborated.classification.resetAt;
    recovery.resetAt = resetAt !== undefined && resetAt > deps.now() ? resetAt : undefined;
    scheduleWake(core, session, recovery);
    return;
  }
  if (!isQuiet(ctx) || modelKey(ctx.model) !== recovery.modelKey) {
    pollAgain(core, session, recovery);
    return;
  }
  resolveRecoveryOf(core, recovery, "continued");
  sendContinuationOf(core, RESUME_MESSAGE);
}

function writePendingOf<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  classification: UsageLimitClassification,
  attempts: number,
  branchEntryId: string | undefined,
): PendingWrite {
  const recoveryId = core.deps.createId();
  const accountId = classification.accountId ?? accountIdOf(session, classification.provider);
  const pending: UsageLimitPendingEntry = {
    recoveryId,
    modelId: classification.modelId,
    provider: classification.provider,
    accountId,
    attempts,
    sessionId: session.sessionId,
  };
  if (classification.resetAt !== undefined) pending.resetAt = classification.resetAt;
  if (branchEntryId !== undefined) pending.branchEntryId = branchEntryId;
  core.pi.appendEntry(USAGE_LIMIT_PENDING_ENTRY, pending);
  return { recoveryId, accountId };
}

function armRecovery<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  classification: UsageLimitClassification,
  armedModel: string,
  attempts: number,
  branchEntryId: string | undefined,
): void {
  const { recoveryId, accountId } = writePendingOf(
    core,
    session,
    classification,
    attempts,
    branchEntryId,
  );
  const recovery: Recovery = {
    recoveryId,
    sessionId: session.sessionId,
    generation: session.generation,
    modelKey: armedModel,
    mode: "auto-resume",
    classification,
    accountId,
    attempts,
  };
  if (classification.resetAt !== undefined) recovery.resetAt = classification.resetAt;
  core.state.recovery = recovery;
  core.state.resumeAttempts = attempts;
  scheduleWake(core, session, recovery);
}

function notifyLimitOf<C extends UsageLimitHostContext<UsageLimitModel>>(
  deps: UsageLimitControllerDeps<C>,
  ctx: C,
  classification: UsageLimitClassification,
  suffix: string,
): void {
  notify(
    ctx,
    `${formatProviderLabel(classification.provider)} ${classification.kind} limit reached${scopeNote(
      classification.scope,
    )}; resets ${formatReset(classification.resetAt, deps.now())}. ${suffix}`,
    "warning",
  );
}

function replayedRecovery<C>(session: OwnerSession<C>, pending: UsageLimitPendingEntry): Recovery {
  const classification: UsageLimitClassification = {
    kind: "quota",
    provider: pending.provider,
    modelId: pending.modelId,
    accountId: pending.accountId,
    confidence: "inferred",
    sessionId: session.sessionId,
  };
  if (pending.resetAt !== undefined) classification.resetAt = pending.resetAt;
  return {
    recoveryId: pending.recoveryId,
    sessionId: session.sessionId,
    generation: session.generation,
    modelKey: `${pending.provider}/${pending.modelId}`,
    mode: "auto-resume",
    classification,
    accountId: pending.accountId,
    attempts: pending.attempts,
  };
}

async function replayPending<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  core: RecoveryCore<M, C>,
  session: OwnerSession<C>,
  ctx: C,
): Promise<void> {
  const record = latestUnresolvedPending(ctx.sessionManager.getBranch());
  if (!record) return;
  const { pending, recordedAt } = record;
  if (pending.sessionId !== undefined && pending.sessionId !== session.sessionId) return;
  const recovery = replayedRecovery(session, pending);
  core.state.recovery = recovery;
  core.state.resumeAttempts = pending.attempts;
  const now = core.deps.now();
  if (pending.resetAt !== undefined && pending.resetAt > now) {
    recovery.resetAt = pending.resetAt;
    scheduleWake(core, session, recovery);
  } else {
    const pollStart = pending.resetAt ?? recordedAt;
    if (pollStart !== undefined) recovery.pollDeadline = pollStart + POLL_LIMIT_MS;
    scheduleWakeIn(core, recovery, REPLAY_GRACE_MS);
  }
  const preference = await session.policy.preference();
  if (!isCurrentRecoveryOf(core.state, recovery)) return;
  if (preference !== "auto-resume") resolveRecoveryOf(core, recovery, "cancelled");
}

export function createRecoveryManager<
  M extends UsageLimitModel,
  C extends UsageLimitHostContext<M>,
>(
  pi: UsageLimitHost<M, C>,
  deps: UsageLimitControllerDeps<C>,
  state: ControllerState<M, C>,
): RecoveryManager<M, C> {
  const core: RecoveryCore<M, C> = { pi, deps, state };
  return {
    interrupt: () => {
      state.operation += 1;
    },
    isCurrent: (sessionId, generation) => isCurrentSession(state, sessionId, generation),
    isCurrentRecovery: (recovery) => isCurrentRecoveryOf(state, recovery),
    resetBudgets: () => {
      resetBudgetsOf(state);
    },
    resolveRecovery: (recovery, outcome) => {
      resolveRecoveryOf(core, recovery, outcome);
    },
    cancelRecovery: (sessionId = state.session?.sessionId) => {
      cancelRecoveryOf(core, sessionId);
    },
    invalidate: () => {
      invalidateState(state);
    },
    accountIdFor: accountIdOf,
    lookupAccountId: (session, provider) => lookupAccountIdOf(deps, session, provider),
    closeLimitedAccount: closeLimitedAccountOf,
    sendContinuation: (content) => {
      sendContinuationOf(core, content);
    },
    notifyLimit: (ctx, classification, suffix) => {
      notifyLimitOf(deps, ctx, classification, suffix);
    },
    writePending: (session, classification, attempts, branchEntryId) =>
      writePendingOf(core, session, classification, attempts, branchEntryId),
    arm: (session, classification, armedModel, attempts, branchEntryId) => {
      armRecovery(core, session, classification, armedModel, attempts, branchEntryId);
    },
    replay: (session, ctx) => replayPending(core, session, ctx),
  };
}
