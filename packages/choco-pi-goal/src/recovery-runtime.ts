import {
  onRecoverySessionCompact,
  onRecoverySuccessfulTurn,
  onRecoveryUserInput,
  planRecoveryForAssistantError,
  planRecoveryForSilentContextOverflow,
  setRecoveryPendingAttention,
  type GoalRecoveryMachineState,
  type RecoveryAction,
} from "./recovery-machine.ts";
import { isProviderLimitError, type AssistantErrorMessage } from "./recovery.ts";
import type { ThreadGoal } from "./types.ts";

interface RecoveryRuntimeDeps<TContext> {
  getGoal: () => ThreadGoal | null;
  getRecoveryState: () => GoalRecoveryMachineState;
  getOwnerSessionId: (ctx: TContext) => string | undefined;
  clearContinuationState: () => void;
  pauseGoalForRecovery: (ctx: TContext, recoveryReason: string) => void;
  refreshUi: (ctx: TContext) => void;
  maybeContinue: (ctx: TContext) => void;
  scheduleProviderLimitAutoResume: (goalId: string, ctx: TContext) => void;
}

function activeGoal<TContext>(deps: RecoveryRuntimeDeps<TContext>): ThreadGoal | undefined {
  const goal = deps.getGoal();
  return goal?.status === "active" ? goal : undefined;
}

function markRecoveryPending<TContext>(
  deps: RecoveryRuntimeDeps<TContext>,
  reason: string,
  ctx: TContext,
): void {
  if (!activeGoal(deps)) return;
  deps.clearContinuationState();
  setRecoveryPendingAttention(deps.getRecoveryState(), reason);
  deps.refreshUi(ctx);
}

function applyRecoveryAction<TContext>(
  deps: RecoveryRuntimeDeps<TContext>,
  action: RecoveryAction,
  ctx: TContext,
): void {
  switch (action.type) {
    case "noop":
      return;
    case "pending":
      markRecoveryPending(deps, action.reason, ctx);
      return;
    case "pause":
      if (activeGoal(deps)) deps.pauseGoalForRecovery(ctx, action.reason);
      return;
  }
}

function handlePersistentAssistantError<TContext>(
  deps: RecoveryRuntimeDeps<TContext>,
  message: AssistantErrorMessage,
  ctx: TContext,
): void {
  const goal = activeGoal(deps);
  if (!goal) return;

  const wasProviderLimit = isProviderLimitError(message.errorMessage, {
    ownerSessionId: deps.getOwnerSessionId(ctx),
    provider: message.provider,
    modelId: message.model,
  });
  const action = planRecoveryForAssistantError(deps.getRecoveryState(), message, wasProviderLimit);
  applyRecoveryAction(deps, action, ctx);
  if (!wasProviderLimit || action.type !== "pause") return;
  const currentGoal = deps.getGoal();
  if (currentGoal?.goalId === goal.goalId && currentGoal.status === "paused") {
    deps.scheduleProviderLimitAutoResume(currentGoal.goalId, ctx);
  }
}

function handleSilentContextOverflow<TContext>(
  deps: RecoveryRuntimeDeps<TContext>,
  ctx: TContext,
): void {
  if (!activeGoal(deps)) return;
  applyRecoveryAction(deps, planRecoveryForSilentContextOverflow(deps.getRecoveryState()), ctx);
}

function finishSuccessfulAssistantTurn<TContext>(
  deps: RecoveryRuntimeDeps<TContext>,
  message: AssistantErrorMessage,
  ctx: TContext,
  options?: { continueGoal?: boolean },
): void {
  if (!onRecoverySuccessfulTurn(deps.getRecoveryState(), message)) return;
  deps.refreshUi(ctx);
  if (options?.continueGoal !== false) {
    deps.maybeContinue(ctx);
  }
}

export function createGoalRecoveryRuntime<TContext>(deps: RecoveryRuntimeDeps<TContext>) {
  return {
    onUserInput: () => {
      onRecoveryUserInput(deps.getRecoveryState());
    },
    onSessionCompact: () => {
      onRecoverySessionCompact(deps.getRecoveryState());
    },
    handlePersistentAssistantError: (message: AssistantErrorMessage, ctx: TContext): void => {
      handlePersistentAssistantError(deps, message, ctx);
    },
    handleSilentContextOverflow: (ctx: TContext): void => {
      handleSilentContextOverflow(deps, ctx);
    },
    finishSuccessfulAssistantTurn: (
      message: AssistantErrorMessage,
      ctx: TContext,
      options?: { continueGoal?: boolean },
    ): void => {
      finishSuccessfulAssistantTurn(deps, message, ctx, options);
    },
  };
}
