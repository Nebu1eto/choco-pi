import { isRecord } from "../../../parsing.ts";
import type { OpenResultTabCorrection } from "../../../runtime.ts";
import {
  getArtifactCleanupGuidance,
  getEvalResultWarning,
  getEvalStdinHint,
} from "../diagnostics.ts";
import {
  buildFinalAgentBrowserToolResult,
  buildRedactedPresentationContent,
  prepareFinalResultRecoveryState,
} from "../final-result.ts";
import {
  buildAboutBlankWarning,
  extractNavigationSummaryFromData,
  formatElectronPostCommandHealthText,
  formatElectronSessionMismatchText,
} from "../session-state.ts";
import type { AgentBrowserToolResult, FinalRecoveryState, FinalResultInput } from "../types.ts";
import type {
  ClickDispatchFailure,
  CommandDiagnostics,
  ElectronCommandHealth,
} from "./command-diagnostics.ts";
import type { ElectronHandoffOutcome } from "./electron-handoff.ts";
import type { ProcessOutcomeFacts } from "./envelope.ts";
import type { ManagedTransition } from "./managed-transition.ts";
import type { AboutBlankRecovery } from "./page-target.ts";
import type { PresentedResult } from "./presentation.ts";
import type { OutputRun } from "./run-context.ts";

export interface FinalOutputInputs {
  aboutBlank: AboutBlankRecovery;
  clickDispatchDiagnostic: ClickDispatchFailure;
  closeAllApplied: boolean;
  diagnostics: CommandDiagnostics;
  electron: ElectronHandoffOutcome;
  electronHealth: ElectronCommandHealth;
  openResultTabCorrection: OpenResultTabCorrection | undefined;
  presented: PresentedResult;
  processOutcome: ProcessOutcomeFacts;
  transition: ManagedTransition;
}

interface FinalGuidance {
  artifactCleanup: FinalResultInput["artifactCleanup"];
  evalResultWarning: FinalResultInput["evalResultWarning"];
  evalStdinHint: FinalResultInput["evalStdinHint"];
  redactedContent: FinalResultInput["redactedContent"];
  resultArtifactManifest: FinalResultInput["resultArtifactManifest"];
}

interface HeadedAutosaveResult {
  disabled: boolean | undefined;
  interval: string | undefined;
}

function buildEvalGuidance(
  run: OutputRun,
): Pick<FinalGuidance, "evalResultWarning" | "evalStdinHint"> {
  const { prepared, sessionStateKey } = run;
  const data = run.envelope?.data;
  const evalNavigationSummary = run.navigationSummary ?? extractNavigationSummaryFromData(data);
  const evalSessionTabUrl = sessionStateKey
    ? run.sessionPageState.get(sessionStateKey).tabTarget?.url
    : undefined;
  const evalPageUrl =
    evalNavigationSummary?.url ??
    run.currentSessionTabTarget?.url ??
    prepared.priorSessionTabTarget?.url ??
    evalSessionTabUrl;
  return {
    evalResultWarning: getEvalResultWarning({
      command: run.command,
      data,
      navigationSummary: evalNavigationSummary,
      pageUrl: evalPageUrl,
      stdin: prepared.runtimeToolStdin,
    }),
    evalStdinHint: getEvalStdinHint({
      command: run.command,
      data,
      stdin: prepared.runtimeToolStdin,
    }),
  };
}

function resolveWarningText(inputs: FinalOutputInputs): string | undefined {
  const { electronPostCommandHealth } = inputs.electronHealth;
  const { aboutBlankSessionMismatch, electronSessionMismatch } = inputs.aboutBlank;
  if (electronPostCommandHealth)
    return formatElectronPostCommandHealthText(electronPostCommandHealth);
  if (electronSessionMismatch) return formatElectronSessionMismatchText(electronSessionMismatch);
  return aboutBlankSessionMismatch ? buildAboutBlankWarning(aboutBlankSessionMismatch) : undefined;
}

async function buildFinalGuidance(
  run: OutputRun,
  inputs: FinalOutputInputs,
): Promise<FinalGuidance> {
  const { presentation } = inputs.presented;
  const evalGuidance = buildEvalGuidance(run);
  const resultArtifactManifest = presentation.artifactManifest ?? run.tracked.artifactManifest;
  const artifactCleanup = await getArtifactCleanupGuidance({
    command: run.command,
    cwd: run.cwd,
    manifest: resultArtifactManifest,
    succeeded: run.succeeded,
  });
  const redactedContent = buildRedactedPresentationContent({
    exactSensitiveValues: run.prepared.exactSensitiveValues,
    plainTextInspection: inputs.processOutcome.plainTextInspection,
    presentation,
    presentationEnvelope: run.envelope,
    succeeded: run.succeeded,
    userRequestedJson: run.prepared.userRequestedJson,
    warningText: resolveWarningText(inputs),
  });
  return { ...evalGuidance, artifactCleanup, redactedContent, resultArtifactManifest };
}

function prepareRunRecoveryState(
  run: OutputRun,
  inputs: FinalOutputInputs,
  batchRefSnapshotState: Parameters<
    typeof prepareFinalResultRecoveryState
  >[0]["batchRefSnapshotState"],
): Promise<FinalRecoveryState> {
  const { prepared } = run;
  return prepareFinalResultRecoveryState({
    aboutBlankSessionMismatch: inputs.aboutBlank.aboutBlankSessionMismatch,
    batchRefSnapshotState,
    commandTokens: prepared.commandTokens,
    compiledSemanticAction: prepared.compiledSemanticAction,
    currentRefSnapshot: run.currentRefSnapshot,
    currentRefSnapshotInvalidation: run.currentRefSnapshotInvalidation,
    currentSessionTabTarget: run.currentSessionTabTarget,
    cwd: run.cwd,
    electronPostCommandHealth: inputs.electronHealth.electronPostCommandHealth,
    errorText: inputs.presented.errorText,
    executionPlan: run.plan,
    parseError: run.parseError,
    plainTextInspection: inputs.processOutcome.plainTextInspection,
    presentation: inputs.presented.presentation,
    processResult: run.processResult,
    redactedProcessArgs: prepared.redactedProcessArgs,
    runtimeToolArgs: prepared.runtimeToolArgs,
    sessionPageState: run.sessionPageState,
    sessionPageStateUpdate: run.input.sessionPageStateUpdate,
    sessionTabCorrection: run.sessionTabCorrection,
    signal: run.signal,
    succeeded: run.succeeded,
  });
}

function adoptAuthoritativePageState(
  run: OutputRun,
  recovery: FinalRecoveryState,
): true | undefined {
  run.currentRefSnapshot = recovery.currentRefSnapshot;
  run.currentRefSnapshotInvalidation = recovery.currentRefSnapshotInvalidation;
  const { sessionStateKey } = run;
  if (!sessionStateKey) return undefined;
  const authoritativePageState = run.sessionPageState.get(sessionStateKey);
  run.currentSessionTabTarget = authoritativePageState.tabTarget;
  return authoritativePageState.tabTargetUnknown === true ? true : undefined;
}

function resolveHeadedAutosaveResult(
  run: OutputRun,
  commandClosesSession: boolean,
): HeadedAutosaveResult {
  const outcome = run.managedSessionOutcome;
  const ownedContext = run.prepared.ownedManagedSessionContext;
  const resultRetainsPreparedManagedSession =
    !outcome ||
    (outcome.activeAfter && outcome.attemptedSessionName === outcome.currentSessionName);
  const retainsHeadedPolicy =
    resultRetainsPreparedManagedSession && !(commandClosesSession && run.succeeded);
  const disabled = ownedContext?.headedManagedAutosaveDisabled === true && retainsHeadedPolicy;
  return {
    disabled: disabled || undefined,
    interval: retainsHeadedPolicy ? ownedContext?.headedManagedAutosaveInterval : undefined,
  };
}

function preparedResultFields(run: OutputRun) {
  const { prepared } = run;
  return {
    commandTokens: prepared.commandTokens,
    compatibilityWorkaround: prepared.compatibilityWorkaround,
    compiledNetworkSourceLookup: prepared.compiledNetworkSourceLookup,
    compiledSemanticAction: prepared.compiledSemanticAction,
    electronLaunch: prepared.electronLaunch,
    exactSensitiveValues: prepared.exactSensitiveValues,
    executionPlan: run.plan,
    priorSessionTabTarget: prepared.priorSessionTabTarget,
    redactedArgs: prepared.redactedArgs,
    redactedCompiledElectron: prepared.redactedCompiledElectron,
    redactedCompiledJob: prepared.redactedCompiledJob,
    redactedCompiledNetworkSourceLookup: prepared.redactedCompiledNetworkSourceLookup,
    redactedCompiledQaPreset: prepared.redactedCompiledQaPreset,
    redactedCompiledSemanticAction: prepared.redactedCompiledSemanticAction,
    redactedCompiledSourceLookup: prepared.redactedCompiledSourceLookup,
    redactedProcessArgs: prepared.redactedProcessArgs,
    redactedRecoveryHint: prepared.redactedRecoveryHint,
    sessionMode: prepared.sessionMode,
    userRequestedJson: prepared.userRequestedJson,
  };
}

function diagnosticResultFields(inputs: FinalOutputInputs) {
  const { diagnostics } = inputs;
  return {
    aboutBlankSessionMismatch: inputs.aboutBlank.aboutBlankSessionMismatch,
    clickDispatchDiagnostic: inputs.clickDispatchDiagnostic,
    comboboxFocusDiagnostic: diagnostics.comboboxFocusDiagnostic,
    electronBroadGetTextScopeDiagnostics: diagnostics.electronBroadGetTextScopeDiagnostics,
    electronPostCommandHealth: inputs.electronHealth.electronPostCommandHealth,
    electronRefFreshnessDiagnostic: diagnostics.electronRefFreshnessDiagnostic,
    electronSessionMismatch: inputs.aboutBlank.electronSessionMismatch,
    fillVerificationDiagnostic: diagnostics.fillVerificationDiagnostic,
    openResultTabCorrection: inputs.openResultTabCorrection,
    overlayBlockerDiagnostic: diagnostics.overlayBlockerDiagnostic,
    recordingDependencyWarning: diagnostics.recordingDependencyWarning,
    scrollNoopDiagnostic: diagnostics.scrollNoopDiagnostic,
    selectorTextVisibilityDiagnostics: diagnostics.selectorTextVisibilityDiagnostics,
    timeoutPartialProgress: diagnostics.timeoutPartialProgress,
  };
}

function runStateResultFields(run: OutputRun) {
  return {
    currentRefSnapshot: run.currentRefSnapshot,
    currentRefSnapshotInvalidation: run.currentRefSnapshotInvalidation,
    currentSessionTabTarget: run.currentSessionTabTarget,
    electronLaunchRecords: run.electronLaunchRecords,
    electronProfileIsolationDetails: run.input.electronProfileIsolationDetails,
    managedSessionOutcome: run.managedSessionOutcome,
    managedSessionRestoreDisabled: run.state.managedSessionRestoreState.isDisabled(
      run.plan.sessionName,
      run.plan.namespace,
    ),
    navigationSummary: run.navigationSummary,
    parseError: run.parseError,
    presentationEnvelope: run.envelope,
    processResult: run.processResult,
    sessionTabCorrection: run.sessionTabCorrection,
    succeeded: run.succeeded,
  };
}

function recoveryResultFields(recovery: FinalRecoveryState) {
  return {
    categoryDetails: recovery.categoryDetails,
    noActivePageSnapshotFailure: recovery.noActivePageSnapshotFailure,
    richInputRecoveryDiagnostic: recovery.richInputRecoveryDiagnostic,
    visibleRefFallbackDiagnostic: recovery.visibleRefFallbackDiagnostic,
    visibleRefFallbackSessionName: recovery.visibleRefFallbackSessionName,
  };
}

function presentedResultFields(inputs: FinalOutputInputs) {
  const { presented, processOutcome } = inputs;
  return {
    electronFailedConnectCleanup: inputs.electron.electronFailedConnectCleanup,
    electronHandoff: inputs.electron.electronHandoff,
    electronLaunchRecord: inputs.electron.electronLaunchRecord,
    errorText: presented.errorText,
    inspectionText: processOutcome.inspectionText,
    networkSourceLookup: presented.networkSourceLookup,
    parseFailureOutput: processOutcome.parseFailureOutput,
    parseSucceeded: processOutcome.parseSucceeded,
    plainTextInspection: processOutcome.plainTextInspection,
    presentation: presented.presentation,
    qaAttachedTarget: presented.qaAttachedTarget,
    qaPreset: presented.qaPreset,
    sourceLookup: presented.sourceLookup,
  };
}

function markCloseAllApplied(result: AgentBrowserToolResult): AgentBrowserToolResult {
  const details = isRecord(result.details) ? { ...result.details } : {};
  details.closeAllApplied = true;
  return { ...result, details };
}

export async function finalizeOutputResult(
  run: OutputRun,
  inputs: FinalOutputInputs,
  batchRefSnapshotState: Parameters<
    typeof prepareFinalResultRecoveryState
  >[0]["batchRefSnapshotState"],
): Promise<AgentBrowserToolResult> {
  const guidance = await buildFinalGuidance(run, inputs);
  const recovery = await prepareRunRecoveryState(run, inputs, batchRefSnapshotState);
  const currentSessionTabTargetUnknown = adoptAuthoritativePageState(run, recovery);
  const headedAutosave = resolveHeadedAutosaveResult(run, inputs.transition.commandClosesSession);
  const result = buildFinalAgentBrowserToolResult({
    ...preparedResultFields(run),
    ...diagnosticResultFields(inputs),
    ...presentedResultFields(inputs),
    ...runStateResultFields(run),
    ...recoveryResultFields(recovery),
    ...guidance,
    currentSessionTabTargetUnknown,
    managedSessionHeadedAutosaveDisabled: headedAutosave.disabled,
    managedSessionHeadedAutosaveInterval: headedAutosave.interval,
  });
  return inputs.closeAllApplied ? markCloseAllApplied(result) : result;
}
