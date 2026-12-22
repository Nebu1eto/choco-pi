import { type ChildProcess, spawn } from "node:child_process";
import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";

const PROCESS_GROUPS_KEY = Symbol.for("choco-pi-hooks:process-groups");
const KILL_DELAY_MS = 2_000;

export const DETACHED = process.platform !== "win32";

interface ProcessGroups {
  track(child: ChildProcess): void;
  terminate(child: ChildProcess): void;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function killWindowsTree(pid: number): void {
  const system = process.env.SystemRoot ?? "C:\\Windows";
  spawn(system + "\\System32\\taskkill.exe", ["/T", "/F", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
  }).on("error", () => undefined);
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (DETACHED) signalGroup(pid, signal);
  else killWindowsTree(pid);
}

function createProcessGroups(): ProcessGroups {
  const live = new Map<number, ReturnType<typeof setTimeout> | undefined>();

  const killAll = () => {
    for (const pid of live.keys()) killGroup(pid, "SIGKILL");
  };
  const armInterrupt = () => {
    process.off("SIGINT", onInterrupt);
    if (live.size) process.prependListener("SIGINT", onInterrupt);
  };
  const onInterrupt = () => {
    process.off("SIGINT", onInterrupt);
    killAll();
    if (process.listenerCount("SIGINT") === 0) {
      process.kill(process.pid, "SIGINT");
      return;
    }
    setImmediate(armInterrupt);
  };
  const forget = (pid: number) => {
    clearTimeout(live.get(pid));
    if (!live.delete(pid) || live.size) return;
    process.off("exit", killAll);
    process.off("SIGINT", onInterrupt);
  };
  const terminatePid = (pid: number) => {
    if (!live.has(pid) || live.get(pid)) return;
    killGroup(pid, "SIGTERM");
    live.set(
      pid,
      setTimeout(() => {
        killGroup(pid, "SIGKILL");
        forget(pid);
      }, KILL_DELAY_MS).unref(),
    );
  };

  return {
    track(child) {
      const pid = child.pid;
      if (pid === undefined) return;
      if (!live.size) process.on("exit", killAll);
      live.set(pid, undefined);
      armInterrupt();
      child.once("close", () => {
        const terminating = live.get(pid) !== undefined;
        if (!terminating || !DETACHED || !signalGroup(pid, 0)) forget(pid);
      });
    },
    terminate(child) {
      if (child.pid !== undefined) terminatePid(child.pid);
    },
  };
}

const hasGroupMethods = compile(
  obj({ track: unknown(), terminate: unknown() }, { open: true }),
).check;

function isProcessGroups(value: RuntimeValue): value is ProcessGroups {
  return (
    hasGroupMethods(value) && value.track instanceof Function && value.terminate instanceof Function
  );
}

function processGroups(): ProcessGroups {
  const existing = readGlobalSlot(PROCESS_GROUPS_KEY);
  if (isProcessGroups(existing)) return existing;
  const created = createProcessGroups();
  writeGlobalSlot(PROCESS_GROUPS_KEY, created);
  return created;
}

/**
 * Ties a child spawned with `detached: DETACHED` to `signal`: an abort terminates its whole process group and
 * calls `onAbort`, and the group never outlives this process.
 */
export function superviseProcessGroup(
  child: ChildProcess,
  signal: AbortSignal,
  onAbort: () => void,
): void {
  const groups = processGroups();
  groups.track(child);
  const abort = () => {
    groups.terminate(child);
    onAbort();
  };
  if (signal.aborted) {
    abort();
    return;
  }
  signal.addEventListener("abort", abort, { once: true });
  child.once("close", () => {
    signal.removeEventListener("abort", abort);
  });
}
