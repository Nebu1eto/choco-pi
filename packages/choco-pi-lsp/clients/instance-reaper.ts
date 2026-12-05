export const STALE_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { type AtomicStageSweepResult, sweepOwnStagingFiles } from "./atomic-write-staging.ts";
import { spawnCollectStdout, unrefChildAndPipes } from "./child-unref.ts";
import { getGlobalPiLensDir } from "./file-utils.ts";
import {
  type InstanceEntry,
  isInstanceRegistryEnabled,
  readInstanceRegistry,
} from "./instance-registry.ts";
import { logLatency } from "./latency-logger.ts";
import { pathExists } from "./path-exists.ts";
import { isFiniteNumber, isObjectRecord, type LspBoundaryValue } from "./runtime-guards.ts";

const isWindows = process.platform === "win32";

export interface ChildToKill {
  pid: number;
  serverId: string;
  command: string;
}

export interface MarkerSearch {
  marker: string;
  serverId: string;
}

export interface OrphanReapDecision {
  deadInstances: InstanceEntry[];
  staleInstances: InstanceEntry[];
  childrenToKill: ChildToKill[];
  markerSearches: MarkerSearch[];
}

function isInstanceKillEligible(
  instance: InstanceEntry,
  isPidAlive: (pid: number) => boolean,
): boolean {
  return !isPidAlive(instance.pid);
}

function isInstanceEntryStale(instance: InstanceEntry, now: number): boolean {
  const heartbeatMs = Date.parse(instance.heartbeatAt);
  if (Number.isNaN(heartbeatMs)) return true;
  return now - heartbeatMs > STALE_HEARTBEAT_MS;
}

function collectLiveMarkers(
  registry: InstanceEntry[],
  isPidAlive: (pid: number) => boolean,
): Set<string> {
  const liveMarkers = new Set<string>();
  for (const instance of registry) {
    if (!isPidAlive(instance.pid)) continue;
    for (const child of instance.lspChildren) {
      if (child.marker) liveMarkers.add(child.marker);
    }
  }
  return liveMarkers;
}

function classifyDeadInstanceChildren(
  instance: InstanceEntry,
  isPidAlive: (pid: number) => boolean,
  matchProcess:
    | ((pid: number, expected: { command: string; marker?: string }) => boolean)
    | undefined,
  liveMarkers: Set<string>,
  out: { childrenToKill: ChildToKill[]; markerSearches: MarkerSearch[] },
): void {
  for (const child of instance.lspChildren) {
    const childAlive = isPidAlive(child.pid);
    if (childAlive) {
      const identityOk = matchProcess
        ? matchProcess(child.pid, {
            command: child.command,
            marker: child.marker,
          })
        : true;
      if (identityOk) {
        out.childrenToKill.push({
          pid: child.pid,
          serverId: child.serverId,
          command: child.command,
        });
        continue;
      }
    }
    if (child.marker && !liveMarkers.has(child.marker)) {
      out.markerSearches.push({
        marker: child.marker,
        serverId: child.serverId,
      });
    }
  }
}

export function decideOrphanReaping(
  registry: InstanceEntry[],
  isPidAlive: (pid: number) => boolean,
  matchProcess?: (pid: number, expected: { command: string; marker?: string }) => boolean,
  now: number = Date.now(),
): OrphanReapDecision {
  const deadInstances: InstanceEntry[] = [];
  const staleInstances: InstanceEntry[] = [];
  const childrenToKill: ChildToKill[] = [];
  const markerSearches: MarkerSearch[] = [];

  const liveMarkers = collectLiveMarkers(registry, isPidAlive);

  for (const instance of registry) {
    if (isInstanceKillEligible(instance, isPidAlive)) {
      deadInstances.push(instance);
      classifyDeadInstanceChildren(instance, isPidAlive, matchProcess, liveMarkers, {
        childrenToKill,
        markerSearches,
      });
    } else if (isInstanceEntryStale(instance, now)) {
      staleInstances.push(instance);
    }
  }

  return { deadInstances, staleInstances, childrenToKill, markerSearches };
}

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

function escapeWqlLikeValue(value: string): string {
  return value.replaceAll("'", "''").replaceAll(/[%_]/g, (ch) => `[${ch}]`);
}

async function findPidsByMarkerWindows(marker: string): Promise<number[]> {
  if (!isWindows || !marker) return [];
  const escaped = escapeWqlLikeValue(marker);
  const psScript =
    `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${escaped}%'" ` +
    `| Where-Object { $_.ProcessId -ne $PID } ` +
    `| Select-Object -ExpandProperty ProcessId`;
  const powershell = windowsExe("WindowsPowerShell\\v1.0\\powershell.exe");
  const out = await spawnCollectStdout(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  return out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function digitRunEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && text.charAt(end) >= "0" && text.charAt(end) <= "9") end++;
  return end;
}

function blankRunEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && (text.charAt(end) === " " || text.charAt(end) === "\t")) end++;
  return end;
}

function isPositivePid(pid: number): boolean {
  return Number.isFinite(pid) && pid > 0;
}

function windowsCommandLines(out: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const line of out.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const pid = Number(line.slice(0, tab).trim());
    if (isPositivePid(pid)) map.set(pid, line.slice(tab + 1));
  }
  return map;
}

function posixCommandLines(out: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const pidEnd = digitRunEnd(trimmed, 0);
    if (pidEnd === 0) continue;
    const pid = Number(trimmed.slice(0, pidEnd));
    if (isPositivePid(pid)) map.set(pid, trimmed.slice(blankRunEnd(trimmed, pidEnd)));
  }
  return map;
}

async function queryCommandLines(pids: number[]): Promise<Map<number, string>> {
  const valid = [...new Set(pids.filter((p) => Number.isFinite(p) && p > 0))];
  if (valid.length === 0) return new Map<number, string>();
  if (isWindows) {
    const filter = valid.map((p) => `ProcessId=${p}`).join(" OR ");
    const psScript =
      `Get-CimInstance Win32_Process -Filter "${filter}" ` +
      `| ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }`;
    const powershell = windowsExe("WindowsPowerShell\\v1.0\\powershell.exe");
    const out = await spawnCollectStdout(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    return windowsCommandLines(out);
  }
  const out = await spawnCollectStdout(
    await posixPsPath(),
    ["-p", valid.join(","), "-o", "pid=,args="],
    {
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return posixCommandLines(out);
}

export function buildIdentityMatcher(
  cmdlines: Map<number, string>,
): (pid: number, expected: { command: string; marker?: string }) => boolean {
  return (pid, expected) => {
    const cmdline = cmdlines.get(pid);
    if (cmdline === undefined) return false;
    if (expected.marker && cmdline.includes(expected.marker)) return true;
    const basename = path.basename(expected.command ?? "").toLowerCase();
    if (!basename) return false;
    return cmdline.toLowerCase().includes(basename);
  };
}

async function killPidTree(pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) return;
  if (isWindows) {
    try {
      const taskkill = windowsExe("taskkill.exe");
      const killer = nodeSpawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      unrefChildAndPipes(killer);
      await new Promise<void>((resolve) => {
        killer.once("close", () => {
          resolve();
        });
        killer.once("error", () => {
          resolve();
        });
      });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export const MANAGED_BINARY_NAMES: readonly string[] = [
  "ast-grep",
  "opengrep-core",
  "opengrep",
  "marksman",
  "zizmor",
  "typos-lsp",
  "yaml-language-server",
  "typescript-language-server",
];

export interface OsProcessInfo {
  pid: number;
  parentPid: number;
  command: string;
}

export function decideBackstopOrphanReaping(
  processes: OsProcessInfo[],
  registry: InstanceEntry[],
  isPidAlive: (pid: number) => boolean,
): OsProcessInfo[] {
  const trackedPids = new Set<number>();
  for (const instance of registry) {
    for (const child of instance.lspChildren) trackedPids.add(child.pid);
  }

  const out: OsProcessInfo[] = [];
  for (const proc of processes) {
    if (trackedPids.has(proc.pid)) continue;
    if (!Number.isFinite(proc.parentPid) || proc.parentPid <= 0) continue;
    if (proc.parentPid === proc.pid) continue;
    if (isPidAlive(proc.parentPid)) continue;
    out.push(proc);
  }
  return out;
}

function parseWindowsProcessLine(line: string): OsProcessInfo | undefined {
  const firstTab = line.indexOf("\t");
  if (firstTab <= 0) return undefined;
  const secondTab = line.indexOf("\t", firstTab + 1);
  if (secondTab <= 0) return undefined;
  const pid = Number(line.slice(0, firstTab).trim());
  const parentPid = Number(line.slice(firstTab + 1, secondTab).trim());
  const command = line.slice(secondTab + 1);
  return isPositivePid(pid) ? { pid, parentPid, command } : undefined;
}

function parsePosixProcessLine(line: string): OsProcessInfo | undefined {
  const trimmed = line.trimStart();
  const pidEnd = digitRunEnd(trimmed, 0);
  if (pidEnd === 0) return undefined;
  const pid = Number(trimmed.slice(0, pidEnd));
  const rest = trimmed.slice(blankRunEnd(trimmed, pidEnd));
  const parentPidEnd = digitRunEnd(rest, 0);
  if (parentPidEnd === 0) return undefined;
  const parentPid = Number(rest.slice(0, parentPidEnd));
  const command = rest.slice(blankRunEnd(rest, parentPidEnd));
  return isPositivePid(pid) ? { pid, parentPid, command } : undefined;
}

function isManagedCommand(command: string): boolean {
  const lowerArgs = command.toLowerCase();
  return MANAGED_BINARY_NAMES.some((name) => lowerArgs.includes(name.toLowerCase()));
}

function parsedProcesses(
  out: string,
  parseLine: (line: string) => OsProcessInfo | undefined,
): OsProcessInfo[] {
  const results: OsProcessInfo[] = [];
  for (const line of out.split(/\r?\n/)) {
    const info = parseLine(line);
    if (info) results.push(info);
  }
  return results;
}

async function enumerateManagedProcesses(): Promise<OsProcessInfo[]> {
  if (isWindows) {
    const clauses = MANAGED_BINARY_NAMES.map(
      (name) => `CommandLine LIKE '%${escapeWqlLikeValue(name)}%'`,
    ).join(" OR ");
    const psScript =
      `Get-CimInstance Win32_Process -Filter "${clauses}" ` +
      `| ForEach-Object { "$($_.ProcessId)\t$($_.ParentProcessId)\t$($_.CommandLine)" }`;
    const powershell = windowsExe("WindowsPowerShell\\v1.0\\powershell.exe");
    const out = await spawnCollectStdout(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    return parsedProcesses(out, parseWindowsProcessLine);
  }
  const out = await spawnCollectStdout(await posixPsPath(), ["-eo", "pid=,ppid=,args="], {
    shell: false,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return parsedProcesses(out, parsePosixProcessLine).filter((info) =>
    isManagedCommand(info.command),
  );
}

async function killMarkerProcesses(marker: string, onKilled: () => void): Promise<void> {
  for (const pid of await findPidsByMarkerWindows(marker)) {
    await killPidTree(pid);
    onKilled();
  }
}

export async function sweepUntrackedOrphans(): Promise<void> {
  if (!isInstanceRegistryEnabled()) return;
  const startedAt = Date.now();
  try {
    const [registry, processes] = await Promise.all([
      readInstanceRegistry(),
      enumerateManagedProcesses(),
    ]);
    if (processes.length === 0) return;

    const candidates = decideBackstopOrphanReaping(processes, registry, realIsPidAlive);

    let killedCount = 0;
    for (const proc of candidates) {
      await killPidTree(proc.pid);
      killedCount++;
    }

    try {
      logLatency({
        type: "phase",
        phase: "orphan_backstop_reaped",
        filePath: "",
        durationMs: Date.now() - startedAt,
        metadata: {
          scanned: processes.length,
          killed: killedCount,
        },
      });
    } catch {}
  } catch {}
}

export async function sweepOrphans(): Promise<void> {
  if (!isInstanceRegistryEnabled()) return;
  const startedAt = Date.now();
  try {
    const registry = await readInstanceRegistry();
    if (registry.length === 0) return;

    const candidatePids = registry.flatMap((instance) =>
      instance.lspChildren.map((child) => child.pid),
    );
    const cmdlines = await queryCommandLines(candidatePids);
    const matchProcess = buildIdentityMatcher(cmdlines);

    const decision = decideOrphanReaping(registry, realIsPidAlive, matchProcess);

    let killedCount = 0;
    const killedServerIds: string[] = [];

    for (const child of decision.childrenToKill) {
      await killPidTree(child.pid);
      killedCount++;
      killedServerIds.push(child.serverId);
    }

    for (const search of decision.markerSearches) {
      try {
        await killMarkerProcesses(search.marker, () => {
          killedCount++;
          killedServerIds.push(search.serverId);
        });
      } catch {}
    }

    if (decision.deadInstances.length > 0 || decision.staleInstances.length > 0) {
      try {
        const prunePids = new Set([
          ...decision.deadInstances.map((i) => i.pid),
          ...decision.staleInstances.map((i) => i.pid),
        ]);
        await pruneDeadInstances(prunePids);
      } catch {}
    }

    try {
      logLatency({
        type: "phase",
        phase: "orphan_lsp_reaped",
        filePath: "",
        durationMs: Date.now() - startedAt,
        metadata: {
          deadInstances: decision.deadInstances.length,
          staleInstances: decision.staleInstances.length,
          killed: killedCount,
          serverIds: killedServerIds,
          markerSearches: decision.markerSearches.length,
        },
      });
    } catch {}
  } catch {}
}

export async function pruneDeadInstances(deadPids: Set<number>): Promise<void> {
  const target = path.join(getGlobalPiLensDir(), "instances.json");
  try {
    const raw = await fs.readFile(target, "utf-8");
    const parsed: LspBoundaryValue = JSON.parse(raw);
    if (!isObjectRecord(parsed) || !Array.isArray(parsed.instances)) return;
    const instances: LspBoundaryValue[] = parsed.instances;
    const remaining = instances.filter(
      (entry) => !(isObjectRecord(entry) && isFiniteNumber(entry.pid) && deadPids.has(entry.pid)),
    );
    if (remaining.length === instances.length) return;
    await fs.mkdir(getGlobalPiLensDir(), { recursive: true });
    await writeFileAtomicAsync(target, JSON.stringify({ instances: remaining }));
  } catch {}
}
