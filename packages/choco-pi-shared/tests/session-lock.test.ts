import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { claimSession, type SessionClaim } from "../src/session-lock.ts";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "session-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "locks");
  const claim = (host: string | null, pid: number): SessionClaim => ({
    directory,
    sessionFile: path.join(root, "session.jsonl"),
    host,
    pid,
    excludes: (holder) => host === "roam" || holder.host === "roam",
  });
  const running = () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    t.after(() => child.kill("SIGKILL"));
    assert.ok(child.pid !== undefined);
    return { child, pid: child.pid };
  };
  return { directory, claim, running };
}

test("a session Pi Roam holds admits nobody else until it is released", async (t) => {
  const { directory, claim, running } = await fixture(t);
  const roam = await claimSession(claim("roam", running().pid));
  assert.equal(roam.kind, "claimed");
  const terminal = running().pid;
  const refused = await claimSession(claim(null, terminal));
  assert.equal(refused.kind === "held" && refused.holder.host, "roam");
  if (roam.kind === "claimed") await roam.release();
  assert.equal((await claimSession(claim(null, terminal))).kind, "claimed");
  assert.equal((await readdir(directory)).length, 1);
});

test("Pi Roam is refused while any of several terminals still holds the session", async (t) => {
  const { claim, running } = await fixture(t);
  const first = await claimSession(claim(null, running().pid));
  const second = await claimSession(claim(null, running().pid));
  assert.equal(second.kind, "claimed");
  if (first.kind === "claimed") await first.release();
  assert.equal((await claimSession(claim("roam", process.pid))).kind, "held");
});

test("a holder that crashed gives the session up", async (t) => {
  const { claim, running } = await fixture(t);
  const { child, pid } = running();
  assert.equal((await claimSession(claim("roam", pid))).kind, "claimed");
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal((await claimSession(claim("roam", process.pid))).kind, "claimed");
});

test("of many simultaneous claims from Pi Roam exactly one wins", async (t) => {
  const { claim, running } = await fixture(t);
  const claims = Array.from({ length: 8 }, () => claim("roam", running().pid));
  const results = await Promise.all(claims.map((one) => claimSession(one)));
  assert.equal(results.filter(({ kind }) => kind === "claimed").length, 1);
});
