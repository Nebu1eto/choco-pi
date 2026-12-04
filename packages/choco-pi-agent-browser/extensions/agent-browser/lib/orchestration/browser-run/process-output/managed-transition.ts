import {
  getAgentBrowserSessionIdentityKey,
  isAgentBrowserSessionIdentityKeyInNamespace,
} from "../../../argv-grammar.ts";
import { isCloseCommand, isOpenNavigationCommand } from "../../../command-taxonomy.ts";
import { pruneOwnedManagedSessionRestoreSnapshots } from "../../../managed-session-restore.ts";
import { isManagedSessionRestoreKey } from "../../../managed-session-storage.ts";
import { hasRuntimeType, isRecord, isRuntimeArray } from "../../../parsing.ts";
import type { AgentBrowserEnvelope } from "../../../results/contracts.ts";
import { resolveManagedSessionState, type OpenResultTabCorrection } from "../../../runtime.ts";
import {
  closeManagedSession,
  inspectManagedSessionDaemon,
} from "../managed-session-daemon-policy.ts";
import { buildManagedSessionOutcome, getSessionContextKey } from "../session-state.ts";
import type { AboutBlankSessionMismatch } from "../types.ts";
import type { CommandDiagnostics } from "./command-diagnostics.ts";
import type { BatchCloseFacts, ProcessOutcomeFacts } from "./envelope.ts";
import type { AllowedDomainsViolation } from "./page-target.ts";
import {
  forgetSessionRouting,
  rotateToFreshManagedSession,
  type OutputRun,
} from "./run-context.ts";

export interface PriorManagedSession {
  active: boolean;
  cwd: string;
  headedAutosaveInterval: string | undefined;
  key: string;
  name: string;
  namespace: string | undefined;
}

export interface ManagedTransitionInputs {
  aboutBlankSessionMismatch: AboutBlankSessionMismatch | undefined;
  allowedDomainsViolation: AllowedDomainsViolation | undefined;
  batchClose: BatchCloseFacts;
  closeAllApplied: boolean;
  openResultTabCorrection: OpenResultTabCorrection | undefined;
  processOutcome: ProcessOutcomeFacts;
  timeoutPartialProgress: CommandDiagnostics["timeoutPartialProgress"];
}

export interface ManagedTransition {
  commandClosesSession: boolean;
  prior: PriorManagedSession;
  replacedManagedSessionName: string | undefined;
}

interface CloseTargets {
  closeCommandSucceeded: boolean;
  commandClosesSession: boolean;
  managedCloseSessionName: string | undefined;
}

function capturePriorManagedSession(run: OutputRun): PriorManagedSession {
  const { tracked } = run;
  const name = tracked.managedSessionName;
  const namespace = tracked.managedSessionNamespace;
  return {
    active: tracked.managedSessionActive,
    cwd: tracked.managedSessionCwd,
    headedAutosaveInterval: tracked.managedSessionHeadedAutosaveInterval,
    key: getSessionContextKey(name, namespace) ?? name,
    name,
    namespace,
  };
}

function closeAllClosesPriorManagedSession(
  run: OutputRun,
  prior: PriorManagedSession,
  inputs: ManagedTransitionInputs,
): boolean {
  const closeAllTargetsPriorManagedSession =
    inputs.closeAllApplied &&
    prior.active &&
    isAgentBrowserSessionIdentityKeyInNamespace(prior.key, run.plan.namespace);
  const closeAllRetainsPriorManagedSession =
    closeAllTargetsPriorManagedSession &&
    inputs.batchClose.nestedBatchRemainsActive &&
    run.sessionStateKey === prior.key;
  return closeAllTargetsPriorManagedSession && !closeAllRetainsPriorManagedSession;
}

function resolveCloseTargets(
  run: OutputRun,
  prior: PriorManagedSession,
  inputs: ManagedTransitionInputs,
): CloseTargets {
  const { plan } = run;
  const { nestedBatchClosed } = inputs.batchClose;
  const closesPriorByCloseAll = closeAllClosesPriorManagedSession(run, prior, inputs);
  const closeCommand = isCloseCommand(run.command);
  const closeCommandSucceeded =
    (closeCommand && run.succeeded) || nestedBatchClosed || closesPriorByCloseAll;
  const closesPriorSessionByName =
    closeCommandSucceeded && plan.sessionName === prior.name && plan.namespace === prior.namespace;
  let managedCloseSessionName = plan.managedSessionName;
  if (closesPriorSessionByName) managedCloseSessionName = plan.sessionName;
  if (closesPriorByCloseAll) managedCloseSessionName = prior.name;
  return {
    closeCommandSucceeded,
    commandClosesSession: closeCommand || nestedBatchClosed || closesPriorByCloseAll,
    managedCloseSessionName,
  };
}

function batchStartedManagedBrowser(data: AgentBrowserEnvelope["data"]): boolean {
  if (!isRuntimeArray(data)) return false;
  return data.some((entry) => {
    if (!isRecord(entry) || entry.success !== true || !isRuntimeArray(entry.command)) return false;
    const command = hasRuntimeType(entry.command[0], "string") ? entry.command[0] : undefined;
    return (
      command === "connect" ||
      command === "goto" ||
      command === "navigate" ||
      isOpenNavigationCommand(command)
    );
  });
}

function isFreshBatchRun(run: OutputRun): boolean {
  return run.prepared.sessionMode === "fresh" && run.command === "batch";
}

function failedFreshRunTargetsManagedSession(run: OutputRun): boolean {
  return (
    !run.succeeded &&
    run.prepared.sessionMode === "fresh" &&
    run.plan.managedSessionName === run.plan.sessionName
  );
}

function hasRecoverableFreshLaunch(run: OutputRun, inputs: ManagedTransitionInputs): boolean {
  const { processOutcome } = inputs;
  const policyBlockedFreshManagedSession =
    inputs.allowedDomainsViolation !== undefined &&
    run.prepared.sessionMode === "fresh" &&
    run.plan.managedSessionName === run.plan.sessionName;
  const postLaunchBatchFailure =
    !run.succeeded &&
    processOutcome.processSucceeded &&
    processOutcome.parseSucceeded &&
    isFreshBatchRun(run) &&
    batchStartedManagedBrowser(run.envelope?.data);
  const postLaunchTimeoutWithPage =
    !run.succeeded &&
    run.processResult.timedOut &&
    isFreshBatchRun(run) &&
    inputs.timeoutPartialProgress?.liveUrlRecovered === true;
  return policyBlockedFreshManagedSession || postLaunchBatchFailure || postLaunchTimeoutWithPage;
}

async function inspectFailedFreshDaemon(run: OutputRun): Promise<boolean> {
  const { plan, processResult, prepared } = run;
  const failedFreshSessionMayHaveStarted =
    (processResult.agentBrowserStarted ||
      (!processResult.aborted && processResult.spawnError === undefined)) &&
    failedFreshRunTargetsManagedSession(run);
  if (!failedFreshSessionMayHaveStarted || !plan.sessionName) return false;
  const failedFreshDaemon = await inspectManagedSessionDaemon({
    cwd: run.cwd,
    headedManagedAutosaveInterval:
      prepared.ownedManagedSessionContext?.headedManagedAutosaveInterval,
    namespace: plan.namespace,
    sessionName: plan.sessionName,
    timeoutMs: Math.min(run.input.implicitSessionCloseTimeoutMs, 2_000),
  });
  if (failedFreshDaemon.status === "active")
    run.state.managedSessionRestoreState.recordDaemonRestoreKey(
      plan.sessionName,
      plan.namespace,
      failedFreshDaemon.restoreKey,
    );
  return failedFreshDaemon.status !== "inactive";
}

async function resolveManagedTransitionSucceeded(
  run: OutputRun,
  inputs: ManagedTransitionInputs,
): Promise<boolean> {
  const recoverableFreshLaunch = hasRecoverableFreshLaunch(run, inputs);
  const postLaunchFreshFailure = await inspectFailedFreshDaemon(run);
  const { nestedBatchClosed, nestedBatchRemainsActive } = inputs.batchClose;
  return (
    run.succeeded ||
    nestedBatchClosed ||
    nestedBatchRemainsActive ||
    recoverableFreshLaunch ||
    postLaunchFreshFailure
  );
}

function executionTargetsManagedSession(run: OutputRun): boolean {
  const { plan, tracked } = run;
  return (
    plan.sessionName !== undefined &&
    plan.sessionName.length > 0 &&
    getAgentBrowserSessionIdentityKey(plan.sessionName, plan.namespace) ===
      getAgentBrowserSessionIdentityKey(tracked.managedSessionName, tracked.managedSessionNamespace)
  );
}

function updateManagedSessionLaunchPolicy(run: OutputRun, transitionSucceeded: boolean): void {
  const { prepared, tracked } = run;
  if (!tracked.managedSessionActive) {
    tracked.managedSessionCompatibilityWorkaround = undefined;
    tracked.managedSessionHeadedAutosaveDisabled = false;
    tracked.managedSessionHeadedAutosaveInterval = undefined;
    return;
  }
  if (!transitionSucceeded || !executionTargetsManagedSession(run)) return;
  tracked.managedSessionCompatibilityWorkaround = prepared.compatibilityWorkaround;
  tracked.managedSessionHeadedAutosaveDisabled =
    prepared.ownedManagedSessionContext?.headedManagedAutosaveDisabled === true;
  tracked.managedSessionHeadedAutosaveInterval =
    prepared.ownedManagedSessionContext?.headedManagedAutosaveInterval;
}

type OwnedSnapshotPrune = Parameters<typeof pruneOwnedManagedSessionRestoreSnapshots>[0];

function retireClosedManagedSession(
  run: OutputRun,
  prior: PriorManagedSession,
  closeTargets: CloseTargets,
  rawCloseStatePath: string | undefined,
): OwnedSnapshotPrune | undefined {
  const { managedCloseSessionName } = closeTargets;
  if (
    !closeTargets.closeCommandSucceeded ||
    managedCloseSessionName !== prior.name ||
    run.tracked.managedSessionActive
  )
    return undefined;
  const restoreState = run.state.managedSessionRestoreState;
  const daemonRestoreKey = restoreState.getDaemonRestoreKey(
    managedCloseSessionName,
    prior.namespace,
  );
  const ownedRestoreKey =
    !restoreState.isDisabled(managedCloseSessionName, prior.namespace) &&
    isManagedSessionRestoreKey(daemonRestoreKey)
      ? daemonRestoreKey
      : null;
  restoreState.clear(managedCloseSessionName, prior.namespace);
  rotateToFreshManagedSession(run);
  return {
    cwd: run.cwd,
    namespace: prior.namespace,
    restoreKey: ownedRestoreKey,
    statePath: rawCloseStatePath,
  };
}

function markSessionPinning(run: OutputRun, inputs: ManagedTransitionInputs): void {
  const { sessionStateKey } = run;
  if (!sessionStateKey || !run.succeeded) return;
  if (
    inputs.openResultTabCorrection ||
    run.sessionTabCorrection ||
    inputs.aboutBlankSessionMismatch?.recoveryApplied
  )
    run.sessionPageState.markPinning(sessionStateKey, "drift");
  else if (run.prepared.sessionTabPinningReason === "restore")
    run.sessionPageState.clearRestorePinning(sessionStateKey);
}

async function closeReplacedManagedSession(
  run: OutputRun,
  prior: PriorManagedSession,
  replacedManagedSessionName: string,
): Promise<void> {
  const { state } = run;
  const replacedSessionKey =
    getSessionContextKey(replacedManagedSessionName, prior.namespace) ?? replacedManagedSessionName;
  forgetSessionRouting(run.tracked, replacedSessionKey);
  run.sessionPageState.clearSession(replacedSessionKey);
  const replacedCloseError = await closeManagedSession({
    cwd: prior.cwd,
    headedManagedAutosaveInterval: prior.headedAutosaveInterval,
    namespace: prior.namespace,
    preserveAttachedBrowserSession: state.attachedSessionKeys.has(replacedSessionKey),
    restoreState: state.managedSessionRestoreState,
    sessionName: replacedManagedSessionName,
    timeoutMs: run.input.implicitSessionCloseTimeoutMs,
  });
  const outcome = run.managedSessionOutcome;
  if (outcome)
    run.managedSessionOutcome = {
      ...outcome,
      replacedSessionClosed: !replacedCloseError,
      summary: replacedCloseError
        ? `${outcome.summary} Previous session ${replacedManagedSessionName} remains wrapper-owned because automatic close failed; retry an explicit close.`
        : outcome.summary,
    };
  if (replacedCloseError) return;
  state.attachedSessionKeys.delete(replacedSessionKey);
  state.closedManagedSessionNames.add(replacedSessionKey);
}

function adoptManagedSessionState(
  run: OutputRun,
  prior: PriorManagedSession,
  closeTargets: CloseTargets,
  transitionSucceeded: boolean,
): string | undefined {
  const { plan, prepared, tracked } = run;
  const managedSessionState = resolveManagedSessionState({
    command: closeTargets.commandClosesSession ? "close" : run.command,
    managedSessionName: closeTargets.managedCloseSessionName,
    managedSessionNamespace: plan.namespace,
    priorActive: prior.active,
    priorNamespace: prior.namespace,
    priorSessionName: prior.name,
    succeeded: transitionSucceeded,
  });
  if (!transitionSucceeded && prepared.sessionMode === "fresh" && plan.managedSessionName)
    run.state.managedSessionRestoreState.clear(plan.managedSessionName, plan.namespace);
  tracked.managedSessionActive = managedSessionState.active;
  tracked.managedSessionName = managedSessionState.sessionName;
  tracked.managedSessionNamespace = managedSessionState.namespace;
  return managedSessionState.replacedSessionName;
}

function recordManagedSessionOutcome(
  run: OutputRun,
  prior: PriorManagedSession,
  closeTargets: CloseTargets,
  transition: { replacedManagedSessionName: string | undefined; succeeded: boolean },
): void {
  const { tracked } = run;
  run.managedSessionOutcome = buildManagedSessionOutcome({
    activeAfter: tracked.managedSessionActive,
    activeBefore: prior.active,
    attemptedSessionName: closeTargets.managedCloseSessionName,
    command: closeTargets.commandClosesSession ? "close" : run.command,
    currentSessionName: tracked.managedSessionName,
    currentSessionNamespace: tracked.managedSessionNamespace,
    previousSessionName: prior.name,
    replacedSessionName: transition.replacedManagedSessionName,
    replacedSessionNamespace: prior.namespace,
    sessionMode: run.prepared.sessionMode,
    succeeded: transition.succeeded,
  });
}

function recordManagedSessionLocation(run: OutputRun, transitionSucceeded: boolean): void {
  const { plan, tracked } = run;
  if (!plan.managedSessionName || !transitionSucceeded || !tracked.managedSessionActive) return;
  tracked.managedSessionCwd = run.cwd;
  tracked.managedSessionNamespace = plan.namespace;
}

export async function transitionManagedSession(
  run: OutputRun,
  inputs: ManagedTransitionInputs,
): Promise<ManagedTransition> {
  const prior = capturePriorManagedSession(run);
  const closeTargets = resolveCloseTargets(run, prior, inputs);
  const succeeded = await resolveManagedTransitionSucceeded(run, inputs);
  const replacedManagedSessionName = adoptManagedSessionState(run, prior, closeTargets, succeeded);
  updateManagedSessionLaunchPolicy(run, succeeded);
  const snapshotPrune = retireClosedManagedSession(
    run,
    prior,
    closeTargets,
    inputs.batchClose.rawCloseStatePath,
  );
  recordManagedSessionOutcome(run, prior, closeTargets, { replacedManagedSessionName, succeeded });
  recordManagedSessionLocation(run, succeeded);
  markSessionPinning(run, inputs);
  if (snapshotPrune) await pruneOwnedManagedSessionRestoreSnapshots(snapshotPrune);
  if (replacedManagedSessionName)
    await closeReplacedManagedSession(run, prior, replacedManagedSessionName);
  return {
    commandClosesSession: closeTargets.commandClosesSession,
    prior,
    replacedManagedSessionName,
  };
}
