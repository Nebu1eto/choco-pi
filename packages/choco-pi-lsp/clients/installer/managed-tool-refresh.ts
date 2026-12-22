import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";
import { isRuntimeNumber, isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, type LspBoundaryValue } from "../runtime-guards.ts";

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.ts";
import { commitDurableStoreAsync } from "../durable-store.ts";
import {
  pmBinary,
  resolveNodePackageManager,
  updateArgs,
  type NodePackageManager,
} from "../package-manager.ts";
import { safeSpawnAsync, type SpawnResult } from "../safe-spawn.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import {
  getInstallFailureReason,
  getManagedToolsDir,
  getRefreshableManagedNpmTools,
  installTool,
  invalidateManagedToolResolution,
  npmToolNeedsPostinstall,
  resolveManagedNpmBinPath,
  TOOLS,
  verifyToolBinary,
} from "./index.ts";
import {
  releaseManagedToolRefreshSlot,
  reserveManagedToolRefreshSlot,
} from "./managed-tool-refresh-session.ts";
import { isProjectExecutionAllowed } from "../project-trust.ts";
import { installFailureReasons } from "./install-attempts.ts";
import { acquireInstallLock } from "./install-lock.ts";
import { matchesLock, readInstalledRelease } from "./staged-install.ts";
import type { ToolDefinition } from "./tool-catalog.ts";
import {
  findGitHubToolPath,
  getArchiveTreeBundlePath,
  RELEASE_INSTALL_STRATEGIES,
} from "./tool-resolution.ts";
import { resolveLockedInstall, type LockedInstall } from "./tools-lock.ts";

const STATE_FILENAME = ".refresh-state.json";
const STATE_VERSION = 1;

const DEFAULT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PER_SESSION = 1;
const DEFAULT_TIMEOUT_MS = 120_000;

function numericEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function refreshIntervalMs(): number {
  return numericEnv("CHOCO_PI_LSP_TOOL_REFRESH_INTERVAL_MS", DEFAULT_INTERVAL_MS);
}

function retryIntervalMs(): number {
  return numericEnv("CHOCO_PI_LSP_TOOL_REFRESH_RETRY_MS", DEFAULT_RETRY_INTERVAL_MS);
}

function maxPerSession(): number {
  return numericEnv("CHOCO_PI_LSP_TOOL_REFRESH_MAX_PER_SESSION", DEFAULT_MAX_PER_SESSION);
}

function refreshTimeoutMs(): number {
  return numericEnv("CHOCO_PI_LSP_INSTALL_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
}

export interface ManagedToolRefreshEntry {
  checkedAt: number;
  version?: string;
  failed?: boolean;
}

export interface ManagedToolRefreshState {
  version: number;
  tools: Record<string, ManagedToolRefreshEntry>;
}

export type ManagedToolRefreshStateRead =
  | { status: "ok"; state: ManagedToolRefreshState }
  | { status: "empty"; state: ManagedToolRefreshState }
  | { status: "unreadable"; reason: string };

function emptyState(): ManagedToolRefreshState {
  return { version: STATE_VERSION, tools: {} };
}

export function getManagedToolRefreshStatePath(): string {
  return path.join(getManagedToolsDir(), STATE_FILENAME);
}

function parseEntry(value: LspBoundaryValue): ManagedToolRefreshEntry | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { checkedAt, version, failed } = value;
  if (!isRuntimeNumber(checkedAt) || !Number.isFinite(checkedAt)) return undefined;
  return {
    checkedAt,
    ...(isRuntimeString(version) && { version }),
    ...(failed === true && { failed: true }),
  };
}

function parseState(contents: string): ManagedToolRefreshState {
  const parsed: unknown = JSON.parse(contents);
  if (!isObjectRecord(parsed)) {
    throw new Error("refresh-state root is not an object");
  }
  const rawTools = parsed.tools;
  if (!isObjectRecord(rawTools)) {
    throw new Error("refresh-state.tools is not an object");
  }
  const tools: Record<string, ManagedToolRefreshEntry> = {};
  for (const [toolId, value] of Object.entries(rawTools)) {
    const entry = parseEntry(value);
    if (entry) tools[toolId] = entry;
  }
  return { version: STATE_VERSION, tools };
}

export async function readManagedToolRefreshState(): Promise<ManagedToolRefreshStateRead> {
  let contents: string;
  try {
    contents = await fs.readFile(getManagedToolRefreshStatePath(), "utf-8");
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") return { status: "empty", state: emptyState() };
    return { status: "unreadable", reason: code ?? "read error" };
  }
  try {
    return { status: "ok", state: parseState(contents) };
  } catch (err) {
    return { status: "unreadable", reason: errorMessage(err) };
  }
}

async function writeRefreshStamp(toolId: string, entry: ManagedToolRefreshEntry): Promise<void> {
  try {
    await fs.mkdir(getManagedToolsDir(), { recursive: true });
    await commitDurableStoreAsync<ManagedToolRefreshState>({
      path: getManagedToolRefreshStatePath(),
      deserialize: (contents) => {
        if (contents === undefined) return emptyState();
        try {
          return parseState(contents);
        } catch {
          return emptyState();
        }
      },
      merge: (disk) => {
        disk.tools[toolId] = entry;
        return disk;
      },
      serialize: (disk) => JSON.stringify(disk, null, 2),
      waitMs: 2000,
      retryMs: 25,
      staleMs: 60_000,
      timeoutMessage: "Timed out waiting for managed-tool refresh-state lock",
      onContention: "skip-log",
      logContention: () => {
        logSessionStart(
          `managed-tool-refresh ${toolId}: stamp deferred because another process owns the lock`,
        );
      },
    });
  } catch (err) {
    recordDegradationOnce({
      kind: "managed-tool-refresh",
      subject: toolId,
      reason: `stamp write failed: ${errorMessage(err)}`,
    });
    logSessionStart(`managed-tool-refresh ${toolId}: stamp write failed (${errorMessage(err)})`);
  }
}

export async function stampManagedToolInstalled(
  toolId: string,
  packageName: string,
  now: number = Date.now(),
): Promise<void> {
  const version = await readInstalledVersion(packageName);
  await writeRefreshStamp(toolId, {
    checkedAt: now,
    ...(version !== undefined && { version }),
  });
}

interface NpmRefreshCandidate {
  kind: "npm";
  toolId: string;
  packageName: string;
  binaryName: string;
}

interface ReleaseRefreshCandidate {
  kind: "release";
  toolId: string;
  locked: LockedInstall;
  previousVersion: string | undefined;
}

export type RefreshCandidate = NpmRefreshCandidate | ReleaseRefreshCandidate;

async function installedNpmCandidates(): Promise<RefreshCandidate[]> {
  const nodeModules = path.join(getManagedToolsDir(), "node_modules");
  const candidates: RefreshCandidate[] = [];
  for (const tool of getRefreshableManagedNpmTools()) {
    try {
      await fs.access(path.join(nodeModules, tool.packageName, "package.json"));
      candidates.push({ kind: "npm", ...tool });
    } catch {}
  }
  return candidates;
}

async function hasManagedReleaseCopy(tool: ToolDefinition): Promise<boolean> {
  const installed =
    (await getArchiveTreeBundlePath(tool)) ??
    (await findGitHubToolPath(tool.binaryName ?? tool.id));
  if (!installed) return false;
  return !(await fs.lstat(installed)).isSymbolicLink();
}

async function releaseCandidate(tool: ToolDefinition): Promise<RefreshCandidate | undefined> {
  try {
    if (!(await hasManagedReleaseCopy(tool))) return undefined;
    const locked = await resolveLockedInstall(tool);
    const installed = await readInstalledRelease(tool.id);
    if (!locked || matchesLock(installed, locked)) return undefined;
    return { kind: "release", toolId: tool.id, locked, previousVersion: installed?.version };
  } catch (err) {
    logSessionStart(`managed-tool-refresh ${tool.id}: kept as installed (${errorMessage(err)})`);
    return undefined;
  }
}

async function outdatedReleaseCandidates(): Promise<RefreshCandidate[]> {
  if (process.env.CHOCO_PI_LSP_DISABLE_TOOL_INSTALL === "1") return [];
  if (!isProjectExecutionAllowed()) return [];
  const candidates: RefreshCandidate[] = [];
  for (const tool of TOOLS) {
    if (!RELEASE_INSTALL_STRATEGIES.has(tool.installStrategy)) continue;
    const candidate = await releaseCandidate(tool);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

export function selectStaleTools(
  candidates: readonly RefreshCandidate[],
  state: ManagedToolRefreshState,
  now: number,
): RefreshCandidate[] {
  const interval = refreshIntervalMs();
  const retry = retryIntervalMs();
  const due = candidates.filter((candidate) => {
    const entry = state.tools[candidate.toolId];
    if (!entry) return true;
    const lockMoved = candidate.kind === "release" && candidate.previousVersion !== undefined;
    if (lockMoved && !entry.failed) return true;
    const cooldown = entry.failed ? retry : interval;
    return now - entry.checkedAt >= cooldown;
  });
  return due.sort((a, b) => {
    const aAt = state.tools[a.toolId]?.checkedAt ?? 0;
    const bAt = state.tools[b.toolId]?.checkedAt ?? 0;
    return aAt !== bAt ? aAt - bAt : a.toolId.localeCompare(b.toolId);
  });
}

async function readInstalledVersion(packageName: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(
      path.join(getManagedToolsDir(), "node_modules", packageName, "package.json"),
      "utf-8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isObjectRecord(parsed)) return undefined;
    return isRuntimeString(parsed.version) ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

export type ManagedToolRefreshSkipReason =
  | "disabled"
  | "session-budget"
  | "no-candidates"
  | "state-unreadable"
  | "nothing-due";

export interface ManagedToolRefreshResult {
  toolId: string;
  packageName?: string;
  previousVersion?: string;
  currentVersion?: string;
  changed: boolean;
  verified: boolean;
  ok: boolean;
}

export interface ManagedToolRefreshOutcome {
  skipped?: ManagedToolRefreshSkipReason;
  refreshed: ManagedToolRefreshResult[];
}

interface RefreshRun {
  candidate: NpmRefreshCandidate;
  now: number;
  pm: NodePackageManager;
  previousVersion: string | undefined;
  elapsedMs: number;
}

interface PackageUpdateOutcome {
  spawned: SpawnResult;
  elapsedMs: number;
}

function refreshResult(
  run: RefreshRun,
  currentVersion: string | undefined,
  changed: boolean,
  verified: boolean,
): ManagedToolRefreshResult {
  return {
    toolId: run.candidate.toolId,
    packageName: run.candidate.packageName,
    previousVersion: run.previousVersion,
    currentVersion,
    changed,
    verified,
    ok: verified,
  };
}

async function runPackageUpdate(
  candidate: NpmRefreshCandidate,
  pm: NodePackageManager,
  toolsDir: string,
): Promise<PackageUpdateOutcome> {
  const testNpmScript =
    process.env.CHOCO_PI_LSP_TEST_MODE === "1"
      ? process.env.CHOCO_PI_LSP_TEST_NPM_SCRIPT
      : undefined;
  const command = testNpmScript ? process.execPath : pmBinary(pm);
  const args = [
    ...(testNpmScript ? [testNpmScript] : []),
    ...updateArgs(pm, candidate.packageName, {
      ignoreScripts: !npmToolNeedsPostinstall(candidate.packageName),
    }),
  ];

  const startedAt = Date.now();
  const spawned = await safeSpawnAsync(command, args, {
    cwd: toolsDir,
    timeout: refreshTimeoutMs(),
    ignoreAmbientSignal: true,
    lifetimeCoupled: true,
  });
  return { spawned, elapsedMs: Date.now() - startedAt };
}

async function recordFailedUpdate(
  run: RefreshRun,
  spawned: SpawnResult,
): Promise<ManagedToolRefreshResult> {
  const { candidate, pm } = run;
  const reason = (spawned.error?.message ?? spawned.stderr ?? "").slice(0, 200);
  const onDisk = await readInstalledVersion(candidate.packageName);
  invalidateManagedToolResolution(candidate.toolId);
  recordDegradationOnce({
    kind: "managed-tool-refresh",
    subject: candidate.toolId,
    reason: `${pm} update failed: ${reason || "non-zero exit"}`,
  });
  logSessionStart(
    `managed-tool-refresh ${candidate.toolId}: ${pm} update failed after ${run.elapsedMs}ms — on disk now ${onDisk ?? "unreadable"} (was ${run.previousVersion ?? "unknown"}); resolution cache cleared for re-probe (${reason || "non-zero exit"})`,
  );
  await writeRefreshStamp(candidate.toolId, {
    checkedAt: run.now,
    failed: true,
    ...(onDisk !== undefined && { version: onDisk }),
  });
  const changed = onDisk !== undefined && onDisk !== run.previousVersion;
  return refreshResult(run, onDisk, changed, false);
}

async function recordUnverifiedUpdate(
  run: RefreshRun,
  binPath: string,
  currentVersion: string | undefined,
): Promise<void> {
  const { candidate, pm } = run;
  recordDegradationOnce({
    kind: "managed-tool-refresh",
    subject: candidate.toolId,
    reason: `binary failed verification after ${pm} update (${run.previousVersion ?? "unknown"} → ${currentVersion ?? "unknown"})`,
  });
  logSessionStart(
    `managed-tool-refresh ${candidate.toolId}: ${pm} update ran but ${binPath} failed verification — resolution cache cleared for re-probe (${run.elapsedMs}ms)`,
  );
  await writeRefreshStamp(candidate.toolId, {
    checkedAt: run.now,
    failed: true,
    ...(currentVersion !== undefined && { version: currentVersion }),
  });
}

function verifiedUpdateMessage(
  run: RefreshRun,
  currentVersion: string | undefined,
  changed: boolean,
): string {
  const toolId = run.candidate.toolId;
  if (changed) {
    return `managed-tool-refresh ${toolId}: ${run.previousVersion ?? "unknown"} → ${currentVersion} via ${run.pm} update, verified (${run.elapsedMs}ms)`;
  }
  return `managed-tool-refresh ${toolId}: unchanged at ${currentVersion ?? run.previousVersion ?? "unknown"} (${run.elapsedMs}ms)`;
}

async function installLockedRelease(candidate: ReleaseRefreshCandidate): Promise<boolean> {
  const lock = await acquireInstallLock();
  if (!lock.release) {
    installFailureReasons.set(candidate.toolId, lock.reason ?? "install lock held");
    return false;
  }
  try {
    if (matchesLock(await readInstalledRelease(candidate.toolId), candidate.locked)) return true;
    installFailureReasons.delete(candidate.toolId);
    return await installTool(candidate.toolId);
  } finally {
    await lock.release();
  }
}

async function refreshRelease(
  candidate: ReleaseRefreshCandidate,
  now: number,
): Promise<ManagedToolRefreshResult> {
  const { toolId, locked, previousVersion } = candidate;
  const installed = await installLockedRelease(candidate);
  if (installed) invalidateManagedToolResolution(toolId);
  const release = await readInstalledRelease(toolId);
  const verified = installed && matchesLock(release, locked);
  await writeRefreshStamp(toolId, {
    checkedAt: now,
    ...(release && { version: release.version }),
    ...(!verified && { failed: true }),
  });
  const versions = `${previousVersion ?? "unknown"} → ${locked.version}`;
  if (verified) {
    logSessionStart(`managed-tool-refresh ${toolId}: ${versions}, matches tools.lock.json`);
  } else {
    const reason = installed
      ? "the installed version could not be recorded"
      : (getInstallFailureReason(toolId) ?? "install failed");
    recordDegradationOnce({
      kind: "managed-tool-refresh",
      subject: toolId,
      reason: `${versions} failed: ${reason}`,
    });
    logSessionStart(`managed-tool-refresh ${toolId}: ${versions} failed (${reason})`);
  }
  return {
    toolId,
    previousVersion,
    currentVersion: release?.version,
    changed: verified && previousVersion !== locked.version,
    verified,
    ok: verified,
  };
}

function refreshOne(candidate: RefreshCandidate, now: number): Promise<ManagedToolRefreshResult> {
  return candidate.kind === "npm" ? refreshNpm(candidate, now) : refreshRelease(candidate, now);
}

async function refreshNpm(
  candidate: NpmRefreshCandidate,
  now: number,
): Promise<ManagedToolRefreshResult> {
  const toolsDir = getManagedToolsDir();
  const previousVersion = await readInstalledVersion(candidate.packageName);
  const pm = await resolveNodePackageManager(toolsDir);
  const { spawned, elapsedMs } = await runPackageUpdate(candidate, pm, toolsDir);
  const run: RefreshRun = { candidate, now, pm, previousVersion, elapsedMs };

  if (spawned.status !== 0 || spawned.error) return recordFailedUpdate(run, spawned);

  const currentVersion = await readInstalledVersion(candidate.packageName);
  const changed = currentVersion !== undefined && currentVersion !== previousVersion;

  invalidateManagedToolResolution(candidate.toolId);

  const binPath = resolveManagedNpmBinPath(candidate.binaryName);
  const verified = await verifyToolBinary(binPath);
  if (!verified) {
    await recordUnverifiedUpdate(run, binPath, currentVersion);
    return refreshResult(run, currentVersion, changed, false);
  }

  await writeRefreshStamp(candidate.toolId, {
    checkedAt: now,
    ...(currentVersion !== undefined && { version: currentVersion }),
  });
  logSessionStart(verifiedUpdateMessage(run, currentVersion, changed));
  return refreshResult(run, currentVersion, changed, true);
}

let refreshInFlight: Promise<ManagedToolRefreshOutcome> | null = null;

export function runManagedToolRefresh(
  now: number = Date.now(),
): Promise<ManagedToolRefreshOutcome> {
  const joined = refreshInFlight;
  if (joined) {
    logSessionStart("managed-tool-refresh: joining the refresh already in flight");
    return joined;
  }
  const run = executeManagedToolRefresh(now).finally(() => {
    refreshInFlight = null;
  });
  refreshInFlight = run;
  return run;
}

async function executeManagedToolRefresh(now: number): Promise<ManagedToolRefreshOutcome> {
  if (process.env.CHOCO_PI_LSP_DISABLE_TOOL_REFRESH === "1") {
    return { skipped: "disabled", refreshed: [] };
  }
  if (!reserveManagedToolRefreshSlot(maxPerSession())) {
    return { skipped: "session-budget", refreshed: [] };
  }
  let held = 1;
  const releaseReservation = (): void => {
    while (held > 0) {
      releaseManagedToolRefreshSlot();
      held -= 1;
    }
  };

  try {
    const candidates = [
      ...(await installedNpmCandidates()),
      ...(await outdatedReleaseCandidates()),
    ];
    if (candidates.length === 0) {
      releaseReservation();
      return { skipped: "no-candidates", refreshed: [] };
    }

    const read = await readManagedToolRefreshState();
    if (read.status === "unreadable") {
      releaseReservation();
      recordDegradationOnce({
        kind: "managed-tool-refresh",
        subject: "refresh-state",
        reason: `refresh state unreadable (${read.reason}); skipping refresh this session`,
      });
      logSessionStart(
        `managed-tool-refresh: state unreadable (${read.reason}) — no tool refreshed this session`,
      );
      return { skipped: "state-unreadable", refreshed: [] };
    }

    const stale = selectStaleTools(candidates, read.state, now);
    if (stale.length === 0) {
      releaseReservation();
      return { skipped: "nothing-due", refreshed: [] };
    }

    const want = Math.min(maxPerSession(), stale.length);
    while (held < want && reserveManagedToolRefreshSlot(maxPerSession())) {
      held += 1;
    }
    let allowance = held;

    const refreshed: ManagedToolRefreshResult[] = [];
    for (const candidate of stale) {
      if (allowance <= 0) break;
      allowance -= 1;
      held -= 1;
      try {
        refreshed.push(await refreshOne(candidate, now));
      } catch (err) {
        recordDegradationOnce({
          kind: "managed-tool-refresh",
          subject: candidate.toolId,
          reason: `refresh threw: ${errorMessage(err)}`,
        });
      }
    }
    return { refreshed };
  } finally {
    releaseReservation();
  }
}
