import {
  isNavigationObservableCommandName,
  isOpenNavigationCommand,
  isUnverifiedPageTransitionCommand,
} from "../../../command-taxonomy.ts";
import { inspectElectronLaunchStatus } from "../../../electron/cleanup.ts";
import { OPEN_RESULT_TAB_CORRECTION_FLAGS } from "../../../launch-scoped-flags.ts";
import {
  getManagedSessionResultingPageState,
  getObservedBrowserPageValidationError,
  managedSessionCommandRequiresLivePageVerification,
} from "../../../managed-session-state-policy.ts";
import {
  getAllowedDomainsViolation,
  parseAllowedDomainsPolicyFromArgs,
  type AllowedDomainsPolicy,
} from "../../../navigation-policy.ts";
import { hasRuntimeType, isRecord } from "../../../parsing.ts";
import { shouldCaptureSemanticActionNavigationSummary } from "../../../results/presentation/semantic-action.ts";
import type { OpenResultTabCorrection } from "../../../runtime.ts";
import {
  commandExplicitlyTargetsAboutBlank,
  deriveSessionTabTarget,
  extractSessionTabTargetFromBatchResults,
  extractSessionTabTargetFromCommandData,
  isAboutBlankSessionTabTarget,
  normalizeSessionTabTarget,
  type SessionTabTarget,
} from "../../../session-page-state.ts";
import { collectNavigationSummary } from "../diagnostics.ts";
import {
  applyOpenResultTabCorrection,
  buildAboutBlankRecoveryHint,
  buildElectronSessionMismatch,
  collectOpenResultTabCorrection,
  collectSessionTabSelection,
  extractStringResultField,
  findElectronLaunchRecordForSession,
  mergeNavigationSummaryIntoData,
  shouldCaptureNavigationSummary,
  shouldCorrectSessionTabAfterCommand,
} from "../session-state.ts";
import type { AboutBlankSessionMismatch, ElectronSessionMismatch } from "../types.ts";
import type { BatchCloseFacts } from "./envelope.ts";
import { markRunFailed, replaceWithFailure, type OutputRun } from "./run-context.ts";

export type ResultingPageState = ReturnType<typeof getManagedSessionResultingPageState>;
export type AllowedDomainsViolation = ReturnType<typeof getAllowedDomainsViolation>;

export interface AllowedDomainsScope {
  captureNavigationSummary: boolean;
  parsedAllowedDomainsPolicy: AllowedDomainsPolicy | undefined;
  sessionAllowedDomainsPolicy: AllowedDomainsPolicy | undefined;
}

export interface ObservedPageTarget {
  observedPageValidationError: string | undefined;
  observedSessionTabTarget: SessionTabTarget | undefined;
}

export interface AboutBlankRecovery {
  aboutBlankSessionMismatch?: AboutBlankSessionMismatch;
  electronSessionMismatch?: ElectronSessionMismatch;
}

export function resolveResultingPageState(run: OutputRun): ResultingPageState {
  const { plan, prepared } = run;
  return getManagedSessionResultingPageState({
    args: plan.effectiveArgs,
    currentPageUrl: prepared.priorSessionTabTarget?.url,
    pageUrlUnknown: prepared.priorSessionTabTargetUnknown === true,
    stdin: prepared.runtimeToolStdin,
    trustedFirstBatchTabSelection: prepared.pinnedBatchUnwrapMode !== undefined,
  });
}

function isCssClickWithoutHref(run: OutputRun): boolean {
  const data = run.envelope?.data;
  const presentationDataRecord = isRecord(data) ? data : undefined;
  const dataClicked = hasRuntimeType(presentationDataRecord?.clicked, "string")
    ? presentationDataRecord.clicked
    : undefined;
  return (
    run.command === "click" &&
    dataClicked !== undefined &&
    !dataClicked.startsWith("@") &&
    !dataClicked.startsWith("ref=") &&
    !hasRuntimeType(presentationDataRecord?.href, "string")
  );
}

export function resolveAllowedDomainsScope(run: OutputRun): AllowedDomainsScope {
  const cssClickWithoutHref = isCssClickWithoutHref(run);
  const parsedAllowedDomainsPolicy = parseAllowedDomainsPolicyFromArgs(
    run.prepared.runtimeToolArgs,
  );
  const sessionAllowedDomainsPolicy = run.sessionStateKey
    ? (parsedAllowedDomainsPolicy ?? run.tracked.allowedDomainsBySession.get(run.sessionStateKey))
    : parsedAllowedDomainsPolicy;
  const captureNavigationSummary =
    sessionAllowedDomainsPolicy !== undefined &&
    !cssClickWithoutHref &&
    (run.command === "batch" || isNavigationObservableCommandName(run.command));
  return { captureNavigationSummary, parsedAllowedDomainsPolicy, sessionAllowedDomainsPolicy };
}

function wantsNavigationSummary(run: OutputRun, scope: AllowedDomainsScope): boolean {
  const { command, prepared } = run;
  const data = run.envelope?.data;
  return (
    shouldCaptureNavigationSummary(command, data) ||
    shouldCaptureSemanticActionNavigationSummary(prepared.compiledSemanticAction, data) ||
    scope.captureNavigationSummary ||
    managedSessionCommandRequiresLivePageVerification(
      run.plan.effectiveArgs,
      prepared.runtimeToolStdin,
    ) ||
    (command === "tab" && run.subcommand === "close")
  );
}

function wantsFailedTransitionReverification(run: OutputRun): boolean {
  const { processResult } = run;
  return (
    !run.succeeded &&
    !run.navigationSummary &&
    processResult.agentBrowserStarted &&
    !processResult.aborted &&
    !processResult.timedOut &&
    run.command !== "batch" &&
    isUnverifiedPageTransitionCommand(run.command, run.subcommand)
  );
}

function collectRunNavigationSummary(run: OutputRun) {
  return collectNavigationSummary({
    cwd: run.cwd,
    namespace: run.plan.namespace,
    priorTarget: run.prepared.priorSessionTabTarget,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
}

function mergeNavigationSummaryIntoEnvelope(run: OutputRun): void {
  const { envelope, navigationSummary } = run;
  if (!navigationSummary || !envelope || run.command === "eval" || Array.isArray(envelope.data))
    return;
  run.envelope = {
    ...envelope,
    data: mergeNavigationSummaryIntoData(envelope.data, navigationSummary),
  };
}

export async function captureNavigationSummary(
  run: OutputRun,
  scope: AllowedDomainsScope,
): Promise<boolean> {
  if (run.succeeded && !run.navigationSummary && wantsNavigationSummary(run, scope))
    run.navigationSummary = await collectRunNavigationSummary(run);
  let failedTransitionReverification = false;
  if (wantsFailedTransitionReverification(run)) {
    run.navigationSummary = await collectRunNavigationSummary(run);
    failedTransitionReverification = run.navigationSummary !== undefined;
  }
  mergeNavigationSummaryIntoEnvelope(run);
  return failedTransitionReverification;
}

function wantsOpenResultTabCorrection(run: OutputRun): boolean {
  return (
    run.succeeded &&
    run.plan.startupScopedFlags.some((flag) => OPEN_RESULT_TAB_CORRECTION_FLAGS.has(flag)) &&
    isOpenNavigationCommand(run.command) &&
    !commandExplicitlyTargetsAboutBlank(run.prepared.commandTokens)
  );
}

export async function correctOpenResultTab(
  run: OutputRun,
): Promise<OpenResultTabCorrection | undefined> {
  const { cwd, plan, signal } = run;
  const { sessionName } = plan;
  if (!sessionName || !wantsOpenResultTabCorrection(run)) return undefined;
  const plannedTabCorrection = await collectOpenResultTabCorrection({
    cwd,
    namespace: plan.namespace,
    sessionName,
    signal,
    targetTitle: extractStringResultField(run.envelope?.data, "title"),
    targetUrl: extractStringResultField(run.envelope?.data, "url"),
  });
  if (!plannedTabCorrection) return undefined;
  return applyOpenResultTabCorrection({
    correction: plannedTabCorrection,
    cwd,
    namespace: plan.namespace,
    sessionName,
    signal,
  });
}

function readObservedSessionTabTarget(
  run: OutputRun,
  resultingPageState: ResultingPageState,
): SessionTabTarget | undefined {
  const verifiesCurrentUrl = run.command === "get" && run.subcommand === "url";
  const trustsReportedPageTarget = !resultingPageState.pageUrlUnknown || verifiesCurrentUrl;
  const data = run.envelope?.data;
  return (
    normalizeSessionTabTarget(run.navigationSummary) ??
    (trustsReportedPageTarget ? extractSessionTabTargetFromBatchResults(data) : undefined) ??
    (run.succeeded && trustsReportedPageTarget
      ? extractSessionTabTargetFromCommandData(run.prepared.commandTokens, data)
      : undefined)
  );
}

function deriveFallbackSessionTabTarget(
  run: OutputRun,
  resultingPageState: ResultingPageState,
): SessionTabTarget | undefined {
  if (resultingPageState.pageTargetMayHaveChanged)
    return run.succeeded
      ? normalizeSessionTabTarget({ url: resultingPageState.currentPageUrl })
      : undefined;
  return deriveSessionTabTarget({
    command: run.command,
    data: run.envelope?.data,
    navigationSummary: run.navigationSummary,
    previousTarget: run.prepared.priorSessionTabTarget,
    subcommand: run.subcommand,
  });
}

export function observePageTarget(
  run: OutputRun,
  resultingPageState: ResultingPageState,
  batchClose: BatchCloseFacts,
): ObservedPageTarget {
  const observedSessionTabTarget = readObservedSessionTabTarget(run, resultingPageState);
  const observedPageValidationError = run.succeeded
    ? getObservedBrowserPageValidationError(
        run.plan.effectiveArgs,
        observedSessionTabTarget?.url,
        run.cwd,
      )
    : undefined;
  if (observedPageValidationError) replaceWithFailure(run, observedPageValidationError);
  run.currentSessionTabTarget = observedPageValidationError
    ? normalizeSessionTabTarget({ url: observedSessionTabTarget?.url })
    : observedSessionTabTarget;
  if (!run.currentSessionTabTarget && batchClose.nestedBatchClose === undefined)
    run.currentSessionTabTarget = deriveFallbackSessionTabTarget(run, resultingPageState);
  return { observedPageValidationError, observedSessionTabTarget };
}

function shouldTreatAboutBlankAsMismatch(
  run: OutputRun,
  observedSessionTabTarget: SessionTabTarget | undefined,
  batchClose: BatchCloseFacts,
): boolean {
  const priorTarget = run.prepared.priorSessionTabTarget;
  return (
    run.succeeded &&
    batchClose.nestedBatchClose === undefined &&
    priorTarget !== undefined &&
    !isAboutBlankSessionTabTarget(priorTarget) &&
    isAboutBlankSessionTabTarget(observedSessionTabTarget ?? run.currentSessionTabTarget) &&
    !commandExplicitlyTargetsAboutBlank(run.prepared.commandTokens)
  );
}

async function reselectSessionTab(
  run: OutputRun,
  target: SessionTabTarget,
): Promise<OpenResultTabCorrection | undefined> {
  const { cwd, plan, signal } = run;
  const selection = await collectSessionTabSelection({
    cwd,
    namespace: plan.namespace,
    sessionName: plan.sessionName,
    signal,
    target,
  });
  if (!selection) return undefined;
  return applyOpenResultTabCorrection({
    correction: selection,
    cwd,
    namespace: plan.namespace,
    sessionName: plan.sessionName,
    signal,
  });
}

async function inspectElectronAboutBlankMismatch(
  run: OutputRun,
  observedTarget: SessionTabTarget | undefined,
): Promise<ElectronSessionMismatch | undefined> {
  const { plan } = run;
  const electronRecord = findElectronLaunchRecordForSession(
    plan.sessionName,
    run.electronLaunchRecords,
    plan.namespace,
  );
  if (!electronRecord || !plan.sessionName) return undefined;
  const status = await inspectElectronLaunchStatus(electronRecord);
  run.electronStatusAfterCommand = status;
  return buildElectronSessionMismatch({
    managedSession: {
      sessionName: plan.sessionName,
      title: observedTarget?.title,
      url: observedTarget?.url ?? "about:blank",
    },
    record: electronRecord,
    statusTargets: status.targets,
  });
}

export async function recoverAboutBlankDrift(
  run: OutputRun,
  observedSessionTabTarget: SessionTabTarget | undefined,
  batchClose: BatchCloseFacts,
): Promise<AboutBlankRecovery> {
  const priorTarget = run.prepared.priorSessionTabTarget;
  if (!shouldTreatAboutBlankAsMismatch(run, observedSessionTabTarget, batchClose) || !priorTarget)
    return {};
  const aboutBlankObservedTarget = observedSessionTabTarget ?? run.currentSessionTabTarget;
  const appliedAboutBlankRecovery = await reselectSessionTab(run, priorTarget);
  if (appliedAboutBlankRecovery) {
    run.sessionTabCorrection = appliedAboutBlankRecovery;
    run.currentSessionTabTarget = priorTarget;
  } else
    run.currentSessionTabTarget =
      aboutBlankObservedTarget ?? normalizeSessionTabTarget({ url: "about:blank" });
  const aboutBlankSessionMismatch: AboutBlankSessionMismatch = {
    activeUrl: "about:blank",
    recoveryApplied: appliedAboutBlankRecovery !== undefined,
    recoveryHint: buildAboutBlankRecoveryHint(),
    targetTitle: priorTarget.title,
    targetUrl: priorTarget.url,
  };
  const electronSessionMismatch = await inspectElectronAboutBlankMismatch(
    run,
    aboutBlankObservedTarget,
  );
  return { aboutBlankSessionMismatch, electronSessionMismatch };
}

function wantsPostCommandTabCorrection(
  run: OutputRun,
  observedSessionTabTarget: SessionTabTarget | undefined,
  aboutBlankSessionMismatch: AboutBlankSessionMismatch | undefined,
): observedSessionTabTarget is SessionTabTarget {
  const { prepared } = run;
  return (
    run.succeeded &&
    prepared.priorSessionTabTarget !== undefined &&
    !run.sessionTabCorrection &&
    !aboutBlankSessionMismatch &&
    !commandExplicitlyTargetsAboutBlank(prepared.commandTokens) &&
    observedSessionTabTarget !== undefined &&
    shouldCorrectSessionTabAfterCommand({
      command: run.command,
      pinningRequired: prepared.sessionTabPinningReason !== undefined,
      sessionName: run.plan.sessionName,
    })
  );
}

export async function correctSessionTabAfterCommand(
  run: OutputRun,
  observedSessionTabTarget: SessionTabTarget | undefined,
  aboutBlankSessionMismatch: AboutBlankSessionMismatch | undefined,
): Promise<void> {
  if (!wantsPostCommandTabCorrection(run, observedSessionTabTarget, aboutBlankSessionMismatch))
    return;
  const appliedPostCommandCorrection = await reselectSessionTab(run, observedSessionTabTarget);
  if (appliedPostCommandCorrection && !run.sessionTabCorrection)
    run.sessionTabCorrection = appliedPostCommandCorrection;
}

export function enforceAllowedDomains(
  run: OutputRun,
  scope: AllowedDomainsScope,
  observedSessionTabTarget: SessionTabTarget | undefined,
): AllowedDomainsViolation | undefined {
  const { sessionStateKey, tracked } = run;
  if (run.succeeded && sessionStateKey && scope.parsedAllowedDomainsPolicy) {
    tracked.allowedDomainsBySession = new Map(tracked.allowedDomainsBySession);
    tracked.allowedDomainsBySession.set(sessionStateKey, scope.parsedAllowedDomainsPolicy);
  }
  const allowedDomainsViolation = run.succeeded
    ? getAllowedDomainsViolation({
        policy: scope.sessionAllowedDomainsPolicy,
        url:
          run.currentSessionTabTarget?.url ??
          observedSessionTabTarget?.url ??
          run.navigationSummary?.url,
      })
    : undefined;
  if (allowedDomainsViolation) markRunFailed(run, allowedDomainsViolation.summary);
  return allowedDomainsViolation;
}
