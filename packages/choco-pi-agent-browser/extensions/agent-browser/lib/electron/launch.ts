import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { compile, lit, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";

import {
  fetchCdpJson,
  parseCdpTargets,
  parseCdpVersion,
  type ElectronCdpTarget,
  type ElectronCdpVersion,
} from "./cdp.ts";
import {
  discoverElectronApps,
  inspectElectronAppPath,
  inspectElectronExecutablePath,
  type ElectronAppDiscovery,
} from "./discovery.ts";
import { hasRuntimeType } from "../parsing.ts";
import { createSecureTempDirectory } from "../temp.ts";

export type { ElectronCdpTarget, ElectronCdpVersion } from "./cdp.ts";

export const ELECTRON_LAUNCH_RECORD_VERSION = 1;
export const ELECTRON_LAUNCH_DEFAULT_TIMEOUT_MS = 15_000;
export const ELECTRON_LAUNCH_MAX_TIMEOUT_MS = 120_000;

const DEVTOOLS_ACTIVE_PORT_FILE = "DevToolsActivePort";
export const ELECTRON_PROFILE_DIR_PREFIX = "electron-profile-";
const ELECTRON_DEFAULT_APP_ARGS = [
  "--disable-extensions",
  "--no-first-run",
  "--no-default-browser-check",
] as const;
const ELECTRON_DEVTOOLS_POLL_INTERVAL_MS = 100;

export interface ElectronDevToolsActivePortRead {
  error?: string;
  found: boolean;
  path: string;
  port?: number;
}

export interface ElectronLaunchFailureDiagnostics {
  cdpVersionReached?: boolean;
  devToolsActivePort?: ElectronDevToolsActivePortRead;
  elapsedMs?: number;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  outputCaptured: false;
  pid?: number;
  pidAlive?: boolean;
  port?: number;
  timeoutMs?: number;
  userDataDir?: string;
}

const ElectronLaunchCleanupStateSchema = oneOf(["active", "cleaned", "dead", "failed", "partial"]);
export type ElectronLaunchCleanupState = Static<typeof ElectronLaunchCleanupStateSchema>;
export type ElectronLaunchFailureReason =
  | "aborted"
  | "non-electron-target"
  | "policy-blocked"
  | "port-not-found"
  | "single-instance-conflict"
  | "spawn-error"
  | "timeout";

const ElectronLaunchRecordSchema = obj(
  {
    appName: str(),
    appPath: opt(str()),
    bundleId: opt(str()),
    cleanupState: ElectronLaunchCleanupStateSchema,
    createdAtMs: num(),
    desktopId: opt(str()),
    executablePath: str(),
    launchId: str(),
    launchedByWrapper: lit(true),
    namespace: opt(str()),
    ownerSessionId: opt(str()),
    packageSource: opt(str()),
    pid: opt(num()),
    platform: opt(str()),
    port: num(),
    processGroupId: opt(num()),
    sessionName: opt(str()),
    targetType: opt(oneOf(["any", "page", "webview"])),
    userDataDir: str(),
    version: lit(ELECTRON_LAUNCH_RECORD_VERSION),
    webSocketDebuggerUrl: opt(str()),
  },
  { open: true },
);
export type ElectronLaunchRecord = Static<typeof ElectronLaunchRecordSchema>;

export const isElectronLaunchRecord = compile(ElectronLaunchRecordSchema).check;

export function isElectronLaunchOwnedBy(
  record: ElectronLaunchRecord,
  sessionId: string | undefined,
): boolean {
  return sessionId !== undefined && record.ownerSessionId === sessionId;
}

export interface ElectronPolicyBlock {
  entry?: string;
  list: "allow" | "deny";
  message: string;
}

export interface ElectronLaunchSuccess {
  appArgs: string[];
  child: ChildProcess;
  connectArg: string;
  record: ElectronLaunchRecord;
  target: ElectronAppDiscovery;
  targets: ElectronCdpTarget[];
  version: ElectronCdpVersion;
}

export interface ElectronLaunchFailure {
  appArgs: string[];
  cleanupError?: string;
  diagnostics?: ElectronLaunchFailureDiagnostics;
  error: string;
  policy?: ElectronPolicyBlock;
  reason: ElectronLaunchFailureReason;
  target?: ElectronAppDiscovery;
  userDataDir?: string;
}

export type ElectronLaunchResult =
  | { ok: true; value: ElectronLaunchSuccess }
  | { ok: false; failure: ElectronLaunchFailure };

function isErrnoException(error: Error): error is NodeJS.ErrnoException {
  return !("code" in error) || error.code === undefined || hasRuntimeType(error.code, "string");
}

export interface ResolveElectronTargetOptions {
  appName?: string;
  appPath?: string;
  bundleId?: string;
  executablePath?: string;
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number {
  if (!hasRuntimeType(timeoutMs, "number") || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    return ELECTRON_LAUNCH_DEFAULT_TIMEOUT_MS;
  return Math.min(timeoutMs, ELECTRON_LAUNCH_MAX_TIMEOUT_MS);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function normalizeIdentifier(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function appIdentifiers(app: ElectronAppDiscovery): string[] {
  return [app.name, app.bundleId, app.desktopId, app.appPath, app.executablePath].filter(
    (value): value is string => hasRuntimeType(value, "string") && value.trim().length > 0,
  );
}

function policyEntryMatchesApp(entry: string, app: ElectronAppDiscovery): boolean {
  const normalizedEntry = normalizeIdentifier(entry);
  if (!normalizedEntry) return false;
  return appIdentifiers(app).some((identifier) =>
    identifier.toLowerCase().includes(normalizedEntry),
  );
}

export function evaluateElectronLaunchPolicy(options: {
  allow?: string[];
  deny?: string[];
  target: ElectronAppDiscovery;
}): ElectronPolicyBlock | undefined {
  const denyEntry = options.deny?.find((entry) => policyEntryMatchesApp(entry, options.target));
  if (denyEntry) {
    return {
      entry: denyEntry,
      list: "deny",
      message: `Electron launch blocked by caller deny policy: ${denyEntry}`,
    };
  }
  if (options.allow && options.allow.length > 0) {
    const allowEntry = options.allow.find((entry) => policyEntryMatchesApp(entry, options.target));
    if (!allowEntry) {
      return {
        list: "allow",
        message:
          "Electron launch blocked because the resolved app did not match caller allow policy.",
      };
    }
  }
  return undefined;
}

export async function resolveElectronLaunchTarget(
  options: ResolveElectronTargetOptions,
): Promise<ElectronAppDiscovery | undefined> {
  if (options.appPath) return inspectElectronAppPath(options.appPath);
  if (options.executablePath) return inspectElectronExecutablePath(options.executablePath);
  const query = options.bundleId ?? options.appName;
  const discovery = await discoverElectronApps({ maxResults: 200, query });
  if (options.bundleId) {
    const normalizedBundleId = normalizeIdentifier(options.bundleId);
    return discovery.apps.find((app) => normalizeIdentifier(app.bundleId) === normalizedBundleId);
  }
  if (options.appName) {
    const normalizedName = normalizeIdentifier(options.appName);
    return (
      discovery.apps.find((app) => normalizeIdentifier(app.name) === normalizedName) ??
      discovery.apps[0]
    );
  }
  return undefined;
}

function targetMatchesType(
  target: ElectronCdpTarget,
  targetType: "any" | "page" | "webview" | undefined,
): boolean {
  return targetType === undefined || targetType === "any" || target.type === targetType;
}

function selectElectronConnectArg(options: {
  port: number;
  targets: ElectronCdpTarget[];
  targetType?: "any" | "page" | "webview";
  version: ElectronCdpVersion;
}): string {
  const targetWebSocket = options.targets.find(
    (target) => targetMatchesType(target, options.targetType) && target.webSocketDebuggerUrl,
  )?.webSocketDebuggerUrl;
  return targetWebSocket ?? options.version.webSocketDebuggerUrl ?? String(options.port);
}

async function readDevToolsActivePort(
  userDataDir: string,
): Promise<ElectronDevToolsActivePortRead> {
  const path = `${userDataDir}/${DEVTOOLS_ACTIVE_PORT_FILE}`;
  try {
    const text = await readFile(path, "utf8");
    const [portLine] = text.split(/\r?\n/);
    const port = Number(portLine?.trim());
    const validPort = Number.isSafeInteger(port) && port > 0 && port <= 65_535;
    const result: ElectronDevToolsActivePortRead = {
      found: true,
      path,
      port: validPort ? port : undefined,
    };
    if (!validPort) result.error = "DevToolsActivePort did not contain a valid TCP port.";
    return result;
  } catch (error) {
    const code = error instanceof Error && isErrnoException(error) ? error.code : undefined;
    return {
      error:
        code && code !== "ENOENT"
          ? `${code}: ${error instanceof Error ? error.message : String(error)}`
          : undefined,
      found: false,
      path,
    };
  }
}

async function pollDevToolsActivePort(options: {
  deadlineMs: number;
  getChildExit: () => { code: number | null; signal: NodeJS.Signals | null };
  getSpawnError: () => Error | undefined;
  signal?: AbortSignal;
  userDataDir: string;
}): Promise<{
  devToolsActivePort?: ElectronDevToolsActivePortRead;
  failure?: ElectronLaunchFailureReason;
  port?: number;
  spawnError?: Error;
}> {
  let devToolsActivePort: ElectronDevToolsActivePortRead | undefined;
  while (Date.now() <= options.deadlineMs) {
    if (options.signal?.aborted) return { devToolsActivePort, failure: "aborted" };
    const spawnError = options.getSpawnError();
    if (spawnError) return { devToolsActivePort, failure: "spawn-error", spawnError };
    devToolsActivePort = await readDevToolsActivePort(options.userDataDir);
    if (devToolsActivePort.port) return { devToolsActivePort, port: devToolsActivePort.port };
    const exit = options.getChildExit();
    if (exit.code !== null || exit.signal !== null) {
      return {
        devToolsActivePort,
        failure: exit.code === 0 ? "single-instance-conflict" : "spawn-error",
      };
    }
    await sleep(ELECTRON_DEVTOOLS_POLL_INTERVAL_MS, options.signal);
  }
  return { devToolsActivePort, failure: "timeout" };
}

interface ElectronCdpMetadata {
  targets: ElectronCdpTarget[];
  version: ElectronCdpVersion;
}

async function pollCdpMetadata(
  port: number,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{
  aborted: boolean;
  metadata?: ElectronCdpMetadata;
}> {
  while (Date.now() <= deadlineMs) {
    if (signal?.aborted) return { aborted: true };
    const version = parseCdpVersion(
      await fetchCdpJson(`http://127.0.0.1:${port}/json/version`, signal),
    );
    if (signal?.aborted) return { aborted: true };
    if (version) {
      const targets = parseCdpTargets(
        await fetchCdpJson(`http://127.0.0.1:${port}/json/list`, signal),
      );
      return signal?.aborted
        ? { aborted: true }
        : { aborted: false, metadata: { targets, version } };
    }
    await sleep(ELECTRON_DEVTOOLS_POLL_INTERVAL_MS, signal);
  }
  return { aborted: false };
}

function buildLaunchArgs(userDataDir: string, appArgs: string[]): string[] {
  return [
    ...appArgs,
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    ...ELECTRON_DEFAULT_APP_ARGS,
  ];
}

async function waitForLaunchChildExit(child: ChildProcess, deadlineMs: number): Promise<boolean> {
  while (Date.now() <= deadlineMs) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    await sleep(50);
  }
  return child.exitCode !== null || child.signalCode !== null;
}

function isLaunchChildPidAlive(child: ChildProcess): boolean | undefined {
  if (!child.pid) return undefined;
  if (child.exitCode !== null || child.signalCode !== null) return false;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && isErrnoException(error) && error.code === "EPERM";
  }
}

async function terminateLaunchChild(child: ChildProcess): Promise<string | undefined> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return undefined;
  try {
    child.kill("SIGTERM");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (await waitForLaunchChildExit(child, Date.now() + 1_000)) return undefined;
  try {
    child.kill("SIGKILL");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (await waitForLaunchChildExit(child, Date.now() + 1_000)) return undefined;
  return `PID ${child.pid} remained alive after failed Electron launch cleanup.`;
}

function buildLaunchRecord(options: {
  createdAtMs: number;
  pid?: number;
  port: number;
  target: ElectronAppDiscovery;
  targetType?: "any" | "page" | "webview";
  userDataDir: string;
  version: ElectronCdpVersion;
}): ElectronLaunchRecord {
  return {
    appName: options.target.name,
    appPath: options.target.appPath,
    bundleId: options.target.bundleId,
    cleanupState: "active",
    createdAtMs: options.createdAtMs,
    desktopId: options.target.desktopId,
    executablePath: options.target.executablePath,
    launchId: `electron-${randomUUID()}`,
    launchedByWrapper: true,
    packageSource: options.target.packageSource,
    pid: options.pid,
    platform: options.target.platform,
    port: options.port,
    processGroupId: process.platform === "win32" ? undefined : options.pid,
    targetType: options.targetType,
    userDataDir: options.userDataDir,
    version: ELECTRON_LAUNCH_RECORD_VERSION,
    webSocketDebuggerUrl: options.version.webSocketDebuggerUrl,
  };
}

function launchFailureMessage(
  reason: ElectronLaunchFailureReason,
  target: ElectronAppDiscovery | undefined,
  detail?: string,
): string {
  const label = target ? `${target.name} (${target.appPath ?? target.executablePath})` : "target";
  switch (reason) {
    case "aborted":
      return `Electron launch was aborted${target ? ` before ${label} finished starting` : " before the app started"}.`;
    case "non-electron-target":
      return `Electron launch rejected: ${label} does not have Electron framework evidence.`;
    case "policy-blocked":
      return detail ?? `Electron launch blocked by caller policy for ${label}.`;
    case "single-instance-conflict":
      return `Electron launch did not expose a debug port for ${label}; the app may already be running as a single-instance Electron app. Quit the running app and retry.`;
    case "port-not-found":
      return `Electron launch found a DevToolsActivePort for ${label}, but /json/version never returned a valid CDP payload.`;
    case "spawn-error":
      return `Electron launch failed while starting ${label}${detail ? `: ${detail}` : "."}`;
    case "timeout":
      return `Electron launch timed out waiting for DevToolsActivePort for ${label}.`;
    default: {
      const unhandledReason: never = reason;
      return unhandledReason;
    }
  }
}

interface ElectronLaunchOptions {
  allow?: string[];
  appArgs?: string[];
  deny?: string[];
  appName?: string;
  appPath?: string;
  bundleId?: string;
  executablePath?: string;
  targetType?: "any" | "page" | "webview";
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface LaunchedElectronProcess {
  child: ChildProcess;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  spawnError: Error | undefined;
}

interface ElectronLaunchAttempt {
  appArgs: string[];
  launched: LaunchedElectronProcess;
  startedAtMs: number;
  target: ElectronAppDiscovery;
  timeoutMs: number;
  userDataDir: string;
}

interface FailureDiagnosticOptions {
  cdpVersionReached?: boolean;
  devToolsActivePort?: ElectronDevToolsActivePortRead;
  port?: number;
}

function launchFailure(failure: ElectronLaunchFailure): ElectronLaunchResult {
  return { ok: false, failure };
}

async function abortAfterProfileCreated(
  appArgs: string[],
  target: ElectronAppDiscovery,
  userDataDir: string,
): Promise<ElectronLaunchResult> {
  let cleanupError: string | undefined;
  try {
    await rm(userDataDir, { force: true, recursive: true });
  } catch (error) {
    cleanupError = error instanceof Error ? error.message : String(error);
  }
  return launchFailure({
    appArgs,
    cleanupError,
    error: launchFailureMessage("aborted", target),
    reason: "aborted",
    target,
    userDataDir,
  });
}

function spawnElectronProcess(
  target: ElectronAppDiscovery,
  userDataDir: string,
  appArgs: string[],
): LaunchedElectronProcess {
  const args = buildLaunchArgs(userDataDir, appArgs);
  const child = spawn(target.executablePath, args, {
    cwd: dirname(target.executablePath),
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  const launched: LaunchedElectronProcess = {
    child,
    exitCode: null,
    exitSignal: null,
    spawnError: undefined,
  };
  child.once("error", (error) => {
    launched.spawnError = error;
  });
  child.once("exit", (code, signal) => {
    launched.exitCode = code;
    launched.exitSignal = signal;
  });
  child.unref();
  return launched;
}

function buildFailureDiagnostics(
  attempt: ElectronLaunchAttempt,
  options: FailureDiagnosticOptions = {},
): ElectronLaunchFailureDiagnostics {
  const { launched } = attempt;
  return {
    cdpVersionReached: options.cdpVersionReached,
    devToolsActivePort: options.devToolsActivePort,
    elapsedMs: Math.max(0, Date.now() - attempt.startedAtMs),
    exitCode: launched.exitCode,
    exitSignal: launched.exitSignal,
    outputCaptured: false,
    pid: launched.child.pid,
    pidAlive: isLaunchChildPidAlive(launched.child),
    port: options.port ?? options.devToolsActivePort?.port,
    timeoutMs: attempt.timeoutMs,
    userDataDir: attempt.userDataDir,
  };
}

async function failLaunchAttempt(
  attempt: ElectronLaunchAttempt,
  reason: ElectronLaunchFailureReason,
  detail?: string,
  diagnosticOptions?: FailureDiagnosticOptions,
): Promise<ElectronLaunchResult> {
  const diagnostics = buildFailureDiagnostics(attempt, diagnosticOptions);
  const processCleanupError = await terminateLaunchChild(attempt.launched.child);
  let profileCleanupError: string | undefined;
  try {
    await rm(attempt.userDataDir, { force: true, recursive: true });
  } catch (error) {
    profileCleanupError = error instanceof Error ? error.message : String(error);
  }
  const cleanupError =
    [processCleanupError, profileCleanupError]
      .filter((value): value is string => value !== undefined)
      .join("; ") || undefined;
  return launchFailure({
    appArgs: attempt.appArgs,
    cleanupError,
    diagnostics,
    error: launchFailureMessage(reason, attempt.target, detail),
    reason,
    target: attempt.target,
    userDataDir: attempt.userDataDir,
  });
}

function buildLaunchSuccess(
  attempt: ElectronLaunchAttempt,
  port: number,
  metadata: ElectronCdpMetadata,
  targetType: ElectronLaunchOptions["targetType"],
): ElectronLaunchResult {
  const record = buildLaunchRecord({
    createdAtMs: Date.now(),
    pid: attempt.launched.child.pid,
    port,
    target: attempt.target,
    targetType,
    userDataDir: attempt.userDataDir,
    version: metadata.version,
  });
  const connectArg = selectElectronConnectArg({
    port,
    targets: metadata.targets,
    targetType,
    version: metadata.version,
  });
  return {
    ok: true,
    value: {
      appArgs: attempt.appArgs,
      child: attempt.launched.child,
      connectArg,
      record,
      target: attempt.target,
      targets: metadata.targets,
      version: metadata.version,
    },
  };
}

async function connectToLaunchedElectron(
  attempt: ElectronLaunchAttempt,
  deadlineMs: number,
  options: ElectronLaunchOptions,
): Promise<ElectronLaunchResult> {
  const { launched } = attempt;
  const portResult = await pollDevToolsActivePort({
    deadlineMs,
    getChildExit: () => ({ code: launched.exitCode, signal: launched.exitSignal }),
    getSpawnError: () => launched.spawnError,
    signal: options.signal,
    userDataDir: attempt.userDataDir,
  });
  if (!portResult.port) {
    return failLaunchAttempt(
      attempt,
      portResult.failure ?? "timeout",
      portResult.spawnError?.message,
      {
        devToolsActivePort: portResult.devToolsActivePort,
      },
    );
  }
  const metadataResult = await pollCdpMetadata(portResult.port, deadlineMs, options.signal);
  if (metadataResult.aborted)
    return failLaunchAttempt(attempt, "aborted", undefined, {
      devToolsActivePort: portResult.devToolsActivePort,
      port: portResult.port,
    });
  if (!metadataResult.metadata) {
    return failLaunchAttempt(attempt, "port-not-found", undefined, {
      cdpVersionReached: false,
      devToolsActivePort: portResult.devToolsActivePort,
      port: portResult.port,
    });
  }
  return buildLaunchSuccess(attempt, portResult.port, metadataResult.metadata, options.targetType);
}

export async function launchElectronApp(
  options: ElectronLaunchOptions,
): Promise<ElectronLaunchResult> {
  const appArgs = options.appArgs ?? [];
  if (options.signal?.aborted)
    return launchFailure({
      appArgs,
      error: launchFailureMessage("aborted", undefined),
      reason: "aborted",
    });
  const target = await resolveElectronLaunchTarget(options);
  if (options.signal?.aborted)
    return launchFailure({
      appArgs,
      error: launchFailureMessage("aborted", target),
      reason: "aborted",
      target,
    });
  if (!target) {
    return launchFailure({
      appArgs,
      error: launchFailureMessage("non-electron-target", undefined),
      reason: "non-electron-target",
    });
  }

  const policy = evaluateElectronLaunchPolicy({ allow: options.allow, deny: options.deny, target });
  if (policy) {
    return launchFailure({
      appArgs,
      error: launchFailureMessage("policy-blocked", target, policy.message),
      policy,
      reason: "policy-blocked",
      target,
    });
  }

  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + timeoutMs;
  const userDataDir = await createSecureTempDirectory(ELECTRON_PROFILE_DIR_PREFIX);
  if (options.signal?.aborted) return abortAfterProfileCreated(appArgs, target, userDataDir);
  const launched = spawnElectronProcess(target, userDataDir, appArgs);
  return connectToLaunchedElectron(
    { appArgs, launched, startedAtMs, target, timeoutMs, userDataDir },
    deadlineMs,
    options,
  );
}
