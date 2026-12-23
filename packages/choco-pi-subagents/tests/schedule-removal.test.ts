import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { SubagentScheduler } from "../src/schedule.ts";
import { ScheduleStore } from "../src/schedule-store.ts";
import { cleanupProviders, createUsageLimitEnv, deferred, harness } from "./usage-limit-fixture.ts";

async function setup(t: TestContext, schedule = "1m") {
  const dir = await mkdtemp(join(tmpdir(), "schedule-removal-"));
  const env = await createUsageLimitEnv();
  const { manager, runs } = harness();
  const scheduler = new SubagentScheduler();
  const file = join(dir, "jobs.json");
  const store = await ScheduleStore.open(file);
  t.after(async () => {
    scheduler.stop();
    manager.dispose();
    env.dispose();
    cleanupProviders();
    await store.deleteFileIfEmpty();
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const start = (next: ScheduleStore) => {
    scheduler.start(env.pi, env.context(), manager, next);
  };
  start(store);
  const job = await scheduler.addJob({
    name: "tick",
    description: "tick",
    schedule,
    subagent_type: "implementer",
    prompt: "task",
  });
  return { scheduler, store, file, job, runs, start };
}

test("a job whose removal cannot be saved stays listed and keeps firing", async (t) => {
  const { scheduler, file, job, runs } = await setup(t);
  await mkdir(`${file}.tmp`);
  await assert.rejects(scheduler.removeJob(job.id));
  assert.deepEqual(
    scheduler.list().map(({ id, enabled }) => ({ id, enabled })),
    [{ id: job.id, enabled: true }],
  );
  t.mock.timers.tick(60_000);
  assert.equal(runs.length, 1);

  await rm(`${file}.tmp`, { recursive: true });
  assert.equal(await scheduler.removeJob(job.id), true);
  assert.deepEqual(scheduler.list(), []);
  t.mock.timers.tick(120_000);
  assert.equal(runs.length, 1);
});

test("a rejected removal leaves the job's timer armed", async (t) => {
  const { scheduler, store, job, runs } = await setup(t);
  t.mock.method(store, "remove", () => Promise.reject(new Error("lock held")), { times: 1 });
  await assert.rejects(scheduler.removeJob(job.id), /lock held/);
  t.mock.timers.tick(60_000);
  assert.equal(runs.length, 1);
});

test("a removal that settles after the scheduler moved to another store leaves its timers alone", async (t) => {
  const { scheduler, store, file, job, runs, start } = await setup(t);
  const next = await ScheduleStore.open(file);
  const removal = deferred<boolean>();
  t.mock.method(store, "remove", () => removal.promise);
  const removing = scheduler.removeJob(job.id);
  scheduler.stop();
  start(next);
  removal.resolve(true);
  assert.equal(await removing, true);
  t.mock.timers.tick(60_000);
  assert.equal(runs.length, 1);
  await next.deleteFileIfEmpty();
});

test("a one-shot job that falls due while its removal fails to save still runs", async (t) => {
  const { scheduler, store, job, runs } = await setup(t, "+1m");
  const saving = deferred<void>();
  const written = deferred<void>();
  assert.ok(
    Reflect.set(store, "save", () => {
      saving.resolve();
      return written.promise;
    }),
  );
  const removing = scheduler.removeJob(job.id);
  await saving.promise;
  t.mock.timers.tick(60_000);
  Reflect.deleteProperty(store, "save");
  written.reject(new Error("disk full"));
  await assert.rejects(removing, /disk full/);
  assert.equal(runs.length, 1);
  await store.update(job.id, {});
  assert.equal(store.get(job.id)?.enabled, false);
});

test("a one-shot job is neither run nor written back after its removal was saved", async (t) => {
  const { scheduler, store, file, job, runs } = await setup(t, "+1m");
  const removing = scheduler.removeJob(job.id);
  t.mock.timers.tick(60_000);
  assert.equal(runs.length, 1, "the job was due before its removal was saved");
  assert.equal(await removing, true);
  await store.deleteFileIfEmpty();
  assert.deepEqual((await ScheduleStore.open(file)).list(), []);

  const next = await scheduler.addJob({
    name: "later",
    description: "later",
    schedule: "+1m",
    subagent_type: "implementer",
    prompt: "task",
  });
  assert.equal(await store.remove(next.id), true);
  t.mock.timers.tick(60_000);
  await store.deleteFileIfEmpty();
  assert.equal(runs.length, 1);
  assert.deepEqual((await ScheduleStore.open(file)).list(), []);
});
