import { errorCode } from "@choco-pi/shared/value-guards";
import { assignOptionalProperties } from "./optional-properties.ts";
import { isBoolean, isObjectRecord, isString, type LspBoundaryValue } from "./runtime-guards.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logLatency } from "./latency-logger.ts";
import { recordDegradation } from "./degradation-ledger.ts";
import { logExtension } from "./extension-log.ts";
import { isFullyQualifiedWin32 } from "./path-utils.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { pathExists } from "./path-exists.ts";
import { resolveCommandOutsideProject } from "./project-boundary.ts";
import {
  currentProjectDir,
  isProjectExecutionAllowed,
  noteTrustRefusal,
  projectTrustDenialReason,
} from "./project-trust.ts";
import { startSpawnUsageSampler } from "./resource-sampler.ts";

export interface SpawnResourceUsage {
  sampleCount: number;
  avgCpuPercent: number;
  peakCpuPercent: number;
  avgRssBytes: number;
  peakRssBytes: number;
}

interface SpawnUsageSampler {
  stop: () => SpawnResourceUsage | null;
}

export type SpawnFailureKind = "aborted" | "timeout" | "spawn" | "signal";

export type SpawnFailureType =
  | "tool-not-found"
  | "cwd-unresolvable"
  | "permission-denied"
  | "untrusted-project"
  | "spawn-failed"
  | "timeout"
  | "killed";

export class SpawnFailureError extends Error {
  readonly name = "SpawnFailureError";
  readonly kind: SpawnFailureType;
  readonly cause: Error;

  constructor(kind: SpawnFailureType, message: string, cause: Error) {
    super(message, { cause });
    this.kind = kind;
    this.cause = cause;
  }
}

export function hasSpawnFailureKind(error: LspBoundaryValue, kind: SpawnFailureType): boolean {
  return error instanceof Error && "kind" in error && error.kind === kind;
}

export interface SpawnResult {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: Error;
  spawnFailure?: SpawnFailureError;
  failure?: SpawnFailureKind;
  outputTruncated?: boolean;
  resourceUsage?: SpawnResourceUsage;
}

function toError(error: LspBoundaryValue): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function cwdIsUnresolvable(cwd: string | undefined): Promise<boolean> {
  if (cwd === undefined) return false;
  try {
    return !(await fs.promises.stat(cwd)).isDirectory();
  } catch {
    return true;
  }
}

function commandProbeExtensions(): string[] {
  return process.platform === "win32"
    ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
}

async function commandProbablyPresent(command: string): Promise<boolean | "ambiguous"> {
  const exts = commandProbeExtensions();
  const existsWithExt = async (base: string): Promise<boolean> => {
    const present = await mapBounded(exts, FS_FAN_OUT_LIMIT, (ext) => pathExists(base + ext));
    return present.includes(true);
  };
  if (path.isAbsolute(command)) return existsWithExt(command);
  if (command.includes("/") || command.includes("\\")) return "ambiguous";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && (await existsWithExt(path.join(dir, command)))) return true;
  }
  return false;
}

function classifyWithCwdFlag(
  cause: Error,
  options: { command: string; cwd?: string },
  cwdBlamed: boolean,
): SpawnFailureError {
  const code = errorCode(cause);
  let failure: SpawnFailureError;
  if (code === "ENOENT" && cwdBlamed) {
    failure = new SpawnFailureError(
      "cwd-unresolvable",
      `Cannot spawn ${options.command}: working directory is unresolvable (${options.cwd})`,
      cause,
    );
  } else if (code === "ENOENT") {
    failure = new SpawnFailureError(
      "tool-not-found",
      `Cannot spawn ${options.command}: tool not found (${cause.message})`,
      cause,
    );
  } else if (code === "EACCES" || code === "EPERM") {
    failure = new SpawnFailureError(
      "permission-denied",
      `Cannot spawn ${options.command}: permission denied`,
      cause,
    );
  } else {
    failure = new SpawnFailureError(
      "spawn-failed",
      `Cannot spawn ${options.command}: ${cause.message}`,
      cause,
    );
  }
  recordSpawnClassification(failure, options);
  return failure;
}

const loggedSpawnClassifications = new Set<string>();
const SPAWN_CLASSIFICATION_LOG_CAP = 200;

function recordSpawnClassification(
  failure: SpawnFailureError,
  options: { command: string; cwd?: string },
): void {
  const pair = `${failure.kind}\0${options.command}`;
  if (!loggedSpawnClassifications.has(pair)) {
    if (loggedSpawnClassifications.size >= SPAWN_CLASSIFICATION_LOG_CAP) {
      loggedSpawnClassifications.clear();
    }
    loggedSpawnClassifications.add(pair);
    logExtension({
      subsystem: "safe-spawn",
      level: "debug",
      message: "spawn failure classified",
      metadata: {
        kind: failure.kind,
        command: options.command,
        cwd: options.cwd,
      },
    });
  }
  if (failure.kind !== "tool-not-found") {
    recordDegradation({
      kind: "spawn-failure",
      subject: options.command,
      reason: `${failure.kind}${options.cwd ? ` in ${options.cwd}` : ""}`,
    });
  }
}

export async function classifySpawnFailure(
  error: LspBoundaryValue,
  options: { command: string; cwd?: string },
): Promise<SpawnFailureError> {
  const cause = toError(error);
  const needsCwdProbe = errorCode(cause) === "ENOENT";
  const cwdUnresolvable = needsCwdProbe && (await cwdIsUnresolvable(options.cwd));
  const cwdBlamed = cwdUnresolvable && (await commandProbablyPresent(options.command)) !== false;
  return classifyWithCwdFlag(cause, options, cwdBlamed);
}

export interface SafeSpawnOptions {
  timeout?: number;
  deadlineAt?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  ignoreAmbientSignal?: boolean;
  resourceLabel?: string;
  maxOutputBytes?: number;
  lifetimeCoupled?: boolean;
  withoutProjectTrust?: boolean;
  stdin?: "ignore";
}

interface TrackedSpawn {
  readonly owner: symbol | undefined;
  readonly terminate: () => Promise<void>;
}

interface LifetimeCleanupState {
  spawns: Map<number, TrackedSpawn>;
  installed: boolean;
}

const lifetimeStateKey = Symbol.for("choco-pi-lsp.safe-spawn.lifetime-state");

function isLifetimeCleanupState(value: LspBoundaryValue): value is LifetimeCleanupState {
  return isObjectRecord(value) && value.spawns instanceof Map && isBoolean(value.installed);
}

function adoptLifetimeState(): LifetimeCleanupState {
  const existing: LspBoundaryValue = Object.getOwnPropertyDescriptor(
    process,
    lifetimeStateKey,
  )?.value;
  if (isLifetimeCleanupState(existing)) return existing;
  const created: LifetimeCleanupState = { spawns: new Map(), installed: false };
  Object.defineProperty(process, lifetimeStateKey, {
    value: created,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  return created;
}

const lifetimeState = adoptLifetimeState();

function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

function killPidTreeSync(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync(windowsTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {}
    return;
  }
  signalProcessGroup(pid, "SIGKILL");
}

function windowsTaskkillPath(): string {
  return `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
}

function runToCompletion(command: string, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { shell: false, windowsHide: true, stdio: "ignore" });
      child.once("error", () => {
        resolve();
      });
      child.once("exit", () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

async function killPidTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await runToCompletion(windowsTaskkillPath(), ["/F", "/T", "/PID", String(pid)]);
    return;
  }
  signalProcessGroup(pid, "SIGKILL");
}

function armTerminationSignal(signal: NodeJS.Signals): void {
  const onSignal = (): void => {
    process.off(signal, onSignal);
    const killed = Promise.all([...lifetimeState.spawns.keys()].map(killPidTree));
    if (process.listenerCount(signal) > 0) {
      setImmediate(armTerminationSignal, signal);
      return;
    }
    void killed.then(() => process.kill(process.pid, signal));
  };
  process.prependListener(signal, onSignal);
}

function installLifetimeCleanup(): void {
  if (lifetimeState.installed) return;
  lifetimeState.installed = true;
  process.once("exit", () => {
    for (const pid of lifetimeState.spawns.keys()) killPidTreeSync(pid);
  });

  const terminationSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of terminationSignals) armTerminationSignal(signal);
}

const spawnOwnerScope = new AsyncLocalStorage<symbol>();

export function runWithSpawnOwner<T>(owner: symbol, fn: () => T): T {
  return spawnOwnerScope.run(owner, fn);
}

export async function terminateSpawnsOwnedBy(owner: symbol): Promise<void> {
  const owned = [...lifetimeState.spawns.values()].filter((entry) => entry.owner === owner);
  await Promise.all(owned.map((entry) => entry.terminate()));
}

interface AmbientAbortScope {
  signal: AbortSignal | undefined;
}

const ambientAbortScope = new AsyncLocalStorage<AmbientAbortScope>();

export async function runWithAmbientAbortSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const scope: AmbientAbortScope = { signal };
  try {
    return await ambientAbortScope.run(scope, fn);
  } finally {
    scope.signal = undefined;
  }
}

export function getAmbientAbortSignal(): AbortSignal | undefined {
  return ambientAbortScope.getStore()?.signal;
}

function cmdEscapeArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export function buildWindowsShellCommand(command: string, args: string[]): string {
  return `chcp 65001 >nul 2>&1 && ${[command, ...args].map(cmdEscapeArg).join(" ")}`;
}

export interface ResolvedWindowsCommand {
  resolvedPath: string;
  ext: string;
}

const WINDOWS_DIRECT_RESOLVABLE_EXTS = new Set([".exe", ".com", ".cmd", ".bat"]);

export function mergeWindowsEnvironment(
  base: NodeJS.ProcessEnv,
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const entries = new Map<string, { key: string; value: string }>();
  const assign = (source: NodeJS.ProcessEnv | undefined): void => {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
      const folded = key.toLowerCase();
      entries.delete(folded);
      if (value !== undefined) entries.set(folded, { key, value });
    }
  };
  assign(base);
  assign(overrides);

  const merged: NodeJS.ProcessEnv = {};
  for (const { key, value } of entries.values()) merged[key] = value;
  return merged;
}

function getWindowsEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  let value: string | undefined;
  for (const [key, entry] of Object.entries(env)) {
    if (key.toLowerCase() === name.toLowerCase()) value = entry;
  }
  return value;
}

function driveLetter(value: string): string | undefined {
  const match = /^([A-Za-z]):/.exec(value);
  return match?.[1]?.toUpperCase();
}

function isDriveAbsolute(value: string, drive: string): boolean {
  return (
    value.length >= 3 &&
    value[0]?.toUpperCase() === drive.toUpperCase() &&
    value[1] === ":" &&
    (value[2] === "\\" || value[2] === "/")
  );
}

function isDriveAbsoluteAnyDrive(value: string): boolean {
  const drive = driveLetter(value);
  return drive !== undefined && isDriveAbsolute(value, drive);
}

function isUncWindowsPath(value: string): boolean {
  return (
    (value.startsWith("\\") || value.startsWith("/")) &&
    (value[1] === "\\" || value[1] === "/") &&
    value[2] !== "\\" &&
    value[2] !== "/"
  );
}

function isFullyQualifiedWindowsPath(value: string): boolean {
  return isFullyQualifiedWin32(value) && !isRootedWindowsPath(value);
}

function isRootedWindowsPath(value: string): boolean {
  return (
    (value.startsWith("\\") || value.startsWith("/")) &&
    driveLetter(value) === undefined &&
    !isUncWindowsPath(value)
  );
}

function resolveRootedWindowsPath(value: string, driveSource: string): string {
  const drive = driveLetter(driveSource);
  if (drive === undefined) return path.win32.normalize(value);
  return path.win32.normalize(path.win32.resolve(`${drive}:\\`, value));
}

function getValidatedPerDriveCwd(env: NodeJS.ProcessEnv, drive: string): string | undefined {
  const value = getWindowsEnvironmentValue(env, `=${drive}:`);
  if (value === undefined || !isDriveAbsolute(value, drive)) return undefined;
  return path.win32.normalize(value);
}

function resolveEffectiveWindowsCwd(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (cwd === undefined) {
    return path.win32.normalize(process.cwd());
  }
  const requestedDrive = driveLetter(cwd);
  if (requestedDrive !== undefined && !isDriveAbsoluteAnyDrive(cwd)) {
    const base = getValidatedPerDriveCwd(env, requestedDrive);
    return base === undefined ? undefined : path.win32.normalize(path.win32.resolve(base, cwd));
  }
  if (isFullyQualifiedWindowsPath(cwd)) return path.win32.normalize(cwd);
  if (isRootedWindowsPath(cwd)) {
    return resolveRootedWindowsPath(cwd, process.cwd());
  }
  return path.win32.normalize(path.win32.resolve(process.cwd(), cwd));
}

function resolveDriveRelativeWindowsPath(
  value: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const drive = driveLetter(value);
  if (drive === undefined) return undefined;
  const cwdDrive = effectiveCwd === undefined ? undefined : driveLetter(effectiveCwd);
  const base =
    cwdDrive?.toUpperCase() === drive ? effectiveCwd : getValidatedPerDriveCwd(env, drive);
  if (base === undefined) return undefined;
  return path.win32.normalize(path.win32.resolve(base, value));
}

function resolveWindowsPathEntry(
  entry: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (driveLetter(entry) !== undefined && !isDriveAbsoluteAnyDrive(entry)) {
    return resolveDriveRelativeWindowsPath(entry, effectiveCwd, env);
  }
  if (isFullyQualifiedWindowsPath(entry)) return path.win32.normalize(entry);
  if (isRootedWindowsPath(entry)) {
    return effectiveCwd === undefined ? undefined : resolveRootedWindowsPath(entry, effectiveCwd);
  }
  if (effectiveCwd === undefined) return undefined;
  return path.win32.normalize(path.win32.resolve(effectiveCwd, entry));
}

const WINDOWS_COMMAND_CACHE_MAX_ENTRIES = 256;
const WINDOWS_COMMAND_NEGATIVE_CACHE_TTL_MS = 1000;
interface WindowsCommandCacheEntry {
  resolved: ResolvedWindowsCommand | null;
  checkedAt: number;
}
const windowsCommandCache = new Map<string, WindowsCommandCacheEntry>();

export function resetSafeSpawnWindowsCommandCache(): void {
  windowsCommandCache.clear();
  loggedSpawnClassifications.clear();
}

function cacheWindowsCommandResult(key: string, resolved: ResolvedWindowsCommand | null): void {
  if (windowsCommandCache.size >= WINDOWS_COMMAND_CACHE_MAX_ENTRIES) {
    const oldest = windowsCommandCache.keys().next().value;
    if (oldest !== undefined) windowsCommandCache.delete(oldest);
  }
  windowsCommandCache.set(key, { resolved, checkedAt: Date.now() });
}

function getPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = getWindowsEnvironmentValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
  return raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
}

async function statIsFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function windowsCandidatesForBase(
  base: string,
  existingExt: string,
  pathExts: readonly string[],
): ResolvedWindowsCommand[] {
  const candidates: ResolvedWindowsCommand[] = [];
  const hasExplicitExt = existingExt.length > 0;
  const isKnownExecutableExt =
    WINDOWS_DIRECT_RESOLVABLE_EXTS.has(existingExt) || pathExts.includes(existingExt);
  if (hasExplicitExt && isKnownExecutableExt) {
    candidates.push({ resolvedPath: base, ext: existingExt });
  }
  if (!hasExplicitExt || !pathExts.includes(existingExt)) {
    for (const ext of pathExts) candidates.push({ resolvedPath: base + ext, ext });
  }
  return candidates;
}

function explicitWindowsCommandBase(
  command: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (isFullyQualifiedWindowsPath(command)) return path.win32.normalize(command);
  if (driveLetter(command) !== undefined) {
    return resolveDriveRelativeWindowsPath(command, effectiveCwd, env);
  }
  if (isRootedWindowsPath(command)) {
    return effectiveCwd === undefined ? undefined : resolveRootedWindowsPath(command, effectiveCwd);
  }
  if (effectiveCwd === undefined) return undefined;
  return path.win32.normalize(path.win32.resolve(effectiveCwd, command));
}

function windowsCommandBases(
  command: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  const hasPathSep = /[\\/]/.test(command);
  const hasDrivePrefix = driveLetter(command) !== undefined;
  if (hasPathSep || hasDrivePrefix || isFullyQualifiedWindowsPath(command)) {
    const base = explicitWindowsCommandBase(command, effectiveCwd, env);
    return base === undefined ? [] : [base];
  }
  const bases: string[] = [];
  const pathValue = getWindowsEnvironmentValue(env, "PATH") ?? "";
  for (const dir of pathValue.split(path.win32.delimiter)) {
    if (!dir) continue;
    const resolvedDir = resolveWindowsPathEntry(dir, effectiveCwd, env);
    if (resolvedDir !== undefined) bases.push(path.win32.join(resolvedDir, command));
  }
  return bases;
}

function windowsCommandCandidateGroups(
  command: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedWindowsCommand[][] {
  const pathExts = getPathExts(env);
  const existingExt = path.win32.extname(command).toLowerCase();
  return windowsCommandBases(command, effectiveCwd, env).map((base) =>
    windowsCandidatesForBase(base, existingExt, pathExts),
  );
}

async function resolveWindowsCommandUncached(
  command: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedWindowsCommand | null> {
  for (const group of windowsCommandCandidateGroups(command, effectiveCwd, env)) {
    const present = await mapBounded(group, FS_FAN_OUT_LIMIT, (candidate) =>
      statIsFile(candidate.resolvedPath),
    );
    const index = present.indexOf(true);
    if (index >= 0) return group[index] ?? null;
  }
  return null;
}

type WindowsCommandCacheVerdict =
  | { kind: "hit"; resolved: ResolvedWindowsCommand | null }
  | { kind: "revalidate"; entry: WindowsCommandCacheEntry; resolved: ResolvedWindowsCommand }
  | { kind: "miss" };

function windowsCommandLookupKey(
  command: string,
  effectiveCwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const pathValue = getWindowsEnvironmentValue(env, "PATH");
  const pathExtValue = getWindowsEnvironmentValue(env, "PATHEXT");
  const perDriveCwds = Object.entries(env)
    .flatMap(([key, value]) =>
      /^=[A-Za-z]:$/.test(key) ? ([[key.toLowerCase(), value] as const] as const) : [],
    )
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([
    "win32",
    command,
    pathValue === undefined ? ["absent"] : ["present", pathValue],
    pathExtValue === undefined ? ["absent"] : ["present", pathExtValue],
    effectiveCwd === undefined ? ["unresolved"] : ["resolved", effectiveCwd],
    perDriveCwds,
  ]);
}

function cachedWindowsCommand(cacheKey: string): WindowsCommandCacheVerdict {
  const cached = windowsCommandCache.get(cacheKey);
  if (!cached) return { kind: "miss" };
  if (cached.resolved) return { kind: "revalidate", entry: cached, resolved: cached.resolved };
  if (Date.now() - cached.checkedAt <= WINDOWS_COMMAND_NEGATIVE_CACHE_TTL_MS) {
    return { kind: "hit", resolved: null };
  }
  windowsCommandCache.delete(cacheKey);
  return { kind: "miss" };
}

function dropStaleWindowsCommand(cacheKey: string, entry: WindowsCommandCacheEntry): void {
  if (windowsCommandCache.get(cacheKey) === entry) windowsCommandCache.delete(cacheKey);
}

export async function resolveWindowsCommandForEnvironment(
  command: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedWindowsCommand | null> {
  const effectiveCwd = resolveEffectiveWindowsCwd(cwd, env);
  const cacheKey = windowsCommandLookupKey(command, effectiveCwd, env);
  const verdict = cachedWindowsCommand(cacheKey);
  if (verdict.kind === "hit") return verdict.resolved;
  if (verdict.kind === "revalidate") {
    if (await statIsFile(verdict.resolved.resolvedPath)) return verdict.resolved;
    dropStaleWindowsCommand(cacheKey, verdict.entry);
  }
  const resolved = await resolveWindowsCommandUncached(command, effectiveCwd, env);
  cacheWindowsCommandResult(cacheKey, resolved);
  return resolved;
}

function getSpawnEnvironment(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return process.platform === "win32"
    ? mergeWindowsEnvironment(process.env, overrides)
    : { ...process.env, ...overrides };
}

const CMD_UNSAFE_CHARS = /["%!\r\n]/;

function findCmdUnsafeValue(command: string, args: string[]): string | undefined {
  if (CMD_UNSAFE_CHARS.test(command)) return command;
  return args.find((arg) => CMD_UNSAFE_CHARS.test(arg));
}

function synthesizeEnoentError(command: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`spawn ${command} ENOENT`);
  err.code = "ENOENT";
  err.syscall = "spawn";
  err.path = command;
  return err;
}

let utf8ConsoleCodePageApplied = false;
let utf8ConsoleCodePageApplication: Promise<void> | undefined;
const UTF8_CODE_PAGE_ARGS = ["/d", "/s", "/c", "chcp 65001 >nul 2>&1"];

function windowsCmdExePath(): string {
  return `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe`;
}

function ensureUtf8ConsoleCodePageOnce(): Promise<void> {
  if (utf8ConsoleCodePageApplication) return utf8ConsoleCodePageApplication;
  if (utf8ConsoleCodePageApplied) return Promise.resolve();
  utf8ConsoleCodePageApplied = true;
  utf8ConsoleCodePageApplication = runToCompletion(windowsCmdExePath(), UTF8_CODE_PAGE_ARGS);
  return utf8ConsoleCodePageApplication;
}

export function resetUtf8ConsoleCodePageStateForTests(): void {
  utf8ConsoleCodePageApplied = false;
  utf8ConsoleCodePageApplication = undefined;
}

const EXIT_PIPE_IDLE_GRACE_MS = 100;
const EXIT_PIPE_IDLE_MAX_WAIT_MS = 2000;
const TERMINATION_GRACE_MS = 1000;
const GROUP_POLL_MS = 25;

function effectiveSpawnTimeout(options: SafeSpawnOptions | undefined): number {
  const configuredTimeout =
    options?.timeout !== undefined && Number.isFinite(options.timeout) && options.timeout >= 0
      ? options.timeout
      : 30000;
  const deadlineRemaining =
    options?.deadlineAt !== undefined && Number.isFinite(options.deadlineAt)
      ? options.deadlineAt - Date.now()
      : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(configuredTimeout, deadlineRemaining));
}

function preStartFailure(
  abortSignal: AbortSignal | undefined,
  timeout: number,
): SpawnResult | undefined {
  if (abortSignal?.aborted) {
    const cause = new Error("Spawn aborted before start");
    return {
      stdout: "",
      stderr: "",
      status: null,
      error: cause,
      failure: "aborted",
      spawnFailure: new SpawnFailureError("killed", cause.message, cause),
    };
  }
  if (timeout > 0) return undefined;
  const cause = new Error(`Process timed out after ${timeout}ms`);
  return {
    stdout: "",
    stderr: "",
    status: null,
    error: cause,
    failure: "timeout",
    spawnFailure: new SpawnFailureError("timeout", cause.message, cause),
  };
}

function boundedOutputBytes(options: SafeSpawnOptions | undefined): number | undefined {
  return options?.maxOutputBytes !== undefined &&
    Number.isFinite(options.maxOutputBytes) &&
    options.maxOutputBytes > 0
    ? Math.floor(options.maxOutputBytes)
    : undefined;
}

async function resolvedWindowsSpawnPlan(
  command: string,
  args: string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<WindowsSpawnPlan | Error> {
  const resolved = await resolveWindowsCommandForEnvironment(command, cwd, env);
  if (!resolved) return synthesizeEnoentError(command);
  if (launchesDirectly(resolved)) await ensureUtf8ConsoleCodePageOnce();
  return windowsSpawnPlan(resolved, args);
}

interface SpawnLaunch {
  plan: WindowsSpawnPlan | Error;
  spawnCwd: string | undefined;
  spawnEnv: NodeJS.ProcessEnv;
}

function posixSpawnLaunch(
  command: string,
  args: string[],
  options: SafeSpawnOptions | undefined,
): SpawnLaunch {
  return {
    plan: { command, args, verbatimArguments: false },
    spawnCwd: options?.cwd,
    spawnEnv: getSpawnEnvironment(options?.env),
  };
}

async function windowsSpawnLaunch(
  command: string,
  args: string[],
  options: SafeSpawnOptions | undefined,
): Promise<SpawnLaunch> {
  const spawnEnv = getSpawnEnvironment(options?.env);
  return {
    plan: await resolvedWindowsSpawnPlan(command, args, options?.cwd, spawnEnv),
    spawnCwd: resolveEffectiveWindowsCwd(options?.cwd, spawnEnv) ?? options?.cwd,
    spawnEnv,
  };
}

async function classifiedSpawnFailureResult(
  cause: Error,
  command: string,
  cwd: string | undefined,
): Promise<SpawnResult> {
  return {
    stdout: "",
    stderr: "",
    status: null,
    error: cause,
    failure: "spawn",
    spawnFailure: await classifySpawnFailure(cause, { command, cwd }),
  };
}

function untrustedSpawnResult(command: string): SpawnResult {
  noteTrustRefusal(`run ${path.basename(command)}`);
  const cause = new Error(
    `Refusing to run ${command}: ${projectTrustDenialReason() ?? "project trust denied"}`,
  );
  return {
    stdout: "",
    stderr: "",
    status: null,
    error: cause,
    failure: "spawn",
    spawnFailure: new SpawnFailureError("untrusted-project", cause.message, cause),
  };
}

interface OutsideSpawn {
  command: string;
  options: SafeSpawnOptions;
}

async function resolveOutsideSpawn(
  command: string,
  options: SafeSpawnOptions,
): Promise<OutsideSpawn | undefined> {
  const env = getSpawnEnvironment(options.env);
  const searchPath = env.PATH ?? env.Path ?? "";
  const outside = await resolveCommandOutsideProject(command, searchPath, currentProjectDir());
  if (!outside) return undefined;
  const outsideEnv = { ...options.env, PATH: outside.searchPath };
  return { command: outside.command, options: { ...options, env: outsideEnv } };
}

interface SpawnRunContext {
  readonly command: string;
  readonly options: SafeSpawnOptions | undefined;
  readonly timeout: number;
  readonly abortSignal: AbortSignal | undefined;
  readonly isWindows: boolean;
  readonly resolve: (result: SpawnResult) => void;
}

class SpawnRun {
  private readonly child: ChildProcess;
  private readonly context: SpawnRunContext;
  private readonly maxOutputBytes: number | undefined;
  private readonly usageSampler: SpawnUsageSampler;
  private readonly resourceLabel: string;
  private stdout = "";
  private stderr = "";
  private timedOut = false;
  private aborted = false;
  private outputTruncated = false;
  private resolved = false;
  private closed = false;
  private closeSeen = false;
  private settled = false;
  private pendingSpawnError: Error | undefined;
  private timeoutId: ReturnType<typeof setTimeout> | undefined;
  private rearmIdleGrace: (() => void) | undefined;
  private killPromise: Promise<void> | undefined;

  constructor(child: ChildProcess, context: SpawnRunContext) {
    this.child = child;
    this.context = context;
    this.maxOutputBytes = boundedOutputBytes(context.options);
    this.trackLifetime();
    let usageSampler: SpawnUsageSampler;
    try {
      usageSampler = startSpawnUsageSampler(child.pid);
    } catch {
      usageSampler = { stop: () => null };
    }
    this.usageSampler = usageSampler;
    this.resourceLabel = context.options?.resourceLabel ?? context.command;
  }

  private trackLifetime(): void {
    const { options, isWindows } = this.context;
    if (!this.child.pid || (isWindows && !options?.lifetimeCoupled)) return;
    installLifetimeCleanup();
    const outlivesSession =
      options?.lifetimeCoupled === true || options?.ignoreAmbientSignal === true;
    lifetimeState.spawns.set(this.child.pid, {
      owner: outlivesSession ? undefined : spawnOwnerScope.getStore(),
      terminate: () => {
        this.aborted = true;
        return this.stop();
      },
    });
  }

  private untrackLifetime(): void {
    if (this.child.pid) lifetimeState.spawns.delete(this.child.pid);
  }

  attach(): void {
    const { child } = this;
    this.context.abortSignal?.addEventListener("abort", this.onAbort, { once: true });
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (data: string | Buffer) => {
      this.stdout = this.appendOutput(this.stdout, data);
      this.stopForOutputLimit();
      this.rearmIdleGrace?.();
    });
    child.stderr?.on("data", (data: string | Buffer) => {
      this.stderr = this.appendOutput(this.stderr, data);
      this.stopForOutputLimit();
      this.rearmIdleGrace?.();
    });
    child.on("close", () => {
      this.closeSeen = true;
    });
    this.timeoutId = setTimeout(this.onTimeout, this.context.timeout);
    child.on("exit", this.onChildSettle);
    child.on("close", this.onChildSettle);
    child.on("error", this.onError);
  }

  private appendOutput(current: string, chunk: string | Buffer): string {
    const text = isString(chunk) ? chunk : chunk.toString();
    if (this.maxOutputBytes === undefined) return current + text;
    const used = Buffer.byteLength(this.stdout) + Buffer.byteLength(this.stderr);
    const remaining = this.maxOutputBytes - used;
    if (remaining <= 0) {
      this.outputTruncated = true;
      return current;
    }
    const bytes = Buffer.byteLength(text);
    if (bytes <= remaining) return current + text;
    this.outputTruncated = true;
    return current + Buffer.from(text).subarray(0, remaining).toString();
  }

  private stop(): Promise<void> {
    if (!this.closed) this.killPromise ??= this.killTree();
    return this.killPromise ?? Promise.resolve();
  }

  private async killTree(): Promise<void> {
    const { pid } = this.child;
    if (!pid) return;
    await (this.context.isWindows ? this.killWindowsTree() : this.killGroup(pid));
    this.untrackLifetime();
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    if (!signalProcessGroup(pid, signal) && !this.closed) this.child.kill(signal);
  }

  private async killGroup(pid: number): Promise<void> {
    this.signalGroup(pid, "SIGTERM");
    const escalateAt = performance.now() + TERMINATION_GRACE_MS;
    while (signalProcessGroup(pid, 0) || !this.closed) {
      if (performance.now() >= escalateAt) {
        this.signalGroup(pid, "SIGKILL");
        return;
      }
      await delay(GROUP_POLL_MS);
    }
  }

  private async killWindowsTree(): Promise<void> {
    const { child } = this;
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    try {
      await new Promise<void>((done) => {
        const killer = spawn(taskkill, ["/F", "/T", "/PID", String(child.pid)], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("close", () => {
          done();
        });
        killer.once("error", () => {
          child.kill("SIGKILL");
          done();
        });
      });
    } catch {
      child.kill("SIGKILL");
    }
  }

  private readonly onAbort = (): void => {
    this.aborted = true;
    void this.stop();
  };

  private stopForOutputLimit(): void {
    if (this.outputTruncated) void this.stop();
  }

  private readonly onTimeout = (): void => {
    this.timedOut = true;
    void this.stop();
  };

  private finishResourceUsage(): SpawnResourceUsage | undefined {
    const summary = this.usageSampler.stop();
    if (!summary) return undefined;
    try {
      logLatency({
        type: "phase",
        phase: "spawn_resource_usage",
        filePath: "",
        durationMs: 0,
        metadata: {
          command: this.resourceLabel,
          ...summary,
        },
      });
    } catch {}
    return summary;
  }

  private waitForPipeIdle(): Promise<void> {
    const { child } = this;
    if (!child.stdout && !child.stderr) return Promise.resolve();
    if (this.closeSeen) return Promise.resolve();
    return new Promise((finishIdleWait) => {
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const capTimer: ReturnType<typeof setTimeout> = setTimeout(() => {
        finish();
      }, EXIT_PIPE_IDLE_MAX_WAIT_MS);
      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.rearmIdleGrace = undefined;
        if (graceTimer) clearTimeout(graceTimer);
        clearTimeout(capTimer);
        child.removeListener?.("close", finish);
        finishIdleWait();
      };
      child.on("close", finish);
      this.rearmIdleGrace = (): void => {
        if (graceTimer) clearTimeout(graceTimer);
        graceTimer = setTimeout(finish, EXIT_PIPE_IDLE_GRACE_MS);
      };
      this.rearmIdleGrace();
    });
  }

  private readonly onChildSettle = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this.settled || this.resolved) return;
    this.settled = true;
    this.closed = true;
    clearTimeout(this.timeoutId);
    this.context.abortSignal?.removeEventListener("abort", this.onAbort);
    if (!this.killPromise) this.untrackLifetime();
    void this.finalize(code, signal);
  };

  private outputInfo(): { outputTruncated?: true } {
    return this.outputTruncated ? { outputTruncated: true } : {};
  }

  private killedResult(
    cause: Error,
    failure: "timeout" | "aborted" | "signal",
    kind: "timeout" | "killed",
    resourceUsage: SpawnResourceUsage | undefined,
  ): SpawnResult {
    return {
      stdout: this.stdout,
      stderr: this.stderr,
      status: null,
      error: cause,
      failure,
      spawnFailure: new SpawnFailureError(kind, cause.message, cause),
      ...this.outputInfo(),
      resourceUsage,
    };
  }

  private controlledExitResult(
    code: number | null,
    signal: NodeJS.Signals | null,
    resourceUsage: SpawnResourceUsage | undefined,
  ): SpawnResult | undefined {
    if (this.timedOut) {
      const cause = new Error(
        `Process timed out after ${this.context.timeout}ms (killed with ${signal ?? "SIGTERM"})`,
      );
      return this.killedResult(cause, "timeout", "timeout", resourceUsage);
    }
    if (this.aborted) {
      return this.killedResult(new Error("Spawn aborted"), "aborted", "killed", resourceUsage);
    }
    if (signal) {
      const cause = new Error(`Process killed by signal: ${signal}`);
      return this.killedResult(cause, "signal", "killed", resourceUsage);
    }
    if (code === null || code < 0) return undefined;
    return {
      stdout: this.stdout,
      stderr: this.stderr,
      status: code,
      ...this.outputInfo(),
      resourceUsage,
    };
  }

  private async spawnExitResult(
    code: number | null,
    resourceUsage: SpawnResourceUsage | undefined,
  ): Promise<SpawnResult> {
    const { command, options } = this.context;
    const cause = this.pendingSpawnError ?? synthesizeEnoentError(command);
    const spawnFailure = await classifySpawnFailure(cause, { command, cwd: options?.cwd });
    return {
      stdout: this.stdout,
      stderr: this.stderr,
      status: code,
      error: cause,
      failure: "spawn",
      spawnFailure,
      ...this.outputInfo(),
      resourceUsage,
    };
  }

  private async finalize(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    await this.killPromise;
    if (this.resolved) return;
    this.resolved = true;
    await this.waitForPipeIdle();
    const resourceUsage = this.finishResourceUsage();
    const controlled = this.controlledExitResult(code, signal, resourceUsage);
    if (controlled) {
      this.context.resolve(controlled);
      return;
    }
    this.context.resolve(await this.spawnExitResult(code, resourceUsage));
  }

  private errorFailureKind(): SpawnFailureKind {
    if (this.aborted) return "aborted";
    return this.timedOut ? "timeout" : "spawn";
  }

  private controlSpawnFailure(err: Error): SpawnFailureError | undefined {
    if (this.aborted) return new SpawnFailureError("killed", err.message, err);
    return this.timedOut ? new SpawnFailureError("timeout", err.message, err) : undefined;
  }

  private readonly onError = (err: Error): void => {
    this.pendingSpawnError = err;
    if (this.resolved) return;
    this.resolved = true;
    this.closed = true;
    clearTimeout(this.timeoutId);
    this.context.abortSignal?.removeEventListener("abort", this.onAbort);
    if (!this.killPromise) this.untrackLifetime();
    const resourceUsage = this.finishResourceUsage();
    const failure = this.errorFailureKind();
    const finish = (spawnFailure: SpawnFailureError): void => {
      this.context.resolve(
        Object.assign(
          assignOptionalProperties(
            {
              stdout: this.stdout,
              stderr: this.stderr,
              status: null,
              error: err,
              failure,
              spawnFailure,
            },
            this.outputTruncated,
            () => ({ outputTruncated: true }),
          ),
          { resourceUsage },
        ),
      );
    };
    const controlFailure = this.controlSpawnFailure(err);
    if (controlFailure) {
      finish(controlFailure);
      return;
    }
    const { command, options } = this.context;
    void classifySpawnFailure(err, { command, cwd: options?.cwd }).then(finish);
  };
}

export async function safeSpawnAsync(
  command: string,
  args: string[],
  options?: SafeSpawnOptions,
): Promise<SpawnResult> {
  if (isProjectExecutionAllowed()) return spawnToResult(command, args, options);
  if (!options?.withoutProjectTrust) return untrustedSpawnResult(command);
  const outside = await resolveOutsideSpawn(command, options);
  if (outside) return spawnToResult(outside.command, args, outside.options);
  return classifiedSpawnFailureResult(synthesizeEnoentError(command), command, options.cwd);
}

async function spawnToResult(
  command: string,
  args: string[],
  options?: SafeSpawnOptions,
): Promise<SpawnResult> {
  const timeout = effectiveSpawnTimeout(options);
  const abortSignal =
    options?.signal ?? (options?.ignoreAmbientSignal ? undefined : getAmbientAbortSignal());

  const early = preStartFailure(abortSignal, timeout);
  if (early) return early;
  const isWindows = process.platform === "win32";
  const { plan, spawnCwd, spawnEnv } = isWindows
    ? await windowsSpawnLaunch(command, args, options)
    : posixSpawnLaunch(command, args, options);
  const abortedDuringPlan = preStartFailure(abortSignal, timeout);
  if (abortedDuringPlan) return abortedDuringPlan;
  if (!options?.withoutProjectTrust && !isProjectExecutionAllowed()) {
    return untrustedSpawnResult(command);
  }

  if (plan instanceof Error) return classifiedSpawnFailureResult(plan, command, options?.cwd);

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(plan.command, plan.args, {
        cwd: spawnCwd,
        env: spawnEnv,
        stdio: [options?.stdin ?? "pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        detached: !isWindows,
        windowsVerbatimArguments: plan.verbatimArguments,
      });
    } catch (err) {
      void classifiedSpawnFailureResult(toError(err), command, options?.cwd).then(resolve);
      return;
    }
    new SpawnRun(child, { command, options, timeout, abortSignal, isWindows, resolve }).attach();
  });
}

export async function safeSpawnBatch(
  commands: Array<{
    command: string;
    args: string[];
    options?: SafeSpawnOptions;
  }>,
  concurrency = 3,
): Promise<SpawnResult[]> {
  const results: SpawnResult[] = [];

  for (let i = 0; i < commands.length; i += concurrency) {
    const batch = commands.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(({ command, args, options }) => safeSpawnAsync(command, args, options)),
    );
    results.push(...batchResults);
  }

  return results;
}

export async function isCommandAvailableAsync(command: string): Promise<boolean> {
  const finder = process.platform === "win32" ? "where" : "which";
  const result = await safeSpawnAsync(finder, [command], { timeout: 5000 });
  return result.status === 0 && !result.error;
}

export async function findCommandAsync(command: string): Promise<string | null> {
  const finder = process.platform === "win32" ? "where" : "which";
  const result = await safeSpawnAsync(finder, [command], { timeout: 5000 });

  if (result.status !== 0 || result.error) return null;

  return result.stdout.trim().split("\n")[0] || null;
}

interface WindowsSpawnPlan {
  command: string;
  args: string[];
  verbatimArguments: boolean;
}

function cmdUnsafeValueError(resolvedPath: string, unsafeValue: string): Error {
  return new Error(
    `Refusing to spawn "${resolvedPath}" via cmd.exe: ` +
      `${JSON.stringify(unsafeValue)} contains a character ("` +
      `, %, !, or CR/LF) that cannot be safely escaped on a ` +
      `cmd.exe /c command line (CWE-78, #817). Rename/quote the ` +
      "value or invoke the tool without going through cmd.exe.",
  );
}

function launchesDirectly(resolved: ResolvedWindowsCommand): boolean {
  return resolved.ext !== ".cmd" && resolved.ext !== ".bat";
}

function windowsSpawnPlan(
  resolved: { resolvedPath: string; ext: string },
  args: string[],
): WindowsSpawnPlan | Error {
  if (launchesDirectly(resolved)) {
    return { command: resolved.resolvedPath, args, verbatimArguments: false };
  }
  const unsafeValue = findCmdUnsafeValue(resolved.resolvedPath, args);
  if (unsafeValue !== undefined) return cmdUnsafeValueError(resolved.resolvedPath, unsafeValue);
  return {
    command: `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe`,
    args: ["/d", "/s", "/c", buildWindowsShellCommand(resolved.resolvedPath, args)],
    verbatimArguments: true,
  };
}
