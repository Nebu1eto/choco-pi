import { formatProviderLabel } from "../../../../packages/choco-pi-ui/extensions/zentui/model-display.ts";
import {
  USAGE_LIMIT_RESOLVED_ENTRY,
  type UsageLimitClassification,
  type UsageLimitResolvedEntry,
} from "../usage-limit-contract.ts";
import { switchToFallback } from "./fallback-switch.ts";
import {
  hasCapacity,
  isInterruptedByLimit,
  isSuccessfulStop,
  lastAssistantTurn,
  modelKey,
  notify,
} from "./helpers.ts";
import type { RecoveryManager } from "./recovery.ts";
import {
  DEFAULT_CLOSE_MS,
  MAX_RESUME_ATTEMPTS,
  type ControllerState,
  type ModelRef,
  type UsageLimitControllerDeps,
  type UsageLimitHost,
  type UsageLimitHostContext,
  type UsageLimitModel,
} from "./types.ts";

type SettleSession<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = NonNullable<
  ControllerState<M, C>["session"]
>;

type SettlePolicy<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = SettleSession<
  M,
  C
>["policy"];

type SettleScope<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = {
  pi: UsageLimitHost<M, C>;
  deps: UsageLimitControllerDeps<C>;
  state: ControllerState<M, C>;
  recovery: RecoveryManager<M, C>;
  session: SettleSession<M, C>;
  sessionId: string;
  policy: SettlePolicy<M, C>;
  ctx: C;
  live: () => boolean;
};

type LimitTurn = NonNullable<ReturnType<typeof lastAssistantTurn>>;

type ConfirmedLimit<M extends UsageLimitModel, C extends UsageLimitHostContext<M>> = {
  preference: Awaited<ReturnType<SettlePolicy<M, C>["preference"]>>;
  classification: UsageLimitClassification;
  evidence: Awaited<ReturnType<SettlePolicy<M, C>["corroborate"]>>["evidence"];
};

async function settleArmedRecovery<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  armed: NonNullable<ControllerState<M, C>["recovery"]>,
): Promise<void> {
  const preference = await scope.policy.preference();
  if (!scope.live()) return;
  if (preference !== "auto-resume" && scope.state.recovery === armed) {
    scope.recovery.resolveRecovery(armed, "cancelled");
  }
}

function classifyTurn<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  turn: LimitTurn,
): UsageLimitClassification | undefined {
  const { state, recovery, policy } = scope;
  const { message } = turn;
  if (isSuccessfulStop(message)) {
    state.handledEntryId = turn.entryId;
    recovery.resetBudgets();
    policy.reopen(
      message.provider,
      recovery.accountIdFor(scope.session, message.provider),
      message.timestamp,
      message.model,
    );
    return undefined;
  }
  if (!isInterruptedByLimit(message)) return undefined;
  state.handledEntryId = turn.entryId;
  const rawClassified = policy.classify({
    provider: message.provider,
    modelId: message.model,
    errorMessage: message.errorMessage ?? "",
  });
  if (!rawClassified || rawClassified.kind === "transient") return undefined;
  return { ...rawClassified, sessionId: scope.sessionId };
}

async function confirmLimit<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  classified: UsageLimitClassification,
): Promise<ConfirmedLimit<M, C> | undefined> {
  const { policy, recovery, session, live } = scope;
  const preference = await policy.preference();
  if (!live()) return undefined;
  const corroborated = await policy.corroborate(classified);
  if (!live()) return undefined;
  const { classification, evidence } = corroborated;
  if (hasCapacity(evidence)) {
    notify(
      scope.ctx,
      `${formatProviderLabel(classification.provider)} rate limit is not a confirmed usage limit (live usage data shows capacity); not recovering automatically. Retry, or use /model to switch.`,
      "warning",
    );
    return undefined;
  }
  await recovery.lookupAccountId(session, classification.provider);
  if (!live()) return undefined;
  if (!corroborated.ready) {
    recovery.closeLimitedAccount(
      session,
      classification,
      classification.resetAt ?? scope.deps.now() + DEFAULT_CLOSE_MS,
    );
  }
  return { preference, classification, evidence };
}

async function fallbackOrNotify<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  limited: ModelRef,
  classification: UsageLimitClassification,
): Promise<void> {
  const { pi, deps, state, recovery, session, ctx, live } = scope;
  if (
    await switchToFallback(pi, deps, state, recovery, session, ctx, limited, classification, live)
  ) {
    return;
  }
  if (!live()) return;
  recovery.notifyLimit(ctx, classification, "No fallback model available; use /model to switch.");
}

function exhaustResume<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  turn: LimitTurn,
  classification: UsageLimitClassification,
  attempts: number,
): void {
  const { state, recovery } = scope;
  state.resumeAttempts = 0;
  const armed = state.recovery;
  if (armed && recovery.isCurrentRecovery(armed)) {
    recovery.resolveRecovery(armed, "exhausted");
  } else {
    const { recoveryId } = recovery.writePending(
      scope.session,
      classification,
      attempts,
      turn.entryId,
    );
    const entry: UsageLimitResolvedEntry = { recoveryId, outcome: "exhausted" };
    scope.pi.appendEntry(USAGE_LIMIT_RESOLVED_ENTRY, entry);
  }
  recovery.notifyLimit(
    scope.ctx,
    classification,
    "Auto-resume retries exhausted; use /model to switch.",
  );
}

function armAutoResume<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  turn: LimitTurn,
  classification: UsageLimitClassification,
  limited: ModelRef,
): void {
  const { state, recovery, ctx } = scope;
  const attempts = state.resumeAttempts + 1;
  if (attempts > MAX_RESUME_ATTEMPTS) {
    exhaustResume(scope, turn, classification, attempts);
    return;
  }
  if (state.recovery) return;
  const armedModel = modelKey(ctx.model) ?? `${limited.provider}/${limited.id}`;
  recovery.arm(scope.session, classification, armedModel, attempts, turn.entryId);
  recovery.notifyLimit(
    ctx,
    classification,
    "Waiting for the reset, then continuing automatically.",
  );
}

async function respondToLimit<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  scope: SettleScope<M, C>,
  turn: LimitTurn,
  confirmed: ConfirmedLimit<M, C>,
): Promise<void> {
  const { preference, classification, evidence } = confirmed;
  const limited: ModelRef = { provider: turn.message.provider, id: turn.message.model };
  if (preference === "fallback") {
    await fallbackOrNotify(scope, limited, classification);
    return;
  }
  if (preference !== "auto-resume" || classification.kind !== "quota") {
    scope.recovery.notifyLimit(scope.ctx, classification, "Use /model to switch.");
    return;
  }
  if (evidence !== "confirmed") {
    scope.recovery.notifyLimit(
      scope.ctx,
      classification,
      "Usage data cannot confirm the reset, so auto-resume is off for this limit; use /model to switch.",
    );
    return;
  }
  armAutoResume(scope, turn, classification, limited);
}

export function createSettleHandler<M extends UsageLimitModel, C extends UsageLimitHostContext<M>>(
  pi: UsageLimitHost<M, C>,
  deps: UsageLimitControllerDeps<C>,
  state: ControllerState<M, C>,
  recovery: RecoveryManager<M, C>,
): (ctx: C) => Promise<void> {
  return async (ctx: C): Promise<void> => {
    const session = state.session;
    if (!session) return;
    const { sessionId, generation, policy } = session;
    const operation = state.operation;
    const live = (): boolean =>
      recovery.isCurrent(sessionId, generation) && state.operation === operation;
    session.ctx = ctx;
    const turn = lastAssistantTurn(ctx.sessionManager.getBranch());
    const scope: SettleScope<M, C> = {
      pi,
      deps,
      state,
      recovery,
      session,
      sessionId,
      policy,
      ctx,
      live,
    };
    const armed = state.recovery;
    if (armed) {
      await settleArmedRecovery(scope, armed);
      if (!live()) return;
    }
    if (!turn || turn.entryId === state.handledEntryId) return;
    const classified = classifyTurn(scope, turn);
    if (!classified) return;
    if (deps.readGoalOwnership(sessionId)) {
      recovery.notifyLimit(ctx, classified, "Goal recovery owns the resume.");
      return;
    }
    const confirmed = await confirmLimit(scope, classified);
    if (!confirmed || !live()) return;
    await respondToLimit(scope, turn, confirmed);
  };
}
