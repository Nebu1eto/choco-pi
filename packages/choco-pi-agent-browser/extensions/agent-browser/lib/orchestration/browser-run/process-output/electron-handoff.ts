import {
  cleanupElectronLaunchResources,
  type ElectronCleanupResult,
} from "../../../electron/cleanup.ts";
import type { ElectronLaunchRecord, ElectronLaunchSuccess } from "../../../electron/launch.ts";
import { collectElectronHandoff } from "../diagnostics.ts";
import { closeManagedSession } from "../managed-session-daemon-policy.ts";
import { buildManagedSessionOutcome } from "../session-state.ts";
import type { ElectronHandoffSummary } from "../types.ts";
import type { ManagedTransition } from "./managed-transition.ts";
import {
  forgetSessionRouting,
  replaceWithFailure,
  rotateToFreshManagedSession,
  type OutputRun,
} from "./run-context.ts";

export interface ElectronHandoffOutcome {
  electronFailedConnectCleanup: ElectronCleanupResult | undefined;
  electronHandoff: ElectronHandoffSummary | undefined;
  electronLaunchRecord: ElectronLaunchRecord | undefined;
}

interface ElectronAttachment {
  launch: ElectronLaunchSuccess;
  record: ElectronLaunchRecord;
  sessionName: string;
  sessionStateKey: string;
}

function resolveElectronHandoffMode(run: OutputRun): ElectronHandoffSummary["handoff"] {
  const compiledElectron = run.prepared.compiledElectron;
  return compiledElectron?.action === "launch" ? compiledElectron.handoff : "connect";
}

async function collectRunElectronHandoff(
  run: OutputRun,
  sessionName: string,
): Promise<ElectronHandoffSummary> {
  const handoff = resolveElectronHandoffMode(run);
  try {
    return await collectElectronHandoff({
      cwd: run.cwd,
      handoff,
      namespace: run.plan.namespace,
      sessionName,
      signal: run.signal,
    });
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      failureCategory: run.signal?.aborted ? "aborted" : "upstream-error",
      handoff,
    };
  }
}

function trackElectronLaunch(
  run: OutputRun,
  record: ElectronLaunchRecord,
  launch: ElectronLaunchSuccess,
) {
  run.electronLaunchRecords.set(record.launchId, record);
  run.electronChildProcesses.set(record.launchId, launch.child);
}

function untrackElectronLaunch(run: OutputRun, record: ElectronLaunchRecord) {
  run.electronLaunchRecords.delete(record.launchId);
  run.electronChildProcesses.delete(record.launchId);
}

function forgetFailedElectronSession(run: OutputRun, attachment: ElectronAttachment): void {
  const { tracked } = run;
  run.state.closedManagedSessionNames.add(attachment.sessionStateKey);
  forgetSessionRouting(tracked, attachment.sessionStateKey);
  run.sessionPageState.clearSession(attachment.sessionStateKey);
  if (
    tracked.managedSessionName !== attachment.sessionName ||
    tracked.managedSessionNamespace !== run.plan.namespace
  )
    return;
  tracked.managedSessionActive = false;
  rotateToFreshManagedSession(run);
}

function recordFailedElectronOutcome(
  run: OutputRun,
  transition: ManagedTransition,
  sessionName: string,
): void {
  const { prior } = transition;
  run.managedSessionOutcome = buildManagedSessionOutcome({
    activeAfter: run.tracked.managedSessionActive,
    activeBefore: prior.active,
    attemptedSessionName: sessionName,
    command: run.command,
    currentSessionName: run.tracked.managedSessionName,
    currentSessionNamespace: run.tracked.managedSessionNamespace,
    previousSessionName: prior.name,
    replacedSessionName: transition.replacedManagedSessionName,
    replacedSessionNamespace: prior.namespace,
    sessionMode: run.prepared.sessionMode,
    succeeded: false,
  });
}

async function abandonFailedElectronHandoff(
  run: OutputRun,
  attachment: ElectronAttachment,
  transition: ManagedTransition,
): Promise<ElectronCleanupResult> {
  const { input, plan, prepared } = run;
  const closeError = await closeManagedSession({
    cwd: run.cwd,
    headedManagedAutosaveInterval:
      prepared.ownedManagedSessionContext?.headedManagedAutosaveInterval,
    namespace: plan.namespace,
    policyLock: prepared.managedSessionPolicyLock,
    preserveAttachedBrowserSession: input.preserveAttachedBrowserSession,
    restoreState: run.state.managedSessionRestoreState,
    sessionName: attachment.sessionName,
    timeoutMs: input.implicitSessionCloseTimeoutMs,
  });
  const cleanup = await cleanupElectronLaunchResources({
    child: attachment.launch.child,
    record: attachment.record,
    timeoutMs: input.implicitSessionCloseTimeoutMs,
  });
  if (cleanup.partial) trackElectronLaunch(run, cleanup.record, attachment.launch);
  else untrackElectronLaunch(run, cleanup.record);
  if (!closeError) forgetFailedElectronSession(run, attachment);
  recordFailedElectronOutcome(run, transition, attachment.sessionName);
  return cleanup;
}

function adoptElectronHandoffSnapshot(
  run: OutputRun,
  attachment: ElectronAttachment,
  handoff: ElectronHandoffSummary,
): void {
  const refSnapshot = handoff.refSnapshot;
  if (!refSnapshot) return;
  const update = run.input.sessionPageStateUpdate;
  const refUpdate = run.sessionPageState.applyRefSnapshot({
    sessionName: attachment.sessionStateKey,
    snapshot: refSnapshot,
    update,
  });
  run.currentRefSnapshot = refUpdate.refSnapshot;
  run.currentRefSnapshotInvalidation = refUpdate.refSnapshotInvalidation;
  if (!refSnapshot.target) return;
  const targetUpdate = run.sessionPageState.applyTabTarget({
    sessionName: attachment.sessionStateKey,
    target: refSnapshot.target,
    update,
  });
  run.currentSessionTabTarget = targetUpdate.tabTarget;
}

async function attachElectronLaunch(
  run: OutputRun,
  launch: ElectronLaunchSuccess,
  sessionName: string,
  transition: ManagedTransition,
): Promise<ElectronHandoffOutcome> {
  const attachment: ElectronAttachment = {
    launch,
    record: { ...launch.record, namespace: run.plan.namespace, sessionName },
    sessionName,
    sessionStateKey: run.sessionStateKey ?? sessionName,
  };
  const electronHandoff = await collectRunElectronHandoff(run, sessionName);
  if (electronHandoff.error) {
    replaceWithFailure(run, electronHandoff.error);
    const cleanup = await abandonFailedElectronHandoff(run, attachment, transition);
    return {
      electronFailedConnectCleanup: cleanup,
      electronHandoff,
      electronLaunchRecord: cleanup.record,
    };
  }
  trackElectronLaunch(run, attachment.record, launch);
  adoptElectronHandoffSnapshot(run, attachment, electronHandoff);
  return {
    electronFailedConnectCleanup: run.prepared.electronFailedConnectCleanup,
    electronHandoff,
    electronLaunchRecord: attachment.record,
  };
}

export async function completeElectronHandoff(
  run: OutputRun,
  transition: ManagedTransition,
): Promise<ElectronHandoffOutcome> {
  const { prepared } = run;
  const launch = prepared.electronLaunch;
  if (!launch)
    return {
      electronFailedConnectCleanup: prepared.electronFailedConnectCleanup,
      electronHandoff: prepared.electronHandoff,
      electronLaunchRecord: undefined,
    };
  const sessionName = run.plan.sessionName;
  if (run.succeeded && sessionName)
    return attachElectronLaunch(run, launch, sessionName, transition);
  const cleanup = await cleanupElectronLaunchResources({
    child: launch.child,
    record: launch.record,
    timeoutMs: run.input.implicitSessionCloseTimeoutMs,
  });
  return {
    electronFailedConnectCleanup: cleanup,
    electronHandoff: prepared.electronHandoff,
    electronLaunchRecord: cleanup.record,
  };
}
