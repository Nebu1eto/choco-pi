import { formatRecoveryAttention, type RecoveryAttention } from "./recovery.ts";
import type { GoalAmendedBy, GoalPausedBy, GoalStatus, ThreadGoal } from "./types.ts";

export interface GoalToolRecord {
  goal_id: string;
  objective: string;
  status: GoalStatus;
  revision: number;
  time_used_seconds: number;
  pause_reason: string | null;
  paused_by: GoalPausedBy | null;
  created_at: number;
  updated_at: number;
  amended_at: number | null;
  amended_by: GoalAmendedBy | null;
}

export interface GoalToolResponse {
  goal: GoalToolRecord | null;
}

export function formatDuration(seconds: number): string {
  const normalized = Math.max(0, Math.trunc(seconds));
  const days = Math.floor(normalized / 86_400);
  const hours = Math.floor((normalized % 86_400) / 3_600);
  const minutes = Math.floor((normalized % 3_600) / 60);
  const remainingSeconds = normalized % 60;

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${remainingSeconds}s`;
}

function commandHint(status: GoalStatus): string {
  if (status === "active") {
    return "/goal <objective> to amend, /goal pause, /goal copy, /goal clear";
  }
  if (status === "paused") {
    return "/goal resume, /goal <objective> to amend and resume, /goal copy, /goal clear";
  }
  return "/goal <objective> to start a new goal, /goal copy, /goal clear";
}

function pauseDescription(goal: ThreadGoal): string | null {
  if (goal.status !== "paused" || goal.pausedBy === null) {
    return null;
  }
  const by = `by ${goal.pausedBy}`;
  return goal.pauseReason ? `${by}: ${goal.pauseReason}` : by;
}

export function formatGoalSummary(goal: ThreadGoal | null): string {
  if (!goal) {
    return ["Usage: /goal <objective>", "No goal is currently set."].join("\n");
  }

  const pause = pauseDescription(goal);
  const lines = [
    pause ? `Status: paused ${pause}` : `Status: ${goal.status}`,
    `Objective: ${goal.objective}`,
    `Revision: ${goal.revision}${goal.amendedBy ? ` (last amended by ${goal.amendedBy})` : ""}`,
    `Time used: ${formatDuration(goal.usage.activeSeconds)}`,
    `Hint: ${commandHint(goal.status)}`,
  ];
  return lines.join("\n");
}

function pausedFooterStatus(goal: ThreadGoal): string {
  const reason = goal.pauseReason ? `: ${goal.pauseReason}` : "";
  if (goal.pausedBy === "agent") {
    return `Goal paused by agent${reason} (reply or /goal resume)`;
  }
  return `Goal paused${reason} (/goal resume)`;
}

export function formatFooterStatus(
  goal: ThreadGoal | null,
  recoveryAttention: RecoveryAttention | null = null,
  providerLimitAutoResumeScheduled = false,
  waitingOn: string | null = null,
): string | undefined {
  if (!goal) {
    return undefined;
  }

  if (goal.status === "paused" && providerLimitAutoResumeScheduled) {
    return "Goal paused because the provider usage limit was reached. Auto-resume will retry in about 5 minutes. Use /goal resume to resume now or /goal resume cancel to stop auto-resume.";
  }

  const recoveryAttentionMessage = formatRecoveryAttention(recoveryAttention);
  if (recoveryAttentionMessage) {
    return recoveryAttentionMessage;
  }

  if (goal.status === "active") {
    if (waitingOn !== null) {
      return `Goal waiting on ${waitingOn}`;
    }
    if (goal.usage.activeSeconds > 0) {
      return `Pursuing goal (${formatDuration(goal.usage.activeSeconds)})`;
    }
    return "Pursuing goal";
  }

  if (goal.status === "paused") {
    return pausedFooterStatus(goal);
  }

  if (goal.usage.activeSeconds > 0) {
    return `Goal achieved (${formatDuration(goal.usage.activeSeconds)})`;
  }
  return "Goal achieved";
}

export function toToolGoal(goal: ThreadGoal): GoalToolRecord {
  return {
    goal_id: goal.goalId,
    objective: goal.objective,
    status: goal.status,
    revision: goal.revision,
    time_used_seconds: goal.usage.activeSeconds,
    pause_reason: goal.pauseReason,
    paused_by: goal.pausedBy,
    created_at: goal.createdAt,
    updated_at: goal.updatedAt,
    amended_at: goal.amendedAt,
    amended_by: goal.amendedBy,
  };
}

export function goalToolResponse(goal: ThreadGoal | null): GoalToolResponse {
  return { goal: goal ? toToolGoal(goal) : null };
}

export function toToolText(goal: ThreadGoal | null): string {
  return JSON.stringify(goalToolResponse(goal), null, 2);
}
