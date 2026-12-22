import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ShellManager,
  type CancelScheduledTimer,
  type ShellChangeEvent,
  type ShellResult,
} from "../src/shell-manager.ts";

const cwd = process.cwd();

async function waitFor<T>(
  read: () => T,
  accept: (value: T) => boolean,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = read();
  while (!accept(value)) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for condition: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    value = read();
  }
  return value;
}

function readShell(manager: ShellManager, shellId: string, ownerId = "owner") {
  return manager.read({ requesterId: ownerId, isAdmin: false, shellId });
}

function isTerminal(shell: ShellResult): boolean {
  return shell.state !== "running";
}

test(
  "a finished command is not failed when only exited processes are left in its group",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const manager = new ShellManager();
    const kill = process.kill.bind(process);
    t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
      if (signal !== "SIGKILL") return kill(pid, signal);
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      const { shellId } = manager.start({ ownerId: "owner", command: "echo done", cwd });
      const { shell } = await waitFor(
        () => readShell(manager, shellId),
        (result) => isTerminal(result.shell),
      );
      assert.equal(shell.state, "exited");
      assert.equal(shell.error, undefined);
    } finally {
      await manager.dispose();
    }
  },
);

test(
  "a group that survives the final SIGKILL is reported within about a second",
  { skip: process.platform === "win32" },
  async (t) => {
    const manager = new ShellManager();
    const kill = process.kill.bind(process);
    let groupPid: number | undefined;
    t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
      if (groupPid === undefined || pid !== -groupPid) return kill(pid, signal);
      if (signal === "SIGKILL") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return true;
    });
    try {
      const startedAt = Date.now();
      const { shellId, pid } = manager.start({ ownerId: "owner", command: "echo done", cwd });
      groupPid = pid;
      const { shell } = await waitFor(
        () => readShell(manager, shellId),
        (result) => isTerminal(result.shell),
      );
      assert.equal(shell.error, "Failed to send SIGKILL: kill EPERM");
      assert.equal(shell.state, "failed");
      assert.ok(Date.now() - startedAt < 3_000);
    } finally {
      await manager.dispose();
    }
  },
);

interface ManualTimer {
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class ManualScheduler {
  readonly timers: ManualTimer[] = [];

  readonly schedule = (callback: () => void, delayMs: number): CancelScheduledTimer => {
    const timer: ManualTimer = { delayMs, callback, cancelled: false, fired: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  pending(delayMs: number): ManualTimer[] {
    return this.timers.filter(
      (timer) => timer.delayMs === delayMs && !timer.cancelled && !timer.fired,
    );
  }

  fire(delayMs: number): void {
    const [timer, ...rest] = this.pending(delayMs);
    assert.ok(timer, `no pending timer with delay ${delayMs}ms`);
    assert.equal(rest.length, 0, `ambiguous pending timers with delay ${delayMs}ms`);
    timer.fired = true;
    timer.callback();
  }

  drain(): void {
    for (let timer = this.nextPending(); timer; timer = this.nextPending()) {
      timer.fired = true;
      timer.callback();
    }
  }

  private nextPending(): ManualTimer | undefined {
    return this.timers.find((timer) => !timer.cancelled && !timer.fired);
  }
}

function escapedDescendantCommand(parentKeepsRunning: boolean): string {
  const descendant = "setInterval(() => {}, 1000)";
  return [
    ...(parentKeepsRunning ? ['process.on("SIGTERM", () => {})'] : []),
    'const { spawn } = require("node:child_process")',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { detached: true, stdio: ["ignore", 1, 2] })`,
    'process.stdout.write(String(child.pid) + "\\n")',
    "child.unref()",
    ...(parentKeepsRunning ? ["setInterval(() => {}, 1000)"] : []),
  ].join(";");
}

async function killFixture(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.equal("code" in error ? error.code : undefined, "ESRCH");
  }
  await waitFor(
    () => processExists(pid),
    (exists) => !exists,
  );
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.ok(error instanceof Error);
    if (("code" in error ? error.code : undefined) === "ESRCH") return false;
    throw error;
  }
}

test("start returns before completion, keeps streams separate, and later reports exit state", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  try {
    const startTime = performance.now();
    const started = manager.start({
      ownerId: "owner",
      cwd,
      command:
        'setTimeout(() => { process.stdout.write("out\\n"); process.stderr.write("err\\n"); }, 500); setTimeout(() => process.exit(7), 700)',
    });
    const startElapsedMs = performance.now() - startTime;

    assert.equal(started.state, "running");
    assert.ok(startElapsedMs < 500, `start took ${startElapsedMs.toFixed(1)}ms`);

    const completed = await waitFor(
      () => readShell(manager, started.shellId),
      (result) => isTerminal(result.shell),
    );
    assert.equal(completed.shell.state, "exited");
    assert.equal(completed.shell.exitCode, 7);
    assert.equal(completed.stdout.data, "out\n");
    assert.equal(completed.stderr.data, "err\n");
    assert.ok(completed.shell.endedAt !== undefined);
  } finally {
    await manager.dispose();
  }
});

test("change events report ordered start, stop update, and final snapshots", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  const events: ShellChangeEvent[] = [];
  manager.onChange((event) => events.push(event));
  try {
    const started = manager.start({
      ownerId: "owner",
      cwd,
      command:
        'process.stdout.write("first"); setTimeout(() => process.stdout.write("second"), 25); setInterval(() => {}, 1000)',
    });
    const stopped = await manager.stop({
      requesterId: "owner",
      isAdmin: false,
      shellId: started.shellId,
    });

    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "update", "end"],
    );
    assert.equal(events[0]?.shell.state, "running");
    assert.equal(events[0]?.shell.endedAt, undefined);
    assert.equal(events[1]?.shell.state, "running");
    assert.equal(events[1]?.shell.endedAt, undefined);
    assert.equal(events[2]?.shell.state, "stopped");
    assert.equal(events[2]?.shell.endedAt, stopped.endedAt);
    assert.ok(events.every((event) => event.shell.shellId === started.shellId));
  } finally {
    await manager.dispose();
  }
});

test("change listener unsubscribe is idempotent", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  const eventTypes: ShellChangeEvent["type"][] = [];
  const unsubscribe = manager.onChange((event) => eventTypes.push(event.type));
  try {
    const started = manager.start({
      ownerId: "owner",
      cwd,
      command: "setInterval(() => {}, 1000)",
    });
    unsubscribe();
    unsubscribe();
    await manager.stop({ requesterId: "owner", isAdmin: false, shellId: started.shellId });

    assert.deepEqual(eventTypes, ["start"]);
  } finally {
    await manager.dispose();
  }
});

test("change listener exceptions do not interrupt other listeners or shell lifecycle", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  const eventTypes: ShellChangeEvent["type"][] = [];
  manager.onChange(() => {
    throw new Error("listener failure");
  });
  manager.onChange((event) => eventTypes.push(event.type));
  try {
    const started = manager.start({
      ownerId: "owner",
      cwd,
      command: "setInterval(() => {}, 1000)",
    });
    const stopped = await manager.stop({
      requesterId: "owner",
      isAdmin: false,
      shellId: started.shellId,
    });

    assert.equal(stopped.state, "stopped");
    assert.deepEqual(eventTypes, ["start", "update", "end"]);
  } finally {
    await manager.dispose();
  }
});

test("dispose delivers final change events before clearing listeners", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  const eventTypes: ShellChangeEvent["type"][] = [];
  manager.onChange((event) => eventTypes.push(event.type));
  manager.start({
    ownerId: "owner",
    cwd,
    command: "setInterval(() => {}, 1000)",
  });

  await manager.dispose();

  assert.deepEqual(eventTypes, ["start", "update", "end"]);
});

test(
  "an escaped descendant holding inherited pipes cannot block natural completion or disposal",
  { skip: process.platform === "win32" },
  async () => {
    const manager = new ShellManager({
      shell: process.execPath,
      shellArgs: ["-e"],
      outputDrainMs: 100,
      killFinalizeMs: 100,
      stopGraceMs: 100,
    });
    const escapedPids: number[] = [];
    try {
      const startedAt = performance.now();
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: escapedDescendantCommand(false),
      });
      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      escapedPids.push(Number.parseInt(withPid.stdout.data, 10));

      const completed = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => isTerminal(result.shell),
        2_000,
      );
      assert.equal(completed.shell.state, "exited");
      assert.equal(completed.shell.exitCode, 0);
      assert.ok(performance.now() - startedAt < 1_500);

      const stopStartedAt = performance.now();
      assert.equal(
        (await manager.stop({ requesterId: "owner", isAdmin: false, shellId: started.shellId }))
          .state,
        "exited",
      );
      assert.ok(performance.now() - stopStartedAt < 250);

      const disposingShell = manager.start({
        ownerId: "owner",
        cwd,
        command: escapedDescendantCommand(false),
      });
      const disposingWithPid = await waitFor(
        () => readShell(manager, disposingShell.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      escapedPids.push(Number.parseInt(disposingWithPid.stdout.data, 10));
      const disposeStartedAt = performance.now();
      await manager.dispose();
      assert.ok(performance.now() - disposeStartedAt < 1_000);
      assert.notEqual(readShell(manager, disposingShell.shellId).shell.state, "running");
    } finally {
      await manager.dispose();
      for (const pid of escapedPids) await killFixture(pid);
    }
  },
);

test(
  "natural drain finalization kills a same-group background job before reporting terminal state",
  { skip: process.platform === "win32" },
  async () => {
    const manager = new ShellManager({
      shell: "/bin/sh",
      shellArgs: ["-c"],
      outputDrainMs: 100,
    });
    let backgroundPid: number | undefined;
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: "sleep 30 & echo $!",
      });
      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      const pid = Number.parseInt(withPid.stdout.data, 10);
      backgroundPid = pid;
      assert.equal(processExists(pid), true);

      const completed = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => isTerminal(result.shell),
        2_000,
      );
      assert.equal(completed.shell.state, "exited");
      assert.equal(completed.shell.exitCode, 0);
      await waitFor(
        () => processExists(pid),
        (exists) => !exists,
        2_000,
      );
    } finally {
      await manager.dispose();
      await killFixture(backgroundPid);
    }
  },
);

test(
  "redirected stdio finalization kills a same-group background job before disposal",
  { skip: process.platform === "win32" },
  async () => {
    const manager = new ShellManager({ shell: "/bin/sh", shellArgs: ["-c"] });
    let backgroundPid: number | undefined;
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: "sleep 30 >/dev/null 2>&1 & echo $!",
      });
      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      const pid = Number.parseInt(withPid.stdout.data, 10);
      backgroundPid = pid;

      const completed = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => isTerminal(result.shell),
        2_000,
      );
      assert.equal(completed.shell.state, "exited");
      assert.equal(completed.shell.exitCode, 0);
      await waitFor(
        () => processExists(pid),
        (exists) => !exists,
        2_000,
      );
      assert.equal(processExists(pid), false);

      await manager.dispose();
      assert.equal(processExists(pid), false);
    } finally {
      await manager.dispose();
      await killFixture(backgroundPid);
    }
  },
);

const STOP_GRACE_MS = 1_000;
const KILL_FINALIZE_MS = 2_000;
const OUTPUT_DRAIN_MS = 3_000;

function manualEscalationManager(scheduler: ManualScheduler): ShellManager {
  return new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    stopGraceMs: STOP_GRACE_MS,
    killFinalizeMs: KILL_FINALIZE_MS,
    outputDrainMs: OUTPUT_DRAIN_MS,
    scheduleTimer: scheduler.schedule,
  });
}

async function disposeWithManualTimers(
  manager: ShellManager,
  scheduler: ManualScheduler,
): Promise<void> {
  const disposing = manager.dispose();
  scheduler.drain();
  await disposing;
}

test(
  "SIGKILL escalation force-finalizes once when an escaped descendant prevents close",
  { skip: process.platform === "win32" },
  async () => {
    const scheduler = new ManualScheduler();
    const manager = manualEscalationManager(scheduler);
    const endEvents: ShellChangeEvent[] = [];
    manager.onChange((event) => {
      if (event.type === "end") endEvents.push(event);
    });
    let escapedPid: number | undefined;
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: escapedDescendantCommand(true),
      });
      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      escapedPid = Number.parseInt(withPid.stdout.data, 10);

      const stopping = manager.stop({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
      });
      assert.equal(scheduler.pending(STOP_GRACE_MS).length, 1);
      scheduler.fire(STOP_GRACE_MS);
      assert.equal(scheduler.pending(KILL_FINALIZE_MS).length, 1);

      const exited = await waitFor(
        () => readShell(manager, started.shellId).shell,
        (shell) => shell.signal !== undefined,
      );
      assert.equal(exited.signal, "SIGKILL");
      assert.equal(exited.state, "running");
      assert.equal(scheduler.pending(OUTPUT_DRAIN_MS).length, 1);
      assert.equal(endEvents.length, 0);

      scheduler.fire(KILL_FINALIZE_MS);
      const stopped = await stopping;
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.signal, "SIGKILL");
      assert.equal(endEvents.length, 1);
      assert.deepEqual(endEvents[0]?.shell, stopped);
      assert.equal(scheduler.pending(OUTPUT_DRAIN_MS).length, 0);
      assert.equal(processExists(escapedPid), true);

      await killFixture(escapedPid);
      for (const timer of scheduler.timers) timer.callback();
      const afterLateEvents = readShell(manager, started.shellId);
      assert.deepEqual(afterLateEvents.shell, stopped);
      assert.equal(afterLateEvents.stdout.data, `${escapedPid}\n`);
      assert.equal(endEvents.length, 1);
    } finally {
      await disposeWithManualTimers(manager, scheduler);
      await killFixture(escapedPid);
    }
  },
);

test(
  "exit metadata observed after SIGKILL force-finalization is not recorded",
  { skip: process.platform === "win32" },
  async () => {
    const scheduler = new ManualScheduler();
    const manager = manualEscalationManager(scheduler);
    const endEvents: ShellChangeEvent[] = [];
    manager.onChange((event) => {
      if (event.type === "end") endEvents.push(event);
    });
    let escapedPid: number | undefined;
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: escapedDescendantCommand(true),
      });
      const parentPid = started.pid;
      assert.ok(parentPid !== undefined);
      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      escapedPid = Number.parseInt(withPid.stdout.data, 10);

      const stopping = manager.stop({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
      });
      scheduler.fire(STOP_GRACE_MS);
      scheduler.fire(KILL_FINALIZE_MS);
      const stopped = await stopping;
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.signal, undefined);
      assert.equal(stopped.exitCode, undefined);
      assert.equal(endEvents.length, 1);

      await waitFor(
        () => processExists(parentPid),
        (exists) => !exists,
      );
      assert.deepEqual(readShell(manager, started.shellId).shell, stopped);
      assert.equal(endEvents.length, 1);
    } finally {
      await disposeWithManualTimers(manager, scheduler);
      await killFixture(escapedPid);
    }
  },
);

test("cursor reads are incremental and bounded buffers report dropped absolute UTF-8 offsets", async () => {
  const manager = new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    bufferBytes: 12,
  });
  try {
    const started = manager.start({
      ownerId: "owner",
      cwd,
      command:
        'const bytes = Buffer.from("012345éXYZabcd"); process.stdout.write(bytes.subarray(0, 7)); setTimeout(() => { process.stdout.write(bytes.subarray(7)); process.stderr.write("ERR"); }, 25)',
    });
    await waitFor(
      () => readShell(manager, started.shellId),
      (result) => isTerminal(result.shell),
    );

    const first = manager.read({
      requesterId: "owner",
      isAdmin: false,
      shellId: started.shellId,
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 4,
    });
    assert.deepEqual(first.stdout, {
      data: "345",
      startOffset: 3,
      nextOffset: 6,
      endOffset: 15,
      dropped: true,
    });
    assert.deepEqual(first.stderr, {
      data: "ERR",
      startOffset: 0,
      nextOffset: 3,
      endOffset: 3,
      dropped: false,
    });

    let offset = first.stdout.nextOffset;
    let remaining = "";
    while (offset < first.stdout.endOffset) {
      const next = manager.read({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
        stdoutOffset: offset,
        maxBytes: 4,
      }).stdout;
      assert.equal(next.startOffset, offset);
      assert.equal(next.dropped, false);
      assert.ok(next.nextOffset > offset);
      remaining += next.data;
      offset = next.nextOffset;
    }
    assert.equal(first.stdout.data + remaining, "345éXYZabcd");
    assert.equal(offset, 15);
  } finally {
    await manager.dispose();
  }
});

test("a stop request does not hide a subsequent child spawn error", async () => {
  const manager = new ShellManager({ shell: join(cwd, "missing-shell-executable") });
  try {
    const started = manager.start({ ownerId: "owner", cwd, command: "unused" });
    const stopped = await manager.stop({
      requesterId: "owner",
      isAdmin: false,
      shellId: started.shellId,
    });
    assert.equal(stopped.state, "failed");
    assert.match(stopped.error ?? "", /ENOENT/);
  } finally {
    await manager.dispose();
  }
});

test(
  "stop preserves its terminal state and diagnostic when final group cleanup reports EPERM",
  { skip: process.platform === "win32" },
  async (context) => {
    const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
    const kill = process.kill.bind(process);
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: 'process.stdout.write("ready"); setInterval(() => {}, 1000)',
      });
      assert.ok(started.pid !== undefined);
      const groupPid = started.pid;
      await waitFor(
        () => readShell(manager, started.shellId),
        (result) => result.stdout.data === "ready",
      );
      let cleanupAttempts = 0;
      context.mock.method(process, "kill", (pid: number, signal?: string | number) => {
        if (pid === -groupPid && signal === "SIGKILL") {
          cleanupAttempts += 1;
        }
        if (pid === -groupPid && (signal === "SIGKILL" || signal === 0)) {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      const stopped = await manager.stop({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
      });
      assert.equal(cleanupAttempts, 1);
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.signal, "SIGTERM");
      assert.equal(stopped.error, "Failed to send SIGKILL: kill EPERM");
      assert.ok(stopped.endedAt !== undefined);
      assert.deepEqual(
        await manager.stop({ requesterId: "owner", isAdmin: false, shellId: started.shellId }),
        stopped,
      );
    } finally {
      await manager.dispose();
    }
  },
);

test(
  "stop terminates the owned detached process group, reaches terminal state, and is idempotent",
  { skip: process.platform === "win32" },
  async () => {
    const manager = new ShellManager({
      shell: process.execPath,
      shellArgs: ["-e"],
      stopGraceMs: 100,
    });
    let groupPid: number | undefined;
    try {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: [
          'const { spawn } = require("node:child_process")',
          'process.on("SIGTERM", () => {})',
          `const child = spawn(process.execPath, ["-e", ${JSON.stringify('process.stdout.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000)')}], { stdio: ["ignore", "pipe", "inherit"] })`,
          "child.stdout.pipe(process.stdout)",
          'child.once("exit", () => process.exit(0))',
        ].join(";"),
      });
      groupPid = started.pid;
      assert.ok(groupPid !== undefined);

      const withPid = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => /^\d+\n$/.test(result.stdout.data),
      );
      const descendantPid = Number.parseInt(withPid.stdout.data, 10);
      assert.ok(Number.isSafeInteger(descendantPid));

      const stopped = await manager.stop({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
      });
      assert.equal(stopped.state, "stopped", JSON.stringify(stopped));
      assert.ok(stopped.endedAt !== undefined);

      const stoppedAgain = await manager.stop({
        requesterId: "owner",
        isAdmin: false,
        shellId: started.shellId,
      });
      assert.deepEqual(stoppedAgain, stopped);

      await waitFor(() => {
        try {
          process.kill(descendantPid, 0);
          return false;
        } catch (error) {
          return error instanceof Error && "code" in error && error.code === "ESRCH";
        }
      }, Boolean);
    } finally {
      await manager.dispose();
      if (groupPid !== undefined) {
        try {
          process.kill(-groupPid, "SIGKILL");
        } catch (error) {
          assert.ok(error instanceof Error);
          assert.equal("code" in error ? error.code : undefined, "ESRCH");
        }
      }
    }
  },
);

test("owners see and control only their shells while an admin can access all shells", async () => {
  const manager = new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    stopGraceMs: 100,
  });
  try {
    const alpha = manager.start({ ownerId: "alpha", cwd, command: "setInterval(() => {}, 1000)" });
    const beta = manager.start({ ownerId: "beta", cwd, command: "setInterval(() => {}, 1000)" });

    assert.deepEqual(
      manager.list({ requesterId: "alpha", isAdmin: false }).shells.map((s) => s.shellId),
      [alpha.shellId],
    );
    assert.deepEqual(
      manager.list({ requesterId: "beta", isAdmin: false }).shells.map((s) => s.shellId),
      [beta.shellId],
    );
    assert.deepEqual(
      new Set(manager.list({ requesterId: "root", isAdmin: true }).shells.map((s) => s.shellId)),
      new Set([alpha.shellId, beta.shellId]),
    );
    assert.throws(
      () => manager.read({ requesterId: "beta", isAdmin: false, shellId: alpha.shellId }),
      /Access denied/,
    );
    await assert.rejects(
      manager.stop({ requesterId: "beta", isAdmin: false, shellId: alpha.shellId }),
      /Access denied/,
    );

    assert.equal(
      manager.read({ requesterId: "root", isAdmin: true, shellId: alpha.shellId }).shell.ownerId,
      "alpha",
    );
    assert.equal(
      (await manager.stop({ requesterId: "root", isAdmin: true, shellId: alpha.shellId })).state,
      "stopped",
    );
  } finally {
    await manager.dispose();
  }
});

test("cleanupOwner stops only that owner's shells and dispose stops the rest once", async () => {
  const manager = new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    stopGraceMs: 100,
  });
  const first = manager.start({ ownerId: "alpha", cwd, command: "setInterval(() => {}, 1000)" });
  const second = manager.start({ ownerId: "alpha", cwd, command: "setInterval(() => {}, 1000)" });
  const other = manager.start({ ownerId: "beta", cwd, command: "setInterval(() => {}, 1000)" });

  try {
    await manager.cleanupOwner("alpha");
    const afterCleanup = manager.list({ requesterId: "root", isAdmin: true }).shells;
    assert.equal(afterCleanup.find((shell) => shell.shellId === first.shellId)?.state, "stopped");
    assert.equal(afterCleanup.find((shell) => shell.shellId === second.shellId)?.state, "stopped");
    assert.equal(afterCleanup.find((shell) => shell.shellId === other.shellId)?.state, "running");

    const disposing = manager.dispose();
    assert.strictEqual(manager.dispose(), disposing);
    await disposing;
    assert.equal(
      manager
        .list({ requesterId: "root", isAdmin: true })
        .shells.find((shell) => shell.shellId === other.shellId)?.state,
      "stopped",
    );
    assert.throws(
      () => manager.start({ ownerId: "alpha", cwd, command: "process.exit()" }),
      /disposed/,
    );
  } finally {
    await manager.dispose();
  }
});

test("completed record retention evicts acknowledged terminal records but never running records", async () => {
  const manager = new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    completedRecordCap: 2,
  });
  try {
    const running = manager.start({
      ownerId: "owner",
      cwd,
      command: "setInterval(() => {}, 1000)",
    });
    const completedIds: string[] = [];
    for (const output of ["first", "second", "third"]) {
      const started = manager.start({
        ownerId: "owner",
        cwd,
        command: `process.stdout.write(${JSON.stringify(output)})`,
      });
      completedIds.push(started.shellId);
      const completed = await waitFor(
        () => readShell(manager, started.shellId),
        (result) => isTerminal(result.shell),
      );
      manager.acknowledgeCompletion(completed.shell);
    }

    assert.throws(() => readShell(manager, completedIds[0] ?? ""), /Shell not found/);
    assert.equal(readShell(manager, completedIds[1] ?? "").stdout.data, "second");
    assert.equal(readShell(manager, completedIds[2] ?? "").stdout.data, "third");
    assert.equal(readShell(manager, running.shellId).shell.state, "running");
    assert.deepEqual(
      manager.list({ requesterId: "owner", isAdmin: false }).shells.map((shell) => shell.shellId),
      [running.shellId, completedIds[1], completedIds[2]],
    );
  } finally {
    await manager.dispose();
  }
});

test("shells of a cleaned-up owner are evicted at the record cap without an acknowledgement", async () => {
  const manager = new ShellManager({
    shell: process.execPath,
    shellArgs: ["-e"],
    completedRecordCap: 2,
  });
  const idle = "setInterval(() => {}, 1000)";
  try {
    const undelivered = manager.start({ ownerId: "root", cwd, command: "process.exit()" });
    const finished = manager.start({ ownerId: "child", cwd, command: "process.exit()" });
    for (const [shellId, ownerId] of [
      [undelivered.shellId, "root"],
      [finished.shellId, "child"],
    ] as const) {
      await waitFor(
        () => readShell(manager, shellId, ownerId),
        (result) => isTerminal(result.shell),
      );
    }
    for (let index = 0; index < 5; index += 1) {
      manager.start({ ownerId: "child", cwd, command: idle });
    }

    await manager.cleanupOwner("child");

    const retained = manager.list({ requesterId: "root", isAdmin: true }).shells;
    assert.equal(retained.length, 2);
    assert.equal(retained[0]?.shellId, undelivered.shellId, "an undelivered completion is kept");
    assert.deepEqual(
      manager.pendingCompletions("child").map((shell) => shell.shellId),
      [retained[1]?.shellId],
    );
  } finally {
    await manager.dispose();
  }
});

test("start rejects missing and non-directory cwd before retaining a shell record", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  const fixtureDirectory = mkdtempSync(join(tmpdir(), "choco-pi-shells-cwd-"));
  const fixtureFile = join(fixtureDirectory, "file");
  const missingDirectory = join(fixtureDirectory, "missing");
  writeFileSync(fixtureFile, "fixture");
  try {
    for (const invalidCwd of [missingDirectory, fixtureFile]) {
      assert.throws(
        () =>
          manager.start({
            ownerId: "owner",
            cwd: invalidCwd,
            command: "process.exit()",
          }),
        /cwd is not an existing directory/,
      );
    }
    assert.deepEqual(manager.list({ requesterId: "owner", isAdmin: false }).shells, []);
  } finally {
    await manager.dispose();
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

test("hasRunning tracks running shells per owner", async () => {
  const manager = new ShellManager({ shell: process.execPath, shellArgs: ["-e"] });
  try {
    const started = manager.start({ ownerId: "owner", cwd, command: "setTimeout(() => {}, 300)" });
    assert.equal(manager.hasRunning("owner"), true);
    assert.equal(manager.hasRunning("other"), false);
    await waitFor(
      () => readShell(manager, started.shellId),
      (result) => isTerminal(result.shell),
    );
    assert.equal(manager.hasRunning("owner"), false);
  } finally {
    await manager.dispose();
  }
});
