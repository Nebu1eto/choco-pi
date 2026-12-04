import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createReviewStore,
  resolveReviewDirectory,
  stopReviewRecordCleanup,
} from "../profile/extensions/review/core/store.ts";
import {
  registerReviewExtension,
  type ReviewExtensionDependencies,
} from "../profile/extensions/review/index.ts";
import { defaultExtensionContext, loadFixtureExtension } from "./helpers/host-fixtures.ts";

const REAL_AGENT = join(userInfo().homedir, ".pi", "agent");

test("a test cannot resolve or use a review directory in the real ~/.pi", async () => {
  assert.throws(() => resolveReviewDirectory(REAL_AGENT), /real review directory/);
  const store = createReviewStore(join(REAL_AGENT, "choco-pi", "reviews"), undefined, {
    cleanup: false,
  });
  await assert.rejects(store.list("repo-key"), /real review directory/);
  assert.equal(resolveReviewDirectory("/scratch/agent"), "/scratch/agent/choco-pi/reviews");
});

async function registerWith(stopRecordCleanup?: () => void) {
  const dependencies: ReviewExtensionDependencies = {
    store: {
      load: () => Promise.resolve(undefined),
      save: async () => {},
      list: () => Promise.resolve([]),
    },
  };
  if (stopRecordCleanup) dependencies.stopRecordCleanup = stopRecordCleanup;
  const extension = await loadFixtureExtension(
    (pi) => {
      registerReviewExtension(pi, dependencies);
    },
    { appendEntry: () => undefined },
  );
  const [shutdown] = extension.handlers("session_shutdown");
  assert.ok(shutdown, "the review extension handles session_shutdown");
  const ctx = defaultExtensionContext();
  return () => shutdown({ type: "session_shutdown" }, ctx);
}

test("session_shutdown stops the record clean-up, and a failing stop does not break shutdown", async () => {
  let stops = 0;
  const shutdown = await registerWith(() => {
    stops += 1;
  });
  void shutdown();
  assert.equal(stops, 1);
  const failingShutdown = await registerWith(() => {
    throw new Error("boom");
  });
  assert.doesNotThrow(() => failingShutdown());
});

test("stopping when no pass was ever scheduled is a no-op that touches no directory", async () => {
  assert.doesNotThrow(() => {
    stopReviewRecordCleanup();
  });
  const shutdown = await registerWith();
  assert.doesNotThrow(() => shutdown());
});
