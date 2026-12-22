import { hasRuntimeType } from "./parsing.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { env as processEnv, platform as processPlatform } from "node:process";

import { errorCode } from "@choco-pi/shared/value-guards";

import { parseArgvDescriptor } from "./argv-descriptor.ts";
import type { AgentBrowserExecutableFingerprint } from "./compatibility-contract.ts";
import { needsManagedSession } from "./command-policy.ts";
import { isKnownCommandToken } from "./command-taxonomy.ts";
import {
  extractExplicitSessionName,
  getFlagName,
  GLOBAL_BOOLEAN_FLAGS_WITH_OPTIONAL_VALUES,
  GLOBAL_VALUE_FLAGS,
  optionalGlobalValueFlagConsumesNext,
  resolveAgentBrowserNamespace,
} from "./argv-grammar.ts";
import {
  canonicalizeOwnedManagedSessionCloseArgs,
  commitManagedSessionRestoreSuppression,
  getManagedSessionRestoreConfigEnv,
  getManagedSessionRestoreEnv,
  getOwnedManagedSessionRestoreKey,
  getManagedSessionRestoreProtectedEnv,
  getOwnedManagedSessionCompatibilityEnv,
  getOwnedManagedSessionNamespaceEnv,
  isOwnedManagedSessionTarget,
  resolveUndecidedManagedSessionRestoreSuppression,
  shouldOmitOwnedManagedSessionRestoreEnv,
  validateManagedSessionRestoreContextForSpawn,
  type ManagedSessionRestoreEnvOptions,
  type ManagedSessionRestoreState,
} from "./managed-session-restore.ts";
import {
  getManagedSessionStateAccessValidationError,
  getManagedSessionTargetAccessValidationError,
  invocationMayNavigateToLocalFile,
} from "./managed-session-state-policy.ts";
import { getImplicitSessionIdleTimeoutMs, isPlainTextInspectionArgs } from "./runtime.ts";
import { getAgentBrowserProcessEnvironment } from "./process-environment.ts";
import { openSecureTempFile, writeSecureTempChunk } from "./temp.ts";

const MAX_BUFFERED_STDOUT_BYTES = 512 * 1_024;
const MAX_BUFFERED_STDERR_CHARS = 32_000;
const MAX_BUFFERED_STDOUT_TAIL_CHARS = 32_000;
const PROCESS_STDOUT_SPILL_FILE_PREFIX = "process-stdout";
const AGENT_BROWSER_SOCKET_DIR_ENV = "AGENT_BROWSER_SOCKET_DIR";
const AGENT_BROWSER_ARGS_ENV = "AGENT_BROWSER_ARGS";
const AGENT_BROWSER_DEFAULT_TIMEOUT_ENV = "AGENT_BROWSER_DEFAULT_TIMEOUT";
const AGENT_BROWSER_IDLE_TIMEOUT_ENV = "AGENT_BROWSER_IDLE_TIMEOUT_MS";
const PI_AGENT_BROWSER_PROCESS_TIMEOUT_ENV = "PI_AGENT_BROWSER_PROCESS_TIMEOUT_MS";
const PI_AGENT_BROWSER_SOCKET_DIR_ENV = "PI_AGENT_BROWSER_SOCKET_DIR";
const DEFAULT_AGENT_BROWSER_SOCKET_DIR_PREFIX = "/tmp/piab";
const TERMUX_PACKAGE_NAME_PATTERN = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
export const SAFE_AGENT_BROWSER_OPERATION_TIMEOUT_MS = 25_000;
const DEFAULT_AGENT_BROWSER_PROCESS_TIMEOUT_MS = 35_000;
const EXIT_STDIO_GRACE_MS = 100;
const WINDOWS_AGENT_BROWSER_MISSING_MARKER = "PI_AGENT_BROWSER_COMMAND_NOT_FOUND:agent-browser.cmd";
const UNTRUSTED_LOCAL_FILE_SESSION_MESSAGE =
  "Local file navigation requires a wrapper-managed local browser because caller-owned or attached sessions can retain unsafe file-access launch flags. Omit the explicit session or attachment and retry with session_mode fresh.";
const attachedBrowserSessionContext = new AsyncLocalStorage<boolean>();
const agentBrowserExecutableContext = new AsyncLocalStorage<AgentBrowserExecutableFingerprint>();
const WINDOWS_COMMANDS_WITH_ADJACENT_SUBCOMMAND = new Set([
  "auth",
  "clipboard",
  "cookies",
  "dashboard",
  "device",
  "dialog",
  "diff",
  "find",
  "get",
  "is",
  "keyboard",
  "mouse",
  "network",
  "plugin",
  "profiler",
  "react",
  "record",
  "session",
  "set",
  "skills",
  "state",
  "storage",
  "stream",
  "tab",
  "trace",
  "window",
]);

export function withAttachedBrowserSessionContext<T>(
  preserve: boolean,
  run: () => Promise<T>,
): Promise<T> {
  return attachedBrowserSessionContext.run(
    preserve || attachedBrowserSessionContext.getStore() === true,
    run,
  );
}

export function withAgentBrowserExecutableContext<T>(
  executable: AgentBrowserExecutableFingerprint,
  run: () => Promise<T>,
): Promise<T> {
  return agentBrowserExecutableContext.run(executable, run);
}

export function hasAgentBrowserExecutableContext(): boolean {
  return agentBrowserExecutableContext.getStore() !== undefined;
}

export function getAgentBrowserExecutableContext(): AgentBrowserExecutableFingerprint | undefined {
  return agentBrowserExecutableContext.getStore();
}

export function getWindowsExplicitDefaultNamespaceEnv(
  args: string[],
  parentNamespace: string | undefined,
  platform: NodeJS.Platform = processPlatform,
): NodeJS.ProcessEnv {
  return platform === "win32" && resolveAgentBrowserNamespace(args, parentNamespace) === ""
    ? { AGENT_BROWSER_NAMESPACE: "" }
    : {};
}

export interface ProcessRunResult {
  aborted: boolean;
  agentBrowserStarted: boolean;
  exitCode: number;
  spawnError?: Error;
  stderr: string;
  stdout: string;
  stdoutSpillPath?: string;
  timedOut: boolean;
  timeoutMs?: number;
}

function appendTail(text: string, addition: string, maxChars: number): string {
  const combined = text + addition;
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

function quoteWindowsPowerShellArg(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

type LeadingGlobalStep =
  | { kind: "command" }
  | { kind: "consume"; tokens: string[]; width: number }
  | { kind: "unsupported" };

const UNSUPPORTED_LEADING_GLOBAL: LeadingGlobalStep = { kind: "unsupported" };

function consumeLeadingGlobal(tokens: string[], width: number): LeadingGlobalStep {
  return { kind: "consume", tokens, width };
}

function readRestoreFlag(args: string[], index: number): LeadingGlobalStep {
  const token = args[index];
  const value = args[index + 1];
  return optionalGlobalValueFlagConsumesNext(token, value)
    ? consumeLeadingGlobal([`--restore=${value}`], 2)
    : consumeLeadingGlobal([token], 1);
}

function readOptionalBooleanFlag(args: string[], index: number): LeadingGlobalStep {
  const value = args[index + 1];
  return ["true", "false"].includes(value ?? "")
    ? consumeLeadingGlobal([args[index], value], 2)
    : consumeLeadingGlobal([args[index]], 1);
}

function readValueFlag(args: string[], index: number, flag: string): LeadingGlobalStep {
  const value = args[index + 1];
  if (value === undefined) return UNSUPPORTED_LEADING_GLOBAL;
  if (value === "" && (flag === "--args" || flag === "--namespace"))
    return consumeLeadingGlobal([], 2);
  return consumeLeadingGlobal([args[index], value], 2);
}

function readLeadingGlobal(args: string[], index: number): LeadingGlobalStep {
  const token = args[index];
  if (isKnownCommandToken(token)) return { kind: "command" };
  if (!token.startsWith("-")) return UNSUPPORTED_LEADING_GLOBAL;
  if (token.startsWith("--restore=")) return consumeLeadingGlobal([token], 1);
  if (token === "--restore") return readRestoreFlag(args, index);
  if (token.includes("=")) return UNSUPPORTED_LEADING_GLOBAL;
  const flag = getFlagName(token);
  if (GLOBAL_BOOLEAN_FLAGS_WITH_OPTIONAL_VALUES.has(flag))
    return readOptionalBooleanFlag(args, index);
  if (GLOBAL_VALUE_FLAGS.some((valueFlag) => valueFlag === flag))
    return readValueFlag(args, index, flag);
  return UNSUPPORTED_LEADING_GLOBAL;
}

function moveLeadingGlobalsAfterCommand(
  args: string[],
  commandIndex: number,
  leadingGlobals: string[],
): string[] {
  const command = args[commandIndex];
  const firstPositional = args[commandIndex + 1];
  return WINDOWS_COMMANDS_WITH_ADJACENT_SUBCOMMAND.has(command) &&
    firstPositional &&
    !firstPositional.startsWith("-")
    ? [command, firstPositional, ...leadingGlobals, ...args.slice(commandIndex + 2)]
    : [command, ...leadingGlobals, ...args.slice(commandIndex + 1)];
}

export function reorderWindowsLeadingGlobalArgs(args: string[]): string[] {
  const leadingGlobals: string[] = [];
  let index = 0;
  while (index < args.length) {
    const step = readLeadingGlobal(args, index);
    if (step.kind === "unsupported") return args;
    if (step.kind === "command") {
      return index === 0 ? args : moveLeadingGlobalsAfterCommand(args, index, leadingGlobals);
    }
    leadingGlobals.push(...step.tokens);
    index += step.width;
  }
  return args;
}

export function pinAgentBrowserFileAccessDisabled(
  args: string[],
  wrapperCompatibilityUserAgent?: string,
  preserveAttachedBrowserSession = false,
): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith("--allow-file-access=")) continue;
    if (token === "--allow-file-access") {
      if (["false", "true"].includes(args[index + 1] ?? "")) index += 1;
      continue;
    }
    filtered.push(token);
  }
  if (preserveAttachedBrowserSession) return filtered;
  const browserArgs = wrapperCompatibilityUserAgent
    ? ["--args", `--user-agent=${wrapperCompatibilityUserAgent.replaceAll(/[\r\n,]/g, "")}`]
    : [];
  return [...browserArgs, "--allow-file-access", "false", ...filtered];
}

export interface AgentBrowserSpawnCommand {
  args: string[];
  command: string;
}

export function buildAgentBrowserSpawnCommand(
  args: string[],
  platform: NodeJS.Platform = processPlatform,
  executablePath = "agent-browser",
): AgentBrowserSpawnCommand {
  if (platform !== "win32") {
    return { command: executablePath, args };
  }
  const invocationArgs = reorderWindowsLeadingGlobalArgs(args)
    .map(quoteWindowsPowerShellArg)
    .join(" ");
  const commandLine =
    executablePath === "agent-browser"
      ? [
          "$agentBrowser = Get-Command agent-browser.cmd -ErrorAction SilentlyContinue;",
          `if (-not $agentBrowser) { [Console]::Error.WriteLine('${WINDOWS_AGENT_BROWSER_MISSING_MARKER}'); exit 127 };`,
          `& $agentBrowser.Source ${invocationArgs}`.trimEnd(),
        ].join(" ")
      : [
          `$agentBrowser = ${quoteWindowsPowerShellArg(executablePath)};`,
          `if (-not (Test-Path -LiteralPath $agentBrowser -PathType Leaf)) { [Console]::Error.WriteLine('${WINDOWS_AGENT_BROWSER_MISSING_MARKER}'); exit 127 };`,
          `& $agentBrowser ${invocationArgs}`.trimEnd(),
        ].join(" ");
  return {
    command: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", commandLine],
  };
}

export function isWindowsAgentBrowserCommandMissing(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes(WINDOWS_AGENT_BROWSER_MISSING_MARKER.toLowerCase()) ||
    (normalized.includes("agent-browser.cmd") &&
      (normalized.includes("commandnotfoundexception") ||
        normalized.includes("not recognized as the name of a cmdlet") ||
        normalized.includes("not recognized as an internal or external command")))
  );
}

export function shouldCommitManagedRestoreAfterWindowsProcess(input: {
  exitCode: number;
  spawnError?: Error;
  stderr: string;
}): boolean {
  return (
    !input.spawnError &&
    !(input.exitCode !== 0 && isWindowsAgentBrowserCommandMissing(input.stderr))
  );
}

function terminateSpawnedChild(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (processPlatform === "win32" && child.pid) {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    killer.on("error", () => undefined);
    killer.unref();
  }
  child.kill(signal);
}

export function resolveSpawnedChildExitCode(input: {
  closeCode?: number | null;
  exitCode?: number | null;
  useExitFallback: boolean;
  timedOut: boolean;
  spawnError?: Error;
}): number {
  if (input.closeCode !== null && input.closeCode !== undefined) {
    return input.closeCode;
  }
  if (input.timedOut) {
    return 124;
  }
  if (input.useExitFallback && input.exitCode !== null && input.exitCode !== undefined) {
    return input.exitCode;
  }
  return input.spawnError ? 127 : 0;
}

interface SpawnedChildCompletionWatcher {
  clear: () => void;
}

function watchSpawnedChildCompletion(
  child: ChildProcessWithoutNullStreams,
  options: {
    graceMs: number;
    onComplete: (exitCode: number) => void;
    getContext: () => { timedOut: boolean; spawnError?: Error };
  },
): SpawnedChildCompletionWatcher {
  let exited = false;
  let exitCode: number | null = null;
  let postExitTimer: NodeJS.Timeout | undefined;
  let completed = false;

  const complete = (closeCode?: number | null) => {
    if (completed) return;
    completed = true;
    if (postExitTimer) {
      clearTimeout(postExitTimer);
      postExitTimer = undefined;
    }
    const context = options.getContext();
    options.onComplete(
      resolveSpawnedChildExitCode({
        closeCode,
        exitCode,
        useExitFallback: exited,
        timedOut: context.timedOut,
        spawnError: context.spawnError,
      }),
    );
  };

  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
    postExitTimer = setTimeout(() => {
      destroySpawnedChildStreams(child);
      complete(undefined);
    }, options.graceMs);
    postExitTimer.unref?.();
  });
  child.once("close", (code) => {
    complete(code);
  });

  return {
    clear: () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
    },
  };
}

function destroySpawnedChildStreams(child: ChildProcessWithoutNullStreams): void {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function parsePositiveIntegerEnv(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function clampUpstreamDefaultTimeout(childEnv: NodeJS.ProcessEnv): void {
  const requestedTimeout = parsePositiveIntegerEnv(childEnv[AGENT_BROWSER_DEFAULT_TIMEOUT_ENV]);
  if (
    requestedTimeout === undefined ||
    requestedTimeout > SAFE_AGENT_BROWSER_OPERATION_TIMEOUT_MS
  ) {
    childEnv[AGENT_BROWSER_DEFAULT_TIMEOUT_ENV] = String(SAFE_AGENT_BROWSER_OPERATION_TIMEOUT_MS);
  }
}

export function getAgentBrowserProcessTimeoutMs(env: NodeJS.ProcessEnv = processEnv): number {
  return (
    parsePositiveIntegerEnv(env[PI_AGENT_BROWSER_PROCESS_TIMEOUT_ENV]) ??
    DEFAULT_AGENT_BROWSER_PROCESS_TIMEOUT_MS
  );
}

export function getAgentBrowserSocketDir(
  platform: NodeJS.Platform = processPlatform,
  uid: number | undefined = hasRuntimeType(process.getuid, "function")
    ? process.getuid()
    : undefined,
  termuxPackageName: string | undefined = processEnv.TERMUX_APP__PACKAGE_NAME,
): string | undefined {
  if (platform === "win32") {
    return undefined;
  }
  const termuxAppRoot =
    platform === "android" &&
    termuxPackageName &&
    TERMUX_PACKAGE_NAME_PATTERN.test(termuxPackageName);
  const prefix = getSocketDirPrefix(platform, termuxAppRoot ? termuxPackageName : undefined);
  return `${prefix}${!termuxAppRoot && hasRuntimeType(uid, "number") ? `-${uid}` : ""}`;
}

function getSocketDirPrefix(
  platform: NodeJS.Platform,
  termuxPackageName: string | undefined,
): string {
  if (platform === "darwin") return "/private/tmp/piab";
  if (termuxPackageName) return `/data/data/${termuxPackageName}/piab`;
  return DEFAULT_AGENT_BROWSER_SOCKET_DIR_PREFIX;
}

export function isTrustedAndroidAppDataRoot(
  path: string,
  metadata: { isDirectory(): boolean; isSymbolicLink(): boolean; mode: number; uid: number },
  uid: number,
  platform: NodeJS.Platform = processPlatform,
): boolean {
  if (
    platform !== "android" ||
    metadata.uid !== uid ||
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (metadata.mode & 0o777) !== 0o700
  )
    return false;
  const parent = dirname(path);
  return parent === "/data/data" || /^\/data\/user\/\d+$/.test(parent);
}

export function isTrustedSocketDirAncestor(
  metadata: {
    gid: number;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    mode: number;
    uid: number;
  },
  uid: number,
  platform: NodeJS.Platform = processPlatform,
): boolean {
  if (metadata.isSymbolicLink()) return metadata.uid === 0;
  if (!metadata.isDirectory()) return false;
  const mode = metadata.mode & 0o7777;
  if (platform === "android" && uid !== 0 && metadata.uid === uid && metadata.gid === uid)
    return (mode & 0o002) === 0;
  if (metadata.uid === uid && uid !== 0) return (mode & 0o022) === 0;
  return metadata.uid === 0 && ((mode & 0o022) === 0 || (mode & 0o1000) !== 0);
}

async function hasTrustedSocketDirAncestry(socketDir: string, uid: number): Promise<boolean> {
  for (let current = dirname(socketDir); ;) {
    const metadata = await lstat(current);
    if (isTrustedAndroidAppDataRoot(current, metadata, uid)) return true;
    if (!isTrustedSocketDirAncestor(metadata, uid)) return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

async function socketDirEntryIsOwned(
  path: string,
  uid: number,
  visited: { count: number },
): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    if (metadata.uid !== uid || metadata.isSymbolicLink()) return false;
    if (metadata.isDirectory()) return await socketDirEntriesAreOwned(path, uid, visited);
    return metadata.isFile() || metadata.isSocket();
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT";
  }
}

async function socketDirEntriesAreOwned(
  socketDir: string,
  uid: number,
  visited = { count: 0 },
): Promise<boolean> {
  for (const name of await readdir(socketDir)) {
    if ((visited.count += 1) > 16_384) return false;
    if (!(await socketDirEntryIsOwned(join(socketDir, name), uid, visited))) return false;
  }
  return true;
}

async function createSocketDir(socketDir: string): Promise<string | undefined> {
  try {
    await mkdir(socketDir, { mode: 0o700 });
    return undefined;
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "EEXIST") return undefined;
    return `the directory could not be created (${code ?? "unknown error"})`;
  }
}

function getSocketDirMetadataError(metadata: Stats, uid: number): string | undefined {
  if (!metadata.isDirectory()) return "the path is not a directory";
  if (metadata.isSymbolicLink()) return "the directory is a symlink";
  if (metadata.uid !== uid) return `the directory is owned by uid ${metadata.uid}, not uid ${uid}`;
  if ((metadata.mode & 0o777) !== 0o700)
    return `the directory mode is ${(metadata.mode & 0o777).toString(8)}, not 700`;
  return undefined;
}

async function inspectSocketDir(socketDir: string, uid: number): Promise<string | undefined> {
  if (!(await hasTrustedSocketDirAncestry(socketDir, uid)))
    return "an ancestor is writable, foreign-owned, a non-directory, or an untrusted symlink";
  const creationError = await createSocketDir(socketDir);
  if (creationError) return creationError;
  const metadataError = getSocketDirMetadataError(await lstat(socketDir), uid);
  if (metadataError) return metadataError;
  if (!(await hasTrustedSocketDirAncestry(socketDir, uid)))
    return "an ancestor became untrusted during validation";
  if (!(await socketDirEntriesAreOwned(socketDir, uid)))
    return "the directory contains a foreign-owned, symlink, special, or excessively deep entry";
  return undefined;
}

export async function getAgentBrowserSocketDirValidationError(
  socketDir: string,
  uid: number | undefined = hasRuntimeType(process.getuid, "function")
    ? process.getuid()
    : undefined,
): Promise<string | undefined> {
  if (!isAbsolute(socketDir)) return "the path is not absolute";
  if (!hasRuntimeType(uid, "number")) return "POSIX ownership metadata is unavailable";
  try {
    return await inspectSocketDir(socketDir, uid);
  } catch (error: unknown) {
    return `the directory could not be inspected (${errorCode(error) ?? "unknown error"})`;
  }
}

export async function ensureAgentBrowserSocketDir(
  socketDir: string,
  uid: number | undefined = hasRuntimeType(process.getuid, "function")
    ? process.getuid()
    : undefined,
): Promise<boolean> {
  return (await getAgentBrowserSocketDirValidationError(socketDir, uid)) === undefined;
}

export function getAgentBrowserSocketPathValidationError(options: {
  args: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  socketDir: string;
}): string | undefined {
  if ((options.platform ?? processPlatform) === "win32") return undefined;
  const descriptor = parseArgvDescriptor(options.args);
  const { command } = descriptor.commandInfo;
  if (!command || !["batch", "connect", "goto", "navigate", "open", "visit"].includes(command))
    return undefined;
  const sessionName = extractExplicitSessionName(options.args);
  if (!sessionName) return undefined;
  const namespace = resolveAgentBrowserNamespace(
    options.args,
    options.env?.AGENT_BROWSER_NAMESPACE,
  );
  const socketRoot = namespace
    ? join(options.socketDir, "namespaces", namespace, "run")
    : options.socketDir;
  const socketPath = join(socketRoot, `${sessionName}.sock`);
  const pathBytes = Buffer.byteLength(socketPath);
  if (pathBytes <= 103) return undefined;
  return `Agent-browser Unix socket path would be ${pathBytes} bytes (max 103) for session ${JSON.stringify(sessionName)} under ${JSON.stringify(options.socketDir)}. Set PI_AGENT_BROWSER_SOCKET_DIR to a shorter absolute private directory such as /tmp/piab-<uid> with mode 0700; retrying session_mode "fresh" cannot shorten this configured root.`;
}

export function buildAgentBrowserProcessEnv(
  baseEnv: NodeJS.ProcessEnv = processEnv,
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value !== undefined) childEnv[name] = value;
  }

  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) {
      delete childEnv[name];
    } else {
      childEnv[name] = value;
    }
  }
  clampUpstreamDefaultTimeout(childEnv);
  return childEnv;
}

async function getManagedPreSpawnPolicyError(
  options: ManagedSessionRestoreEnvOptions,
  effectiveEnv?: NodeJS.ProcessEnv,
  allowManagedSessionTarget = false,
  currentPageUrl?: string,
  pageUrlUnknown = false,
  trustedFirstBatchTabSelection = false,
  trustedPinnedEmptyConfig = false,
): Promise<string | undefined> {
  const policyEnv = effectiveEnv ?? { ...(options.parentEnv ?? processEnv), ...options.env };
  const managedSessionTargetError = getManagedSessionTargetAccessValidationError(
    options.args,
    allowManagedSessionTarget ||
      options.ownedManagedSession === true ||
      isOwnedManagedSessionTarget(options.args),
    policyEnv,
  );
  if (managedSessionTargetError) return managedSessionTargetError;
  if (!(await validateManagedSessionRestoreContextForSpawn(options))) {
    return "Managed session restore policy, storage, or checkout identity changed after planning; refusing to start agent-browser.";
  }
  return getManagedSessionStateAccessValidationError({
    args: options.args,
    currentPageUrl,
    cwd: options.cwd,
    env: effectiveEnv ?? options.env,
    managedSessionRestoreKey: getOwnedManagedSessionRestoreKey(),
    pageUrlUnknown,
    parentEnv: effectiveEnv ? {} : (options.parentEnv ?? processEnv),
    stdin: options.stdin,
    trustedFirstBatchTabSelection,
    trustedPinnedEmptyConfig,
  });
}

export interface AgentBrowserProcessOptions {
  allowManagedSessionTarget?: boolean;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  managedSessionRestoreState?: ManagedSessionRestoreState;
  managedStateCurrentPageUrl?: string;
  managedStatePageUrlUnknown?: boolean;
  ownedManagedSession?: boolean;
  preserveAttachedBrowserSession?: boolean;
  signal?: AbortSignal;
  stdin?: string;
  timeoutMs?: number;
  trustedFirstBatchTabSelection?: boolean;
}

interface AgentBrowserSpawnPlan {
  args: string[];
  effectiveEnv: NodeJS.ProcessEnv;
  managedSessionRestoreConfigEnv: NodeJS.ProcessEnv;
  managedSessionRestoreOptions: ManagedSessionRestoreEnvOptions;
  options: AgentBrowserProcessOptions;
  ownedManagedSessionCompatibilityEnv: NodeJS.ProcessEnv;
  parentEnv: NodeJS.ProcessEnv;
  preserveAttachedBrowserSession: boolean;
  timeoutMs: number;
}

type ProcessPlanOutcome = { result: ProcessRunResult } | { spawnPlan: AgentBrowserSpawnPlan };

type SocketDirOutcome = { result: ProcessRunResult } | { env: NodeJS.ProcessEnv };

function abortedBeforeStartResult(): ProcessRunResult {
  return {
    aborted: true,
    agentBrowserStarted: false,
    exitCode: 1,
    stderr: "",
    stdout: "",
    timedOut: false,
  };
}

function refusedBeforeStartResult(message: string): ProcessRunResult {
  return {
    aborted: false,
    agentBrowserStarted: false,
    exitCode: 1,
    spawnError: new Error(message),
    stderr: "",
    stdout: "",
    timedOut: false,
  };
}

function getPreSpawnPolicyError(
  plan: Pick<AgentBrowserSpawnPlan, "managedSessionRestoreOptions" | "options">,
  effectiveEnv?: NodeJS.ProcessEnv,
  trustedPinnedEmptyConfig = false,
): Promise<string | undefined> {
  const { options } = plan;
  return getManagedPreSpawnPolicyError(
    plan.managedSessionRestoreOptions,
    effectiveEnv,
    options.allowManagedSessionTarget,
    options.managedStateCurrentPageUrl,
    options.managedStatePageUrlUnknown,
    options.trustedFirstBatchTabSelection,
    trustedPinnedEmptyConfig,
  );
}

async function buildProcessOverrides(
  args: string[],
  options: AgentBrowserProcessOptions,
  parentEnv: NodeJS.ProcessEnv,
  managedSessionRestoreOptions: ManagedSessionRestoreEnvOptions,
  restoreEnvs: {
    compatibilityEnv: NodeJS.ProcessEnv;
    configEnv: NodeJS.ProcessEnv;
    restoreEnv: NodeJS.ProcessEnv;
  },
): Promise<NodeJS.ProcessEnv> {
  const protectedEnv = await getManagedSessionRestoreProtectedEnv(
    managedSessionRestoreOptions,
    restoreEnvs.restoreEnv,
  );
  return {
    [AGENT_BROWSER_IDLE_TIMEOUT_ENV]: String(getImplicitSessionIdleTimeoutMs()),
    ...restoreEnvs.restoreEnv,
    ...options.env,
    ...restoreEnvs.configEnv,
    ...protectedEnv,
    ...getOwnedManagedSessionNamespaceEnv(managedSessionRestoreOptions),
    ...getWindowsExplicitDefaultNamespaceEnv(args, parentEnv.AGENT_BROWSER_NAMESPACE),
    ...restoreEnvs.compatibilityEnv,
    AGENT_BROWSER_ALLOW_FILE_ACCESS: undefined,
    [AGENT_BROWSER_ARGS_ENV]: undefined,
  };
}

async function applySocketDirEnv(
  args: string[],
  env: NodeJS.ProcessEnv,
  requestedSocketDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<SocketDirOutcome> {
  if (requestedSocketDir === undefined) return { env };
  const socketDirError =
    requestedSocketDir.length > 0
      ? await getAgentBrowserSocketDirValidationError(requestedSocketDir)
      : "the configured path is empty";
  if (signal?.aborted) return { result: abortedBeforeStartResult() };
  const socketPathError = socketDirError
    ? undefined
    : getAgentBrowserSocketPathValidationError({ args, env, socketDir: requestedSocketDir });
  if (socketDirError || socketPathError) {
    return {
      result: refusedBeforeStartResult(
        socketPathError ??
          `Agent-browser socket storage ${JSON.stringify(requestedSocketDir)} is unusable: ${socketDirError}. Use an absolute directory owned by the current uid with mode 0700 and remove foreign, symlink, or special entries.`,
      ),
    };
  }
  return { env: { ...env, [AGENT_BROWSER_SOCKET_DIR_ENV]: requestedSocketDir } };
}

async function resolveSpawnEnvironment(
  args: string[],
  options: AgentBrowserProcessOptions,
  parentEnv: NodeJS.ProcessEnv,
  managedSessionRestoreOptions: ManagedSessionRestoreEnvOptions,
): Promise<
  | { result: ProcessRunResult }
  | { compatibilityEnv: NodeJS.ProcessEnv; configEnv: NodeJS.ProcessEnv; env: NodeJS.ProcessEnv }
> {
  const restoreEnv = await getManagedSessionRestoreEnv(managedSessionRestoreOptions);
  const ownedManagedSessionClose = shouldOmitOwnedManagedSessionRestoreEnv(
    managedSessionRestoreOptions,
  );
  const browserConfigPinRequired =
    !isPlainTextInspectionArgs(args) && needsManagedSession(parseArgvDescriptor(args));
  const configEnv = await getManagedSessionRestoreConfigEnv(
    restoreEnv,
    ownedManagedSessionClose || browserConfigPinRequired,
  );
  if (configEnv === undefined) {
    return {
      result: refusedBeforeStartResult(
        "Browser-backed agent-browser commands require a protected empty config, but secure temp storage was unavailable.",
      ),
    };
  }
  const compatibilityEnv = getOwnedManagedSessionCompatibilityEnv(managedSessionRestoreOptions);
  const processOverrides = await buildProcessOverrides(
    args,
    options,
    parentEnv,
    managedSessionRestoreOptions,
    { compatibilityEnv, configEnv, restoreEnv },
  );
  const explicitSocketDir = processOverrides[AGENT_BROWSER_SOCKET_DIR_ENV];
  let effectiveEnv =
    explicitSocketDir === undefined
      ? { ...processOverrides, [AGENT_BROWSER_SOCKET_DIR_ENV]: undefined }
      : processOverrides;
  if (ownedManagedSessionClose)
    effectiveEnv = { ...effectiveEnv, AGENT_BROWSER_RESTORE: undefined };
  const requestedSocketDir =
    explicitSocketDir ?? parentEnv[PI_AGENT_BROWSER_SOCKET_DIR_ENV] ?? getAgentBrowserSocketDir();
  const socketDir = await applySocketDirEnv(args, effectiveEnv, requestedSocketDir, options.signal);
  if ("result" in socketDir) return socketDir;
  return { compatibilityEnv, configEnv, env: socketDir.env };
}

async function planAgentBrowserProcess(
  options: AgentBrowserProcessOptions,
): Promise<ProcessPlanOutcome> {
  const { cwd, env, managedSessionRestoreState, signal, stdin } = options;
  const preserveAttachedBrowserSession =
    options.preserveAttachedBrowserSession === true ||
    attachedBrowserSessionContext.getStore() === true;
  const ownedManagedSession =
    options.ownedManagedSession === true || isOwnedManagedSessionTarget(options.args);
  const args = canonicalizeOwnedManagedSessionCloseArgs({
    args: options.args,
    cwd,
    env,
    ownedManagedSession,
    restoreState: managedSessionRestoreState,
    stdin,
  });
  const timeoutMs = options.timeoutMs ?? getAgentBrowserProcessTimeoutMs();
  if (signal?.aborted) return { result: abortedBeforeStartResult() };
  if (
    invocationMayNavigateToLocalFile(args, stdin) &&
    (!ownedManagedSession || preserveAttachedBrowserSession)
  ) {
    return { result: refusedBeforeStartResult(UNTRUSTED_LOCAL_FILE_SESSION_MESSAGE) };
  }
  const parentEnv = getAgentBrowserProcessEnvironment();
  const managedSessionRestoreOptions = {
    args,
    cwd,
    env,
    ownedManagedSession,
    parentEnv,
    restoreState: managedSessionRestoreState,
    stdin,
  };
  const planningPolicyError = await getPreSpawnPolicyError({
    managedSessionRestoreOptions,
    options,
  });
  if (planningPolicyError) return { result: refusedBeforeStartResult(planningPolicyError) };
  const spawnEnvironment = await resolveSpawnEnvironment(
    args,
    options,
    parentEnv,
    managedSessionRestoreOptions,
  );
  if ("result" in spawnEnvironment) return spawnEnvironment;
  if (signal?.aborted) return { result: abortedBeforeStartResult() };
  return {
    spawnPlan: {
      args,
      effectiveEnv: spawnEnvironment.env,
      managedSessionRestoreConfigEnv: spawnEnvironment.configEnv,
      managedSessionRestoreOptions,
      options,
      ownedManagedSessionCompatibilityEnv: spawnEnvironment.compatibilityEnv,
      parentEnv,
      preserveAttachedBrowserSession,
      timeoutMs,
    },
  };
}

type StdoutSpillFileHandle = Awaited<ReturnType<typeof openSecureTempFile>>["fileHandle"];

class StdoutCapture {
  pendingWrite: Promise<void> = Promise.resolve();
  spillError: Error | undefined;
  spillHandle: StdoutSpillFileHandle | undefined;
  spillPath: string | undefined;
  private buffers: Buffer[] = [];
  private bufferedBytes = 0;
  private spilling = false;
  private tail = "";

  queue(buffer: Buffer): void {
    this.tail = appendTail(this.tail, buffer.toString("utf8"), MAX_BUFFERED_STDOUT_TAIL_CHARS);
    if (this.spillError) return;
    if (!this.spilling && this.bufferedBytes + buffer.length <= MAX_BUFFERED_STDOUT_BYTES) {
      this.buffers.push(buffer);
      this.bufferedBytes += buffer.length;
      return;
    }
    this.spilling = true;
    this.pendingWrite = this.pendingWrite
      .then(() => this.spill(buffer))
      .catch((cause: unknown) => {
        this.spillError = cause instanceof Error ? cause : new Error(String(cause));
      });
  }

  text(): string {
    return this.spillPath ? this.tail : Buffer.concat(this.buffers).toString("utf8");
  }

  private async spill(buffer: Buffer): Promise<void> {
    if (this.spillError) return;
    if (!this.spillHandle || !this.spillPath) {
      const tempFile = await openSecureTempFile(PROCESS_STDOUT_SPILL_FILE_PREFIX, ".json");
      this.spillHandle = tempFile.fileHandle;
      this.spillPath = tempFile.path;
      if (this.buffers.length > 0) {
        await writeSecureTempChunk({
          content: Buffer.concat(this.buffers),
          fileHandle: this.spillHandle,
          path: this.spillPath,
        });
        this.buffers = [];
        this.bufferedBytes = 0;
      }
    }
    await writeSecureTempChunk({
      content: buffer,
      fileHandle: this.spillHandle,
      path: this.spillPath,
    });
  }
}

function isIgnorableStdinErrorCode(code: string | undefined): boolean {
  return code === "EPIPE" || code === "EOF" || code === "ERR_STREAM_DESTROYED";
}

class AgentBrowserChildRun {
  private aborted = false;
  private abortListener: (() => void) | undefined;
  private agentBrowserStarted = false;
  private readonly child: ChildProcessWithoutNullStreams;
  private completionWatcher: SpawnedChildCompletionWatcher | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private readonly plan: AgentBrowserSpawnPlan;
  private readonly resolve: (result: ProcessRunResult) => void;
  private settled = false;
  private spawnError: Error | undefined;
  private stderr = "";
  private readonly stdout = new StdoutCapture();
  private timedOut = false;
  private timeoutTimer: NodeJS.Timeout | undefined;
  private readonly undecidedRestoreSuppressed: boolean;

  constructor(
    plan: AgentBrowserSpawnPlan,
    child: ChildProcessWithoutNullStreams,
    resolve: (result: ProcessRunResult) => void,
    undecidedRestoreSuppressed: boolean,
  ) {
    this.plan = plan;
    this.child = child;
    this.resolve = resolve;
    this.undecidedRestoreSuppressed = undecidedRestoreSuppressed;
  }

  start(): void {
    const { child, plan } = this;
    if (processPlatform !== "win32") {
      child.once("spawn", () => {
        this.agentBrowserStarted = true;
        commitManagedSessionRestoreSuppression(
          plan.managedSessionRestoreOptions,
          this.undecidedRestoreSuppressed,
        );
      });
    }
    child.stdin.on("error", this.recordStdinError);
    child.once("error", (error) => {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.finish(
        resolveSpawnedChildExitCode({
          useExitFallback: false,
          timedOut: this.timedOut,
          spawnError: this.spawnError,
        }),
      );
    });
    this.completionWatcher = watchSpawnedChildCompletion(child, {
      graceMs: EXIT_STDIO_GRACE_MS,
      onComplete: this.finish,
      getContext: () => ({ timedOut: this.timedOut, spawnError: this.spawnError }),
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.stdout.queue(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.stderr = appendTail(this.stderr, chunk.toString(), MAX_BUFFERED_STDERR_CHARS);
    });
    this.armTimeout();
    this.armAbortSignal();
    this.writeChildStdin();
  }

  private armTimeout(): void {
    if (this.plan.timeoutMs <= 0) return;
    this.timeoutTimer = setTimeout(() => {
      this.terminateChild("timeout");
    }, this.plan.timeoutMs);
    this.timeoutTimer.unref?.();
  }

  private armAbortSignal(): void {
    const { signal } = this.plan.options;
    if (!signal) return;
    this.abortListener = () => {
      this.terminateChild("abort");
    };
    signal.addEventListener("abort", this.abortListener, { once: true });
    if (signal.aborted) this.terminateChild("abort");
  }

  private removeAbortListener(): void {
    const { signal } = this.plan.options;
    if (!signal || !this.abortListener) return;
    signal.removeEventListener("abort", this.abortListener);
    this.abortListener = undefined;
  }

  private readonly finish = (exitCode: number): void => {
    if (this.settled) return;
    this.settled = true;
    const settleProcess = () => this.settle(exitCode);
    void this.stdout.pendingWrite.then(settleProcess, settleProcess);
  };

  private async settle(exitCode: number): Promise<void> {
    this.removeAbortListener();
    if (this.killTimer) {
      clearTimeout(this.killTimer);
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
    }
    this.completionWatcher?.clear();
    if (this.stdout.spillHandle) {
      await this.stdout.spillHandle.close().catch(() => undefined);
    }
    this.reconcileWindowsExit(exitCode);
    if (!this.spawnError && this.stdout.spillError) {
      this.spawnError = this.stdout.spillError;
    }
    destroySpawnedChildStreams(this.child);
    this.resolve({
      aborted: this.aborted,
      agentBrowserStarted: this.agentBrowserStarted,
      exitCode,
      spawnError: this.spawnError,
      stderr: this.stderr,
      stdout: this.stdout.text(),
      stdoutSpillPath: this.stdout.spillPath,
      timedOut: this.timedOut,
      timeoutMs: this.timedOut ? this.plan.timeoutMs : undefined,
    });
  }

  private reconcileWindowsExit(exitCode: number): void {
    if (processPlatform !== "win32") return;
    const windowsMissingBinary = exitCode !== 0 && isWindowsAgentBrowserCommandMissing(this.stderr);
    if (!windowsMissingBinary && !this.spawnError) this.agentBrowserStarted = true;
    if (windowsMissingBinary && !this.spawnError) {
      this.spawnError = Object.assign(new Error("spawn agent-browser ENOENT"), { code: "ENOENT" });
      return;
    }
    if (
      shouldCommitManagedRestoreAfterWindowsProcess({
        exitCode,
        spawnError: this.spawnError,
        stderr: this.stderr,
      })
    ) {
      commitManagedSessionRestoreSuppression(
        this.plan.managedSessionRestoreOptions,
        this.undecidedRestoreSuppressed,
      );
    }
  }

  private terminateChild(reason: "abort" | "timeout"): void {
    if (this.settled) return;
    if (reason === "abort") {
      this.aborted = true;
    } else {
      this.timedOut = true;
    }
    terminateSpawnedChild(this.child, "SIGTERM");
    this.killTimer = setTimeout(() => {
      terminateSpawnedChild(this.child, "SIGKILL");
    }, 2_000);
  }

  private readonly recordStdinError = (cause: unknown): void => {
    const stdinError = cause instanceof Error ? cause : new Error(String(cause));
    if (isIgnorableStdinErrorCode(errorCode(stdinError))) return;
    this.spawnError ??= stdinError;
  };

  private writeChildStdin(): void {
    const { stdin } = this.plan.options;
    if (this.aborted || this.plan.options.signal?.aborted) {
      this.child.stdin.destroy();
      return;
    }
    try {
      if (stdin) {
        this.child.stdin.write(stdin);
      }
      this.child.stdin.end();
    } catch (error) {
      this.recordStdinError(error);
      this.child.stdin.destroy();
    }
  }
}

async function spawnPlannedAgentBrowserProcess(
  plan: AgentBrowserSpawnPlan,
): Promise<ProcessRunResult> {
  const childEnv = buildAgentBrowserProcessEnv(plan.parentEnv, plan.effectiveEnv);
  const spawnPolicyError = await getPreSpawnPolicyError(
    plan,
    childEnv,
    plan.managedSessionRestoreConfigEnv.AGENT_BROWSER_CONFIG !== undefined,
  );
  if (spawnPolicyError) return refusedBeforeStartResult(spawnPolicyError);
  const undecidedRestoreSuppressed = await resolveUndecidedManagedSessionRestoreSuppression(
    plan.managedSessionRestoreOptions,
  );
  if (plan.options.signal?.aborted) return abortedBeforeStartResult();
  return new Promise<ProcessRunResult>((resolve) => {
    const spawnCommand = buildAgentBrowserSpawnCommand(
      pinAgentBrowserFileAccessDisabled(
        plan.args,
        plan.ownedManagedSessionCompatibilityEnv.AGENT_BROWSER_USER_AGENT,
        plan.preserveAttachedBrowserSession,
      ),
      processPlatform,
      agentBrowserExecutableContext.getStore()?.realPath,
    );
    const child = spawn(spawnCommand.command, spawnCommand.args, {
      cwd: plan.options.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    new AgentBrowserChildRun(plan, child, resolve, undecidedRestoreSuppressed).start();
  });
}

export async function runAgentBrowserProcess(
  options: AgentBrowserProcessOptions,
): Promise<ProcessRunResult> {
  const outcome = await planAgentBrowserProcess(options);
  if ("result" in outcome) return outcome.result;
  return spawnPlannedAgentBrowserProcess(outcome.spawnPlan);
}
