import type { StatusContext } from "./goal-runtime-status.ts";
import { applyUsage } from "./state.ts";
import type { ThreadGoal } from "./types.ts";

export interface AccountingState {
  activeGoalId: string | null;
  lastAccountedAt: number | null;
  carriedMs: number;
}

export interface AssistantTurnMessage {
  role: string;
  stopReason?: string;
}

export function createAccountingState(): AccountingState {
  return {
    activeGoalId: null,
    lastAccountedAt: null,
    carriedMs: 0,
  };
}

export function isAbortedAssistantMessage(message: AssistantTurnMessage): boolean {
  return message.role === "assistant" && message.stopReason === "aborted";
}

export function isToolUseAssistantMessage(message: AssistantTurnMessage): boolean {
  return message.role === "assistant" && message.stopReason === "toolUse";
}

interface GoalAccountingDeps {
  getGoal: () => ThreadGoal | null;
  getAccounting: () => AccountingState;
  shouldAccrue: () => boolean;
  now: () => number;
  applyRuntimeAccountingTransition: (ctx: StatusContext, nextGoal: ThreadGoal) => void;
}

export function createGoalAccounting(deps: GoalAccountingDeps) {
  const clearActiveAccounting = (): void => {
    const accounting = deps.getAccounting();
    accounting.activeGoalId = null;
    accounting.lastAccountedAt = null;
    accounting.carriedMs = 0;
  };

  const beginAccounting = (): void => {
    const goal = deps.getGoal();
    const accounting = deps.getAccounting();
    if (!goal || goal.status !== "active") {
      clearActiveAccounting();
      return;
    }

    if (accounting.activeGoalId !== goal.goalId) {
      clearActiveAccounting();
      accounting.activeGoalId = goal.goalId;
    }
    const now = deps.now();
    if (!deps.shouldAccrue()) {
      if (accounting.lastAccountedAt !== null) {
        accounting.carriedMs = Math.min(999, Math.max(0, now - accounting.lastAccountedAt));
      }
      accounting.lastAccountedAt = null;
      return;
    }
    if (accounting.lastAccountedAt !== null) {
      return;
    }
    accounting.lastAccountedAt = now - accounting.carriedMs;
    accounting.carriedMs = 0;
  };

  const accountProgress = (ctx: StatusContext): void => {
    const goal = deps.getGoal();
    const accounting = deps.getAccounting();
    if (
      !goal ||
      accounting.activeGoalId !== goal.goalId ||
      goal.status !== "active" ||
      accounting.lastAccountedAt === null
    ) {
      beginAccounting();
      return;
    }

    const elapsed = Math.floor((deps.now() - accounting.lastAccountedAt) / 1000);
    if (elapsed <= 0) {
      return;
    }
    accounting.lastAccountedAt += elapsed * 1000;

    const result = applyUsage(goal, elapsed, { expectedGoalId: accounting.activeGoalId });
    if (!result.changed || !result.goal) {
      return;
    }

    deps.applyRuntimeAccountingTransition(ctx, result.goal);
  };

  const syncAccounting = (ctx: StatusContext): void => {
    accountProgress(ctx);
    beginAccounting();
  };

  return {
    clearActiveAccounting,
    beginAccounting,
    accountProgress,
    syncAccounting,
  };
}
