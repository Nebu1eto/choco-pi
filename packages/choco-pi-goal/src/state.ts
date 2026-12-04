import { randomUUID } from "node:crypto";

import {
  bool,
  compile,
  int,
  lit,
  nullable,
  obj,
  oneOf,
  str,
  union,
} from "@earendil-works/pi-schema";

import { finiteNum } from "@choco-pi/shared/value-guards";

import {
  CUSTOM_ENTRY_TYPE,
  GOAL_ENTRY_VERSION,
  MAX_OBJECTIVE_CHARS,
  type GoalAmendedBy,
  type GoalCustomEntry,
  type GoalEntrySource,
  type GoalPause,
  type GoalResult,
  type GoalSnapshot,
  type GoalStatus,
  type GoalUsage,
  type SessionEntryLike,
  type ThreadGoal,
} from "./types.ts";

const finiteNumber = finiteNum();
const entryVersion = lit(GOAL_ENTRY_VERSION);
const GoalStatusSchema = oneOf(["active", "paused", "complete"]);
const GoalUsageSchema = obj({ activeSeconds: finiteNumber }, { open: true });
const ThreadGoalSchema = obj(
  {
    goalId: str(),
    objective: str(),
    status: GoalStatusSchema,
    revision: int({ minimum: 1 }),
    usage: GoalUsageSchema,
    createdAt: finiteNumber,
    updatedAt: finiteNumber,
    pauseReason: nullable(str()),
    pausedBy: nullable(oneOf(["user", "agent", "runtime"])),
    amendedAt: nullable(finiteNumber),
    amendedBy: nullable(oneOf(["user", "agent"])),
  },
  { open: true },
);
const GoalCustomEntrySchema = union([
  obj(
    {
      version: entryVersion,
      kind: lit("set"),
      goal: ThreadGoalSchema,
      at: finiteNumber,
    },
    { open: true },
  ),
  obj(
    {
      version: entryVersion,
      kind: lit("usage"),
      source: lit("runtime"),
      goalId: str(),
      status: lit("active"),
      usage: GoalUsageSchema,
      updatedAt: finiteNumber,
      at: finiteNumber,
    },
    { open: true },
  ),
  obj(
    {
      version: entryVersion,
      kind: lit("clear"),
      clearedGoalId: nullable(str()),
      at: finiteNumber,
    },
    { open: true },
  ),
  obj(
    {
      version: entryVersion,
      kind: lit("host_overflow_cap_reset"),
      active: bool(),
      at: finiteNumber,
    },
    { open: true },
  ),
]);
const checkGoalCustomEntry = compile(GoalCustomEntrySchema).check;
const checkGoalUsage = compile(GoalUsageSchema).check;
const checkThreadGoal = compile(ThreadGoalSchema).check;
const checkGoalStatus = compile(GoalStatusSchema).check;

const USER_PAUSE: GoalPause = { pausedBy: "user", reason: null };

export interface ApplyUsageOptions {
  expectedGoalId?: string | null;
}

export interface ApplyUsageResult {
  goal: ThreadGoal | null;
  changed: boolean;
}

export function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function cloneUsage(usage: GoalUsage): GoalUsage {
  return { ...usage };
}

export function cloneGoal(goal: ThreadGoal): ThreadGoal {
  return {
    ...goal,
    usage: cloneUsage(goal.usage),
  };
}

export function goalsEquivalent(left: ThreadGoal, right: ThreadGoal): boolean {
  return (
    left.goalId === right.goalId &&
    left.objective === right.objective &&
    left.status === right.status &&
    left.revision === right.revision &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.usage.activeSeconds === right.usage.activeSeconds &&
    left.pauseReason === right.pauseReason &&
    left.pausedBy === right.pausedBy &&
    left.amendedAt === right.amendedAt &&
    left.amendedBy === right.amendedBy
  );
}

export function validateObjective(objective: string): string | null {
  const trimmed = objective.trim();
  if (trimmed.length === 0) {
    return "Objective must not be empty.";
  }
  if ([...trimmed].length > MAX_OBJECTIVE_CHARS) {
    return `Objective must be ${MAX_OBJECTIVE_CHARS} characters or fewer.`;
  }
  return null;
}

export function createThreadGoal(objective: string, now = unixSeconds()): ThreadGoal {
  return {
    goalId: randomUUID(),
    objective: objective.trim(),
    status: "active",
    revision: 1,
    usage: { activeSeconds: 0 },
    createdAt: now,
    updatedAt: now,
    pauseReason: null,
    pausedBy: null,
    amendedAt: null,
    amendedBy: null,
  };
}

export function setEntry(
  goal: ThreadGoal,
  source: GoalEntrySource,
  at = unixSeconds(),
): GoalCustomEntry {
  return {
    version: GOAL_ENTRY_VERSION,
    kind: "set",
    source,
    goal: cloneGoal(goal),
    at,
  };
}

export function runtimeUsageEntry(goal: ThreadGoal, at = unixSeconds()): GoalCustomEntry {
  if (goal.status !== "active") {
    throw new Error(`Cannot persist ${goal.status} goal as runtime usage entry.`);
  }
  return {
    version: GOAL_ENTRY_VERSION,
    kind: "usage",
    source: "runtime",
    goalId: goal.goalId,
    status: goal.status,
    usage: cloneUsage(goal.usage),
    updatedAt: goal.updatedAt,
    at,
  };
}

export function clearEntry(
  clearedGoalId: string | null,
  source: GoalEntrySource,
  at = unixSeconds(),
): GoalCustomEntry {
  return {
    version: GOAL_ENTRY_VERSION,
    kind: "clear",
    source,
    clearedGoalId,
    at,
  };
}

export function hostOverflowCapResetEntry(active: boolean, at = unixSeconds()): GoalCustomEntry {
  return {
    version: GOAL_ENTRY_VERSION,
    kind: "host_overflow_cap_reset",
    active,
    at,
  };
}

export function isGoalCustomEntry(data: SessionEntryLike["data"]): data is GoalCustomEntry {
  return checkGoalCustomEntry(data);
}

export function isGoalUsage(usage: SessionEntryLike["data"]): usage is GoalUsage {
  return checkGoalUsage(usage);
}

export function isThreadGoal(goal: SessionEntryLike["data"]): goal is ThreadGoal {
  return checkThreadGoal(goal);
}

export function isGoalStatus(status: SessionEntryLike["data"]): status is GoalStatus {
  return checkGoalStatus(status);
}

function canApplyRuntimeUsageEntry(
  goal: ThreadGoal | null,
  entry: Extract<GoalCustomEntry, { kind: "usage" }>,
): goal is ThreadGoal {
  if (!goal || goal.goalId !== entry.goalId || goal.status !== "active") {
    return false;
  }
  return entry.updatedAt >= goal.updatedAt && entry.usage.activeSeconds >= goal.usage.activeSeconds;
}

export function reconstructGoal(entries: Iterable<SessionEntryLike>): GoalSnapshot {
  let goal: ThreadGoal | null = null;

  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== CUSTOM_ENTRY_TYPE) {
      continue;
    }
    if (!isGoalCustomEntry(entry.data)) {
      continue;
    }
    if (entry.data.kind === "clear") {
      goal = null;
    } else if (entry.data.kind === "set") {
      goal = cloneGoal(entry.data.goal);
    } else if (entry.data.kind === "usage") {
      if (!canApplyRuntimeUsageEntry(goal, entry.data)) {
        continue;
      }
      goal = cloneGoal(goal);
      goal.usage = cloneUsage(entry.data.usage);
      goal.updatedAt = entry.data.updatedAt;
    }
  }

  return {
    goal,
    hasGoal: goal !== null,
  };
}

export function reconstructHostOverflowCapNeedsUserReset(
  entries: Iterable<SessionEntryLike>,
): boolean {
  let needsReset = false;

  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== CUSTOM_ENTRY_TYPE) {
      continue;
    }
    if (!isGoalCustomEntry(entry.data)) {
      continue;
    }
    if (entry.data.kind === "host_overflow_cap_reset") {
      needsReset = entry.data.active;
    }
  }

  return needsReset;
}

export function createGoal(current: ThreadGoal | null, objective: string): GoalResult {
  if (current && current.status !== "complete") {
    return {
      ok: false,
      message:
        "cannot create a new goal because this session already has a non-complete goal; call update_goal with objective and user_request only if the user explicitly asked to change it",
      goal: current,
    };
  }

  const objectiveError = validateObjective(objective);
  if (objectiveError) {
    return { ok: false, message: objectiveError, goal: null };
  }

  return {
    ok: true,
    message: "Goal created.",
    goal: createThreadGoal(objective),
  };
}

export function amendGoalObjective(
  current: ThreadGoal | null,
  objective: string,
  amendedBy: GoalAmendedBy,
  now = unixSeconds(),
): GoalResult {
  if (!current) {
    return { ok: false, message: "No goal exists.", goal: null };
  }
  if (current.status === "complete") {
    return {
      ok: false,
      message: "Completed goals are terminal; set a new goal instead of amending it.",
      goal: current,
    };
  }

  const objectiveError = validateObjective(objective);
  if (objectiveError) {
    return { ok: false, message: objectiveError, goal: current };
  }

  const goal = cloneGoal(current);
  goal.objective = objective.trim();
  goal.revision = current.revision + 1;
  goal.amendedAt = now;
  goal.amendedBy = amendedBy;
  goal.updatedAt = Math.max(now, current.updatedAt);
  if (current.status === "paused" && amendedBy === "user") {
    goal.status = "active";
    goal.pauseReason = null;
    goal.pausedBy = null;
    return { ok: true, message: "Goal objective updated and resumed.", goal };
  }
  return { ok: true, message: "Goal objective updated.", goal };
}

export function updateGoalStatus(
  current: ThreadGoal | null,
  status: GoalStatus,
  pause: GoalPause = USER_PAUSE,
): GoalResult {
  if (!current) {
    return {
      ok: false,
      message: "No active goal exists.",
      goal: null,
    };
  }

  if (current.status === "complete") {
    if (status === "complete") {
      return {
        ok: true,
        message: "Goal already complete.",
        goal: current,
      };
    }
    return {
      ok: false,
      message:
        "Completed goals are terminal; use /goal <objective> to start a new goal or /goal clear before changing status.",
      goal: current,
    };
  }

  if (status === "paused" && current.status !== "active") {
    return {
      ok: false,
      message: "Only active goals can be paused.",
      goal: current,
    };
  }

  if (status === "active" && current.status !== "paused") {
    return {
      ok: false,
      message: "Only paused goals can be resumed.",
      goal: current,
    };
  }

  const goal = cloneGoal(current);
  goal.status = status;
  goal.updatedAt = Math.max(unixSeconds(), current.updatedAt);
  if (status === "paused") {
    goal.pausedBy = pause.pausedBy;
    goal.pauseReason = pause.reason;
  } else {
    goal.pausedBy = null;
    goal.pauseReason = null;
  }

  return {
    ok: true,
    message: `Goal marked ${goal.status}.`,
    goal,
  };
}

export function applyUsage(
  current: ThreadGoal | null,
  activeSecondsDelta: number,
  options: ApplyUsageOptions = {},
): ApplyUsageResult {
  if (!current || current.status !== "active") {
    return { goal: current, changed: false };
  }

  if (
    options.expectedGoalId !== undefined &&
    options.expectedGoalId !== null &&
    current.goalId !== options.expectedGoalId
  ) {
    return { goal: current, changed: false };
  }

  const seconds = Math.max(0, Math.trunc(activeSecondsDelta));
  if (seconds === 0) {
    return { goal: current, changed: false };
  }

  const goal = cloneGoal(current);
  goal.usage.activeSeconds += seconds;
  goal.updatedAt = Math.max(unixSeconds(), current.updatedAt);
  return { goal, changed: true };
}

export function goalWithLiveUsage(
  current: ThreadGoal | null,
  activeGoalId: string | null,
  lastAccountedAt: number | null,
  now = Date.now(),
): ThreadGoal | null {
  if (
    !current ||
    current.status !== "active" ||
    activeGoalId !== current.goalId ||
    lastAccountedAt === null
  ) {
    return current;
  }

  const liveSeconds = Math.max(0, Math.floor((now - lastAccountedAt) / 1000));
  if (liveSeconds === 0) {
    return current;
  }

  const goal = cloneGoal(current);
  goal.usage.activeSeconds += liveSeconds;
  return goal;
}
