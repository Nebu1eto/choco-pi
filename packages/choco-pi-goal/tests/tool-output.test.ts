import assert from "node:assert/strict";
import test from "node:test";
import { compile, obj } from "@earendil-works/pi-schema";

import { toToolText } from "../src/format.ts";
import type { ThreadGoal } from "../src/types.ts";

const isToolText = compile(obj({ goal: obj({}, { open: true }) }, { open: true })).check;

const goal: ThreadGoal = {
  goalId: "g1",
  objective: "ship it",
  status: "paused",
  revision: 3,
  usage: { activeSeconds: 61 },
  createdAt: 1,
  updatedAt: 2,
  pauseReason: "waiting for credentials",
  pausedBy: "agent",
  amendedAt: 2,
  amendedBy: "user",
};

test("goal tool text uses snake_case keys only and carries no budget or token fields", () => {
  const text = toToolText(goal);
  const parsed: unknown = JSON.parse(text);
  assert.ok(isToolText(parsed));
  assert.deepEqual(Object.keys(parsed), ["goal"]);
  assert.deepEqual(parsed.goal, {
    goal_id: "g1",
    objective: "ship it",
    status: "paused",
    revision: 3,
    time_used_seconds: 61,
    pause_reason: "waiting for credentials",
    paused_by: "agent",
    created_at: 1,
    updated_at: 2,
    amended_at: 2,
    amended_by: "user",
  });
  assert.doesNotMatch(text, /token|budget/i);
  assert.equal(/[a-z][A-Z]/.test(Object.keys(parsed.goal).join(",")), false);
});

test("goal tool text for no goal keeps the snake_case envelope", () => {
  assert.deepEqual(JSON.parse(toToolText(null)), { goal: null });
});
