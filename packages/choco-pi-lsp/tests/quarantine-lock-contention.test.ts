import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { acquireQuarantinePidFileLock } from "../clients/bounded-pid-file-lock.ts";

const scratch = await mkdtemp(path.join(tmpdir(), "quarantine-lock-"));
after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const lockOptions = {
  waitMs: 20_000,
  retryMs: 1,
  staleMs: 30_000,
  timeoutMessage: "lock timed out",
};

test("contenders never take a lock that was released and acquired again", async () => {
  const lockPath = path.join(scratch, "contended.lock");
  let holders = 0;
  let highestHolders = 0;
  const contend = async (): Promise<void> => {
    for (let cycle = 0; cycle < 40; cycle++) {
      const release = await acquireQuarantinePidFileLock(lockPath, lockOptions);
      holders++;
      highestHolders = Math.max(highestHolders, holders);
      await nextTurn();
      holders--;
      await release();
    }
  };
  await Promise.all(Array.from({ length: 12 }, contend));
  assert.equal(highestHolders, 1);
  assert.deepEqual(await readdir(scratch), []);
});

test("locks left by a dead owner or without an owner file are reclaimed", async () => {
  const deadOwner = path.join(scratch, "dead-owner.lock");
  await mkdir(deadOwner);
  await writeFile(
    path.join(deadOwner, "owner.json"),
    JSON.stringify({ pid: 2 ** 30, createdAt: Date.now(), token: "dead" }),
  );
  const ownerless = path.join(scratch, "ownerless.lock");
  await mkdir(ownerless);
  const old = new Date(Date.now() - 60_000);
  await utimes(ownerless, old, old);
  for (const lockPath of [deadOwner, ownerless]) {
    const release = await acquireQuarantinePidFileLock(lockPath, { ...lockOptions, waitMs: 1000 });
    await release();
  }
  assert.deepEqual(await readdir(scratch), []);
});
