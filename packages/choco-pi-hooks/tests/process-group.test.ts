import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { executeHandler } from "../src/index.ts";
import type { HookInput } from "../src/index.ts";

const HOST = fileURLToPath(new URL("./fixtures/process-group-host.ts", import.meta.url));
const POSIX = { skip: process.platform === "win32" };
const input: HookInput = {
  session_id: "s",
  transcript_path: "/t",
  cwd: process.cwd(),
  hook_event_name: "PreToolUse",
};

const HOST_LIMIT_MS = 90_000;
const GONE_LIMIT_MS = 10_000;
const KILL_DELAY_MS = 2_000;
const EMPTY_CHECK_MS = 250;
const realSetTimeout = setTimeout;

interface HostExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

async function scratch(t: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "hooks-group-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(
  condition: () => boolean | Promise<boolean>,
  failure: string,
  withinMs = GONE_LIMIT_MS,
): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(failure);
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
}

async function recordedPid(t: TestContext, file: string): Promise<number> {
  let pid = 0;
  await until(
    async () => {
      pid = Number(await readFile(file, "utf8").catch(() => ""));
      return pid > 0;
    },
    "the hook never recorded " + path.basename(file),
    HOST_LIMIT_MS,
  );
  t.after(() => {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  return pid;
}

async function endHost(
  t: TestContext,
  hook: "held" | "helper" | "cancelled",
  companion: string,
  ending: "exit" | "idle" | "SIGTERM" | "SIGHUP" | "SIGINT",
): Promise<HostExit & { pids: number[] }> {
  const directory = await scratch(t);
  const host = spawn(process.execPath, [HOST, directory, hook, companion, ending], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => host.kill("SIGKILL"));
  const exited = new Promise<HostExit>((resolve) => {
    host.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  let overdue = false;
  const limit = setTimeout(() => {
    overdue = true;
    host.kill("SIGKILL");
  }, HOST_LIMIT_MS);
  let outcome: HostExit;
  try {
    await Promise.race([once(host.stdout, "data"), exited]);
    if (ending !== "exit" && ending !== "idle") host.kill(ending);
    outcome = await exited;
  } finally {
    clearTimeout(limit);
  }
  assert.equal(overdue, false, "the host did not end by itself");
  const names = companion.startsWith("lsp") ? ["hook", "lsp"] : ["hook"];
  const pids = await Promise.all(names.map((name) => recordedPid(t, path.join(directory, name))));
  return { ...outcome, pids };
}

const gone = (pids: number[]) =>
  until(() => !pids.some(isAlive), "a child process outlived the host");

for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
  for (const companion of ["alone", "lsp-before", "lsp-after"])
    test(
      `${signal} ends a host without a listener and all its groups: ${companion}`,
      POSIX,
      async (t) => {
        const outcome = await endHost(t, "held", companion, signal);
        assert.equal(outcome.signal, signal);
        await gone(outcome.pids);
      },
    );

  test(`${signal} leaves the way a host ends to its own listener`, POSIX, async (t) => {
    const outcome = await endHost(t, "held", "host", signal);
    assert.deepEqual([outcome.code, outcome.signal], [7, null]);
    await gone(outcome.pids);
  });
}

for (const ending of ["exit", "idle", "SIGTERM"] as const) {
  test(
    `a helper left by a normally finished hook survives its host: ${ending}`,
    POSIX,
    async (t) => {
      const { pids } = await endHost(t, "helper", "alone", ending);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(pids.every(isAlive));
    },
  );

  test(
    `a process left by a cancelled hook ends with the host at once: ${ending}`,
    POSIX,
    async (t) => {
      const { pids } = await endHost(t, "cancelled", "alone", ending);
      await gone(pids);
    },
  );
}

test("a normally finished hook leaves no listener behind", POSIX, async () => {
  const listeners = () =>
    ["exit", "SIGINT", "SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
  const before = listeners();
  await executeHandler({ type: "command", command: "sleep 0.3 >/dev/null 2>&1 &" }, input);
  assert.deepEqual(listeners(), before);
});

test(
  "a timed-out hook's group is killed even when a member outlives the shell",
  POSIX,
  async (t) => {
    const file = path.join(await scratch(t), "pid");
    const member = "(exec sleep 300) </dev/null >/dev/null 2>&1";
    const command = `trap '' TERM; ${member} & echo $! > '${file}'; trap - TERM; wait`;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const running = executeHandler({ type: "command", command, timeout: 0.5 }, input);
    const pid = await recordedPid(t, file);
    t.mock.timers.tick(500);
    assert.equal((await running).timedOut, true);
    assert.equal(isAlive(pid), true);
    t.mock.timers.tick(KILL_DELAY_MS);
    await until(() => !isAlive(pid), "the member was not killed");
  },
);

test(
  "an emptied group is not signalled while a process outside it holds the streams",
  POSIX,
  async (t) => {
    const file = path.join(await scratch(t), "pid");
    const script =
      "const c = require('child_process').spawn('sleep', ['300'], { detached: true, stdio: 'inherit' });" +
      "require('fs').writeFileSync(process.argv[1], String(c.pid)); c.unref();";
    const signalled: number[] = [];
    let emptyChecks = 0;
    const kill = process.kill.bind(process);
    t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      if (pid < 0 && signal === 0) emptyChecks += 1;
      else if (pid < 0) signalled.push(pid);
      return kill(pid, signal);
    });
    const args = ["-e", script, file];
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const running = executeHandler(
      { type: "command", command: process.execPath, args, timeout: 1.5 },
      input,
    );
    await recordedPid(t, file);
    await until(() => emptyChecks > 0, "the end of the hook was not seen");
    t.mock.timers.tick(EMPTY_CHECK_MS);
    t.mock.timers.tick(1_500);
    assert.equal((await running).timedOut, true);
    t.mock.timers.tick(KILL_DELAY_MS);
    assert.deepEqual(signalled, []);
  },
);

test("a group that ends after SIGTERM is not killed by its old id later", POSIX, async (t) => {
  const file = path.join(await scratch(t), "pid");
  const child = 'trap "sleep 0.2; exit" TERM; echo $$ > "$0"; while :; do sleep 0.05; done';
  const command = `sh -c '${child}' '${file}' </dev/null >/dev/null 2>&1 & wait`;
  const kill = process.kill.bind(process);
  const sent: Array<string | number | undefined> = [];
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid < 0) sent.push(signal);
    return kill(pid, signal);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = executeHandler({ type: "command", command, timeout: 0.5 }, input);
  const pid = await recordedPid(t, file);
  t.mock.timers.tick(500);
  await running;
  await until(() => sent.includes(0), "the end of the hook was not seen");
  await gone([pid]);
  t.mock.timers.tick(EMPTY_CHECK_MS);
  t.mock.timers.tick(KILL_DELAY_MS);
  assert.ok(sent.includes("SIGTERM"));
  assert.ok(!sent.includes("SIGKILL"));
});
