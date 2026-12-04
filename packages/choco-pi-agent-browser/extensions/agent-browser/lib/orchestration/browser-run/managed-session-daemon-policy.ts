import { rm } from "node:fs/promises";

import {
  acquireManagedSessionPolicyLock,
  type ManagedSessionPolicyLock,
} from "../../managed-session-policy-lock.ts";
import {
  type ManagedSessionRestoreState,
  type OwnedManagedSessionContext,
  pruneOwnedManagedSessionRestoreSnapshots,
  resolveExplicitAutosaveInterval,
} from "../../managed-session-restore.ts";
import { isManagedSessionRestoreKey } from "../../managed-session-storage.ts";
import { hasRuntimeType, isRecord, type RuntimeValue } from "../../parsing.ts";
import { getAgentBrowserProcessEnvironment } from "../../process-environment.ts";
import { runAgentBrowserProcess } from "../../process.ts";
import { getAgentBrowserErrorText, parseAgentBrowserEnvelope } from "../../results/envelope.ts";
import { redactInvocationArgs } from "../../runtime.ts";

const MANAGED_SESSION_DAEMON_INSPECTION_TIMEOUT_MS = 35_000;
const RUNNING_HEADED_AUTOSAVE_POLICY_CHANGE_ERROR =
  'AGENT_BROWSER_AUTOSAVE_INTERVAL_MS cannot change a running wrapper-owned headed session\'s launch-time periodic autosave interval. Close that session first, then retry with session_mode: "fresh" so the new daemon starts with the requested interval.';

export function getRunningHeadedAutosavePolicyChangeError(
  recordedInterval: string | undefined,
  closeCommand = false,
): string | undefined {
  const explicitInterval = resolveExplicitAutosaveInterval(
    getAgentBrowserProcessEnvironment().AGENT_BROWSER_AUTOSAVE_INTERVAL_MS,
  );
  return recordedInterval !== undefined &&
    !closeCommand &&
    explicitInterval !== undefined &&
    explicitInterval !== recordedInterval
    ? RUNNING_HEADED_AUTOSAVE_POLICY_CHANGE_ERROR
    : undefined;
}

function getHeadedManagedAutosaveEnv(interval: string | undefined): NodeJS.ProcessEnv | undefined {
  return interval !== undefined ? { AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: interval } : undefined;
}

export type ManagedSessionDaemonInspection =
  | { restoreKey: string | null; status: "active" }
  | { status: "inactive" | "missing-binary" | "unknown" };

type ActiveManagedSessionDaemon = Extract<ManagedSessionDaemonInspection, { status: "active" }>;
type AgentBrowserProcessResult = Awaited<ReturnType<typeof runAgentBrowserProcess>>;

interface ManagedSessionDaemonPolicy {
  daemonStatus?: ManagedSessionDaemonInspection["status"];
  error?: string;
  lock?: ManagedSessionPolicyLock;
}

interface ManagedSessionCloseOptions {
  cwd: string;
  headedManagedAutosaveInterval?: string;
  namespace?: string;
  policyLock?: ManagedSessionPolicyLock;
  preserveAttachedBrowserSession?: boolean;
  restoreState: ManagedSessionRestoreState;
  sessionName: string;
  timeoutMs: number;
}

interface ManagedSessionCloseResources {
  stdoutSpillPath?: string;
}

const UNKNOWN_DAEMON: ManagedSessionDaemonInspection = { status: "unknown" };
const POLICY_LOCK_UNAVAILABLE_ERROR =
  "Managed-session policy coordination is unavailable or busy. Retry after the current operation finishes, repair the private policy-lock directory, and on POSIX verify that /bin/ps or /usr/bin/ps is available.";
const CLOSE_POLICY_LOCK_UNAVAILABLE_ERROR =
  "Managed-session policy coordination is unavailable or busy; cleanup did not run. Retry after the current operation finishes or repair the private policy-lock directory.";
const DAEMON_POLICY_UNVERIFIED_ERROR =
  'The wrapper could not verify this managed session\'s live daemon restore policy. Retry, close that session, or use session_mode: "fresh".';
const DAEMON_POLICY_MISMATCH_ERROR = [
  "This wrapper-owned session's live daemon does not match the requested managed-restore policy.",
  'Close that session first, retry with session_mode: "fresh", or use a distinct explicit --session.',
].join(" ");

function classifyDaemonProcessFailure(
  processResult: AgentBrowserProcessResult,
): ManagedSessionDaemonInspection | undefined {
  if (isRecord(processResult.spawnError) && processResult.spawnError.code === "ENOENT")
    return { status: "missing-binary" };
  if (processResult.aborted || processResult.spawnError || processResult.exitCode !== 0)
    return UNKNOWN_DAEMON;
  return undefined;
}

async function readDaemonSessionInfo(processResult: AgentBrowserProcessResult) {
  const parsed = await parseAgentBrowserEnvelope({
    stdout: processResult.stdout,
    stdoutPath: processResult.stdoutSpillPath,
  });
  return parsed.parseError || parsed.envelope?.success === false
    ? undefined
    : parsed.envelope?.data;
}

function classifyDaemonRestoreKey(restoreKey: RuntimeValue): ManagedSessionDaemonInspection {
  if (hasRuntimeType(restoreKey, "string") && restoreKey.length > 0)
    return { restoreKey, status: "active" };
  return restoreKey === null ? { restoreKey: null, status: "active" } : UNKNOWN_DAEMON;
}

function classifyDaemonSessionInfo(
  data: Awaited<ReturnType<typeof readDaemonSessionInfo>>,
): ManagedSessionDaemonInspection {
  if (!isRecord(data) || !hasRuntimeType(data.active, "boolean")) return UNKNOWN_DAEMON;
  if (!data.active) return { status: "inactive" };
  if (!isRecord(data.runtime)) return UNKNOWN_DAEMON;
  return classifyDaemonRestoreKey(data.runtime.restoreKey);
}

async function removeStdoutSpill(stdoutSpillPath: string | undefined): Promise<void> {
  if (stdoutSpillPath) await rm(stdoutSpillPath, { force: true }).catch(() => undefined);
}

export async function inspectManagedSessionDaemon(options: {
  cwd: string;
  allowManagedSessionTarget?: boolean;
  headedManagedAutosaveInterval?: string;
  namespace?: string;
  preserveAttachedBrowserSession?: boolean;
  sessionName: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ManagedSessionDaemonInspection> {
  const processResult = await runAgentBrowserProcess({
    allowManagedSessionTarget: options.allowManagedSessionTarget,
    args: [
      "--json",
      "--namespace",
      options.namespace ?? "",
      "--session",
      options.sessionName,
      "session",
      "info",
    ],
    cwd: options.cwd,
    env: getHeadedManagedAutosaveEnv(options.headedManagedAutosaveInterval),
    preserveAttachedBrowserSession: options.preserveAttachedBrowserSession,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? MANAGED_SESSION_DAEMON_INSPECTION_TIMEOUT_MS,
  });
  try {
    return (
      classifyDaemonProcessFailure(processResult) ??
      classifyDaemonSessionInfo(await readDaemonSessionInfo(processResult))
    );
  } finally {
    await removeStdoutSpill(processResult.stdoutSpillPath);
  }
}

function recordActiveDaemonRestoreKey(
  context: OwnedManagedSessionContext,
  daemon: ActiveManagedSessionDaemon,
): void {
  context.restoreState.recordDaemonRestoreKey(
    context.sessionName,
    context.namespace,
    daemon.restoreKey,
  );
}

function getRequestedDaemonRestoreKey(
  context: OwnedManagedSessionContext,
  stickyDisabled: boolean,
): OwnedManagedSessionContext["expectedDaemonRestoreKey"] {
  if (context.restoreDecision !== "enabled" || !stickyDisabled)
    return context.expectedDaemonRestoreKey;
  return context.restoreState.getDaemonRestoreKey(context.sessionName, context.namespace) ?? null;
}

function daemonMatchesRequestedRestorePolicy(
  context: OwnedManagedSessionContext,
  daemon: ActiveManagedSessionDaemon,
): boolean {
  const { namespace, restoreState, sessionName } = context;
  const stickyDisabled = restoreState.isDisabled(sessionName, namespace);
  const restoreDisabledPolicyNeedsProvenance =
    stickyDisabled || context.restoreDecision !== "enabled";
  if (
    restoreDisabledPolicyNeedsProvenance &&
    !restoreState.hasDaemonRestoreKey(sessionName, namespace)
  )
    return false;
  return daemon.restoreKey === getRequestedDaemonRestoreKey(context, stickyDisabled);
}

function settleClosingDaemonPolicy(
  context: OwnedManagedSessionContext,
  daemon: ManagedSessionDaemonInspection,
  lock: ManagedSessionPolicyLock,
): ManagedSessionDaemonPolicy {
  if (daemon.status === "active") recordActiveDaemonRestoreKey(context, daemon);
  return { daemonStatus: daemon.status, lock };
}

function settleReusedDaemonPolicy(
  context: OwnedManagedSessionContext,
  daemon: ManagedSessionDaemonInspection,
  lock: ManagedSessionPolicyLock,
): ManagedSessionDaemonPolicy {
  if (daemon.status === "unknown") return { error: DAEMON_POLICY_UNVERIFIED_ERROR, lock };
  if (daemon.status !== "active") return { daemonStatus: daemon.status, lock };
  if (!daemonMatchesRequestedRestorePolicy(context, daemon))
    return { daemonStatus: daemon.status, error: DAEMON_POLICY_MISMATCH_ERROR, lock };
  recordActiveDaemonRestoreKey(context, daemon);
  return { daemonStatus: daemon.status, lock };
}

export async function acquireOwnedManagedSessionDaemonPolicy(options: {
  context: OwnedManagedSessionContext;
  mode?: "close" | "reuse";
  signal?: AbortSignal;
}): Promise<ManagedSessionDaemonPolicy> {
  const { context, signal } = options;
  if (!context.cwd)
    return { error: "Managed-session policy validation requires the wrapper-owned session cwd." };
  const lock = await acquireManagedSessionPolicyLock({
    namespace: context.namespace,
    sessionName: context.sessionName,
    signal,
  });
  if (!lock) return signal?.aborted ? {} : { error: POLICY_LOCK_UNAVAILABLE_ERROR };
  try {
    const daemon = await inspectManagedSessionDaemon({
      allowManagedSessionTarget: true,
      cwd: context.cwd,
      headedManagedAutosaveInterval: context.headedManagedAutosaveInterval,
      namespace: context.namespace,
      sessionName: context.sessionName,
      signal,
    });
    if (daemon.status === "inactive")
      context.restoreState.forgetDaemonRestoreKey(context.sessionName, context.namespace);
    return options.mode === "close"
      ? settleClosingDaemonPolicy(context, daemon, lock)
      : settleReusedDaemonPolicy(context, daemon, lock);
  } catch (error) {
    await lock.release();
    throw error;
  }
}

function buildManagedSessionCloseArgs(options: ManagedSessionCloseOptions): string[] {
  return [
    ...(options.namespace !== undefined ? ["--namespace", options.namespace] : []),
    "--session",
    options.sessionName,
    "close",
  ];
}

async function resolveOwnedRestoreKeyBeforeClose(
  options: ManagedSessionCloseOptions,
  signal: AbortSignal,
): Promise<string | null> {
  const { namespace, restoreState, sessionName } = options;
  const daemon = await inspectManagedSessionDaemon({
    allowManagedSessionTarget: true,
    cwd: options.cwd,
    headedManagedAutosaveInterval: options.headedManagedAutosaveInterval,
    namespace,
    preserveAttachedBrowserSession: options.preserveAttachedBrowserSession,
    sessionName,
    signal,
    timeoutMs: Math.min(options.timeoutMs, 2_000),
  });
  if (daemon.status === "active")
    restoreState.recordDaemonRestoreKey(sessionName, namespace, daemon.restoreKey);
  const daemonRestoreKey = restoreState.getDaemonRestoreKey(sessionName, namespace);
  return !restoreState.isDisabled(sessionName, namespace) &&
    isManagedSessionRestoreKey(daemonRestoreKey)
    ? daemonRestoreKey
    : null;
}

function closeProcessSucceeded(processResult: AgentBrowserProcessResult): boolean {
  return !processResult.aborted && !processResult.spawnError && processResult.exitCode === 0;
}

async function forgetClosedManagedSession(
  options: ManagedSessionCloseOptions,
  processResult: AgentBrowserProcessResult,
  ownedRestoreKey: string | null,
): Promise<void> {
  const parsed = await parseAgentBrowserEnvelope({
    stdout: processResult.stdout,
    stdoutPath: processResult.stdoutSpillPath,
  });
  const data =
    parsed.envelope?.success === true && isRecord(parsed.envelope.data)
      ? parsed.envelope.data
      : undefined;
  options.restoreState.clear(options.sessionName, options.namespace);
  await pruneOwnedManagedSessionRestoreSnapshots({
    cwd: options.cwd,
    namespace: options.namespace,
    restoreKey: ownedRestoreKey,
    statePath: hasRuntimeType(data?.statePath, "string") ? data.statePath : undefined,
  });
}

async function runOwnedManagedSessionClose(
  options: ManagedSessionCloseOptions,
  signal: AbortSignal,
  resources: ManagedSessionCloseResources,
): Promise<string | undefined> {
  const ownedRestoreKey = await resolveOwnedRestoreKeyBeforeClose(options, signal);
  const closeArgs = buildManagedSessionCloseArgs(options);
  const processResult = await runAgentBrowserProcess({
    args: closeArgs,
    cwd: options.cwd,
    env: {
      AGENT_BROWSER_JSON: "1",
      ...getHeadedManagedAutosaveEnv(options.headedManagedAutosaveInterval),
    },
    managedSessionRestoreState: options.restoreState,
    ownedManagedSession: true,
    preserveAttachedBrowserSession: options.preserveAttachedBrowserSession,
    signal,
  });
  resources.stdoutSpillPath = processResult.stdoutSpillPath;
  if (closeProcessSucceeded(processResult))
    await forgetClosedManagedSession(options, processResult, ownedRestoreKey);
  return getAgentBrowserErrorText({
    aborted: processResult.aborted,
    command: "close",
    effectiveArgs: redactInvocationArgs(closeArgs),
    exitCode: processResult.exitCode,
    plainTextInspection: false,
    spawnError: processResult.spawnError,
    stderr: processResult.stderr,
    timedOut: processResult.timedOut,
    timeoutMs: processResult.timeoutMs,
  });
}

export async function closeManagedSession(
  options: ManagedSessionCloseOptions,
): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs);
  const policyLock =
    options.policyLock ??
    (await acquireManagedSessionPolicyLock({
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: controller.signal,
      timeoutMs: Math.min(options.timeoutMs, 1_000),
    }));
  if (!policyLock) {
    clearTimeout(timer);
    return CLOSE_POLICY_LOCK_UNAVAILABLE_ERROR;
  }
  const resources: ManagedSessionCloseResources = {};
  try {
    return await runOwnedManagedSessionClose(options, controller.signal, resources);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
    await removeStdoutSpill(resources.stdoutSpillPath);
    if (!options.policyLock) await policyLock.release();
  }
}
