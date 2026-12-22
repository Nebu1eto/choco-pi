import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  deregisterInstanceAsync,
  readInstanceRegistry,
  recordLspChild,
  registerInstance,
  removeLspChild,
  updateHeartbeat,
} from "../clients/instance-registry.ts";
import { elapsedMs, fastestAttempt } from "./timing-support.ts";

const execFileAsync = promisify(execFile);
const registryModuleUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../clients/instance-registry.ts"),
).href;
const UNUSED_PID_BASE = 2 ** 30;

async function withRegistryHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-registry-"));
  const previous = process.env.CHOCO_PI_LSP_HOME;
  process.env.CHOCO_PI_LSP_HOME = home;
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.CHOCO_PI_LSP_HOME;
    else process.env.CHOCO_PI_LSP_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

function server(index: number) {
  return { pid: UNUSED_PID_BASE + index, serverId: `server-${index}`, command: "node" };
}

async function recordedServers(pid: number): Promise<number> {
  const entry = (await readInstanceRegistry()).find((instance) => instance.pid === pid);
  return new Set(entry?.lspChildren.map((child) => child.pid)).size;
}

async function assertNoLock(home: string): Promise<void> {
  assert.deepEqual(
    (await readdir(home)).filter((name) => name.includes(".lock")),
    [],
  );
}

test("200 concurrent record and heartbeat pairs lose no language server", async () => {
  await withRegistryHome(async (home) => {
    await registerInstance(home);
    for (let index = 0; index < 200; index++) {
      await Promise.all([recordLspChild(server(index)), updateHeartbeat()]);
    }
    assert.equal(await recordedServers(process.pid), 200);
    await deregisterInstanceAsync();
    assert.deepEqual(await readInstanceRegistry(), []);
    await assertNoLock(home);
  });
});

test("processes writing at the same time keep every record of each other", async () => {
  await withRegistryHome(async (home) => {
    const source = [
      `const registry = await import(${JSON.stringify(registryModuleUrl)});`,
      "await registry.registerInstance(process.cwd());",
      "for (let index = 0; index < 50; index++) {",
      `  const server = { pid: ${UNUSED_PID_BASE} + index, serverId: "s", command: "node" };`,
      "  await Promise.all([registry.recordLspChild(server), registry.updateHeartbeat()]);",
      "}",
      "console.log(process.pid);",
    ].join("\n");
    const writers = await Promise.all(
      Array.from({ length: 3 }, () =>
        execFileAsync(process.execPath, ["--input-type=module", "-e", source], { cwd: home }),
      ),
    );
    for (const { stdout } of writers) {
      assert.equal(await recordedServers(Number(stdout.trim())), 50);
    }
    await assertNoLock(home);
  });
});

test("a failed write is reported and does not block or erase later writes", async () => {
  await withRegistryHome(async (home) => {
    const registryFile = path.join(home, "instances.json");
    await mkdir(registryFile);
    await assert.rejects(recordLspChild(server(1)));
    await rm(registryFile, { recursive: true });
    await recordLspChild(server(2));
    assert.equal(await recordedServers(process.pid), 1);
    await assertNoLock(home);
  });
});

test("shutdown finishes promptly while another live process holds the lock", async () => {
  await withRegistryHome(async (home) => {
    await registerInstance(home);
    const lock = path.join(home, "instances.json.lock");
    await mkdir(lock);
    await writeFile(
      path.join(lock, "owner.json"),
      JSON.stringify({ pid: process.ppid, createdAt: Date.now(), token: "other" }),
    );
    const fastest = await fastestAttempt(4000, async () => {
      const pending = Promise.allSettled([recordLspChild(server(1)), recordLspChild(server(2))]);
      const elapsed = await elapsedMs(deregisterInstanceAsync);
      const outcomes = await pending;
      assert.deepEqual(
        outcomes.map((outcome) => outcome.status),
        ["rejected", "rejected"],
      );
      return elapsed;
    });
    assert.ok(fastest < 4000);
    await access(path.join(lock, "owner.json"));

    await rm(lock, { recursive: true });
    await recordLspChild(server(3));
    assert.equal(await recordedServers(process.pid), 1);
    await removeLspChild(server(3).pid);
    assert.equal(await recordedServers(process.pid), 0);
    await deregisterInstanceAsync();
    await assertNoLock(home);
  });
});
