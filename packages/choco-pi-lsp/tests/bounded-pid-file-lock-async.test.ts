import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { acquireBoundedPidFileLockAsync } from "../clients/bounded-pid-file-lock.ts";

const scratch = await mkdtemp(path.join(tmpdir(), "bounded-pid-lock-"));
after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const lockOptions = { waitMs: 60, retryMs: 10, timeoutMessage: "lock timed out" };

async function fileText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

test("an acquired lock holds this process's token until its release removes it", async () => {
  const lockPath = path.join(scratch, "held.lock");
  const release = await acquireBoundedPidFileLockAsync(lockPath, lockOptions);
  const token = await fileText(lockPath);
  assert.ok(token?.startsWith(`${process.pid}:`));
  await release();
  assert.equal(await fileText(lockPath), undefined);
});

test("release leaves a lock that another owner re-created in place", async () => {
  const lockPath = path.join(scratch, "replaced.lock");
  const release = await acquireBoundedPidFileLockAsync(lockPath, lockOptions);
  await writeFile(lockPath, `${process.pid}:0:other-owner`);
  await release();
  assert.equal(await fileText(lockPath), `${process.pid}:0:other-owner`);
});

test("a lock held by a live owner times out with the configured contention policy", async () => {
  const lockPath = path.join(scratch, "contended.lock");
  await writeFile(lockPath, `${process.pid}:0:live-owner`);
  let contentionLogs = 0;
  const skipped = await acquireBoundedPidFileLockAsync(lockPath, {
    ...lockOptions,
    onContention: "skip-log",
    logContention: () => {
      contentionLogs += 1;
    },
  });
  assert.equal(skipped, null);
  assert.equal(contentionLogs, 1);
  await assert.rejects(acquireBoundedPidFileLockAsync(lockPath, lockOptions), /lock timed out/);
  assert.equal(await fileText(lockPath), `${process.pid}:0:live-owner`);
});

test("a lock left by a dead owner is cleared and acquired", async () => {
  const lockPath = path.join(scratch, "dead-owner.lock");
  await writeFile(lockPath, "0:0:dead-owner");
  const release = await acquireBoundedPidFileLockAsync(lockPath, lockOptions);
  assert.ok((await fileText(lockPath))?.startsWith(`${process.pid}:`));
  await release();
});
