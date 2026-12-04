import { rm } from "node:fs/promises";

import { getPersistentSessionArtifactStore } from "./session-state.ts";
import type { BrowserProcessOutputResult, ProcessBrowserOutputInput } from "./types.ts";
import {
  collectCommandDiagnostics,
  detectClickDispatchFailure,
  inspectElectronCommandHealth,
  type ClickDispatchFailure,
  type CommandDiagnostics,
  type ElectronCommandHealth,
} from "./process-output/command-diagnostics.ts";
import { completeElectronHandoff } from "./process-output/electron-handoff.ts";
import {
  describeBatchClose,
  normalizeSnapshotEnvelope,
  parseProcessEnvelope,
  redactSensitiveEnvelopeValues,
  repairReportedScreenshots,
  settleProcessOutcome,
  type BatchCloseFacts,
  type ProcessOutcomeFacts,
  type ReportedScreenshotRequests,
} from "./process-output/envelope.ts";
import { finalizeOutputResult } from "./process-output/final-output.ts";
import { transitionManagedSession } from "./process-output/managed-transition.ts";
import {
  captureNavigationSummary,
  correctOpenResultTab,
  correctSessionTabAfterCommand,
  enforceAllowedDomains,
  observePageTarget,
  recoverAboutBlankDrift,
  resolveAllowedDomainsScope,
  resolveResultingPageState,
  type AboutBlankRecovery,
  type AllowedDomainsViolation,
  type ObservedPageTarget,
} from "./process-output/page-target.ts";
import { presentCommandResult } from "./process-output/presentation.ts";
import {
  buildTrackedStatePatch,
  createOutputRun,
  type OutputRun,
} from "./process-output/run-context.ts";
import {
  advanceSnapshotIdentity,
  forgetClosedSessionState,
  readBatchRefSnapshotState,
  recordSessionPageState,
  recordTraceOwnership,
} from "./process-output/session-bookkeeping.ts";
import type { OpenResultTabCorrection } from "../../runtime.ts";

export {
  getEffectiveSnapshotOptions,
  normalizeSnapshotEnvelopeForBrowserRun,
} from "./process-output/snapshot-normalization.ts";

interface InterpretedOutput {
  batchClose: BatchCloseFacts;
  closeAllApplied: boolean;
  processOutcome: ProcessOutcomeFacts;
  screenshots: ReportedScreenshotRequests;
}

interface CommandObservation {
  aboutBlank: AboutBlankRecovery;
  allowedDomainsViolation: AllowedDomainsViolation | undefined;
  batchRefSnapshotState: ReturnType<typeof readBatchRefSnapshotState>;
  clickDispatchDiagnostic: ClickDispatchFailure;
  diagnostics: CommandDiagnostics;
  electronHealth: ElectronCommandHealth;
  observed: ObservedPageTarget;
  openResultTabCorrection: OpenResultTabCorrection | undefined;
}

async function interpretProcessOutput(run: OutputRun): Promise<InterpretedOutput> {
  await parseProcessEnvelope(run);
  await normalizeSnapshotEnvelope(run);
  const screenshots = await repairReportedScreenshots(run);
  const batchClose = describeBatchClose(run);
  redactSensitiveEnvelopeValues(run);
  const processOutcome = settleProcessOutcome(run);
  advanceSnapshotIdentity(run);
  const closeAllApplied =
    batchClose.nestedBatchClosesAll || (batchClose.directCloseAllRequested && run.succeeded);
  forgetClosedSessionState(run, batchClose, closeAllApplied);
  recordTraceOwnership(run, batchClose.batchCommandSteps);
  return { batchClose, closeAllApplied, processOutcome, screenshots };
}

async function observeCommandEffects(
  run: OutputRun,
  batchClose: BatchCloseFacts,
): Promise<CommandObservation> {
  const clickDispatchDiagnostic = await detectClickDispatchFailure(run);
  const resultingPageState = resolveResultingPageState(run);
  const allowedDomainsScope = resolveAllowedDomainsScope(run);
  const failedTransitionReverification = await captureNavigationSummary(run, allowedDomainsScope);
  const openResultTabCorrection = await correctOpenResultTab(run);
  const observed = observePageTarget(run, resultingPageState, batchClose);
  const { observedSessionTabTarget } = observed;
  const aboutBlank = await recoverAboutBlankDrift(run, observedSessionTabTarget, batchClose);
  const { aboutBlankSessionMismatch } = aboutBlank;
  await correctSessionTabAfterCommand(run, observedSessionTabTarget, aboutBlankSessionMismatch);
  const allowedDomainsViolation = enforceAllowedDomains(
    run,
    allowedDomainsScope,
    observedSessionTabTarget,
  );
  const electronHealth = await inspectElectronCommandHealth(run, observedSessionTabTarget);
  const diagnostics = await collectCommandDiagnostics(run, {
    aboutBlankSessionMismatch,
    clickDispatchDiagnostic,
    electronRecordForCommand: electronHealth.electronRecordForCommand,
  });
  const batchRefSnapshotState = readBatchRefSnapshotState(run);
  recordSessionPageState(run, {
    batchCloseFacts: batchClose,
    batchRefSnapshotState,
    failedTransitionReverification,
    overlayBlockerDiagnostic: diagnostics.overlayBlockerDiagnostic,
    resultingPageState,
  });
  return {
    aboutBlank,
    allowedDomainsViolation,
    batchRefSnapshotState,
    clickDispatchDiagnostic,
    diagnostics,
    electronHealth,
    observed,
    openResultTabCorrection,
  };
}

async function processOutputRun(run: OutputRun): Promise<BrowserProcessOutputResult> {
  const persistentArtifactStore = getPersistentSessionArtifactStore(run.input.ctx);
  const interpreted = await interpretProcessOutput(run);
  const observation = await observeCommandEffects(run, interpreted.batchClose);
  const { aboutBlank, diagnostics } = observation;
  const transition = await transitionManagedSession(run, {
    aboutBlankSessionMismatch: aboutBlank.aboutBlankSessionMismatch,
    allowedDomainsViolation: observation.allowedDomainsViolation,
    batchClose: interpreted.batchClose,
    closeAllApplied: interpreted.closeAllApplied,
    openResultTabCorrection: observation.openResultTabCorrection,
    processOutcome: interpreted.processOutcome,
    timeoutPartialProgress: diagnostics.timeoutPartialProgress,
  });
  const electron = await completeElectronHandoff(run, transition);
  const presented = await presentCommandResult(run, {
    diagnostics,
    electron,
    observedPageValidationError: observation.observed.observedPageValidationError,
    persistentArtifactStore,
    processOutcome: interpreted.processOutcome,
    screenshots: interpreted.screenshots,
  });
  const result = await finalizeOutputResult(
    run,
    {
      aboutBlank,
      clickDispatchDiagnostic: observation.clickDispatchDiagnostic,
      closeAllApplied: interpreted.closeAllApplied,
      diagnostics,
      electron,
      electronHealth: observation.electronHealth,
      openResultTabCorrection: observation.openResultTabCorrection,
      presented,
      processOutcome: interpreted.processOutcome,
      transition,
    },
    observation.batchRefSnapshotState,
  );
  return { result, statePatch: buildTrackedStatePatch(run.tracked) };
}

export async function processBrowserOutput(
  input: ProcessBrowserOutputInput,
): Promise<BrowserProcessOutputResult> {
  const { processResult } = input;
  try {
    return await processOutputRun(createOutputRun(input));
  } finally {
    if (processResult.stdoutSpillPath)
      await rm(processResult.stdoutSpillPath, { force: true }).catch(() => undefined);
  }
}
