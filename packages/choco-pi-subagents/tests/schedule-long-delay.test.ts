import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { SubagentScheduler } from "../src/schedule.ts";
import { ScheduleStore } from "../src/schedule-store.ts";
import { cleanupProviders, createUsageLimitEnv, harness } from "./usage-limit-fixture.ts";
import { waitFor } from "./wait-for.ts";

const DAY_MS = 86_400_000;

function advanceDays(t: TestContext, days: number): void {
  for (let day = 0; day < days; day++) t.mock.timers.tick(DAY_MS);
}

for (const { schedule, runsAfter60Days } of [
  { schedule: "30d", runsAfter60Days: 2 },
  { schedule: "+30d", runsAfter60Days: 1 },
]) {
  test(`a ${schedule} schedule starts no agent before 30 days`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "schedule-long-delay-"));
    const env = await createUsageLimitEnv();
    const { manager, runs } = harness();
    const scheduler = new SubagentScheduler();
    const store = await ScheduleStore.open(join(dir, "jobs.json"));
    t.after(async () => {
      scheduler.stop();
      manager.dispose();
      env.dispose();
      cleanupProviders();
      await store.deleteFileIfEmpty();
      await rm(dir, { recursive: true, force: true });
    });
    t.mock.timers.enable({
      apis: ["setTimeout", "setInterval", "Date"],
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    scheduler.start(env.pi, env.context(), manager, store);
    const job = await scheduler.addJob({
      name: "long",
      description: "long delay",
      schedule,
      subagent_type: "implementer",
      prompt: "task",
    });
    t.mock.timers.tick(500);
    assert.equal(runs.length, 0);
    advanceDays(t, 30);
    assert.equal(runs.length, 1);
    await waitFor(() => store.get(job.id)?.lastStatus === "running", "the run was recorded");
    advanceDays(t, 30);
    assert.equal(runs.length, runsAfter60Days);
  });
}
