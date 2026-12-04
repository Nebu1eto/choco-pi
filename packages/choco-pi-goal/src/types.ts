export const CUSTOM_ENTRY_TYPE = "pi-codex-goal";
export const GOAL_ENTRY_VERSION = 2;
export const MAX_OBJECTIVE_CHARS = 8000;

export type GoalStatus = "active" | "paused" | "complete";

export type GoalPausedBy = "user" | "agent" | "runtime";

export type GoalAmendedBy = "user" | "agent";

export interface GoalUsage {
  activeSeconds: number;
}

export interface ThreadGoal {
  goalId: string;
  objective: string;
  status: GoalStatus;
  revision: number;
  usage: GoalUsage;
  createdAt: number;
  updatedAt: number;
  pauseReason: string | null;
  pausedBy: GoalPausedBy | null;
  amendedAt: number | null;
  amendedBy: GoalAmendedBy | null;
}

export interface GoalPause {
  pausedBy: GoalPausedBy;
  reason: string | null;
}

export type GoalEntrySource = "command" | "tool" | "runtime";

export type GoalCustomEntry =
  | {
      version: typeof GOAL_ENTRY_VERSION;
      kind: "set";
      source: GoalEntrySource;
      goal: ThreadGoal;
      at: number;
    }
  | {
      version: typeof GOAL_ENTRY_VERSION;
      kind: "usage";
      source: "runtime";
      goalId: string;
      status: "active";
      usage: GoalUsage;
      updatedAt: number;
      at: number;
    }
  | {
      version: typeof GOAL_ENTRY_VERSION;
      kind: "clear";
      source: GoalEntrySource;
      clearedGoalId: string | null;
      at: number;
    }
  | {
      version: typeof GOAL_ENTRY_VERSION;
      kind: "host_overflow_cap_reset";
      active: boolean;
      at: number;
    };

export interface GoalResult {
  ok: boolean;
  message: string;
  goal: ThreadGoal | null;
}

export interface GoalSnapshot {
  goal: ThreadGoal | null;
  hasGoal: boolean;
}

export interface SessionEntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}
