import type { ThreadGoal } from "./types.ts";

export const MIN_USER_REQUEST_NON_WHITESPACE_CHARS = 2;

export interface GoalUserInputRecord {
  record(goal: ThreadGoal | null, text: string): void;
  matches(goal: ThreadGoal, userRequest: string): boolean;
  clear(): void;
}

export function hasMinimumUserRequestLength(userRequest: string): boolean {
  let count = 0;
  for (const character of userRequest) {
    if (/\s/u.test(character)) continue;
    count += 1;
    if (count >= MIN_USER_REQUEST_NON_WHITESPACE_CHARS) return true;
  }
  return false;
}

function revisionKey(goal: ThreadGoal | null): string | null {
  return goal ? `${goal.goalId}:${goal.revision}` : null;
}

export function createGoalUserInputRecord(): GoalUserInputRecord {
  let key: string | null = null;
  let texts: string[] = [];

  const reset = (nextKey: string | null): void => {
    key = nextKey;
    texts = [];
  };

  const syncKey = (goal: ThreadGoal | null): void => {
    const nextKey = revisionKey(goal);
    if (nextKey !== key) {
      reset(nextKey);
    }
  };

  return {
    record(goal, text) {
      syncKey(goal);
      if (key === null || text.trim().length === 0) {
        return;
      }
      texts.push(text);
    },
    matches(goal, userRequest) {
      syncKey(goal);
      if (!hasMinimumUserRequestLength(userRequest)) {
        return false;
      }
      return texts.some((text) => text.includes(userRequest));
    },
    clear() {
      reset(null);
    },
  };
}
