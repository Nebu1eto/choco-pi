import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { logSessionStart } from "../../../sessionstart-logger.ts";
import { getGlobalPiLensDir } from "../../../file-utils.ts";
import { createGenerationSource, type GenerationHandle } from "../../../generation-guard.ts";
import { PathKeyedMap } from "../../../path-keyed-map.ts";
import { normalizeEphemeralMapKey, normalizeMapKey } from "../../../path-utils.ts";
import {
  ensureTool,
  getInstallAttempt,
  getLastEnsureResolutionSource,
  getToolInstallStrategy,
  isSpawnableCommand,
  resetPathWalkMemo,
  type InstallAttempt,
} from "../../../installer/index.ts";
import { getServersForFileWithConfig, isServerDisabled } from "../../../lsp/config.ts";
import { findGlobalBinary } from "../../../package-manager.ts";
import { safeSpawnAsync } from "../../../safe-spawn.ts";
import { pathExists } from "../../../path-exists.ts";
import { FS_FAN_OUT_LIMIT, filterBounded } from "../../../bounded-map.ts";
import { findFirstExistingPath } from "../../path-probes.ts";
import { getToolCommandSpec, shouldAutoInstallTool } from "../../../tool-policy.ts";
import type { DispatchContext } from "../../types.ts";
import { nonEmpty } from "../../utils/falsy-fallback.ts";
import {
  type AvailabilityCause,
  type AvailabilityLatch,
  type AvailabilityOutcome,
  type ProbeEvidence,
  type ProbeFailureResult,
  classifyProbeFailure,
  createAvailabilityLatch,
  describeInstallAttempt,
  describeProbeEvidence,
  isLatchingOutcome,
  logAvailabilityDecision,
  startHostStallSampler,
  transientRetryDelayMs,
} from "./availability-policy.ts";

export type {
  AvailabilityCause,
  AvailabilityDecision,
  AvailabilityLatch,
  AvailabilityOutcome,
} from "./availability-policy.ts";
export {
  createAvailabilityLatch,
  classifyProbeFailure,
  describeProbeEvidence,
  describeUnavailability,
  isTransientDecision,
  logAvailabilityDecision,
  startHostStallSampler,
} from "./availability-policy.ts";

export function lspPrimaryCoversFile(ctx: DispatchContext, serverId: string): boolean {
  if (ctx.pi?.getFlag?.("no-lsp")) return false;
  if (isServerDisabled(serverId, ctx.filePath)) return false;
  const primary = getServersForFileWithConfig(ctx.filePath).find((s) => s.role !== "auxiliary");
  return primary?.id === serverId;
}

function nodeBinRootCandidates(startDir: string): string[] {
  const roots: string[] = [];
  let current = startDir;
  const fsRoot = path.parse(current).root;
  while (current !== fsRoot) {
    roots.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

function findNodeBinRoots(startDir: string): Promise<string[]> {
  return filterBounded(nodeBinRootCandidates(startDir), FS_FAN_OUT_LIMIT, (root) =>
    pathExists(path.join(root, "node_modules", ".bin")),
  );
}

let _thisDir = path.dirname(fileURLToPath(import.meta.url));
try {
  _thisDir = __dirname;
} catch {}

const _managedToolsDir = path.join(getGlobalPiLensDir(), "tools");

function managedNodeToolCandidates(tool: string): string[] {
  const base = path.join(getGlobalPiLensDir(), "tools", "node_modules", ".bin", tool);
  return process.platform === "win32" ? [`${base}.cmd`, `${base}.exe`, base] : [base];
}

type ManagedVerdict = "absent" | "ok" | "broken" | "unverified";

type ManagedVerdictMemo =
  | { verdict: "ok" | "broken" }
  | { verdict: "unverified"; retryAtMs: number; attempts: number };

const managedBinaryVerdicts = new Map<string, ManagedVerdictMemo>();
const managedVerifyInFlight = new Map<string, Promise<ManagedVerdict>>();

const MANAGED_VERIFY_TIMEOUT_MS = 5000;
const MANAGED_VERIFY_COOLDOWN_MS = 60_000;
const MANAGED_VERIFY_COOLDOWN_MAX_MS = 15 * 60_000;

function managedVerifyCooldownMs(attempts: number): number {
  return Math.min(MANAGED_VERIFY_COOLDOWN_MAX_MS, MANAGED_VERIFY_COOLDOWN_MS * 2 ** (attempts - 1));
}

async function runManagedVerification(
  candidate: string,
  stamp: string,
  priorAttempts: number,
  generation: GenerationHandle,
): Promise<ManagedVerdict> {
  let transient = false;
  let ok: boolean;
  try {
    const { verifyToolBinary } = await import("../../../installer/index.ts");
    ok = await verifyToolBinary(
      candidate,
      undefined,
      () => {
        transient = true;
      },
      MANAGED_VERIFY_TIMEOUT_MS,
    );
  } catch {
    transient = true;
    ok = false;
  }
  if (!ok && transient) {
    const attempts = priorAttempts + 1;
    generation.guardedWrite(stamp, () => {
      managedBinaryVerdicts.set(stamp, {
        verdict: "unverified",
        attempts,
        retryAtMs: Date.now() + managedVerifyCooldownMs(attempts),
      });
    });
    return "unverified";
  }
  generation.guardedWrite(stamp, () => {
    managedBinaryVerdicts.set(stamp, { verdict: ok ? "ok" : "broken" });
  });
  if (!ok) {
    logSessionStart(
      `dispatch availability: managed shim ${candidate} exists but does not run; falling through to PATH`,
    );
  }
  return ok ? "ok" : "broken";
}

async function verifyManagedCandidate(candidate: string): Promise<ManagedVerdict> {
  let stamp: string;
  try {
    const stat = await fs.promises.stat(candidate);
    stamp = `${candidate}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "absent";
  }
  const memo = managedBinaryVerdicts.get(stamp);
  let priorAttempts = 0;
  if (memo) {
    if (memo.verdict !== "unverified") return memo.verdict;
    if (Date.now() < memo.retryAtMs) return "unverified";
    priorAttempts = memo.attempts;
  }
  const existing = managedVerifyInFlight.get(stamp);
  if (existing) return existing;
  const generation = availabilityGeneration.capture();
  const probe = runManagedVerification(candidate, stamp, priorAttempts, generation).finally(() => {
    generation.guardedWrite(stamp, () => {
      if (managedVerifyInFlight.get(stamp) === probe) {
        managedVerifyInFlight.delete(stamp);
      }
    });
  });
  managedVerifyInFlight.set(stamp, probe);
  return probe;
}

export async function findManagedNodeToolBinary(tool: string): Promise<string | null> {
  for (const candidate of managedNodeToolCandidates(tool)) {
    const verdict = await verifyManagedCandidate(candidate);
    if (verdict === "ok" || verdict === "unverified") return candidate;
  }
  return null;
}

export function createVenvFinder(
  command: string,
  windowsExt = "",
): (cwd: string) => Promise<string> {
  return async (cwd: string): Promise<string> => {
    const venvPaths = [
      `.venv/bin/${command}`,
      `venv/bin/${command}`,
      `.venv/Scripts/${command}${windowsExt}`,
      `venv/Scripts/${command}${windowsExt}`,
    ];

    const venvBinary = await findFirstExistingPath(
      venvPaths.map((venvPath) => path.join(cwd, venvPath)),
    );
    if (venvBinary) return venvBinary;

    const managed = await findManagedNodeToolBinary(command);
    if (managed) return managed;

    return command;
  };
}

export type ClientAvailabilityResult<T> =
  | { outcome: "success"; value: T }
  | { outcome: Exclude<AvailabilityOutcome, "success">; value?: undefined };

export async function resolveManagedToolClient<T>(options: {
  toolId: string;
  cwd: string;
  probe: () => Promise<ClientAvailabilityResult<T>>;
  acceptInstalled: (path: string) => Promise<T | null> | T | null;
}): Promise<ClientAvailabilityResult<T>> {
  const probed = await options.probe();
  if (probed.outcome !== "missing") return probed;
  if (!shouldAutoInstallTool(options.toolId)) return probed;
  const state = installStateFor(options.cwd, options.toolId);
  if (state.suppressed) return probed;
  const installed = await ensureTool(options.toolId);
  if (!installed) {
    noteInstallFailure(options.toolId, options.cwd);
    return probed;
  }
  const value = await options.acceptInstalled(installed);
  if (value === null) {
    noteInstallFailure(options.toolId, options.cwd);
    return { outcome: "non-installable" };
  }
  noteInstallSuccess(options.toolId, options.cwd);
  return { outcome: "success", value };
}

type AvailabilityCache = {
  available: boolean | null;
  command: string | null;
  outcome: AvailabilityOutcome | null;
  cause: AvailabilityCause | null;
  elapsedMs: number;
  retryAtMs: number;
  transientAttempts: number;
};

export interface AvailabilityCheckerOptions {
  probeTimeout?: number;
  fastPath?: () => string | null | Promise<string | null>;
  environment?: (cwd: string) => Promise<NodeJS.ProcessEnv>;
  unclassifiedFailureOutcome?: AvailabilityOutcome;
}

export async function getManagedToolEnvironment(
  _toolId: string,
  cwd?: string,
): Promise<NodeJS.ProcessEnv> {
  let env: NodeJS.ProcessEnv;
  try {
    const { getToolEnvironment } = await import("../../../installer/index.ts");
    env = await getToolEnvironment();
  } catch {
    env = { ...process.env };
  }
  if (!cwd) return env;
  const separator = process.platform === "win32" ? ";" : ":";
  const currentPath = nonEmpty(env.PATH) ?? nonEmpty(env.Path) ?? process.env.PATH ?? "";
  const localBin = path.join(cwd, "node_modules", ".bin");
  const augmentedPath = `${localBin}${separator}${currentPath}`;
  const augmentedEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: augmentedPath,
  };
  if (process.platform === "win32") augmentedEnv.Path = augmentedPath;
  return augmentedEnv;
}

export async function discoverManagedTool(toolId: string): Promise<string | null> {
  return (await ensureTool(toolId, { allowInstall: false })) ?? null;
}

type InstallAttemptState = {
  attempts: number;
  suppressed: boolean;
};

const installAttemptsByCwd = new PathKeyedMap<Map<string, InstallAttemptState>>(normalizeMapKey);
const resolveInstallInFlightByCwd = new PathKeyedMap<Map<string, Promise<string | null>>>(
  normalizeEphemeralMapKey,
);
const correctedAvailabilityByCwd = new PathKeyedMap<Set<string>>(normalizeMapKey);
const uncorrectedEmissionsByCwd = new PathKeyedMap<Set<string>>(normalizeMapKey);
const latchedUnavailableByCwd = new PathKeyedMap<Set<string>>(normalizeMapKey);
const availabilityGeneration = createGenerationSource("dispatch-availability");

function installStateFor(cwd: string, toolId: string): InstallAttemptState {
  let states = installAttemptsByCwd.get(cwd);
  if (!states) {
    states = new Map();
    installAttemptsByCwd.set(cwd, states);
  }
  let state = states.get(toolId);
  if (!state) {
    state = { attempts: 0, suppressed: false };
    states.set(toolId, state);
  }
  return state;
}

function noteInstallFailure(toolId: string, cwd: string): void {
  const state = installStateFor(cwd, toolId);
  state.attempts += 1;
  state.suppressed = true;
  logSessionStart(
    `dispatch availability ${toolId}: install attempt ${state.attempts} failed; suppressing retries until the next session or a successful install`,
  );
}

function noteInstallSuccess(toolId: string, cwd: string): void {
  const states = installAttemptsByCwd.get(cwd);
  states?.delete(toolId);
  if (states?.size === 0) installAttemptsByCwd.delete(cwd);
}

function hasId(map: PathKeyedMap<Set<string>>, cwd: string, id: string): boolean {
  return map.get(cwd)?.has(id) ?? false;
}

function addId(map: PathKeyedMap<Set<string>>, cwd: string, id: string): void {
  let ids = map.get(cwd);
  if (!ids) {
    ids = new Set();
    map.set(cwd, ids);
  }
  ids.add(id);
}

function deleteIds(map: PathKeyedMap<Set<string>>, cwd: string, ids: string[]): void {
  const existing = map.get(cwd);
  if (!existing) return;
  for (const id of ids) existing.delete(id);
  if (existing.size === 0) map.delete(cwd);
}

function hasCorrectedAvailability(cwd: string, toolId: string): boolean {
  return hasId(correctedAvailabilityByCwd, cwd, toolId);
}

function noteAvailabilityCorrected(cwd: string, toolId: string): void {
  addId(correctedAvailabilityByCwd, cwd, toolId);
}

function noteLatchedUnavailable(cwd: string, tool: string): void {
  addId(latchedUnavailableByCwd, cwd, tool);
}

function clearLatchedUnavailable(cwd: string, ...tools: string[]): void {
  deleteIds(latchedUnavailableByCwd, cwd, tools);
}

function latchKeysFor(toolId: string, command?: string): string[] {
  const keys = [toolId];
  if (command) keys.push(command, path.basename(command));
  return keys;
}

function hasLatchedUnavailable(cwd: string, tools: string[]): boolean {
  return tools.some((tool) => hasId(latchedUnavailableByCwd, cwd, tool));
}

function sourceTagForToolId(toolId: string): ProbeEvidence["source"] {
  switch (getToolInstallStrategy(toolId)) {
    case "npm":
      return "managed-dir";
    case "pip":
      return "pip-user";
    case "github":
      return "github-release";
    case "archive":
      return "archive-dist";
    case "maven":
      return "maven-jar";
    case "gem":
    case undefined:
    default:
      return undefined;
  }
}

function resolvedTagForAttempt(
  toolId: string,
  attempt: InstallAttempt | undefined,
): "cache" | "path" | "declined" {
  if (attempt?.outcome === "declined" || attempt?.outcome === "skipped") {
    return "declined";
  }
  return getLastEnsureResolutionSource(toolId) === "path" ? "path" : "cache";
}

function emitCompensatingAvailableRow(
  cwd: string,
  toolId: string,
  installStartedAt: number,
  installedPath: string,
  latchKeys: string[],
): void {
  if (hasCorrectedAvailability(cwd, toolId)) return;
  const correctsLatchedRow = hasLatchedUnavailable(cwd, latchKeys);
  if (correctsLatchedRow) {
    noteAvailabilityCorrected(cwd, toolId);
    clearLatchedUnavailable(cwd, ...latchKeys);
  } else {
    if (hasId(uncorrectedEmissionsByCwd, cwd, toolId)) return;
    addId(uncorrectedEmissionsByCwd, cwd, toolId);
  }
  const attempt = getInstallAttempt(toolId);
  const installEvidence = describeInstallAttempt(attempt);
  const evidence: ProbeEvidence = {
    ...installEvidence,
    binary: path.basename(installedPath),
    source: sourceTagForToolId(toolId),
    ...(installEvidence.install !== "succeeded" && {
      resolved: resolvedTagForAttempt(toolId, attempt),
    }),
    correctsLatchedRow,
  };
  logAvailabilityDecision(
    {
      tool: toolId,
      verdict: "available",
      outcome: "success",
      cause: "ok",
      elapsedMs: Date.now() - installStartedAt,
      latched: false,
      classifiedBy: "caller",
      evidence,
    },
    cwd,
  );
}

export function resetDispatchAvailabilityState(): void {
  installAttemptsByCwd.clear();
  resolveInstallInFlightByCwd.clear();
  correctedAvailabilityByCwd.clear();
  uncorrectedEmissionsByCwd.clear();
  latchedUnavailableByCwd.clear();
  managedBinaryVerdicts.clear();
  managedVerifyInFlight.clear();
  resetPathWalkMemo();
  availabilityGeneration.bump();
}

export interface AvailabilityVerdict {
  outcome: AvailabilityOutcome | null;
  cause: AvailabilityCause | null;
  elapsedMs: number;
  latched: boolean;
  retryAtMs: number;
}

export interface AvailabilityChecker {
  isAvailableAsync: (cwd?: string) => Promise<boolean>;
  getCommand: (cwd?: string) => string | null;
  getOutcome: (cwd?: string) => AvailabilityOutcome | null;
  getVerdict: (cwd?: string) => AvailabilityVerdict;
  reset: () => void;
}

interface AvailabilityDecisionInput {
  available: boolean;
  outcome: AvailabilityOutcome;
  cause: AvailabilityCause;
  elapsedMs: number;
  hostStallMs?: number;
  classifiedBy?: "probe" | "caller";
  evidence?: ProbeEvidence;
}

type AvailabilityGeneration = ReturnType<typeof availabilityGeneration.current>;

function trackLatchedUnavailable(
  cwd: string,
  tool: string,
  available: boolean,
  outcome: AvailabilityOutcome,
): boolean {
  const latched = available || isLatchingOutcome(outcome);
  if (!available && latched) {
    noteLatchedUnavailable(cwd, tool);
  } else if (available) {
    clearLatchedUnavailable(cwd, ...latchKeysFor(tool));
  }
  return latched;
}

interface AvailabilityCheckerState {
  readonly command: string;
  readonly versionArgs: string[];
  readonly options: AvailabilityCheckerOptions;
  readonly findCommand: (cwd: string) => Promise<string>;
  readonly cacheByCwd: PathKeyedMap<AvailabilityCache>;
  readonly inFlightByCwd: PathKeyedMap<Promise<boolean>>;
  generation: AvailabilityGeneration;
}

function resetCheckerState(state: AvailabilityCheckerState): void {
  state.cacheByCwd.clear();
  state.inFlightByCwd.clear();
  state.generation = availabilityGeneration.current();
}

function ensureCheckerGeneration(state: AvailabilityCheckerState): void {
  if (state.generation === availabilityGeneration.current()) return;
  resetCheckerState(state);
}

function checkerCache(state: AvailabilityCheckerState, cwd: string): AvailabilityCache {
  ensureCheckerGeneration(state);
  const key = path.resolve(cwd || process.cwd());
  const existing = state.cacheByCwd.get(key);
  if (existing) return existing;
  const created: AvailabilityCache = {
    available: null,
    command: null,
    outcome: null,
    cause: null,
    elapsedMs: 0,
    retryAtMs: 0,
    transientAttempts: 0,
  };
  state.cacheByCwd.set(key, created);
  return created;
}

function recordCacheVerdict(
  cache: AvailabilityCache,
  verdict: AvailabilityDecisionInput,
): number | undefined {
  cache.available = verdict.available;
  cache.outcome = verdict.outcome;
  cache.cause = verdict.cause;
  cache.elapsedMs = verdict.elapsedMs;
  if (verdict.available || isLatchingOutcome(verdict.outcome)) {
    cache.retryAtMs = 0;
    cache.transientAttempts = 0;
    return undefined;
  }
  cache.transientAttempts += 1;
  const retryAfterMs = transientRetryDelayMs(cache.transientAttempts, verdict.cause);
  cache.retryAtMs = Date.now() + retryAfterMs;
  return retryAfterMs;
}

function noteCheckerDecision(
  state: AvailabilityCheckerState,
  cache: AvailabilityCache,
  resolvedCwd: string,
  verdict: AvailabilityDecisionInput,
): void {
  const retryAfterMs = recordCacheVerdict(cache, verdict);
  const latched = trackLatchedUnavailable(
    resolvedCwd,
    state.command,
    verdict.available,
    verdict.outcome,
  );
  logAvailabilityDecision(
    {
      tool: state.command,
      verdict: verdict.available ? "available" : "unavailable",
      outcome: verdict.outcome,
      cause: verdict.cause,
      elapsedMs: verdict.elapsedMs,
      latched,
      ...(verdict.classifiedBy !== undefined && {
        classifiedBy: verdict.classifiedBy,
      }),
      ...(verdict.evidence !== undefined && { evidence: verdict.evidence }),
      ...(verdict.hostStallMs !== undefined && {
        hostStallMs: verdict.hostStallMs,
      }),
      ...(retryAfterMs !== undefined && { retryAfterMs }),
      budgetMs: state.options.probeTimeout ?? 5000,
    },
    resolvedCwd,
  );
}

function stillLatchedUnavailable(cache: AvailabilityCache): boolean {
  if (cache.available !== false) return false;
  if (cache.outcome !== "transient" || Date.now() < cache.retryAtMs) return true;
  cache.available = null;
  return false;
}

function forgetCachedCommand(cache: AvailabilityCache): void {
  cache.available = null;
  cache.command = null;
  cache.outcome = null;
  cache.cause = null;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

interface VersionProbe {
  cmd: string;
  result: Awaited<ReturnType<typeof safeSpawnAsync>>;
  hostStallMs: number;
  elapsedMs: number;
}

async function runVersionProbe(
  state: AvailabilityCheckerState,
  resolvedCwd: string,
): Promise<VersionProbe> {
  const cmd = await state.findCommand(resolvedCwd);
  const env = await state.options.environment?.(resolvedCwd);
  const stallSampler = startHostStallSampler();
  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof safeSpawnAsync>>;
  let hostStallMs: number;
  try {
    result = await safeSpawnAsync(cmd, state.versionArgs, {
      timeout: state.options.probeTimeout ?? 5000,
      cwd: resolvedCwd,
      env,
    });
  } finally {
    hostStallMs = stallSampler.stop();
  }
  return { cmd, result, hostStallMs, elapsedMs: Date.now() - startedAt };
}

function recordVersionProbe(
  state: AvailabilityCheckerState,
  cache: AvailabilityCache,
  resolvedCwd: string,
  probe: VersionProbe,
): boolean {
  const { cmd, result, hostStallMs, elapsedMs } = probe;
  if (!result.error && result.status === 0) {
    cache.command = cmd;
    noteCheckerDecision(state, cache, resolvedCwd, {
      available: true,
      outcome: "success",
      cause: "ok",
      elapsedMs,
      hostStallMs,
      classifiedBy: "probe",
      evidence: describeProbeEvidence(result),
    });
    return true;
  }

  const { outcome, cause, evidence } = classifyProbeFailure(result, {
    hostStallMs,
    unclassifiedFailureOutcome: state.options.unclassifiedFailureOutcome,
  });
  if (result.spawnFailure?.kind === "tool-not-found") resetPathWalkMemo();
  noteCheckerDecision(state, cache, resolvedCwd, {
    available: false,
    outcome,
    cause,
    elapsedMs,
    hostStallMs,
    classifiedBy: "probe",
    evidence,
  });
  return false;
}

async function probeAvailability(
  state: AvailabilityCheckerState,
  cache: AvailabilityCache,
  resolvedCwd: string,
): Promise<boolean> {
  const fastPath = await state.options.fastPath?.();
  if (fastPath) {
    cache.command = fastPath;
    noteCheckerDecision(state, cache, resolvedCwd, {
      available: true,
      outcome: "success",
      cause: "fast-path",
      elapsedMs: 0,
      classifiedBy: "caller",
    });
    return true;
  }

  if (!(await isDirectory(resolvedCwd))) {
    noteCheckerDecision(state, cache, resolvedCwd, {
      available: false,
      outcome: "non-installable",
      cause: "bad-cwd",
      elapsedMs: 0,
      classifiedBy: "caller",
    });
    return false;
  }

  const probe = await runVersionProbe(state, resolvedCwd);
  return recordVersionProbe(state, cache, resolvedCwd, probe);
}

function joinOrStartAvailabilityProbe(
  state: AvailabilityCheckerState,
  cache: AvailabilityCache,
  resolvedCwd: string,
): Promise<boolean> {
  const key = path.resolve(resolvedCwd);
  const existing = state.inFlightByCwd.get(key);
  if (existing) return existing;

  const promiseGeneration = state.generation;
  let promise: Promise<boolean>;
  promise = probeAvailability(state, cache, resolvedCwd).finally(() => {
    if (state.generation === promiseGeneration && state.inFlightByCwd.get(key) === promise) {
      state.inFlightByCwd.delete(key);
    }
  });
  state.inFlightByCwd.set(key, promise);
  return promise;
}

async function isCheckerAvailable(
  state: AvailabilityCheckerState,
  cwd: string | undefined,
): Promise<boolean> {
  ensureCheckerGeneration(state);
  const resolvedCwd = nonEmpty(cwd) ?? process.cwd();
  const cache = checkerCache(state, resolvedCwd);
  if (stillLatchedUnavailable(cache)) return false;
  if (cache.available === true && cache.command) {
    if (await isSpawnableCommand(cache.command)) return true;
    forgetCachedCommand(cache);
  }
  return joinOrStartAvailabilityProbe(state, cache, resolvedCwd);
}

function checkerVerdict(state: AvailabilityCheckerState, cwd?: string): AvailabilityVerdict {
  ensureCheckerGeneration(state);
  const cache = checkerCache(state, nonEmpty(cwd) ?? process.cwd());
  return {
    outcome: cache.outcome,
    cause: cache.cause,
    elapsedMs: cache.elapsedMs,
    latched: cache.available !== false || isLatchingOutcome(cache.outcome ?? "missing"),
    retryAtMs: cache.retryAtMs,
  };
}

export function createAvailabilityChecker(
  command: string,
  windowsExt = "",
  versionArgs: string[] = ["--version"],
  options: AvailabilityCheckerOptions = {},
): AvailabilityChecker {
  const state: AvailabilityCheckerState = {
    command,
    versionArgs,
    options,
    cacheByCwd: new PathKeyedMap<AvailabilityCache>(normalizeEphemeralMapKey),
    inFlightByCwd: new PathKeyedMap<Promise<boolean>>(normalizeEphemeralMapKey),
    generation: availabilityGeneration.current(),
    findCommand: createVenvFinder(command, windowsExt),
  };

  return {
    isAvailableAsync: (cwd?: string) => isCheckerAvailable(state, cwd),
    getCommand: (cwd?: string) => {
      ensureCheckerGeneration(state);
      return checkerCache(state, nonEmpty(cwd) ?? process.cwd()).command;
    },
    getOutcome: (cwd?: string) => {
      ensureCheckerGeneration(state);
      return checkerCache(state, nonEmpty(cwd) ?? process.cwd()).outcome;
    },
    getVerdict: (cwd?: string) => checkerVerdict(state, cwd),
    reset: () => {
      resetCheckerState(state);
    },
  };
}

export interface CwdProbeResult extends ProbeFailureResult {
  status?: number | null;
}

export interface CwdCachedProbeOptions {
  tool: string;
  budgetMs?: number;
  unclassifiedFailureOutcome?: AvailabilityOutcome;
}

export interface CwdCachedProbe {
  (cwd: string): Promise<boolean>;
  getVerdict(cwd: string): AvailabilityVerdict;
  reset(): void;
}

interface CwdProbeState {
  readonly probe: (cwd: string) => Promise<CwdProbeResult>;
  readonly options: CwdCachedProbeOptions;
  readonly latchByCwd: PathKeyedMap<AvailabilityLatch>;
  readonly inFlightByCwd: PathKeyedMap<Promise<boolean>>;
  generation: AvailabilityGeneration;
}

function clearCwdProbeState(state: CwdProbeState): void {
  state.latchByCwd.clear();
  state.inFlightByCwd.clear();
}

function ensureCwdProbeGeneration(state: CwdProbeState): void {
  if (state.generation === availabilityGeneration.current()) return;
  clearCwdProbeState(state);
  state.generation = availabilityGeneration.current();
}

function cwdProbeLatch(state: CwdProbeState, key: string): AvailabilityLatch {
  const existing = state.latchByCwd.get(key);
  if (existing) return existing;
  const created = createAvailabilityLatch();
  state.latchByCwd.set(key, created);
  return created;
}

function noteCwdProbeDecision(
  state: CwdProbeState,
  latch: AvailabilityLatch,
  key: string,
  verdict: AvailabilityDecisionInput & { hostStallMs: number },
): void {
  let retryAfterMs: number | undefined;
  if (verdict.available) {
    latch.noteAvailable(verdict.cause);
  } else {
    const delay = latch.noteUnavailable(verdict.outcome, verdict.cause);
    if (delay > 0) retryAfterMs = delay;
  }
  const { tool, budgetMs } = state.options;
  const latched = trackLatchedUnavailable(key, tool, verdict.available, verdict.outcome);
  logAvailabilityDecision(
    {
      tool,
      verdict: verdict.available ? "available" : "unavailable",
      outcome: verdict.outcome,
      cause: verdict.cause,
      elapsedMs: verdict.elapsedMs,
      latched,
      hostStallMs: verdict.hostStallMs,
      ...(retryAfterMs !== undefined && { retryAfterMs }),
      ...(budgetMs !== undefined && { budgetMs }),
      classifiedBy: "probe",
      ...(verdict.evidence !== undefined && { evidence: verdict.evidence }),
    },
    key,
  );
}

async function runTimedCwdProbe(
  state: CwdProbeState,
  latch: AvailabilityLatch,
  key: string,
): Promise<boolean> {
  const stallSampler = startHostStallSampler();
  const startedAt = Date.now();
  let result: CwdProbeResult | undefined;
  let thrown: unknown;
  try {
    result = await state.probe(key);
  } catch (error) {
    thrown = error;
  }
  const hostStallMs = stallSampler.stop();
  const elapsedMs = Date.now() - startedAt;
  const probeResult: CwdProbeResult = result ?? {
    error: thrown instanceof Error ? thrown : new Error(String(thrown)),
  };

  if (result && !result.error && result.status === 0) {
    noteCwdProbeDecision(state, latch, key, {
      available: true,
      outcome: "success",
      cause: "ok",
      elapsedMs,
      hostStallMs,
      evidence: describeProbeEvidence(result, state.options.tool),
    });
    return true;
  }

  const { outcome, cause, evidence } = classifyProbeFailure(probeResult, {
    hostStallMs,
    command: state.options.tool,
    unclassifiedFailureOutcome: state.options.unclassifiedFailureOutcome,
  });
  noteCwdProbeDecision(state, latch, key, {
    available: false,
    outcome,
    cause,
    elapsedMs,
    hostStallMs,
    evidence,
  });
  return false;
}

function runCwdCachedProbe(state: CwdProbeState, cwd: string): Promise<boolean> {
  ensureCwdProbeGeneration(state);
  const key = path.resolve(cwd || process.cwd());
  const latch = cwdProbeLatch(state, key);
  const memo = latch.read();
  if (memo !== null) return Promise.resolve(memo);

  const existing = state.inFlightByCwd.get(key);
  if (existing) return existing;

  const promiseGeneration = state.generation;
  let promise: Promise<boolean>;
  promise = runTimedCwdProbe(state, latch, key).finally(() => {
    if (state.generation === promiseGeneration && state.inFlightByCwd.get(key) === promise) {
      state.inFlightByCwd.delete(key);
    }
  });
  state.inFlightByCwd.set(key, promise);
  return promise;
}

function cwdProbeVerdict(state: CwdProbeState, cwd: string): AvailabilityVerdict {
  ensureCwdProbeGeneration(state);
  const latch = cwdProbeLatch(state, path.resolve(cwd || process.cwd()));
  const outcome = latch.getOutcome();
  return {
    outcome,
    cause: latch.getCause(),
    elapsedMs: 0,
    latched: outcome !== null && isLatchingOutcome(outcome),
    retryAtMs: latch.getRetryAtMs(),
  };
}

export function createCwdCachedProbe(
  probe: (cwd: string) => Promise<CwdProbeResult>,
  options: CwdCachedProbeOptions,
): CwdCachedProbe {
  const state: CwdProbeState = {
    probe,
    options,
    latchByCwd: new PathKeyedMap<AvailabilityLatch>(normalizeEphemeralMapKey),
    inFlightByCwd: new PathKeyedMap<Promise<boolean>>(normalizeEphemeralMapKey),
    generation: availabilityGeneration.current(),
  };
  const run = (cwd: string): Promise<boolean> => runCwdCachedProbe(state, cwd);
  const getVerdict = (cwd: string): AvailabilityVerdict => cwdProbeVerdict(state, cwd);
  const reset = (): void => {
    clearCwdProbeState(state);
    state.generation = availabilityGeneration.current();
  };
  return Object.assign(run, { getVerdict, reset });
}

export function resolveNodeToolCommand(cwd: string, toolName: string, windowsExt = ".cmd"): string {
  const local = localNodeToolPath(cwd, toolName, windowsExt);
  if (fs.existsSync(local)) return local;
  return toolName;
}

function localNodeToolPath(cwd: string, toolName: string, windowsExt: string): string {
  const binName = process.platform === "win32" ? `${toolName}${windowsExt}` : toolName;
  return path.join(cwd, "node_modules", ".bin", binName);
}

export async function resolveNodeToolCommandAsync(
  cwd: string,
  toolName: string,
  windowsExt = ".cmd",
): Promise<string> {
  const local = localNodeToolPath(cwd, toolName, windowsExt);
  return (await pathExists(local)) ? local : toolName;
}

export function resolveToolCommand(cwd: string, toolId: string): string | null {
  const spec = getToolCommandSpec(toolId);
  if (!spec) return null;
  return resolveNodeToolCommand(cwd, spec.command, spec.windowsExt ?? ".cmd");
}

export async function resolveToolCommandAsync(cwd: string, toolId: string): Promise<string | null> {
  const spec = getToolCommandSpec(toolId);
  if (!spec) return null;
  return resolveNodeToolCommandAsync(cwd, spec.command, spec.windowsExt ?? ".cmd");
}

export async function resolveVendorToolCommand(
  cwd: string,
  toolName: string,
  windowsExt = ".bat",
): Promise<string | null> {
  const isWin = process.platform === "win32";
  const candidates = isWin
    ? [path.join("vendor", "bin", `${toolName}${windowsExt}`), path.join("vendor", "bin", toolName)]
    : [path.join("vendor", "bin", toolName)];
  const probes: string[] = [];
  let dir = cwd;
  const root = path.parse(dir).root;
  while (true) {
    for (const candidate of candidates) probes.push(path.join(dir, candidate));
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return (await findFirstExistingPath(probes)) ?? null;
}

export async function resolveToolCommandWithInstallFallback(
  cwd: string,
  toolId: string,
  timeout = 5000,
): Promise<string | null> {
  const spec = getToolCommandSpec(toolId);
  if (!spec) return null;
  return resolveCommandWithInstallFallback(
    (await resolveToolCommandAsync(cwd, toolId)) ?? spec.command,
    spec.managedToolId ?? toolId,
    cwd,
    spec.versionArgs ?? ["--version"],
    timeout,
  );
}

async function verifyOrInstallCommand(
  command: string,
  toolId: string,
  cwd: string,
  versionArgs: string[] = ["--version"],
  timeout = 5000,
): Promise<string | null> {
  const spawnable = await isSpawnableCommand(command);
  if (spawnable) {
    const versionCheck = await safeSpawnAsync(command, versionArgs, {
      timeout,
      cwd,
    });
    if (!versionCheck.error && versionCheck.status === 0) {
      return command;
    }
    return null;
  }
  if (!shouldAutoInstallTool(toolId)) return null;

  const state = installStateFor(cwd, toolId);
  if (state.suppressed) return null;
  const installStartedAt = Date.now();
  const installed = await ensureTool(toolId);
  if (installed) {
    noteInstallSuccess(toolId, cwd);
    emitCompensatingAvailableRow(
      cwd,
      toolId,
      installStartedAt,
      installed,
      latchKeysFor(toolId, command),
    );
    return installed;
  }
  noteInstallFailure(toolId, cwd);
  return null;
}

export async function resolveCommandArgsWithInstallFallback(
  command: { cmd: string; args: string[] },
  toolId: string,
  cwd: string,
  versionArgs: string[] = ["--version"],
  timeout = 5000,
): Promise<{ cmd: string; args: string[] } | null> {
  const versionCheck = await safeSpawnAsync(command.cmd, [...command.args, ...versionArgs], {
    timeout,
    cwd,
  });
  if (!versionCheck.error && versionCheck.status === 0) {
    return command;
  }
  const installed = await verifyOrInstallCommand(command.cmd, toolId, cwd, versionArgs, timeout);
  if (!installed) {
    return null;
  }
  if (installed === command.cmd) {
    return command;
  }
  return { cmd: installed, args: [] };
}

export async function resolveCommandWithInstallFallback(
  command: string,
  toolId: string,
  cwd: string,
  versionArgs: string[] = ["--version"],
  timeout = 5000,
): Promise<string | null> {
  return verifyOrInstallCommand(command, toolId, cwd, versionArgs, timeout);
}

async function resolveAvailableOrInstallUnshared(
  checker: {
    isAvailableAsync: (cwd?: string) => Promise<boolean>;
    getCommand: (cwd?: string) => string | null;
    getOutcome?: (cwd?: string) => AvailabilityOutcome | null;
    reset?: () => void;
  },
  toolId: string,
  cwd: string,
): Promise<string | null> {
  const available = await checker.isAvailableAsync(cwd);
  if (available) {
    return checker.getCommand(cwd);
  }
  if (checker.getOutcome?.(cwd) !== "missing") return null;
  if (!shouldAutoInstallTool(toolId)) return null;

  const state = installStateFor(cwd, toolId);
  if (state.suppressed) {
    return null;
  }
  const installStartedAt = Date.now();
  const installed = await ensureTool(toolId);
  if (installed) {
    noteInstallSuccess(toolId, cwd);
    checker.reset?.();
    noteLatchedUnavailable(cwd, toolId);
    emitCompensatingAvailableRow(
      cwd,
      toolId,
      installStartedAt,
      installed,
      latchKeysFor(toolId, checker.getCommand(cwd) ?? undefined),
    );
    return installed;
  }
  noteInstallFailure(toolId, cwd);
  return null;
}

export function resolveAvailableOrInstall(
  checker: {
    isAvailableAsync: (cwd?: string) => Promise<boolean>;
    getCommand: (cwd?: string) => string | null;
    getOutcome?: (cwd?: string) => AvailabilityOutcome | null;
    reset?: () => void;
  },
  toolId: string,
  cwd: string,
): Promise<string | null> {
  const key = normalizeEphemeralMapKey(cwd);
  let byTool = resolveInstallInFlightByCwd.get(key);
  if (!byTool) {
    byTool = new Map();
    resolveInstallInFlightByCwd.set(key, byTool);
  }
  const existing = byTool.get(toolId);
  if (existing) return existing;

  const generation = availabilityGeneration.capture();
  const promise = resolveAvailableOrInstallUnshared(checker, toolId, cwd).finally(() => {
    generation.guardedWrite(`${toolId}@${key}`, () => {
      const current = resolveInstallInFlightByCwd.get(key);
      if (current?.get(toolId) === promise) {
        current.delete(toolId);
        if (current.size === 0) resolveInstallInFlightByCwd.delete(key);
      }
    });
  });
  byTool.set(toolId, promise);
  return promise;
}

const sgLatch = createAvailabilityLatch();
export type SgResolution = { kind: "binary"; command: string } | { kind: "npx" };

const SG_NPX_PREFIX = ["--no", "--", "ast-grep"] as const;
let sgResolution: SgResolution | undefined;
let sgSweepSawTransient = false;
let sgSweepTransientCause: AvailabilityCause = "probe-timeout";
let sgSweepHostStallMs = 0;
let sgSweepUnreachable: string[] = [];
let sgSweepDurablyMissing: string[] = [];

function isAstGrepVersionOutput(output: string): boolean {
  return /\bast[- ]grep\b/i.test(output);
}

async function probeAstGrepCommandAsync(cmd: string, argsPrefix: string[] = []): Promise<boolean> {
  const sampler = startHostStallSampler();
  let check: Awaited<ReturnType<typeof safeSpawnAsync>>;
  let hostStallMs: number;
  try {
    check = await safeSpawnAsync(cmd, [...argsPrefix, "--version"], {
      timeout: 5000,
    });
  } finally {
    hostStallMs = sampler.stop();
    sgSweepHostStallMs += hostStallMs;
  }
  if (
    !check.error &&
    check.status === 0 &&
    isAstGrepVersionOutput(`${check.stdout}\n${check.stderr}`)
  ) {
    return true;
  }
  const { outcome, cause } = classifyProbeFailure(check, { hostStallMs });
  if (outcome === "transient") {
    sgSweepSawTransient = true;
    sgSweepTransientCause = cause;
    const name = path.basename(cmd);
    if (!sgSweepUnreachable.includes(name)) sgSweepUnreachable.push(name);
  } else if (!sgSweepDurablyMissing.includes(cmd)) {
    sgSweepDurablyMissing.push(cmd);
  }
  return false;
}

function sgBinaryExtensions(isWin: boolean, hasBash: boolean): string[] {
  if (!isWin) return [""];
  return hasBash ? ["", ".exe", ".cmd"] : [".cmd", ".exe", ""];
}

async function buildSgLocalBins(): Promise<string[]> {
  const isWin = process.platform === "win32";
  const hasBash = [process.env.MSYSTEM, process.env.GIT_SHELL, process.env.BASH].some(Boolean);
  const extensions = sgBinaryExtensions(isWin, hasBash);
  const binaryCandidates = ["ast-grep", "sg"].flatMap((base) =>
    extensions.map((ext) => `${base}${ext}`),
  );
  const [moduleBinRoots, cwdBinRoots] = await Promise.all([
    findNodeBinRoots(_thisDir),
    findNodeBinRoots(process.cwd()),
  ]);
  const binRoots = [...moduleBinRoots, ...cwdBinRoots, _managedToolsDir];
  const localBins = binRoots.flatMap((root) =>
    binaryCandidates.map((candidate) => path.join(root, "node_modules", ".bin", candidate)),
  );
  return filterBounded(localBins, FS_FAN_OUT_LIMIT, pathExists);
}

let sgAvailableInFlight: Promise<boolean> | null = null;
let sgAvailabilityGeneration = availabilityGeneration.current();

function ensureCurrentSgGeneration(): void {
  if (sgAvailabilityGeneration === availabilityGeneration.current()) return;
  sgLatch.reset();
  sgResolution = undefined;
  sgAvailableInFlight = null;
  sgAvailabilityGeneration = availabilityGeneration.current();
}

export async function isSgAvailableAsync(): Promise<boolean> {
  ensureCurrentSgGeneration();
  const memo = sgLatch.read();
  if (memo !== null) return memo;
  if (sgAvailableInFlight) return sgAvailableInFlight;

  sgAvailableInFlight = (async () => {
    const startedAt = Date.now();
    sgSweepSawTransient = false;
    sgSweepTransientCause = "probe-timeout";
    sgSweepHostStallMs = 0;
    sgSweepUnreachable = [];
    sgSweepDurablyMissing = [];
    for (const localBin of await buildSgLocalBins()) {
      if (await probeAstGrepCommandAsync(localBin)) {
        sgResolution = { kind: "binary", command: localBin };
        noteSgAvailable(startedAt);
        return true;
      }
    }

    for (const cmd of ["ast-grep", "sg"]) {
      if (await probeAstGrepCommandAsync(cmd)) {
        sgResolution = { kind: "binary", command: cmd };
        noteSgAvailable(startedAt);
        return true;
      }
    }

    for (const name of ["ast-grep", "sg"]) {
      const globalBin = await findGlobalBinary(name);
      if (globalBin && (await probeAstGrepCommandAsync(globalBin))) {
        sgResolution = { kind: "binary", command: globalBin };
        noteSgAvailable(startedAt);
        return true;
      }
    }

    if (await probeAstGrepCommandAsync("npx", [...SG_NPX_PREFIX])) {
      sgResolution = { kind: "npx" };
      noteSgAvailable(startedAt);
      return true;
    }

    if (
      sgSweepSawTransient &&
      sgLatch.isProvisional() &&
      sgResolution !== undefined &&
      !sgSweepDurablyMissing.includes(sgCommandFor(sgResolution).cmd)
    ) {
      noteSgAvailable(startedAt, { retained: true });
      return true;
    }

    noteSgUnavailable(
      startedAt,
      sgSweepSawTransient ? "transient" : "missing",
      sgSweepSawTransient ? sgSweepTransientCause : "not-found",
    );
    return false;
  })().finally(() => {
    sgAvailableInFlight = null;
  });

  return sgAvailableInFlight;
}

function noteSgAvailable(startedAt: number, opts: { retained?: boolean } = {}): void {
  const provisional = sgSweepSawTransient;
  let retryAfterMs = 0;
  if (provisional) {
    retryAfterMs = sgLatch.noteProvisionallyAvailable(sgSweepTransientCause);
  } else {
    sgLatch.noteAvailable();
  }
  logAvailabilityDecision({
    tool: "ast-grep",
    verdict: "available",
    outcome: "success",
    cause: provisional ? sgSweepTransientCause : "ok",
    elapsedMs: Date.now() - startedAt,
    latched: !provisional,
    hostStallMs: sgSweepHostStallMs,
    budgetMs: 5000,
    ...(provisional && {
      provisional: true,
      unreachablePreferred: [...sgSweepUnreachable],
      ...(opts.retained === true && { retained: true }),
      ...(retryAfterMs > 0 && { retryAfterMs }),
    }),
  });
}

function noteSgUnavailable(
  startedAt: number,
  outcome: "missing" | "transient",
  cause: AvailabilityCause,
): void {
  const retryAfterMs = sgLatch.noteUnavailable(outcome, cause);
  logAvailabilityDecision({
    tool: "ast-grep",
    verdict: "unavailable",
    outcome,
    cause,
    elapsedMs: Date.now() - startedAt,
    latched: outcome !== "transient",
    hostStallMs: sgSweepHostStallMs,
    ...(retryAfterMs > 0 && { retryAfterMs }),
    budgetMs: 5000,
  });
}

export interface ResolvedCommand {
  cmd: string;
  args: string[];
}

export function sgCommandFor(resolution: SgResolution | undefined): ResolvedCommand {
  if (resolution?.kind === "binary") return { cmd: resolution.command, args: [] };
  return { cmd: "npx", args: [...SG_NPX_PREFIX] };
}

export function getSgCommand(): ResolvedCommand {
  ensureCurrentSgGeneration();
  return sgCommandFor(sgResolution);
}

export async function resolveLocalFirstAsync(
  toolName: string,
  cwd: string,
  windowsExt = ".cmd",
): Promise<{ cmd: string; args: string[] }> {
  const local = localNodeToolPath(cwd, toolName, windowsExt);
  if (await pathExists(local)) return { cmd: local, args: [] };

  const globalBin = await findGlobalBinary(toolName, windowsExt);
  if (globalBin) return { cmd: globalBin, args: [] };

  const globalCheck = await safeSpawnAsync(toolName, ["--version"], {
    timeout: 3000,
  });
  if (!globalCheck.error && globalCheck.status === 0) {
    return { cmd: toolName, args: [] };
  }

  return { cmd: "npx", args: ["--no", toolName] };
}

export const pyright = createAvailabilityChecker("pyright", ".exe");
export const ruff = createAvailabilityChecker("ruff", ".exe");
export const biome = createAvailabilityChecker("biome");
export const sg = {
  isAvailableAsync: isSgAvailableAsync,
  getCommand: getSgCommand,
};
