import { inspectElectronLaunchStatus } from "../../../electron/cleanup.ts";
import type { ElectronLaunchRecord } from "../../../electron/launch.ts";
import type { NetworkRouteRecord } from "../../../results/contracts.ts";
import { buildNetworkRouteDiagnostics } from "../../../results/network-routes.ts";
import { normalizeSessionTabTarget, type SessionTabTarget } from "../../../session-page-state.ts";
import { collectClickDispatchDiagnostic } from "../click-dispatch.ts";
import {
  buildScrollNoopDiagnostic,
  collectComboboxFocusDiagnostic,
  collectElectronBroadGetTextScopeDiagnostics,
  collectFillVerificationDiagnostic,
  collectOverlayBlockerDiagnostic,
  collectRecordingDependencyWarning,
  collectScrollPositionSnapshot,
  collectSelectorTextVisibilityDiagnostics,
  collectSnapshotOverlayBlockerDiagnostic,
  sleepMs,
} from "../diagnostics.ts";
import {
  buildElectronPostCommandHealthDiagnostic,
  buildElectronRefFreshnessDiagnostic,
  findElectronLaunchRecordForSession,
  shouldInspectElectronPostCommandHealth,
} from "../session-state.ts";
import { collectTimeoutPartialProgress } from "../timeout-progress.ts";
import type { AboutBlankSessionMismatch } from "../types.ts";
import { applyNetworkRouteState } from "./network-routes.ts";
import { markRunFailed, type OutputRun } from "./run-context.ts";

export type ClickDispatchFailure = Awaited<ReturnType<typeof collectClickDispatchDiagnostic>>;
type ElectronPostCommandHealth = ReturnType<typeof buildElectronPostCommandHealthDiagnostic>;

export interface ElectronCommandHealth {
  electronPostCommandHealth: ElectronPostCommandHealth;
  electronRecordForCommand: ElectronLaunchRecord | undefined;
}

export interface CommandDiagnostics {
  activeNetworkRoutes: NetworkRouteRecord[] | undefined;
  comboboxFocusDiagnostic: Awaited<ReturnType<typeof collectComboboxFocusDiagnostic>> | undefined;
  electronBroadGetTextScopeDiagnostics: ReturnType<
    typeof collectElectronBroadGetTextScopeDiagnostics
  >;
  electronRefFreshnessDiagnostic: ReturnType<typeof buildElectronRefFreshnessDiagnostic>;
  fillVerificationDiagnostic: Awaited<ReturnType<typeof collectFillVerificationDiagnostic>>;
  networkRouteDiagnostics: ReturnType<typeof buildNetworkRouteDiagnostics> | undefined;
  overlayBlockerDiagnostic: Awaited<ReturnType<typeof collectOverlayBlockerDiagnostic>>;
  recordingDependencyWarning: Awaited<ReturnType<typeof collectRecordingDependencyWarning>>;
  scrollNoopDiagnostic: ReturnType<typeof buildScrollNoopDiagnostic> | undefined;
  selectorTextVisibilityDiagnostics: Awaited<
    ReturnType<typeof collectSelectorTextVisibilityDiagnostics>
  >;
  timeoutPartialProgress: Awaited<ReturnType<typeof collectTimeoutPartialProgress>> | undefined;
}

export interface OverlayGuards {
  aboutBlankSessionMismatch: AboutBlankSessionMismatch | undefined;
  clickDispatchDiagnostic: ClickDispatchFailure;
  electronRecordForCommand: ElectronLaunchRecord | undefined;
}

export async function detectClickDispatchFailure(run: OutputRun): Promise<ClickDispatchFailure> {
  const probe = run.prepared.clickDispatchProbe;
  if (!run.succeeded || !probe) return undefined;
  const clickDispatchDiagnostic = await collectClickDispatchDiagnostic({
    cwd: run.cwd,
    namespace: run.plan.namespace,
    probe,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
  if (clickDispatchDiagnostic) markRunFailed(run, clickDispatchDiagnostic.summary);
  return clickDispatchDiagnostic;
}

function buildRunElectronHealth(
  run: OutputRun,
  record: ElectronLaunchRecord,
  status: NonNullable<OutputRun["electronStatusAfterCommand"]>,
  observedSessionTabTarget: SessionTabTarget | undefined,
): ElectronPostCommandHealth {
  return buildElectronPostCommandHealthDiagnostic({
    command: run.command,
    record,
    status,
    target: observedSessionTabTarget ?? run.currentSessionTabTarget,
  });
}

export async function inspectElectronCommandHealth(
  run: OutputRun,
  observedSessionTabTarget: SessionTabTarget | undefined,
): Promise<ElectronCommandHealth> {
  const { plan } = run;
  const electronRecordForCommand = findElectronLaunchRecordForSession(
    plan.sessionName,
    run.electronLaunchRecords,
    plan.namespace,
  );
  if (
    !run.succeeded ||
    !electronRecordForCommand ||
    !shouldInspectElectronPostCommandHealth(run.command)
  )
    return { electronPostCommandHealth: undefined, electronRecordForCommand };
  const initialStatus =
    run.electronStatusAfterCommand ?? (await inspectElectronLaunchStatus(electronRecordForCommand));
  run.electronStatusAfterCommand = initialStatus;
  let electronPostCommandHealth = buildRunElectronHealth(
    run,
    electronRecordForCommand,
    initialStatus,
    observedSessionTabTarget,
  );
  if (electronPostCommandHealth && electronPostCommandHealth.reason !== "process-dead") {
    await sleepMs(run.input.electronPostCommandStatusSettleMs);
    const settledStatus = await inspectElectronLaunchStatus(electronRecordForCommand);
    run.electronStatusAfterCommand = settledStatus;
    electronPostCommandHealth = buildRunElectronHealth(
      run,
      electronRecordForCommand,
      settledStatus,
      observedSessionTabTarget,
    );
  }
  if (electronPostCommandHealth) run.succeeded = false;
  return { electronPostCommandHealth, electronRecordForCommand };
}

async function collectRunTimeoutProgress(
  run: OutputRun,
): Promise<CommandDiagnostics["timeoutPartialProgress"]> {
  const { plan, prepared } = run;
  const timeoutPartialProgress = run.processResult.timedOut
    ? await collectTimeoutPartialProgress({
        command: run.command,
        compiledJob: prepared.compiledJob,
        cwd: run.cwd,
        namespace: plan.namespace,
        sessionName: plan.sessionName,
        stdin: prepared.runtimeToolStdin,
      })
    : undefined;
  if (!run.currentSessionTabTarget && timeoutPartialProgress?.currentPage?.source === "live")
    run.currentSessionTabTarget = normalizeSessionTabTarget(timeoutPartialProgress.currentPage);
  return timeoutPartialProgress;
}

async function verifyRunFill(
  run: OutputRun,
  electronRecordForCommand: ElectronLaunchRecord | undefined,
): Promise<CommandDiagnostics["fillVerificationDiagnostic"]> {
  if (!run.succeeded) return undefined;
  const { prepared } = run;
  return collectFillVerificationDiagnostic({
    commandTokens: prepared.commandTokens,
    cwd: run.cwd,
    forceValueVerification: electronRecordForCommand !== undefined,
    namespace: run.plan.namespace,
    refSnapshot: prepared.resolvedSemanticActionRefSnapshot ?? prepared.priorRefSnapshotState,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
}

function checkElectronRefFreshness(
  run: OutputRun,
  electronRecordForCommand: ElectronLaunchRecord | undefined,
): CommandDiagnostics["electronRefFreshnessDiagnostic"] {
  if (!run.succeeded || !electronRecordForCommand) return undefined;
  return buildElectronRefFreshnessDiagnostic({
    command: run.command,
    commandTokens: run.prepared.commandTokens,
    record: electronRecordForCommand,
    sessionName: run.plan.sessionName,
    stdin: run.prepared.runtimeToolStdin,
  });
}

function overlayProbeAllowed(run: OutputRun, guards: OverlayGuards): boolean {
  return (
    run.succeeded &&
    !run.sessionTabCorrection &&
    !guards.aboutBlankSessionMismatch &&
    !guards.electronRecordForCommand &&
    !guards.clickDispatchDiagnostic
  );
}

async function detectOverlayBlocker(
  run: OutputRun,
  guards: OverlayGuards,
): Promise<CommandDiagnostics["overlayBlockerDiagnostic"]> {
  const snapshotOverlay =
    run.succeeded && run.command === "snapshot"
      ? collectSnapshotOverlayBlockerDiagnostic(run.envelope?.data)
      : undefined;
  if (snapshotOverlay || !overlayProbeAllowed(run, guards)) return snapshotOverlay;
  return collectOverlayBlockerDiagnostic({
    command: run.command,
    cwd: run.cwd,
    data: run.envelope?.data,
    namespace: run.plan.namespace,
    navigationSummary: run.navigationSummary,
    priorTarget: run.prepared.priorSessionTabTarget,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
}

async function collectTextScopeDiagnostics(
  run: OutputRun,
  electronRecordForCommand: ElectronLaunchRecord | undefined,
): Promise<
  Pick<
    CommandDiagnostics,
    "electronBroadGetTextScopeDiagnostics" | "selectorTextVisibilityDiagnostics"
  >
> {
  if (!run.succeeded)
    return { electronBroadGetTextScopeDiagnostics: [], selectorTextVisibilityDiagnostics: [] };
  const { plan, prepared } = run;
  const selectorTextVisibilityDiagnostics = await collectSelectorTextVisibilityDiagnostics({
    commandInfo: plan.commandInfo,
    commandTokens: prepared.commandTokens,
    cwd: run.cwd,
    data: run.envelope?.data,
    namespace: plan.namespace,
    sessionName: plan.sessionName,
    signal: run.signal,
  });
  const electronBroadGetTextScopeDiagnostics = electronRecordForCommand
    ? collectElectronBroadGetTextScopeDiagnostics({
        commandInfo: plan.commandInfo,
        commandTokens: prepared.commandTokens,
        currentTarget: run.currentSessionTabTarget,
        data: run.envelope?.data,
        electronLaunchRecords: run.electronLaunchRecords,
        namespace: plan.namespace,
        priorTarget: prepared.priorSessionTabTarget,
        sessionName: plan.sessionName,
      })
    : [];
  return { electronBroadGetTextScopeDiagnostics, selectorTextVisibilityDiagnostics };
}

function trackNetworkRoutes(
  run: OutputRun,
): Pick<CommandDiagnostics, "activeNetworkRoutes" | "networkRouteDiagnostics"> {
  const { plan, sessionStateKey, tracked } = run;
  const activeNetworkRoutes = sessionStateKey
    ? tracked.networkRoutesBySession.get(sessionStateKey)
    : undefined;
  const networkRouteDiagnostics =
    run.succeeded && run.command === "network" && run.subcommand === "requests" && plan.sessionName
      ? buildNetworkRouteDiagnostics(run.envelope?.data, activeNetworkRoutes)
      : undefined;
  tracked.networkRoutesBySession = applyNetworkRouteState({
    commandTokens: run.prepared.commandTokens,
    routesBySession: tracked.networkRoutesBySession,
    sessionName: sessionStateKey,
    succeeded: run.succeeded,
  });
  return { activeNetworkRoutes, networkRouteDiagnostics };
}

function detectComboboxFocus(
  run: OutputRun,
): Promise<CommandDiagnostics["comboboxFocusDiagnostic"]> {
  if (!run.succeeded) return Promise.resolve(undefined);
  return collectComboboxFocusDiagnostic({
    command: run.command,
    commandTokens: run.prepared.commandTokens,
    cwd: run.cwd,
    namespace: run.plan.namespace,
    semanticAction: run.prepared.compiledSemanticAction,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
}

async function detectScrollNoop(
  run: OutputRun,
): Promise<CommandDiagnostics["scrollNoopDiagnostic"]> {
  const { prepared } = run;
  if (!run.succeeded || !prepared.shouldProbeScrollNoop) return undefined;
  const scrollPositionBefore = prepared.scrollPositionBefore;
  return buildScrollNoopDiagnostic(
    scrollPositionBefore,
    await collectScrollPositionSnapshot({
      cwd: run.cwd,
      namespace: run.plan.namespace,
      sessionName: run.plan.sessionName,
      signal: run.signal,
    }),
  );
}

export async function collectCommandDiagnostics(
  run: OutputRun,
  guards: OverlayGuards,
): Promise<CommandDiagnostics> {
  const { electronRecordForCommand } = guards;
  const timeoutPartialProgress = await collectRunTimeoutProgress(run);
  const fillVerificationDiagnostic = await verifyRunFill(run, electronRecordForCommand);
  const electronRefFreshnessDiagnostic = checkElectronRefFreshness(run, electronRecordForCommand);
  const overlayBlockerDiagnostic = await detectOverlayBlocker(run, guards);
  const textScope = await collectTextScopeDiagnostics(run, electronRecordForCommand);
  const networkRoutes = trackNetworkRoutes(run);
  const comboboxFocusDiagnostic = await detectComboboxFocus(run);
  const recordingDependencyWarning = await collectRecordingDependencyWarning({
    command: run.command,
    commandTokens: run.prepared.commandTokens,
    succeeded: run.succeeded,
  });
  const scrollNoopDiagnostic = await detectScrollNoop(run);
  return {
    ...networkRoutes,
    ...textScope,
    comboboxFocusDiagnostic,
    electronRefFreshnessDiagnostic,
    fillVerificationDiagnostic,
    overlayBlockerDiagnostic,
    recordingDependencyWarning,
    scrollNoopDiagnostic,
    timeoutPartialProgress,
  };
}
