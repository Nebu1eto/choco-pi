import assert from "node:assert/strict";
import test from "node:test";

import {
  createGoalUserInputRecord,
  MAX_RECORDED_INPUT_CHARS,
  MAX_RECORDED_INPUTS,
} from "../src/goal-user-input-record.ts";
import { amendGoalObjective, createGoal } from "../src/state.ts";
import type { ThreadGoal } from "../src/types.ts";

function goal(): ThreadGoal {
  const created = createGoal(null, "Original objective");
  assert.ok(created.goal);
  return created.goal;
}

test("matches the request exactly as given with at least two non-whitespace characters", () => {
  const current = goal();
  const inputs = createGoalUserInputRecord();
  inputs.record(current, "please 修正 it");
  assert.equal(inputs.matches(current, "修正"), true);
  assert.equal(inputs.matches(current, " 修正 "), true);
  assert.equal(inputs.matches(current, "修"), false);
  assert.equal(inputs.matches(current, " 修  "), false);
  assert.equal(inputs.matches(current, "   "), false);
  assert.equal(inputs.matches(current, "  修正 it  "), false);
});

test("forgets inputs from before the current objective revision", () => {
  const original = goal();
  const inputs = createGoalUserInputRecord();
  inputs.record(original, "switch to the CLI");
  const amended = amendGoalObjective(original, "Build the CLI", "agent").goal;
  assert.ok(amended);
  assert.equal(inputs.matches(amended, "switch to the CLI"), false);
  inputs.record(amended, "now the TUI");
  assert.equal(inputs.matches(amended, "now the TUI"), true);
});

test("keeps every input since the revision until the size bound, dropping the oldest", () => {
  const current = goal();
  const inputs = createGoalUserInputRecord();
  for (let index = 0; index < MAX_RECORDED_INPUTS; index += 1) {
    inputs.record(current, `message-${index}-end`);
  }
  assert.equal(inputs.matches(current, "message-0-end"), true);
  inputs.record(current, "newest message");
  assert.equal(inputs.matches(current, "message-0-end"), false);
  assert.equal(inputs.matches(current, "message-1-end"), true);

  const large = "x".repeat(MAX_RECORDED_INPUT_CHARS - 100);
  inputs.record(current, large);
  assert.equal(inputs.matches(current, "message-1-end"), false);
  assert.equal(inputs.matches(current, "newest message"), true);
  inputs.record(current, "y".repeat(MAX_RECORDED_INPUT_CHARS));
  assert.equal(inputs.matches(current, "newest message"), false);
  assert.equal(inputs.matches(current, "yy"), true);
});
