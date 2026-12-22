import {
  isWindows,
  type ProcessEvidence,
  realIsPidAlive,
  windowsExe,
  readProcessEvidence,
  provesDifferentProcess,
} from "./process-identity.ts";
export const STALE_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

import { spawn as nodeSpawn } from "node:child_process";
import * as path from "node:path";
import { sweepOwnStagingFiles, type AtomicStageSweepResult } from "./atomic-write-staging.ts";
import { unrefChildAndPipes } from "./child-unref.ts";
import {
  type InstanceEntry,
  isInstanceRegistryEnabled,
  type LspChildEntry,
  pruneInstances,
  readInstanceRegistry,
} from "./instance-registry.ts";
import { logLatency } from "./latency-logger.ts";
type OwnerState = "alive" | "gone" | "unknown";

export const ATOMIC_STAGE_SWEEP_MAX_ENTRIES = 512;

export interface AtomicStageSweepOptions {
  maxEntries?: number;
  isPidAlive?: (pid: number) => boolean;
}

export async function sweepAtomicWriteStages(
  directories: readonly string[],
  options: AtomicStageSweepOptions = {},
): Promise<AtomicStageSweepResult> {
  const requestedMax = options.maxEntries ?? ATOMIC_STAGE_SWEEP_MAX_ENTRIES;
  const maxEntries = Number.isFinite(requestedMax)
    ? Math.max(1, Math.floor(requestedMax))
    : ATOMIC_STAGE_SWEEP_MAX_ENTRIES;
  const isPidAlive = options.isPidAlive ?? realIsPidAlive;
  return sweepOwnStagingFiles(directories, { maxEntries, isPidAlive });
}

function ownerState(
  instance: InstanceEntry,
  evidence: ReadonlyMap<number, ProcessEvidence>,
): OwnerState {
  if (!Number.isSafeInteger(instance.pid) || instance.pid <= 0) return "unknown";
  if (!realIsPidAlive(instance.pid)) return "gone";
  const current = evidence.get(instance.pid)?.startIdentity;
  if (provesDifferentProcess(instance.startIdentity, current)) return "gone";
  return current !== undefined && current === instance.startIdentity ? "alive" : "unknown";
}

function isRecordedServer(child: LspChildEntry, evidence: ProcessEvidence): boolean {
  if (!child.startIdentity || child.startIdentity !== evidence.startIdentity) return false;
  if (child.marker && evidence.commandLine.includes(child.marker)) return true;
  const executable = path.basename(child.command).toLowerCase();
  return executable !== "" && evidence.commandLine.toLowerCase().includes(executable);
}

function hasStaleHeartbeat(instance: InstanceEntry, now: number): boolean {
  const heartbeatMs = Date.parse(instance.heartbeatAt);
  return Number.isNaN(heartbeatMs) || now - heartbeatMs > STALE_HEARTBEAT_MS;
}

async function killPidTree(pid: number): Promise<boolean> {
  if (isWindows) {
    return new Promise<boolean>((resolve) => {
      const killer = nodeSpawn(windowsExe("taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      unrefChildAndPipes(killer);
      killer.once("close", (code) => {
        resolve(code === 0);
      });
      killer.once("error", () => {
        resolve(false);
      });
    });
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
      return true;
    } catch {}
  }
  return false;
}

type ServerOutcome = "killed" | "settled" | "unresolved";

async function reapServer(child: LspChildEntry): Promise<ServerOutcome> {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.pid === process.pid) {
    return "settled";
  }
  if (!child.startIdentity || !realIsPidAlive(child.pid)) return "settled";
  const evidence = (await readProcessEvidence([child.pid])).get(child.pid);
  if (!evidence) return "unresolved";
  if (!isRecordedServer(child, evidence)) return "settled";
  return (await killPidTree(child.pid)) ? "killed" : "unresolved";
}

interface SweepResult {
  settledInstances: InstanceEntry[];
  killedServerIds: string[];
  deadInstances: number;
  staleInstances: number;
}

async function reapServers(instance: InstanceEntry, result: SweepResult): Promise<void> {
  result.deadInstances++;
  const outcomes: ServerOutcome[] = [];
  for (const child of instance.lspChildren) {
    const outcome = await reapServer(child);
    outcomes.push(outcome);
    if (outcome === "killed") result.killedServerIds.push(child.serverId);
  }
  if (!outcomes.includes("unresolved")) result.settledInstances.push(instance);
}

export async function sweepOrphans(): Promise<void> {
  if (!isInstanceRegistryEnabled()) return;
  const startedAt = Date.now();
  try {
    const registry = await readInstanceRegistry();
    if (registry.length === 0) return;

    const evidence = await readProcessEvidence(registry.map((instance) => instance.pid));
    const result: SweepResult = {
      settledInstances: [],
      killedServerIds: [],
      deadInstances: 0,
      staleInstances: 0,
    };

    for (const instance of registry) {
      const owner = ownerState(instance, evidence);
      if (owner === "gone") {
        await reapServers(instance, result);
        continue;
      }
      const hasProvenServers = owner === "alive" && instance.lspChildren.length > 0;
      if (hasStaleHeartbeat(instance, startedAt) && !hasProvenServers) {
        result.staleInstances++;
        result.settledInstances.push(instance);
      }
    }

    await pruneInstances(result.settledInstances).catch(() => {});

    logLatency({
      type: "phase",
      phase: "orphan_lsp_reaped",
      filePath: "",
      durationMs: Date.now() - startedAt,
      metadata: {
        deadInstances: result.deadInstances,
        staleInstances: result.staleInstances,
        killed: result.killedServerIds.length,
        serverIds: result.killedServerIds,
      },
    });
  } catch {}
}
