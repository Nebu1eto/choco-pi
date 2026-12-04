import type { ThreadGoal } from "./types.ts";

export const MIN_USER_REQUEST_CHARS = 4;
const MAX_RECORDED_INPUTS = 50;

export interface GoalUserInputRecord {
  record(goal: ThreadGoal | null, text: string): void;
  matches(goal: ThreadGoal, userRequest: string): boolean;
  clear(): void;
}

function revisionKey(goal: ThreadGoal | null): string | null {
  return goal ? `${goal.goalId}:${goal.revision}` : null;
}

export function createGoalUserInputRecord(): GoalUserInputRecord {
  let key: string | null = null;
  let texts: string[] = [];

  const syncKey = (goal: ThreadGoal | null): void => {
    const nextKey = revisionKey(goal);
    if (nextKey !== key) {
      key = nextKey;
      texts = [];
    }
  };

  return {
    record(goal, text) {
      syncKey(goal);
      const trimmed = text.trim();
      if (key === null || trimmed.length === 0) {
        return;
      }
      texts.push(trimmed);
      if (texts.length > MAX_RECORDED_INPUTS) {
        texts = texts.slice(-MAX_RECORDED_INPUTS);
      }
    },
    matches(goal, userRequest) {
      syncKey(goal);
      const quoted = userRequest.trim();
      if ([...quoted].length < MIN_USER_REQUEST_CHARS) {
        return false;
      }
      return texts.some((text) => text.includes(quoted));
    },
    clear() {
      key = null;
      texts = [];
    },
  };
}
