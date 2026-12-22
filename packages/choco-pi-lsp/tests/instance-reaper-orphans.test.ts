import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sweepOrphans } from "../clients/instance-reaper.ts";
import {
  parseLinuxStartTicks,
  parsePsEvidence,
  parseWindowsEvidence,
  readProcessStartIdentity,
} from "../clients/process-identity.ts";
import {
  type InstanceEntry,
  readInstanceRegistry,
  recordLspChild,
  registerInstance,
} from "../clients/instance-registry.ts";

const registryModuleUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../clients/instance-registry.ts"),
).href;
const IDLE_SOURCE = "setInterval(() => {}, 1000)";
const OWNER_SOURCE = `
import { spawn } from "node:child_process";
const registry = await import(${JSON.stringify(registryModuleUrl)});
const server = spawn(process.execPath, ["-e", ${JSON.stringify(IDLE_SOURCE)}], { detached: true, stdio: "ignore" });
server.unref();
await registry.registerInstance(process.cwd());
await registry.recordLspChild({ pid: server.pid, serverId: "test", command: process.execPath });
console.log(server.pid);
setInterval(() => {}, 1000);
`;

class Fixture {
  readonly home: string;
  readonly pids: number[] = [];

  constructor(home: string) {
    this.home = home;
  }

  async startOwner(): Promise<{ owner: ChildProcess; ownerPid: number; serverPid: number }> {
    const owner = spawn(process.execPath, ["--input-type=module", "-e", OWNER_SOURCE], {
      cwd: this.home,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ownerPid = this.track(owner);
    const serverPid = await new Promise<number>((resolve) => {
      owner.stdout.once("data", (chunk: Buffer) => {
        resolve(Number(chunk.toString().trim()));
      });
    });
    assert.ok(serverPid > 1);
    this.pids.push(serverPid);
    return { owner, ownerPid, serverPid };
  }

  async startIdle(): Promise<number> {
    const child = spawn(process.execPath, ["-e", IDLE_SOURCE], { detached: true, stdio: "ignore" });
    await once(child, "spawn");
    return this.track(child);
  }

  async editRegistry(edit: (instances: InstanceEntry[]) => void): Promise<void> {
    const instances = await readInstanceRegistry();
    edit(instances);
    await writeFile(path.join(this.home, "instances.json"), JSON.stringify({ instances }));
  }

  private track(child: ChildProcess): number {
    assert.ok(child.pid);
    this.pids.push(child.pid);
    return child.pid;
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-reaper-"));
  const previous = process.env.CHOCO_PI_LSP_HOME;
  process.env.CHOCO_PI_LSP_HOME = home;
  const fixture = new Fixture(home);
  try {
    await run(fixture);
  } finally {
    for (const pid of fixture.pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    if (previous === undefined) delete process.env.CHOCO_PI_LSP_HOME;
    else process.env.CHOCO_PI_LSP_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertExits(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && isAlive(pid); attempt++) await delay(50);
  assert.equal(isAlive(pid), false, `process ${pid} should have been stopped`);
}

async function assertSurvives(pid: number): Promise<void> {
  await delay(300);
  assert.equal(isAlive(pid), true, `process ${pid} should have been left running`);
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

test("a process start identity does not depend on the locale or the time zone", async () => {
  const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
  try {
    process.env.TZ = "Asia/Seoul";
    process.env.LC_ALL = "ko_KR.UTF-8";
    const first = await readProcessStartIdentity(process.pid);
    process.env.TZ = "America/St_Johns";
    process.env.LC_ALL = "C";
    assert.ok(first);
    assert.equal(await readProcessStartIdentity(process.pid), first);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
});

test("process listings of each platform yield a start identity or nothing", () => {
  const tail = Array.from({ length: 30 }, (_, index) => String(index + 4)).join(" ");
  assert.equal(parseLinuxStartTicks(`42 (a) b (c) S ${tail}`), "22");
  assert.equal(parseLinuxStartTicks("42 (node) S 1 2"), undefined);
  assert.deepEqual(
    parsePsEvidence("  42 Tue Dec  1 08:18:53 2026     /bin/node x\n 43 garbage\n").get(42),
    { startIdentity: `ps-v1:${Date.UTC(2026, 11, 1, 8, 18, 53)}`, commandLine: "/bin/node x" },
  );
  assert.equal(parsePsEvidence("43 garbage").size, 0);
  assert.deepEqual(
    [...parseWindowsEvidence("42\t639000000000000000\tnode.exe x\r\n43\t\tnode.exe\r\n")],
    [[42, { startIdentity: "cim-v1:639000000000000000", commandLine: "node.exe x" }]],
  );
});

test("the servers of a dead owner are stopped and those of a live owner are not", async () => {
  await withFixture(async (fixture) => {
    const dead = await fixture.startOwner();
    const live = await fixture.startOwner();
    const own = await fixture.startIdle();
    await registerInstance(fixture.home);
    await recordLspChild({ pid: own, serverId: "own", command: process.execPath });
    await kill(dead.owner);
    assert.equal(isAlive(dead.serverPid), true);

    await sweepOrphans();

    await assertExits(dead.serverPid);
    await assertSurvives(live.serverPid);
    assert.equal(isAlive(own), true);
    const remaining = (await readInstanceRegistry()).map((instance) => instance.pid);
    assert.deepEqual(new Set(remaining), new Set([live.ownerPid, process.pid]));
  });
});

test("a server is an orphan when its owner pid now belongs to a later process", async () => {
  await withFixture(async (fixture) => {
    const { owner, ownerPid, serverPid } = await fixture.startOwner();
    await kill(owner);
    await delay(1100);
    const laterProcess = await fixture.startIdle();
    await fixture.editRegistry((instances) => {
      for (const instance of instances) {
        if (instance.pid === ownerPid) instance.pid = laterProcess;
      }
    });

    await sweepOrphans();

    await assertExits(serverPid);
    assert.equal(isAlive(laterProcess), true);
    assert.deepEqual(await readInstanceRegistry(), []);
  });
});

test("a new process with a reused pid does not adopt the servers of the previous owner", async () => {
  await withFixture(async (fixture) => {
    const { owner, ownerPid, serverPid } = await fixture.startOwner();
    await kill(owner);
    await fixture.editRegistry((instances) => {
      for (const instance of instances) {
        if (instance.pid === ownerPid) instance.pid = process.pid;
      }
    });
    await registerInstance(fixture.home);

    await sweepOrphans();

    await assertExits(serverPid);
    const remaining = await readInstanceRegistry();
    assert.deepEqual(
      remaining.map((instance) => [instance.pid, instance.lspChildren.length]),
      [[process.pid, 0]],
    );
  });
});

test("an unrelated process that reused a recorded server pid is not stopped", async () => {
  await withFixture(async (fixture) => {
    const { owner, serverPid } = await fixture.startOwner();
    await kill(owner);
    process.kill(serverPid, "SIGKILL");
    await delay(1100);
    const unrelated = await fixture.startIdle();
    await fixture.editRegistry((instances) => {
      for (const child of instances.flatMap((instance) => instance.lspChildren)) {
        if (child.pid === serverPid) child.pid = unrelated;
      }
    });

    await sweepOrphans();

    await assertSurvives(unrelated);
  });
});

test("a record from before start times were stored never stops a process", async () => {
  await withFixture(async (fixture) => {
    const { owner, serverPid } = await fixture.startOwner();
    await kill(owner);
    await fixture.editRegistry((instances) => {
      for (const instance of instances) {
        Reflect.deleteProperty(instance, "startIdentity");
        for (const child of instance.lspChildren) Reflect.deleteProperty(child, "startIdentity");
      }
    });

    await sweepOrphans();

    await assertSurvives(serverPid);
  });
});
