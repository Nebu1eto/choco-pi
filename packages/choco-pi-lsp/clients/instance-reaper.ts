export const STALE_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

import { execFile, spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AtomicStageSweepResult, sweepOwnStagingFiles } from "./atomic-write-staging.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { unrefChildAndPipes } from "./child-unref.ts";
import {
  type InstanceEntry,
  isInstanceRegistryEnabled,
  type LspChildEntry,
  pruneInstances,
  readInstanceRegistry,
} from "./instance-registry.ts";
import { logLatency } from "./latency-logger.ts";
import { pathExists } from "./path-exists.ts";

const isWindows = process.platform === "win32";
const PROCESS_QUERY_TIMEOUT_MS = isWindows ? 5000 : 2000;
const PROCESS_QUERY_MAX_BYTES = 16 * 1024 * 1024;

export interface ProcessEvidence {
  startIdentity: string;
  commandLine: string;
}

type OwnerState = "alive" | "gone" | "unknown";

export function realIsPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ESRCH") return false;
    return true;
  }
}

export const ATOMIC_STAGE_SWEEP_MAX_ENTRIES = 512;

export type { AtomicStageSweepResult } from "./atomic-write-staging.ts";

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

function windowsExe(name: string): string {
  return path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", name);
}

async function posixPsPath(): Promise<string> {
  if (await pathExists("/bin/ps")) return "/bin/ps";
  if (await pathExists("/usr/bin/ps")) return "/usr/bin/ps";
  return "/bin/ps";
}

function queryOutput(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env,
        windowsHide: true,
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: PROCESS_QUERY_MAX_BYTES,
      },
      (error, stdout) => {
        const incomplete =
          error !== null && (error.killed === true || !Number.isInteger(error.code));
        resolve(incomplete ? "" : stdout);
      },
    );
  });
}

export function parsePsEvidence(out: string): Map<number, ProcessEvidence> {
  const evidence = new Map<number, ProcessEvidence>();
  for (const line of out.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d [\d:]{8} \d{4})\s+(.*)$/.exec(
      line,
    );
    const startedAt = Date.parse(`${match?.[2] ?? ""} UTC`);
    if (!match || !Number.isFinite(startedAt)) continue;
    evidence.set(Number(match[1]), {
      startIdentity: `ps-v1:${startedAt}`,
      commandLine: match[3] ?? "",
    });
  }
  return evidence;
}

export function parseWindowsEvidence(out: string): Map<number, ProcessEvidence> {
  const evidence = new Map<number, ProcessEvidence>();
  for (const line of out.split(/\r?\n/)) {
    const match = /^(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (!match) continue;
    evidence.set(Number(match[1]), {
      startIdentity: `cim-v1:${match[2] ?? ""}`,
      commandLine: match[3] ?? "",
    });
  }
  return evidence;
}

export function parseLinuxStartTicks(stat: string): string | undefined {
  const startTicks = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/)[19];
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
}

async function readLinuxEvidence(pids: number[]): Promise<Map<number, ProcessEvidence>> {
  const evidence = new Map<number, ProcessEvidence>();
  const bootId = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!bootId) return evidence;
  await mapBounded(pids, FS_FAN_OUT_LIMIT, async (pid) => {
    try {
      const [stat, commandLine] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, "utf8"),
        fs.readFile(`/proc/${pid}/cmdline`, "utf8"),
      ]);
      const startTicks = parseLinuxStartTicks(stat);
      if (!startTicks) return;
      evidence.set(pid, {
        startIdentity: `proc-v1:${bootId}:${startTicks}`,
        commandLine: commandLine.replaceAll("\0", " ").trim(),
      });
    } catch {}
  });
  return evidence;
}

async function readWindowsEvidence(pids: number[]): Promise<Map<number, ProcessEvidence>> {
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
  const script =
    `Get-CimInstance Win32_Process -Filter "${filter}" ` +
    `| Where-Object { $_.CreationDate } ` +
    `| ForEach-Object { "$($_.ProcessId)\t$($_.CreationDate.ToUniversalTime().Ticks)\t$($_.CommandLine)" }`;
  return parseWindowsEvidence(
    await queryOutput(windowsExe("WindowsPowerShell\\v1.0\\powershell.exe"), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]),
  );
}

export async function readProcessEvidence(
  pids: readonly number[],
): Promise<Map<number, ProcessEvidence>> {
  const live = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && realIsPidAlive(pid));
  if (live.length === 0) return new Map();
  try {
    if (isWindows) return await readWindowsEvidence(live);
    if (process.platform === "linux" || process.platform === "android") {
      return await readLinuxEvidence(live);
    }
    return parsePsEvidence(
      await queryOutput(
        await posixPsPath(),
        ["-ww", "-p", live.join(","), "-o", "pid=", "-o", "lstart=", "-o", "args="],
        { ...process.env, TZ: "UTC", LC_ALL: "C" },
      ),
    );
  } catch {
    return new Map();
  }
}

export async function readProcessStartIdentity(pid: number): Promise<string | undefined> {
  return (await readProcessEvidence([pid])).get(pid)?.startIdentity;
}

function identityFormat(identity: string): string {
  return identity.slice(0, identity.indexOf(":"));
}

export function provesDifferentProcess(
  recorded: string | undefined,
  current: string | undefined,
): boolean {
  if (!recorded || !current) return false;
  return identityFormat(recorded) === identityFormat(current) && recorded !== current;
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
