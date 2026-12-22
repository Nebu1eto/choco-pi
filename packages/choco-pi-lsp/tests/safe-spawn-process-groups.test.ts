import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeSpawnAsync, type SafeSpawnOptions } from "../clients/safe-spawn.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const safeSpawnUrl = pathToFileURL(path.join(packageRoot, "clients/safe-spawn.ts")).href;
const projectTrustUrl = pathToFileURL(path.join(packageRoot, "clients/project-trust.ts")).href;
const lockfileUrl = pathToFileURL(
  path.join(packageRoot, "../choco-pi-shared/node_modules/proper-lockfile/index.js"),
).href;
const posix = { skip: process.platform === "win32" };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertGone(pid: number): Promise<void> {
  assert.ok(pid > 0, "the grandchild reported its pid");
  for (let attempt = 0; attempt < 40 && isAlive(pid); attempt += 1) await delay(25);
  const survived = isAlive(pid);
  if (survived) process.kill(pid, "SIGKILL");
  assert.equal(survived, false, "the grandchild survived");
}

const sleeper = "sleep 60 & echo $!; wait";
const stubbornSleeper = "(trap '' TERM; while :; do sleep 1; done) & echo $!; wait";

test("a stopped command leaves no grandchild", posix, async () => {
  const stops: Array<[string, string, () => SafeSpawnOptions]> = [
    ["timeout", sleeper, () => ({ timeout: 500 })],
    ["aborted", sleeper, () => ({ signal: AbortSignal.timeout(500) })],
    [
      "signal",
      "sleep 60 & echo $!; echo more-than-the-limit; wait",
      () => ({ maxOutputBytes: 12 }),
    ],
    ["timeout", stubbornSleeper, () => ({ timeout: 500 })],
  ];
  for (const [failure, script, options] of stops) {
    const result = await safeSpawnAsync("sh", ["-c", script], options());
    assert.equal(result.failure, failure, script);
    await assertGone(Number.parseInt(result.stdout, 10));
  }
});

const parentSource = (pidFile: string, body: string) => `
const { safeSpawnAsync } = await import(${JSON.stringify(safeSpawnUrl)});
const { readFile } = await import("node:fs/promises");
(await import(${JSON.stringify(projectTrustUrl)})).setProjectTrustState("trusted");
void safeSpawnAsync("sh", ["-c", 'sleep 60 & echo $! > "$0"; wait', ${JSON.stringify(pidFile)}]);
while (!(await readFile(${JSON.stringify(pidFile)}, "utf-8").catch(() => ""))) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
${body}
`;

const hold = "setInterval(() => {}, 1000); console.log('ready');";
const signalled = "process.kill(process.pid, 'SIGTERM');";

async function runParent(body: string) {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-groups-"));
  const pidFile = path.join(root, "pid");
  try {
    const parent = spawn(
      process.execPath,
      ["--input-type=module", "-e", parentSource(pidFile, body)],
      { cwd: root, stdio: ["ignore", "pipe", "inherit"], timeout: 15_000, killSignal: "SIGKILL" },
    );
    let stdout = "";
    parent.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      parent.once("exit", (exitCode, exitSignal) => {
        resolve([exitCode, exitSignal]);
      });
    });
    await assertGone(Number(await readFile(pidFile, "utf-8")));
    return { code, signal, stdout };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a parent that exits normally leaves no surviving group", posix, async () => {
  assert.deepEqual(await runParent("process.exit(3);"), { code: 3, signal: null, stdout: "" });
});

test("a signalled parent without other handlers dies by that signal", posix, async () => {
  const { code, signal } = await runParent(`${hold} ${signalled}`);
  assert.deepEqual({ code, signal }, { code: null, signal: "SIGTERM" });
});

test("a signalled parent whose only other handler re-raises still dies", posix, async () => {
  const body = `await import(${JSON.stringify(lockfileUrl)}); ${hold} ${signalled}`;
  const { code, signal } = await runParent(body);
  assert.deepEqual({ code, signal }, { code: null, signal: "SIGTERM" });
});

test("the host's own signal handler runs once per signal and decides the exit", posix, async () => {
  const body = `
    let seen = 0;
    process.on("SIGTERM", () => {
      seen += 1;
      if (seen === 1) setTimeout(() => process.kill(process.pid, "SIGTERM"), 100);
      else setTimeout(() => { console.log("seen " + seen); process.exit(143); }, 100);
    });
    ${hold} ${signalled}
  `;
  assert.deepEqual(await runParent(body), { code: 143, signal: null, stdout: "ready\nseen 2\n" });
});
