import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { CodingSession } from "../coding-session.ts";
import { handover, Proposals } from "../proposals.ts";

const FAKE = fileURLToPath(new URL("fake-task-run.ts", import.meta.url));
const DONE = { state: "done", answer: "All done." };

async function delegated(t: test.TestContext, task: string) {
  const folder = await mkdtemp(path.join(tmpdir(), "roam-proposals-"));
  const coding = new CodingSession({
    link: { folder, sessionFile: null, hasHistory: false, running: false, trusted: false },
    idleMs: 60_000,
    launch: () =>
      Promise.resolve({
        command: process.execPath,
        args: [FAKE, path.join(folder, "session.jsonl")],
        folder,
        env: process.env,
      }),
    save: () => Promise.resolve(),
    changed: () => undefined,
    transcribed: () => undefined,
    failed: (error) => {
      throw error;
    },
  });
  t.after(async () => {
    await coding.end();
    await rm(folder, { recursive: true, force: true });
  });
  const reaches = async (done: () => boolean): Promise<void> => {
    for (let tries = 0; tries < 500; tries += 1) {
      if (done()) return;
      await delay(10);
    }
    assert.fail(`never reached: ${JSON.stringify([coding.view.status, coding.rows])}`);
  };
  const answers = (count: number) =>
    reaches(() => coding.rows.filter(({ kind }) => kind === "answer").length === count);
  const proposals = new Proposals();
  const session = ids.session("task");
  proposals.propose(session, task);
  const id = proposals.waiting(session)?.id ?? "";
  await coding.send(handover(id, proposals.settle(session, id, true)), "after");
  proposals.delivered(session, id, true);
  await answers(1);
  return { coding, reaches, answers, state: () => proposals.state(session, coding) };
}

test("an interrupted task is reported as failed", async (t) => {
  const { coding, reaches, state } = await delegated(t, "hang");
  assert.equal(state().state, "working");
  await coding.interrupt();
  await reaches(() => coding.view.status.kind === "ready");
  assert.deepEqual(state(), { state: "failed", answer: "the run was cut short" });
});

test("a task whose choco-pi was stopped is reported as failed, also after a restart", async (t) => {
  const { coding, reaches, state } = await delegated(t, "hang");
  await coding.stop();
  assert.deepEqual(state(), { state: "failed", answer: "the run was cut short" });
  await coding.start();
  assert.deepEqual(state(), { state: "failed", answer: "the run was cut short" });
  await coding.send("finish", "now");
  await reaches(() => coding.view.status.kind === "ready");
  assert.deepEqual(state(), { state: "failed", answer: "the run was cut short" });
});

test("a task whose process crashed is reported as failed, also after a restart", async (t) => {
  const { coding, reaches, state } = await delegated(t, "hang");
  await assert.rejects(coding.send("crash", "steer"));
  await reaches(() => coding.view.status.kind === "failed");
  assert.deepEqual(state(), {
    state: "failed",
    answer: "the run was cut short: choco-pi ended (status 9)",
  });
  await coding.start();
  assert.deepEqual(state(), { state: "failed", answer: "the run was cut short" });
});

test("a finished task stays done when a later run is cut short", async (t) => {
  const { coding, reaches, answers, state } = await delegated(t, "finish");
  await reaches(() => coding.view.status.kind === "ready");
  assert.deepEqual(state(), DONE);
  await coding.send("own work", "now");
  await answers(2);
  await coding.interrupt();
  await reaches(() => coding.view.status.kind === "ready");
  assert.deepEqual(state(), DONE);
  await coding.send("vanish", "now");
  await reaches(() => coding.view.status.kind === "failed");
  assert.deepEqual(state(), DONE);
  await coding.start();
  assert.equal(coding.view.interrupted, true);
  assert.deepEqual(state(), DONE);
});

test("a task answered before a queued message was interrupted stays done", async (t) => {
  const { coding, reaches, answers, state } = await delegated(t, "answer and go on");
  await coding.send("own work", "after");
  await answers(2);
  await coding.interrupt();
  await reaches(() => coding.view.status.kind === "ready");
  assert.deepEqual(state(), DONE);
});
