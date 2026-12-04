import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  createExecSessionManager,
  type ExecSessionChangeReason,
  type ExecSessionManager,
} from "../src/tools/exec/session-manager.ts";

async function withManager(run: (manager: ExecSessionManager) => Promise<void>): Promise<void> {
  const manager = createExecSessionManager({});
  try {
    await run(manager);
  } finally {
    await manager.shutdown();
  }
}

function startLongRunningSession(manager: ExecSessionManager) {
  return manager.exec({ cmd: "sleep 30", login: false, yield_time_ms: 250 }, tmpdir());
}

test("a completed session replays its result on an empty poll and refuses stdin", async () => {
  await withManager(async (manager) => {
    const exits: Array<[number, string]> = [];
    manager.onSessionExit((sessionId, command) => exits.push([sessionId, command]));
    const result = await manager.exec(
      { cmd: "printf done", login: false, yield_time_ms: 10_000 },
      tmpdir(),
    );
    assert.equal(result.exit_code, 0);
    assert.equal(result.session_id, undefined);
    assert.equal(result.output, "done");
    assert.deepEqual(exits, [[1, "printf done"]]);
    assert.equal(manager.hasSession(1), false);
    assert.equal(manager.getSessionCommand(1), "printf done");

    const replay = await manager.write({ session_id: 1 });
    assert.equal(replay.exit_code, 0);
    assert.equal(replay.output, "done");
    await assert.rejects(manager.write({ session_id: 1, chars: "x" }), {
      message: "Process id 1 already exited with code 0; cannot write stdin",
    });
  });
});

test("a running pipe session lists, refuses stdin, and terminates once", async () => {
  await withManager(async (manager) => {
    const reasons: ExecSessionChangeReason[] = [];
    manager.onSessionChange((reason) => reasons.push(reason));
    const started = await startLongRunningSession(manager);
    const sessionId = started.session_id;
    assert.equal(sessionId, 1);
    assert.equal(started.exit_code, undefined);
    assert.deepEqual(
      manager.listSessions().map(({ id, command, running, terminating }) => ({
        id,
        command,
        running,
        terminating,
      })),
      [{ id: 1, command: "sleep 30", running: true, terminating: false }],
    );
    await assert.rejects(manager.write({ session_id: 1, chars: "x" }), {
      message:
        "stdin is closed for this session; rerun exec_command with tty=true to keep stdin open",
    });

    assert.equal(manager.terminateSession(1), true);
    assert.equal(manager.terminateSession(1), false);
    const finished = await manager.write({ session_id: 1, yield_time_ms: 5_000 });
    assert.notEqual(finished.exit_code, undefined);
    assert.equal(manager.hasSession(1), false);
    assert.deepEqual(manager.listSessions(), []);
    assert.ok(reasons.includes("start"));
    assert.ok(reasons.includes("terminate"));
    assert.ok(reasons.includes("exit"));
    assert.ok(reasons.indexOf("start") < reasons.indexOf("terminate"));
  });
});

test("a TTY session accepts stdin and reports the command result", async () => {
  await withManager(async (manager) => {
    const started = await manager.exec(
      { cmd: "read line; printf 'got:%s' \"$line\"", tty: true, login: false, yield_time_ms: 500 },
      tmpdir(),
    );
    assert.equal(started.session_id, 1);
    const answered = await manager.write({ session_id: 1, chars: "hello\n", yield_time_ms: 5_000 });
    assert.equal(answered.exit_code, 0);
    assert.match(answered.output, /got:hello/);
  });
});

test("unknown ids, aborted writes and a shut down manager are rejected", async () => {
  const manager = createExecSessionManager({});
  await assert.rejects(manager.write({ session_id: 99 }), { message: "Unknown process id 99" });
  await assert.rejects(manager.write({ session_id: 99 }, AbortSignal.abort()), {
    message: "write_stdin aborted",
  });
  const firstShutdown = manager.shutdown();
  assert.equal(manager.shutdown(), firstShutdown);
  await firstShutdown;
  await assert.rejects(manager.exec({ cmd: "true" }, tmpdir()), {
    message: "exec manager is shut down",
  });
  await assert.rejects(manager.write({ session_id: 1 }), { message: "exec manager is shut down" });
});
