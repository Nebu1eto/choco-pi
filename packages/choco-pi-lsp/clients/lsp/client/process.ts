import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { withTimeout } from "../../deadline-utils.ts";
import { removeLspChild } from "../../instance-registry.ts";
import { logLatency, type LatencyEntry } from "../../latency-logger.ts";
import type { LSPProcess } from "../launch.ts";
import { EXIT_NOTIFY_TIMEOUT_MS, SHUTDOWN_REQUEST_TIMEOUT_MS } from "./constants.ts";
import { extractSpawnMarker } from "./schemas.ts";
import { safeSendNotification, safeSendRequest } from "./transport.ts";
import type { LSPClientState, LSPShutdownOptions } from "./types.ts";

const KILL_GRACE_MS = 1500;

type LatencyMetadata = NonNullable<LatencyEntry["metadata"]>;

export interface KillableProcess {
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?: () => void;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  once?: (event: "exit", listener: () => void) => void;
  off?: (event: "exit", listener: () => void) => void;
}

interface ShutdownHandshake {
  shutdownRequestTimedOut: boolean;
  exitNotifyTimedOut: boolean;
}

export function isClientAlive(state: LSPClientState): boolean {
  return state.isConnected && !state.isDestroyed && !state.lspProcess.process.killed;
}

export function disposeClientConnection(state: LSPClientState): void {
  if (state.connectionDisposed) return;
  state.connectionDisposed = true;
  try {
    state.connection.dispose();
  } catch {}
}

export function logRegistryWriteFailure(
  op: "record" | "remove",
  pid: number,
  cause: unknown,
): void {
  logLatency({
    type: "phase",
    phase: "lsp_registry_write_failed",
    filePath: "",
    durationMs: 0,
    metadata: { op, pid, error: String(cause) },
  });
}

export function unregisterLspChild(lspProcess: LSPProcess): void {
  const pid = lspProcess.pid;
  void removeLspChild(pid, extractSpawnMarker(lspProcess.args)).catch((cause: unknown) => {
    logRegistryWriteFailure("remove", pid, cause);
  });
}

export async function killProcessTree(
  proc: KillableProcess,
  pid: number,
  options: LSPShutdownOptions = {},
): Promise<void> {
  if (hasExited(proc) && !options.processExiting) {
    proc.unref?.();
    return;
  }
  if (process.platform === "win32" && pid > 0) {
    await killWindowsProcessTree(proc, pid, options);
    return;
  }
  try {
    await killPosixProcessTree(proc, pid, options);
  } catch {}
}

function hasExited(proc: KillableProcess): boolean {
  return proc.exitCode != null || proc.signalCode != null;
}

function logKillEscalation(durationMs: number, metadata: LatencyMetadata): void {
  logLatency({ type: "phase", phase: "lsp_kill_escalation", filePath: "", durationMs, metadata });
}

async function killWindowsProcessTree(
  proc: KillableProcess,
  pid: number,
  options: LSPShutdownOptions,
): Promise<void> {
  if (options.processExiting) {
    try {
      proc.kill();
    } catch {}
    proc.unref?.();
    return;
  }
  try {
    const killer = spawnTaskkill(pid, !!options.fast);
    if (options.fast) {
      killer.unref();
      proc.unref?.();
      return;
    }
    await waitForTaskkill(killer, pid);
  } catch (err) {
    logKillEscalation(0, { pid, platform: "win32", taskkillSpawnError: String(err) });
  }
}

function spawnTaskkill(pid: number, detached: boolean): ChildProcess {
  const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
  return nodeSpawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
    shell: false,
    windowsHide: true,
    stdio: "ignore",
    detached,
  });
}

function waitForTaskkill(killer: ChildProcess, pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    killer.once("close", () => {
      resolve();
    });
    killer.once("error", (err) => {
      logKillEscalation(0, { pid, platform: "win32", taskkillError: String(err) });
      resolve();
    });
  });
}

async function killPosixProcessTree(
  proc: KillableProcess,
  pid: number,
  options: LSPShutdownOptions,
): Promise<void> {
  const exitObserved = observeExit(proc);
  signalProcessTree(proc, pid, "SIGTERM");
  if (options.fast) {
    const timer = setTimeout(() => {
      if (!exitObserved()) escalateToSigkill(proc, pid, true);
    }, KILL_GRACE_MS);
    timer.unref?.();
    proc.unref?.();
    return;
  }
  const exitedInTime = await waitForExit(proc, KILL_GRACE_MS);
  if (!exitedInTime && !exitObserved()) escalateToSigkill(proc, pid, false);
}

function observeExit(proc: KillableProcess): () => boolean {
  let exited = hasExited(proc);
  proc.once?.("exit", () => {
    exited = true;
  });
  return () => exited;
}

function escalateToSigkill(proc: KillableProcess, pid: number, fast: boolean): void {
  logKillEscalation(KILL_GRACE_MS, { pid, platform: "posix", method: "SIGKILL", fast });
  signalProcessTree(proc, pid, "SIGKILL");
}

function signalProcessTree(proc: KillableProcess, pid: number, signal: NodeJS.Signals): void {
  if (signalProcessGroup(pid, signal)) return;
  try {
    proc.kill(signal);
  } catch {}
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(proc: KillableProcess, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (hasExited(proc)) {
      resolve(true);
      return;
    }
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      proc.off?.("exit", onExit);
      resolve(false);
    }, timeoutMs);
    proc.once?.("exit", onExit);
  });
}

export async function clientShutdown(
  state: LSPClientState,
  options: LSPShutdownOptions = {},
): Promise<void> {
  const shutdownStart = Date.now();
  markShutdownRequested(state);
  let handshake: ShutdownHandshake = { shutdownRequestTimedOut: false, exitNotifyTimedOut: false };
  try {
    if (!options.fast) handshake = await sendShutdownHandshake(state);
  } finally {
    disposeClientConnection(state);
    logClientShutdown(state, options, handshake, Date.now() - shutdownStart);
    unregisterLspChild(state.lspProcess);
    await killProcessTree(state.lspProcess.process, state.lspProcess.pid, options);
  }
}

function markShutdownRequested(state: LSPClientState): void {
  state.shutdownRequested = true;
  state.isConnected = false;
  state.isDestroyed = true;
  for (const timer of state.pendingDiagnostics.values()) {
    clearTimeout(timer);
  }
  state.pendingDiagnostics.clear();
  state.pendingOpens.clear();
  state.openDocuments.clear();
  state.openDocumentUris?.clear();
  state.projectIdentityProbedFiles?.clear();
  state.watchQueue?.cancel();
  state.diagnosticEmitter.removeAllListeners();
}

async function sendShutdownHandshake(state: LSPClientState): Promise<ShutdownHandshake> {
  const handshake: ShutdownHandshake = {
    shutdownRequestTimedOut: false,
    exitNotifyTimedOut: false,
  };
  try {
    await withTimeout(
      safeSendRequest(state.connection, "shutdown", {}),
      SHUTDOWN_REQUEST_TIMEOUT_MS,
    );
  } catch {
    handshake.shutdownRequestTimedOut = true;
  }
  try {
    await withTimeout(safeSendNotification(state.connection, "exit", {}), EXIT_NOTIFY_TIMEOUT_MS);
  } catch {
    handshake.exitNotifyTimedOut = true;
  }
  return handshake;
}

function shutdownOutcome(fast: boolean, handshake: ShutdownHandshake): string {
  if (fast) return "fast";
  if (handshake.shutdownRequestTimedOut || handshake.exitNotifyTimedOut) return "forced";
  return "graceful";
}

function logClientShutdown(
  state: LSPClientState,
  options: LSPShutdownOptions,
  handshake: ShutdownHandshake,
  durationMs: number,
): void {
  logLatency({
    type: "phase",
    phase: "lsp_client_shutdown",
    filePath: state.root,
    durationMs,
    metadata: {
      serverId: state.serverId,
      pid: state.lspProcess.pid,
      fast: !!options.fast,
      processExiting: !!options.processExiting,
      shutdownRequestTimedOut: handshake.shutdownRequestTimedOut,
      exitNotifyTimedOut: handshake.exitNotifyTimedOut,
      shutdownOutcome: shutdownOutcome(!!options.fast, handshake),
    },
  });
}
