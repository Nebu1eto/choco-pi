import { isString, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import { parseJsonRecord, readJsonRecord } from "./helpers/runtime-load.ts";

const execFileAsync = promisify(execFile);

const execFailureValidator = compile(obj({ code: opt(num()), stderr: opt(str()) }, { open: true }));
const script = path.resolve("profile/scripts/checkout-mutation-lease.ts");

type LeaseResult = { code: number; payload: Record<string, RuntimeValue> };

type SeededLeaseMetadata = {
  owner: string;
  checkout: string;
  pid: number;
  acquiredAt: string;
  hostPid?: number;
};

async function createCheckout(context: TestContext): Promise<string> {
  const checkout = await mkdtemp(path.join(tmpdir(), "choco-pi-lease-"));
  context.after(() => rm(checkout, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "--quiet"], { cwd: checkout });
  return checkout;
}

async function createLiveDir(context: TestContext): Promise<string> {
  const liveDir = await mkdtemp(path.join(tmpdir(), "choco-pi-live-"));
  context.after(() => rm(liveDir, { recursive: true, force: true }));
  return liveDir;
}

async function writeLiveSession(
  liveDir: string,
  session: { sessionId: string; pid: number; updatedAt?: string },
): Promise<void> {
  await mkdir(liveDir, { recursive: true });
  await writeFile(
    path.join(liveDir, `${session.sessionId}.json`),
    JSON.stringify({
      version: 1,
      sessionId: session.sessionId,
      pid: session.pid,
      updatedAt: session.updatedAt ?? new Date().toISOString(),
    }),
  );
}

async function runLease(
  action: string,
  options: {
    checkout: string;
    liveDir: string;
    leaseDir: string;
    owner?: string;
    sessionId?: string;
  },
): Promise<LeaseResult> {
  const args = [script, action, "--cwd", options.checkout];
  if (options.owner) args.push("--owner", options.owner);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CHOCO_PI_LEASE_DIR: options.leaseDir,
    CHOCO_PI_SESSION_BRIDGE_LIVE_DIR: options.liveDir,
  };
  delete env.PI_SESSION_ID;
  if (options.sessionId) env.PI_SESSION_ID = options.sessionId;
  try {
    const { stdout } = await execFileAsync(process.execPath, args, { env, encoding: "utf8" });
    return { code: 0, payload: parseJsonRecord(stdout) };
  } catch (error: unknown) {
    const failure = execFailureValidator.check(error) ? error : {};
    return { code: failure.code ?? 1, payload: parseJsonRecord(failure.stderr ?? "{}") };
  }
}

function deadPid(): number {
  const finished = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(finished.pid, "expected a spawned pid");
  return finished.pid;
}

function unrelatedLivePid(context: TestContext): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], {
    stdio: "ignore",
  });
  context.after(() => {
    child.kill();
  });
  assert.ok(child.pid, "expected a spawned pid");
  return child.pid;
}

async function seedLease(
  options: { checkout: string; liveDir: string; leaseDir: string },
  holder: { owner: string; hostPid?: number },
): Promise<void> {
  const status = await runLease("status", options);
  const lockDir = status.payload.leaseDir;
  const checkout = status.payload.checkout;
  assert.ok(isString(lockDir) && isString(checkout));
  const metadata: SeededLeaseMetadata = {
    owner: holder.owner,
    checkout,
    pid: deadPid(),
    acquiredAt: new Date().toISOString(),
  };
  if (holder.hostPid !== undefined) metadata.hostPid = holder.hostPid;
  await mkdir(lockDir);
  await writeFile(path.join(lockDir, "owner.json"), JSON.stringify(metadata));
}

async function readLeaseOwner(options: {
  checkout: string;
  liveDir: string;
  leaseDir: string;
}): Promise<Record<string, RuntimeValue>> {
  const status = await runLease("status", options);
  const lockDir = status.payload.leaseDir;
  assert.ok(isString(lockDir));
  return readJsonRecord(path.join(lockDir, "owner.json"));
}

async function createLeaseFixture(context: TestContext): Promise<{
  checkout: string;
  liveDir: string;
  leaseDir: string;
}> {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });
  return { checkout, liveDir, leaseDir };
}

test("owner resolves through the session bridge so acquire and release pair across processes", async (context) => {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });

  const acquired = await runLease("acquire", { checkout, liveDir, leaseDir });
  assert.equal(acquired.payload.status, "acquired");
  assert.equal(acquired.payload.owner, "session:session-under-test");
  assert.equal(acquired.payload.ownerSource, "session-bridge");

  const released = await runLease("release", { checkout, liveDir, leaseDir });
  assert.equal(released.code, 0);
  assert.equal(released.payload.status, "released");
  assert.equal(released.payload.owner, "session:session-under-test");
});

test("acquire refuses a lease held by a live session", async (context) => {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });
  await writeLiveSession(liveDir, { sessionId: "other-session", pid: unrelatedLivePid(context) });

  await runLease("acquire", { checkout, liveDir, leaseDir, owner: "session:other-session" });
  const blocked = await runLease("acquire", { checkout, liveDir, leaseDir });

  assert.equal(blocked.code, 2);
  assert.equal(blocked.payload.owner, "session:other-session");
  assert.equal(blocked.payload.ownerLiveness, "live");
  assert.equal(blocked.payload.caller, "session:session-under-test");
});

test("acquire reclaims a lease whose holder process is gone", async (context) => {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });
  const abandonedOwner = `pid:${deadPid()}`;

  await runLease("acquire", { checkout, liveDir, leaseDir, owner: abandonedOwner });
  const reclaimed = await runLease("acquire", { checkout, liveDir, leaseDir });

  assert.equal(reclaimed.code, 0);
  assert.equal(reclaimed.payload.status, "acquired");
  assert.equal(reclaimed.payload.owner, "session:session-under-test");
  assert.equal(reclaimed.payload.reclaimedFrom, abandonedOwner);
});

test("acquire keeps a lease whose holder cannot be observed", async (context) => {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });

  await runLease("acquire", { checkout, liveDir, leaseDir, owner: "human-operator" });
  const blocked = await runLease("acquire", { checkout, liveDir, leaseDir });

  assert.equal(blocked.code, 2);
  assert.equal(blocked.payload.owner, "human-operator");
  assert.equal(blocked.payload.ownerLiveness, "unknown");
});

test("a session whose heartbeat stopped no longer holds the lease", async (context) => {
  const checkout = await createCheckout(context);
  const liveDir = await createLiveDir(context);
  const leaseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(leaseDir, { recursive: true, force: true }));
  await writeLiveSession(liveDir, { sessionId: "session-under-test", pid: process.pid });
  await writeLiveSession(liveDir, {
    sessionId: "stalled-session",
    pid: unrelatedLivePid(context),
    updatedAt: new Date(Date.now() - 600_000).toISOString(),
  });

  await runLease("acquire", { checkout, liveDir, leaseDir, owner: "session:stalled-session" });
  const reclaimed = await runLease("acquire", { checkout, liveDir, leaseDir });

  assert.equal(reclaimed.payload.status, "acquired");
  assert.equal(reclaimed.payload.reclaimedFrom, "session:stalled-session");
});

test("a departed session's lease is reclaimed once its recorded host process is gone", async (context) => {
  const fixture = await createLeaseFixture(context);
  await seedLease(fixture, { owner: "departed-session", hostPid: deadPid() });

  const reclaimed = await runLease("acquire", fixture);

  assert.equal(reclaimed.code, 0);
  assert.equal(reclaimed.payload.status, "acquired");
  assert.equal(reclaimed.payload.reclaimedFrom, "departed-session");
});

test("an unregistered session keeps its lease while its recorded host process runs", async (context) => {
  const fixture = await createLeaseFixture(context);
  await seedLease(fixture, { owner: "quiet-session", hostPid: unrelatedLivePid(context) });

  const blocked = await runLease("acquire", fixture);

  assert.equal(blocked.code, 2);
  assert.equal(blocked.payload.owner, "quiet-session");
  assert.equal(blocked.payload.ownerLiveness, "live");
});

test("a lease recorded without a host process stays unobservable", async (context) => {
  const fixture = await createLeaseFixture(context);
  await seedLease(fixture, { owner: "legacy-session" });

  const blocked = await runLease("acquire", fixture);

  assert.equal(blocked.code, 2);
  assert.equal(blocked.payload.ownerLiveness, "unknown");
});

test("acquire records the registered host of the environment session and frees it after exit", async (context) => {
  const fixture = await createLeaseFixture(context);
  const host = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], {
    stdio: "ignore",
  });
  context.after(() => {
    host.kill();
  });
  assert.ok(host.pid, "expected a spawned pid");
  await writeLiveSession(fixture.liveDir, { sessionId: "env-session", pid: host.pid });

  const acquired = await runLease("acquire", { ...fixture, sessionId: "env-session" });
  assert.equal(acquired.payload.status, "acquired");
  assert.equal(acquired.payload.ownerSource, "session-env");
  const recorded = await readLeaseOwner(fixture);
  assert.equal(recorded.hostPid, host.pid);

  await rm(path.join(fixture.liveDir, "env-session.json"));
  const stillHeld = await runLease("acquire", fixture);
  assert.equal(stillHeld.payload.ownerLiveness, "live");

  const exited = once(host, "exit");
  host.kill();
  await exited;
  const reclaimed = await runLease("acquire", fixture);
  assert.equal(reclaimed.payload.status, "acquired");
  assert.equal(reclaimed.payload.reclaimedFrom, "env-session");
});

test("an unregistered environment session falls back to its registered ancestor host", async (context) => {
  const fixture = await createLeaseFixture(context);

  await runLease("acquire", { ...fixture, sessionId: "nested-session" });
  const recorded = await readLeaseOwner(fixture);

  assert.equal(recorded.owner, "nested-session");
  assert.equal(recorded.hostPid, process.pid);
});

test("an explicit owner records no host process from the caller's ancestry", async (context) => {
  const fixture = await createLeaseFixture(context);

  await runLease("acquire", { ...fixture, owner: "human-operator" });
  const recorded = await readLeaseOwner(fixture);

  assert.equal(recorded.hostPid, undefined);
});
