import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fsPromises, { mkdtemp, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { claimSession, type SessionClaim } from "../src/session-lock.ts";

const MODULE_URL = new URL("../src/session-lock.ts", import.meta.url).href;
const CLAIM_ON_MESSAGE = `
  const { claimSession } = await import(process.argv[1]);
  process.on("message", async () => {
    const [directory, sessionFile] = process.argv.slice(2);
    const claim = { directory, sessionFile, host: null, excludes: () => false };
    process.send((await claimSession(claim)).kind);
  });
`;

async function createClaims(context: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "session-lock-mutex-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "locks");
  const claim = (host: string | null, pid: number): SessionClaim => ({
    directory,
    sessionFile: path.join(root, "session.jsonl"),
    host,
    pid,
    excludes: (holder) => host === "roam" || holder.host === "roam",
  });
  return { directory, claim };
}

function runningPid(context: TestContext): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  context.after(() => child.kill("SIGKILL"));
  assert.ok(child.pid !== undefined);
  return child.pid;
}

test("two claims inside a broken mutex never both hold a session that excludes sharing", async (t) => {
  const { directory, claim } = await createClaims(t);
  const bothInside = Promise.withResolvers<void>();
  const readDirectory = fsPromises.readdir;
  let inside = 0;
  const listing = t.mock.method(fsPromises, "readdir", async (target: string) => {
    const names = await readDirectory(target);
    inside += 1;
    if (inside === 1) await rmdir(`${directory}.lock`);
    if (inside === 2) bothInside.resolve();
    await bothInside.promise;
    return names;
  });
  syncBuiltinESMExports();
  const restore = () => {
    listing.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  const claims = [claim("roam", runningPid(t)), claim("roam", runningPid(t))];
  await Promise.allSettled(claims.map((one) => claimSession(one)));
  restore();
  const entries = await readdir(directory, { recursive: true });
  const holders = entries.filter((name) => name.endsWith(".json"));
  assert.ok(holders.length <= 1, `${holders.length} processes hold the session`);
});

test("a refused claim leaves nothing behind, and a refused re-claim keeps the first claim", async (t) => {
  const { claim } = await createClaims(t);
  const roam = runningPid(t);
  const terminal = await claimSession(claim(null, process.pid));
  assert.equal((await claimSession(claim("roam", roam))).kind, "held");
  const other = await claimSession(claim(null, runningPid(t)));
  assert.equal((await claimSession(claim("roam", process.pid))).kind, "held");
  if (other.kind === "claimed") await other.release();
  assert.equal((await claimSession(claim("roam", roam))).kind, "held");
  if (terminal.kind === "claimed") await terminal.release();
  assert.equal((await claimSession(claim("roam", roam))).kind, "claimed");
});

test("cleaning up a dead holder never removes the claim of a process that reuses its id", async (t) => {
  const { directory, claim } = await createClaims(t);
  const reused = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      CLAIM_ON_MESSAGE,
      MODULE_URL,
      directory,
      claim(null, 0).sessionFile,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  t.after(() => reused.kill("SIGKILL"));
  assert.ok(reused.pid !== undefined);
  const seed = await claimSession(claim(null, process.pid));
  const [session] = await readdir(directory);
  const holders = path.join(directory, session ?? "");
  const dead = { schema: 1, pid: reused.pid, started: "an earlier start", host: null };
  await writeFile(path.join(holders, `${reused.pid}.json`), JSON.stringify(dead));
  const remove = fsPromises.rm;
  let isFirst = true;
  const removing = t.mock.method(fsPromises, "rm", async (...args: Parameters<typeof remove>) => {
    if (isFirst) {
      isFirst = false;
      await rmdir(`${directory}.lock`);
      const claimed = once(reused, "message");
      reused.send("claim");
      assert.deepEqual(await claimed, ["claimed", undefined]);
    }
    await remove(...args);
  });
  syncBuiltinESMExports();
  const restore = () => {
    removing.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  await claimSession(claim(null, runningPid(t)));
  restore();
  assert.equal(isFirst, false);
  const roam = await claimSession({
    ...claim("roam", runningPid(t)),
    excludes: (holder) => holder.pid === reused.pid,
  });
  assert.equal(roam.kind, "held");
  assert.equal((await readdir(holders)).includes(`${reused.pid}.json`), false);
  if (seed.kind === "claimed") await seed.release();
});
