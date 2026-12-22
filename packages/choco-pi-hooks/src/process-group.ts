import { type ChildProcess, spawn } from "node:child_process";
import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";

const PROCESS_GROUPS_KEY = Symbol.for("choco-pi-hooks:process-groups");
const KILL_DELAY_MS = 2_000;
const EMPTY_CHECK_MS = 250;
const ENDING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const DETACHED = process.platform !== "win32";

interface ProcessGroups {
  track(child: ChildProcess): void;
  terminate(child: ChildProcess): void;
}

interface Group {
  killTimer?: ReturnType<typeof setTimeout>;
  emptyTimer?: ReturnType<typeof setTimeout>;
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
  const live = new Map<number, Group>();

  const killAll = () => {
    for (const pid of live.keys()) killGroup(pid, "SIGKILL");
  };

  const endingListeners = ENDING_SIGNALS.map((name) => {
    const disarm = () => process.off(name, onSignal);
    const arm = () => {
      disarm();
      if (live.size) process.prependListener(name, onSignal);
    };
    const onSignal = () => {
      disarm();
      killAll();
      if (process.listenerCount(name) === 0) process.kill(process.pid, DETACHED ? name : "SIGTERM");
      else setImmediate(arm);
    };
    return { arm, disarm };
  });

  const forget = (pid: number) => {
    const group = live.get(pid);
    if (!group) return;
    clearTimeout(group.killTimer);
    clearTimeout(group.emptyTimer);
    live.delete(pid);
    if (live.size) return;
    process.off("exit", killAll);
    for (const { disarm } of endingListeners) disarm();
  };
  const forgetOnceEmpty = (pid: number, group: Group) => {
    if (!DETACHED || !signalGroup(pid, 0)) forget(pid);
    else group.emptyTimer = setTimeout(forgetOnceEmpty, EMPTY_CHECK_MS, pid, group).unref();
  };

  return {
    track(child) {
      const pid = child.pid;
      if (pid === undefined) return;
      forget(pid);
      const group: Group = {};
      if (!live.size) process.on("exit", killAll);
      live.set(pid, group);
      for (const { arm } of endingListeners) arm();
      child.once("exit", () => {
        if (live.get(pid) === group) forgetOnceEmpty(pid, group);
      });
      child.once("close", () => {
        if (live.get(pid) === group && !group.killTimer) forget(pid);
      });
    },
    terminate(child) {
      const pid = child.pid;
      const group = pid === undefined ? undefined : live.get(pid);
      if (pid === undefined || !group || group.killTimer) return;
      killGroup(pid, "SIGTERM");
      group.killTimer = setTimeout(() => {
        killGroup(pid, "SIGKILL");
        forget(pid);
      }, KILL_DELAY_MS).unref();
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
 * calls `onAbort`, and this process does not end before a running or aborted group is killed. A group whose child
 * closed its streams without an abort is left alone.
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
