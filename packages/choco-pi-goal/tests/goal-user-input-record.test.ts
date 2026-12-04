import assert from "node:assert/strict";
import test from "node:test";

import { createGoalUserInputRecord } from "../src/goal-user-input-record.ts";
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

test("keeps every input since the revision regardless of later input size", () => {
  const current = goal();
  const inputs = createGoalUserInputRecord();
  inputs.record(current, "switch to the CLI");
  inputs.record(current, "y".repeat(200_000));
  assert.equal(inputs.matches(current, "switch to the CLI"), true);
  assert.equal(inputs.matches(current, "yy"), true);
  inputs.clear();
  assert.equal(inputs.matches(current, "switch to the CLI"), false);
});
