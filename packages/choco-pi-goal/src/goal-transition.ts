import {
  appendGoalTransitionEffectOnce,
  mergeGoalTransitionEffects,
  type GoalTransitionEffect,
} from "./goal-transition-effects.ts";
import { cloneGoal, goalsEquivalent, unixSeconds } from "./state.ts";
import type { GoalEntrySource, GoalPause, GoalStatus, ThreadGoal } from "./types.ts";

export {
  applyGoalTransitionEffects,
  type GoalTransitionEffect,
  type GoalTransitionEffectHandlers,
} from "./goal-transition-effects.ts";

export const ABORTED_PAUSE_REASON = "aborted";
export const STOPPED_PAUSE_REASON = "stopped";

export type GoalTransitionRequest =
  | {
      kind: "set";
      nextGoal: ThreadGoal;
      source: GoalEntrySource;
    }
  | { kind: "clear"; source: GoalEntrySource }
  | { kind: "abort_pause"; reason: string }
  | { kind: "resume_active" }
  | {
      kind: "recovery_pause";
      recoveryReason: string;
    }
  | {
      kind: "recovery_shutdown_pause";
      recoveryReason: string;
    }
  | {
      kind: "runtime_accounting";
      nextGoal: ThreadGoal;
    };

type GoalTransitionPlanBase = {
  source: GoalEntrySource;
  beforePersist: GoalTransitionEffect[];
  afterPersist: GoalTransitionEffect[];
};

export type GoalTransitionPlan =
  | (GoalTransitionPlanBase & {
      persist: "skip" | "defer" | "set";
      nextGoal: ThreadGoal;
    })
  | (GoalTransitionPlanBase & {
      persist: "clear";
      nextGoal: null;
    });

export function reloadGoalRuntimeEffects(
  previousGoalId: string | null,
  reconstructed: ThreadGoal | null,
): GoalTransitionEffect[] {
  const effects: GoalTransitionEffect[] = [{ type: "clearContinuation" }];
  if (reconstructed?.status !== "active") {
    effects.push({ type: "clearActiveAccounting" });
  }
  if ((reconstructed?.goalId ?? null) !== previousGoalId) {
    effects.push({ type: "resetRecovery" });
  }
  return effects;
}

function memoryEffectsFromGoalChange(
  previous: ThreadGoal | null,
  next: ThreadGoal,
): GoalTransitionEffect[] {
  const effects: GoalTransitionEffect[] = [];
  const goalIdChanged = (previous?.goalId ?? null) !== next.goalId;

  if (goalIdChanged) {
    appendGoalTransitionEffectOnce(effects, { type: "clearContinuation" });
    appendGoalTransitionEffectOnce(effects, { type: "clearActiveAccounting" });
    appendGoalTransitionEffectOnce(effects, { type: "resetRecovery" });
  }
  if (next.status === "complete") {
    appendGoalTransitionEffectOnce(effects, { type: "clearContinuation" });
    appendGoalTransitionEffectOnce(effects, { type: "clearActiveAccounting" });
    appendGoalTransitionEffectOnce(effects, { type: "resetRecovery" });
  } else if (next.status === "paused") {
    appendGoalTransitionEffectOnce(effects, { type: "clearContinuation" });
    appendGoalTransitionEffectOnce(effects, { type: "clearActiveAccounting" });
  } else if (!goalIdChanged && previous?.status === "paused") {
    appendGoalTransitionEffectOnce(effects, { type: "clearContinuation" });
    appendGoalTransitionEffectOnce(effects, { type: "resetRecovery" });
  }
  return effects;
}

function commandAfterPersistEffects(
  current: ThreadGoal | null,
  nextGoal: ThreadGoal,
): GoalTransitionEffect[] {
  const goalIdChanged = (current?.goalId ?? null) !== nextGoal.goalId;
  const wasPausedBefore = current?.status === "paused";
  const effects: GoalTransitionEffect[] = [];
  if (nextGoal.status === "active" && (goalIdChanged || wasPausedBefore)) {
    effects.push({ type: "markContinuationQueued", goalId: nextGoal.goalId });
  }
  if (nextGoal.status === "paused" && !goalIdChanged) {
    effects.push({ type: "resetRecovery" });
  }
  return effects;
}

const CLEAR_BEFORE_PERSIST: GoalTransitionEffect[] = [
  { type: "clearContinuation" },
  { type: "clearActiveAccounting" },
  { type: "resetRecovery" },
];

function transitionInvariantError(kind: string, detail: string): Error {
  return new Error(`Invalid ${kind} transition: ${detail}`);
}

function requireCurrentGoal(
  current: ThreadGoal | null,
  kind: string,
): asserts current is ThreadGoal {
  if (!current) {
    throw transitionInvariantError(kind, "current goal is required");
  }
}

function requireStatus(current: ThreadGoal, expected: GoalStatus, kind: string): void {
  if (current.status !== expected) {
    throw transitionInvariantError(
      kind,
      `current status must be ${expected} (got ${current.status})`,
    );
  }
}

function derivePausedGoal(current: ThreadGoal, pause: GoalPause): ThreadGoal {
  const next = cloneGoal(current);
  next.status = "paused";
  next.pausedBy = pause.pausedBy;
  next.pauseReason = pause.reason;
  next.updatedAt = Math.max(unixSeconds(), current.updatedAt);
  return next;
}

function deriveResumedGoal(current: ThreadGoal): ThreadGoal {
  const next = cloneGoal(current);
  next.status = "active";
  next.pausedBy = null;
  next.pauseReason = null;
  next.updatedAt = Math.max(unixSeconds(), current.updatedAt);
  return next;
}

function requireUnchanged<K extends keyof ThreadGoal>(
  current: ThreadGoal,
  nextGoal: ThreadGoal,
  field: K,
  kind: string,
): void {
  if (current[field] !== nextGoal[field]) {
    throw transitionInvariantError(kind, `${field} must be unchanged`);
  }
}

function planRuntimePauseTransition(
  kind: "abort_pause" | "recovery_pause" | "recovery_shutdown_pause",
  current: ThreadGoal | null,
  reason: string,
  extraBefore: readonly GoalTransitionEffect[],
): GoalTransitionPlan {
  requireCurrentGoal(current, kind);
  requireStatus(current, "active", kind);
  const nextGoal = derivePausedGoal(current, { pausedBy: "runtime", reason });

  return {
    persist: "set",
    nextGoal,
    source: "runtime",
    beforePersist: mergeGoalTransitionEffects(
      [...extraBefore],
      memoryEffectsFromGoalChange(current, nextGoal),
    ),
    afterPersist: [],
  };
}

function planResumeActiveTransition(current: ThreadGoal | null): GoalTransitionPlan {
  const kind = "resume_active";
  requireCurrentGoal(current, kind);
  requireStatus(current, "paused", kind);
  const nextGoal = deriveResumedGoal(current);

  return {
    persist: "set",
    nextGoal,
    source: "runtime",
    beforePersist: mergeGoalTransitionEffects(
      [{ type: "clearContinuation" }, { type: "resetRecovery" }],
      memoryEffectsFromGoalChange(current, nextGoal),
    ),
    afterPersist: [],
  };
}

function validateRuntimeAccounting(current: ThreadGoal | null, nextGoal: ThreadGoal): void {
  const kind = "runtime_accounting";
  requireCurrentGoal(current, kind);
  requireStatus(current, "active", kind);
  if (nextGoal.status !== "active") {
    throw transitionInvariantError(kind, `next status must be active (got ${nextGoal.status})`);
  }
  for (const field of [
    "goalId",
    "objective",
    "revision",
    "createdAt",
    "pauseReason",
    "pausedBy",
    "amendedAt",
    "amendedBy",
  ] as const) {
    requireUnchanged(current, nextGoal, field, kind);
  }
  if (nextGoal.updatedAt < current.updatedAt) {
    throw transitionInvariantError(kind, "updatedAt must not decrease");
  }
  if (nextGoal.usage.activeSeconds <= current.usage.activeSeconds) {
    throw transitionInvariantError(kind, "runtime accounting must increase usage.activeSeconds");
  }
}

export function planGoalTransition(
  current: ThreadGoal | null,
  request: GoalTransitionRequest,
): GoalTransitionPlan {
  switch (request.kind) {
    case "clear":
      return {
        persist: "clear",
        nextGoal: null,
        source: request.source,
        beforePersist: [...CLEAR_BEFORE_PERSIST],
        afterPersist: [{ type: "stopStatusRefresh" }],
      };

    case "abort_pause":
      return planRuntimePauseTransition("abort_pause", current, request.reason, [
        { type: "clearContinuation" },
        { type: "clearActiveAccounting" },
        { type: "resetRecovery" },
      ]);

    case "resume_active":
      return planResumeActiveTransition(current);

    case "recovery_pause":
      return planRuntimePauseTransition("recovery_pause", current, request.recoveryReason, [
        { type: "clearContinuation" },
        { type: "setRecoveryPausedAttention", reason: request.recoveryReason },
      ]);

    case "recovery_shutdown_pause":
      return planRuntimePauseTransition(
        "recovery_shutdown_pause",
        current,
        request.recoveryReason,
        [
          { type: "clearContinuation" },
          { type: "clearHostOverflowRecovery" },
          { type: "setRecoveryPausedAttention", reason: request.recoveryReason },
        ],
      );

    case "runtime_accounting": {
      const { nextGoal } = request;
      validateRuntimeAccounting(current, nextGoal);
      return {
        persist: "defer",
        nextGoal,
        source: "runtime",
        beforePersist: memoryEffectsFromGoalChange(current, nextGoal),
        afterPersist: [],
      };
    }

    case "set": {
      const { nextGoal, source } = request;
      const afterPersist =
        source === "command" ? commandAfterPersistEffects(current, nextGoal) : [];
      if (current && goalsEquivalent(current, nextGoal)) {
        return {
          persist: "skip",
          nextGoal,
          source,
          beforePersist: [],
          afterPersist,
        };
      }
      return {
        persist: "set",
        nextGoal,
        source,
        beforePersist: memoryEffectsFromGoalChange(current, nextGoal),
        afterPersist,
      };
    }

    default: {
      const _exhaustive: never = request;
      throw new Error(`Unhandled goal transition request: ${String(_exhaustive)}`);
    }
  }
}
