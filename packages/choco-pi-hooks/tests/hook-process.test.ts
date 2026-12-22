import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { executeHandler, HookEngine } from "../src/index.ts";
import type { HookInput } from "../src/index.ts";
import { trustSandbox, trustSession } from "./trust-harness.ts";

const input: HookInput = {
  session_id: "s",
  transcript_path: "/t",
  cwd: process.cwd(),
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: {},
};
const PARENT = fileURLToPath(new URL("./fixtures/hook-parent.ts", import.meta.url));

async function pidFile(t: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "hooks-group-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, "pid");
}

const holdsGrandchild = (marker: string, ignoreTerm = false) => {
  const trap = ignoreTerm ? "trap '' TERM; " : "";
  return trap + "(" + trap + "sleep 30) & echo $! > " + marker + "; wait";
};

async function readPid(t: TestContext, marker: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const pid = Number(await readFile(marker, "utf8").catch(() => ""));
    if (pid > 0) {
      t.after(() => {
        if (isAlive(pid)) process.kill(pid, "SIGKILL");
      });
      return pid;
    }
    if (Date.now() > deadline) throw new Error("the hook never started its child");
    await new Promise((resolve) => setTimeout(resolve, 10));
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

async function assertDies(pid: number, withinMs = 1_500): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) assert.fail("the hook's child process is still running");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function within<Value>(promise: Promise<Value>, ms: number): Promise<Value> {
  return Promise.race([
    promise,
    new Promise<Value>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error("the hook did not settle in time"));
      }, ms).unref();
    }),
  ]);
}

const POSIX = { skip: process.platform === "win32" };

test(
  "aborting the turn cancels a running tool hook and kills its child processes",
  POSIX,
  async (t) => {
    const sandbox = await trustSandbox(t);
    const marker = path.join(sandbox.root, "pid");
    await sandbox.writeAgentSettings({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: holdsGrandchild(marker) }] }],
      },
    });
    const abort = new AbortController();
    const session = await trustSession({ cwd: sandbox.cwd, signal: abort.signal });
    await session.start();
    const call = session.toolCall();
    const pid = await readPid(t, marker);
    abort.abort();
    await within(call, 1_000);
    await assertDies(pid);
  },
);

test(
  "a cancelled hook reports cancelled and does not block, even with onFailure block",
  POSIX,
  async (t) => {
    const marker = await pidFile(t);
    const command = holdsGrandchild(marker);
    const engine = new HookEngine([
      {
        id: "user",
        kind: "user",
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command, onFailure: "block" }] }] },
      },
    ]);
    const abort = new AbortController();
    const running = engine.run(input, abort.signal);
    await readPid(t, marker);
    abort.abort();
    const result = await within(running, 1_000);
    assert.equal(result.invocations[0]?.status, "cancelled");
    assert.equal(result.blocked, false);
  },
);

test("PostToolUse hooks still run after the turn was aborted", async () => {
  const engine = new HookEngine([
    {
      id: "user",
      kind: "user",
      hooks: { PostToolUseFailure: [{ hooks: [{ type: "command", command: "echo '{}'" }] }] },
    },
  ]);
  const interrupted = { ...input, hook_event_name: "PostToolUseFailure" as const };
  const result = await engine.run(interrupted, AbortSignal.abort());
  assert.equal(result.invocations[0]?.status, "success");
});

for (const ignoreTerm of [false, true])
  test(
    `a timed-out hook leaves no child process${ignoreTerm ? " even when it ignores SIGTERM" : ""}`,
    POSIX,
    async (t) => {
      const marker = await pidFile(t);
      const running = executeHandler(
        { type: "command", command: holdsGrandchild(marker, ignoreTerm), timeout: 0.5 },
        input,
      );
      const pid = await readPid(t, marker);
      const result = await within(running, 1_500);
      assert.equal(result.timedOut, true);
      await assertDies(pid, 3_500);
    },
  );

for (const [ending, listener] of [
  ["exit", ""],
  ["SIGTERM", ""],
  ["SIGINT", ""],
  ["SIGINT", "before"],
  ["SIGINT", "after"],
] as const)
  test(
    `no hook process outlives its parent: ${ending} ${listener && `with another signal listener added ${listener}`}`,
    POSIX,
    async (t) => {
      const marker = await pidFile(t);
      const parent = spawn(process.execPath, [PARENT, marker, ending, listener], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      t.after(() => parent.kill("SIGKILL"));
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
        parent.once("exit", (code, signal) => {
          resolve([code, signal]);
        });
      });
      if (ending !== "exit") {
        await once(parent.stdout, "data");
        parent.kill(ending);
      }
      const [code, signal] = await within(exited, 5_000);
      if (ending === "SIGINT") assert.equal(signal, "SIGINT");
      else assert.equal(code, ending === "exit" ? 0 : 143);
      await assertDies(await readPid(t, marker));
    },
  );

test("shutdown cancels an async hook that started before a reload", POSIX, async (t) => {
  const sandbox = await trustSandbox(t);
  const marker = path.join(sandbox.root, "pid");
  const command = holdsGrandchild(marker);
  await sandbox.writeAgentSettings({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command, async: true }] }] },
  });
  const session = await trustSession({ cwd: sandbox.cwd });
  await session.start();
  const pid = await readPid(t, marker);
  await sandbox.writeAgentSettings({});
  await session.start("reload");
  assert.equal(isAlive(pid), true, "a reload lets the hook finish");
  await session.shutdown();
  await assertDies(pid);
});
