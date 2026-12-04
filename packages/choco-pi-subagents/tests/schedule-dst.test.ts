import assert from "node:assert/strict";
import test from "node:test";

import { createCronJob, SubagentScheduler } from "../src/schedule.ts";

process.env.TZ = "America/New_York";

function nextRuns(expression: string, count: number, from: string): string[] {
  const job = createCronJob(expression);
  try {
    return job.nextRuns(count, new Date(from)).map((run) => run.toISOString());
  } finally {
    job.stop();
  }
}

test("the test runs under a DST-observing zone", () => {
  assert.equal(new Date("2026-03-08T07:00:00Z").getHours(), 3);
  assert.equal(new Date("2026-11-01T06:00:00Z").getHours(), 1);
});

test("a fixed-time cron job inside the spring-forward gap runs at the first valid time", () => {
  assert.deepEqual(nextRuns("0 30 2 * * *", 2, "2026-03-07T12:00:00-05:00"), [
    "2026-03-08T07:00:00.000Z",
    "2026-03-09T06:30:00.000Z",
  ]);
});

test("an interval-style cron job runs in both occurrences of the repeated fall-back hour", () => {
  assert.deepEqual(nextRuns("0 */30 * * * *", 5, "2026-11-01T00:45:00-04:00"), [
    "2026-11-01T05:00:00.000Z",
    "2026-11-01T05:30:00.000Z",
    "2026-11-01T06:00:00.000Z",
    "2026-11-01T06:30:00.000Z",
    "2026-11-01T07:00:00.000Z",
  ]);
});

test("a fixed-time cron job inside the repeated hour runs once", () => {
  assert.deepEqual(nextRuns("0 30 1 * * *", 2, "2026-10-31T12:00:00-04:00"), [
    "2026-11-01T05:30:00.000Z",
    "2026-11-02T06:30:00.000Z",
  ]);
});

test("cron validation does not leave a running job behind", () => {
  assert.deepEqual(SubagentScheduler.validateCronExpression("0 30 2 * * *"), { valid: true });
  assert.equal(SubagentScheduler.validateCronExpression("0 99 2 * * *").valid, false);
});
