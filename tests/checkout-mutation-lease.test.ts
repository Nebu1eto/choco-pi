import { isString, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  CheckoutLease,
  nodeLeaseFiles,
  type LeaseFiles,
} from "../profile/scripts/lib/checkout-lease.ts";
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

const holdBeforeFirstLeaseWrite = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const { CHOCO_PI_LEASE_DIR: leases, LEASE_TEST_GATE: gate } = process.env;
const { access, writeFile } = fs;
const isOpen = () => access(gate + ".open").then(() => true, () => false);
let held = false;
for (const name of ["unlink", "rmdir", "writeFile", "open", "link", "symlink", "rename"]) {
  const real = fs[name];
  fs[name] = async (...args) => {
    if (!held && args.some((value) => typeof value === "string" && value.startsWith(leases))) {
      held = true;
      await writeFile(gate + ".waiting", "");
      while (!(await isOpen())) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return real(...args);
  };
}
syncBuiltinESMExports();
`)}`;

type HeldAcquire = { waiting: Promise<void>; proceed(): Promise<LeaseResult> };

function startHeldAcquire(
  fixture: { checkout: string; liveDir: string; leaseDir: string },
  owner: string,
): HeldAcquire {
  const gate = path.join(fixture.liveDir, owner);
  const child = spawn(
    process.execPath,
    [
      "--import",
      holdBeforeFirstLeaseWrite,
      script,
      "acquire",
      "--cwd",
      fixture.checkout,
      "--owner",
      owner,
    ],
    {
      env: {
        ...process.env,
        CHOCO_PI_LEASE_DIR: fixture.leaseDir,
        CHOCO_PI_SESSION_BRIDGE_LIVE_DIR: fixture.liveDir,
        LEASE_TEST_GATE: gate,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  const closed = once(child, "close");
  const waiting = async (): Promise<void> => {
    while (child.exitCode === null) {
      const entries = await readdir(fixture.liveDir);
      if (entries.includes(`${owner}.waiting`)) return;
      await setTimeout(5);
    }
    assert.fail(`acquire ended before its first write: ${output}`);
  };
  return {
    waiting: waiting(),
    proceed: async () => {
      await writeFile(`${gate}.open`, "");
      await closed;
      return { code: child.exitCode ?? 1, payload: parseJsonRecord(output) };
    },
  };
}

test("two sessions that both saw the same dead holder cannot both acquire", async (context) => {
  const fixture = await createLeaseFixture(context);
  await seedLease(fixture, { owner: `pid:${deadPid()}` });
  const first = startHeldAcquire(fixture, "first");
  const second = startHeldAcquire(fixture, "second");
  await Promise.all([first.waiting, second.waiting]);

  const winner = await first.proceed();
  const loser = await second.proceed();

  assert.equal(winner.payload.status, "acquired");
  assert.equal(loser.code, 2);
  assert.equal(loser.payload.owner, "first");
  const released = await runLease("release", { ...fixture, owner: "first" });
  assert.equal(released.payload.status, "released");
});

test("a lease directory left empty by a killed script can be acquired and released", async (context) => {
  const fixture = await createLeaseFixture(context);
  const status = await runLease("status", fixture);
  assert.ok(isString(status.payload.leaseDir));
  await mkdir(status.payload.leaseDir);

  const acquired = await runLease("acquire", fixture);
  assert.equal(acquired.payload.status, "acquired");
  const released = await runLease("release", fixture);
  assert.equal(released.payload.status, "released");
  const after = await runLease("status", fixture);
  assert.equal(after.payload.status, "available");
  assert.equal(after.payload.leaseDir, status.payload.leaseDir);
});

type Step = () => Promise<void>;

type LeaseWorld = {
  sharedPath: string;
  dead: Set<string>;
  files: LeaseFiles;
  endProcesses(): void;
  leaseWith(files: LeaseFiles, caller: string): CheckoutLease;
  lease(caller: string, before?: Step): CheckoutLease;
  acquire(caller: string, before?: Step): Promise<string>;
};

async function createLeaseWorld(context: TestContext, dead: string[]): Promise<LeaseWorld> {
  const baseDir = await mkdtemp(path.join(tmpdir(), "choco-pi-leasedir-"));
  context.after(() => rm(baseDir, { recursive: true, force: true }));
  const running = new Set<number>();
  let lastPid = 0;
  const files: LeaseFiles = {
    ...nodeLeaseFiles,
    identifySelf: () => {
      lastPid += 1;
      running.add(lastPid);
      return Promise.resolve({ pid: lastPid, started: "start" });
    },
    isVerifiablyRunning: ({ pid }) => Promise.resolve(running.has(pid)),
  };
  const world: LeaseWorld = {
    sharedPath: path.join(baseDir, "key"),
    dead: new Set(dead),
    endProcesses: () => {
      running.clear();
    },
    files,
    leaseWith: (leaseFiles, caller) =>
      new CheckoutLease({
        baseDir,
        key: "key",
        checkout: "/checkout",
        caller,
        livenessOf: ({ owner }) => (world.dead.has(owner) ? "dead" : "live"),
        files: leaseFiles,
      }),
    lease: (caller, before) =>
      world.leaseWith(before ? steppedFiles(files, before) : files, caller),
    acquire: (caller, before) =>
      world
        .lease(caller, before)
        .acquire(() => Promise.resolve(undefined))
        .then((result) => result.status),
  };
  return world;
}

function steppedFiles(files: LeaseFiles, before: Step): LeaseFiles {
  return {
    mkdir: (directory) => before().then(() => files.mkdir(directory)),
    kindOf: (file) => before().then(() => files.kindOf(file)),
    modifiedAt: (file) => before().then(() => files.modifiedAt(file)),
    readFile: (file) => before().then(() => files.readFile(file)),
    createFile: (file) => before().then(() => files.createFile(file)),
    link: (existing, target) => before().then(() => files.link(existing, target)),
    symlink: (target, file) => before().then(() => files.symlink(target, file)),
    readlink: (file) => before().then(() => files.readlink(file)),
    rename: (from, to) => before().then(() => files.rename(from, to)),
    unlink: (file) => before().then(() => files.unlink(file)),
    remove: (directory) => before().then(() => files.remove(directory)),
    readGeneration: (directory) => before().then(() => files.readGeneration(directory)),
    publishGeneration: (directory, expected, text) =>
      before().then(() => files.publishGeneration(directory, expected, text)),
    identifySelf: () => before().then(() => files.identifySelf()),
    isVerifiablyRunning: (process) => before().then(() => files.isVerifiablyRunning(process)),
  };
}

const earlierRecordValidator = compile(obj({ owner: str() }, { open: true }));

async function earlierOwner(sharedPath: string): Promise<string | undefined> {
  try {
    const record: unknown = await readJsonRecord(path.join(sharedPath, "owner.json"));
    return earlierRecordValidator.check(record) ? record.owner : undefined;
  } catch {
    return undefined;
  }
}

async function acquireWithEarlierVersion(
  world: LeaseWorld,
  owner: string,
  before: Step = async () => {},
): Promise<string> {
  const ownerFile = path.join(world.sharedPath, "owner.json");
  await before();
  const exists = await access(world.sharedPath).then(
    () => true,
    () => false,
  );
  if (exists) {
    await before();
    const holder = await earlierOwner(world.sharedPath);
    if (holder === owner) return "held";
    if (holder === undefined || !world.dead.has(holder)) return "refused";
    await before();
    await unlink(ownerFile).catch(() => undefined);
    await before();
    await rmdir(world.sharedPath).catch(() => undefined);
  }
  try {
    await before();
    await mkdir(world.sharedPath);
  } catch {
    return "refused";
  }
  try {
    await before();
    await writeFile(
      ownerFile,
      JSON.stringify({ owner, checkout: "/checkout", pid: 1, acquiredAt: "2026-01-01" }),
      { flag: "wx" },
    );
    return "acquired";
  } catch {
    await rmdir(world.sharedPath).catch(() => undefined);
    return "failed";
  }
}

async function releaseWithEarlierVersion(world: LeaseWorld, owner: string): Promise<string> {
  const holder = await earlierOwner(world.sharedPath);
  if (holder !== owner) return "refused";
  await unlink(path.join(world.sharedPath, "owner.json"));
  await rmdir(world.sharedPath);
  return "released";
}

type StepTrigger = { before: Step; ran(): boolean };

function runAtStep(target: number, action: () => Promise<void>): StepTrigger {
  let step = 0;
  return {
    before: async () => {
      step += 1;
      if (step === target) await action();
    },
    ran: () => step >= target,
  };
}

const startingPoints = {
  free: async () => {},
  "a dead holder of the earlier version": async (world: LeaseWorld) => {
    await acquireWithEarlierVersion(world, "departed");
  },
  "an empty directory": async (world: LeaseWorld) => {
    await mkdir(world.sharedPath);
  },
  "a dead holder of this version": async (world: LeaseWorld) => {
    await world.acquire("departed");
  },
};

for (const [name, prepare] of Object.entries(startingPoints)) {
  test(`a kill at any step of acquire leaves a recoverable lease, starting from ${name}`, async (context) => {
    for (let target = 1; ; target += 1) {
      const world = await createLeaseWorld(context, ["departed"]);
      await prepare(world);
      const kill = runAtStep(target, () => Promise.reject(new Error("killed")));
      const outcome = await world.acquire("killed", killed(kill.before)).catch(() => "killed");
      if (!kill.ran()) {
        assert.equal(outcome, "acquired");
        assert.ok(target > 5);
        return;
      }
      world.endProcesses();
      const label = `killed before step ${target}`;
      const rival = await world.acquire("rival");
      assert.match(rival, /^(acquired|refused)$/u, label);
      if (rival === "refused") {
        assert.equal(await world.acquire("killed"), "held", label);
        assert.equal(await world.acquire("rival"), "refused", label);
        world.dead.add("killed");
        assert.equal(await world.acquire("rival"), "acquired", label);
      }
      assert.equal((await world.lease("rival").release()).status, "released", label);
      assert.equal(await acquireWithEarlierVersion(world, "earlier"), "acquired", label);
    }
  });
}

function killed(before: Step): Step {
  let isKilled = false;
  return async () => {
    if (isKilled) throw new Error("killed");
    try {
      await before();
    } catch (error) {
      isKilled = true;
      throw error;
    }
  };
}

async function recoversFromKilledRelease(
  world: LeaseWorld,
  survivor: string,
  target: number,
): Promise<boolean> {
  const kill = runAtStep(target, () => Promise.reject(new Error("killed")));
  await world
    .lease("holder", killed(kill.before))
    .release()
    .catch(() => undefined);
  if (!kill.ran()) return false;
  world.endProcesses();
  const label = `killed before step ${target}, then ${survivor}`;
  if (survivor === "rival") world.dead.add("holder");
  assert.match(await world.acquire(survivor), /^(acquired|held)$/u, label);
  assert.equal((await world.lease(survivor).release()).status, "released", label);
  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "acquired", label);
  return true;
}

const holders = {
  "this version": (world: LeaseWorld) => world.acquire("holder"),
  "the earlier version": (world: LeaseWorld) => acquireWithEarlierVersion(world, "holder"),
};

for (const [name, hold] of Object.entries(holders)) {
  test(`a kill at any step of release leaves a recoverable lease, taken by ${name}`, async (context) => {
    for (const survivor of ["holder", "rival"]) {
      let target = 0;
      let wasKilled = true;
      while (wasKilled) {
        target += 1;
        const world = await createLeaseWorld(context, []);
        assert.equal(await hold(world), "acquired");
        wasKilled = await recoversFromKilledRelease(world, survivor, target);
      }
      assert.ok(target > 4);
    }
  });
}

test("an earlier version is refused while a session holds, and can acquire after the release", async (context) => {
  const world = await createLeaseWorld(context, []);
  assert.equal(await world.acquire("current"), "acquired");

  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "refused");
  assert.equal(await releaseWithEarlierVersion(world, "earlier"), "refused");
  assert.equal(await world.acquire("current"), "held");

  assert.equal((await world.lease("current").release()).status, "released");
  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "acquired");
});

test("a lease taken by an earlier version blocks others and stays releasable by its session", async (context) => {
  const world = await createLeaseWorld(context, []);
  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "acquired");

  assert.equal(await world.acquire("current"), "refused");
  assert.equal(await world.acquire("earlier"), "held");
  assert.equal(await releaseWithEarlierVersion(world, "earlier"), "released");

  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "acquired");
  assert.equal((await world.lease("earlier").release()).status, "released");
  assert.equal(await world.acquire("current"), "acquired");
});

test("a half-written owner file blocks only while its writer may still be running", async (context) => {
  const world = await createLeaseWorld(context, []);
  const ownerFile = path.join(world.sharedPath, "owner.json");
  await mkdir(world.sharedPath);
  await writeFile(ownerFile, "");
  assert.equal(await world.acquire("current"), "refused");

  const aMinuteAgo = new Date(Date.now() - 60_000);
  await utimes(ownerFile, aMinuteAgo, aMinuteAgo);
  assert.equal(await world.acquire("current"), "acquired");
});

for (const [name, prepare] of Object.entries(startingPoints)) {
  test(`an acquire overtaken at any step by the other version never makes two holders, starting from ${name}`, async (context) => {
    for (const overtaken of ["earlier", "current"]) {
      for (let target = 1; ; target += 1) {
        const world = await createLeaseWorld(context, ["departed"]);
        await prepare(world);
        const isEarlier = overtaken === "earlier";
        let other = "";
        const overtake = runAtStep(target, async () => {
          other = isEarlier
            ? await world.acquire("current")
            : await acquireWithEarlierVersion(world, "earlier");
        });
        const own = isEarlier
          ? await acquireWithEarlierVersion(world, "earlier", overtake.before)
          : await world.acquire("current", overtake.before);
        if (!overtake.ran()) break;
        const holders = [own, other].filter((status) => status === "acquired");
        assert.ok(holders.length <= 1, `${overtaken} overtaken before step ${target}`);
      }
    }
  });
}

type PausedRace = {
  prepare(world: LeaseWorld): Promise<string>;
  pause(lease: CheckoutLease): Promise<{ status: string }>;
  overtake(world: LeaseWorld): Promise<string>;
};

async function assertWinnerStaysProtected(context: TestContext, race: PausedRace): Promise<void> {
  let target = 0;
  let wasPaused = true;
  let overtakenBy = 0;
  while (wasPaused) {
    target += 1;
    const world = await createLeaseWorld(context, ["departed"]);
    await race.prepare(world);
    let isTaken = false;
    let step = 0;
    const assertProtected = async (): Promise<void> => {
      const earlier = await acquireWithEarlierVersion(world, "earlier");
      assert.equal(earlier, "refused", `paused before step ${target}`);
    };
    const paused = world.lease("holder", async () => {
      step += 1;
      if (step === target) isTaken = /^(acquired|held)$/u.test(await race.overtake(world));
      if (isTaken) await assertProtected();
    });
    await race.pause(paused);
    wasPaused = step >= target;
    if (isTaken) {
      overtakenBy += 1;
      await assertProtected();
    }
  }
  assert.ok(overtakenBy > 0);
}

for (const [name, hold] of Object.entries(holders)) {
  test(`a paused release never exposes the lease that another session took meanwhile, taken by ${name}`, async (context) => {
    await assertWinnerStaysProtected(context, {
      prepare: hold,
      pause: (lease) => lease.release(),
      overtake: async (world) => {
        await world.lease("holder").release();
        return world.acquire("rival");
      },
    });
  });
}

test("a paused acquire never exposes the lease that a second acquire of its session took", async (context) => {
  await assertWinnerStaysProtected(context, {
    prepare: (world) => acquireWithEarlierVersion(world, "departed"),
    pause: (lease) => lease.acquire(() => Promise.resolve(undefined)),
    overtake: (world) => world.acquire("holder"),
  });
});

test("a paused acquire never exposes the lease that another session took after a release", async (context) => {
  await assertWinnerStaysProtected(context, {
    prepare: (world) => acquireWithEarlierVersion(world, "departed"),
    pause: (lease) => lease.acquire(() => Promise.resolve(undefined)),
    overtake: async (world) => {
      await world.acquire("holder");
      await world.lease("holder").release();
      return world.acquire("rival");
    },
  });
});

test("an interrupted release of an earlier version's lease keeps it held by its session", async (context) => {
  const world = await createLeaseWorld(context, []);
  assert.equal(await acquireWithEarlierVersion(world, "holder"), "acquired");
  const files: LeaseFiles = {
    ...world.files,
    rename: () => Promise.reject(new Error("killed")),
  };
  await assert.rejects(world.leaseWith(files, "holder").release());
  world.endProcesses();

  const status = await world.lease("rival").status();
  assert.equal(status.status, "held");
  assert.equal(status.metadata?.owner, "holder");
  assert.equal(await world.acquire("rival"), "refused");
  assert.equal((await world.lease("holder").release()).status, "released");
  assert.equal(await world.acquire("rival"), "acquired");
});

test("a release resumed after its time limit leaves the next holder's lease alone", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await createLeaseWorld(context, []);
  assert.equal(await world.acquire("holder"), "acquired");
  const unverifiable: LeaseFiles = {
    ...world.files,
    isVerifiablyRunning: () => Promise.resolve(undefined),
  };
  let isReleasing = false;
  const paused = world.leaseWith(
    {
      ...unverifiable,
      publishGeneration: async (directory, expected, text) => {
        isReleasing = true;
        return world.files.publishGeneration(directory, expected, text);
      },
      readlink: async (file) => {
        const target = await world.files.readlink(file);
        if (!isReleasing) return target;
        isReleasing = false;
        context.mock.timers.tick(70_000);
        const rival = world.leaseWith(unverifiable, "rival");
        const { status } = await rival.acquire(() => Promise.resolve(undefined));
        assert.equal(status, "acquired");
        return target;
      },
    },
    "holder",
  );
  await paused.release();

  assert.equal(await acquireWithEarlierVersion(world, "earlier"), "refused");
  assert.equal(await world.acquire("rival"), "held");
});

test("an interrupted release by an unidentifiable process blocks for a minute at most", async (context) => {
  const world = await createLeaseWorld(context, []);
  const files: LeaseFiles = {
    ...world.files,
    isVerifiablyRunning: () => Promise.resolve(undefined),
  };
  const release = (expected: number, acquiredAt: Date) =>
    world.files.publishGeneration(
      `${world.sharedPath}.v2`,
      expected,
      JSON.stringify({
        state: "releasing",
        owner: "holder",
        checkout: "/checkout",
        pid: process.pid,
        acquiredAt: acquiredAt.toISOString(),
        releaser: { pid: process.pid, started: null },
      }),
    );
  const rival = world.leaseWith(files, "rival");

  await release(0, new Date());
  assert.equal((await rival.acquire(() => Promise.resolve(undefined))).status, "refused");
  await release(1, new Date(Date.now() - 120_000));
  assert.equal((await rival.acquire(() => Promise.resolve(undefined))).status, "acquired");
});
