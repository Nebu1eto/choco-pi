import {
  analyzeQaPresetResults,
  analyzeQaPresetTimeout,
  buildQaCompactFailureText,
  buildQaCompactPassText,
  extractQaPageContext,
} from "../../../input-modes/job.ts";
import {
  analyzeNetworkSourceLookupResults,
  analyzeSourceLookupResults,
  redactNetworkSourceLookupAnalysis,
} from "../../../input-modes/lookups.ts";
import { isRecord } from "../../../parsing.ts";
import { getAgentBrowserErrorText } from "../../../results/envelope.ts";
import { buildToolPresentation } from "../../../results/presentation.ts";
import { omitUpstreamLifecycle } from "../../../results/presentation/common.ts";
import {
  getClipboardWritePayloadCandidates,
  redactClipboardPermissionEcho,
  redactClipboardPermissionErrorValue,
} from "../../../results/presentation/errors.ts";
import { toModelVisibleData } from "../../../results/tool-output-keys.ts";
import {
  collectQaAttachedTarget,
  formatQaAttachedTargetText,
  getSourceLookupElectronContext,
} from "../diagnostics.ts";
import { buildWrapperRecoveryHint } from "../final-result.ts";
import { getStaleRefArgs, type getPersistentSessionArtifactStore } from "../session-state.ts";
import type { AgentBrowserToolPresentation, ParseFailureOutput } from "../types.ts";
import type { CommandDiagnostics } from "./command-diagnostics.ts";
import type { ElectronHandoffOutcome } from "./electron-handoff.ts";
import type { ProcessOutcomeFacts, ReportedScreenshotRequests } from "./envelope.ts";
import { applyBatchNetworkRouteState } from "./network-routes.ts";
import { markRunFailed, type OutputRun } from "./run-context.ts";

const SCROLL_NO_MOVEMENT_MESSAGE = "Scroll completed with no observed movement.";
const QA_ATTACHED_DIAGNOSTICS_NOTE =
  "Attached diagnostics: existing upstream session console/network/error buffers were preserved; rows may include events from before qa.attached started.";

type QaPresetAnalysis = ReturnType<typeof analyzeQaPresetResults>;
type QaAttachedTarget = Awaited<ReturnType<typeof collectQaAttachedTarget>>;

export interface PresentationInputs {
  diagnostics: CommandDiagnostics;
  electron: ElectronHandoffOutcome;
  observedPageValidationError: string | undefined;
  persistentArtifactStore: ReturnType<typeof getPersistentSessionArtifactStore>;
  processOutcome: ProcessOutcomeFacts;
  screenshots: ReportedScreenshotRequests;
}

export interface PresentedResult {
  errorText: string | undefined;
  networkSourceLookup: ReturnType<typeof redactNetworkSourceLookupAnalysis> | undefined;
  presentation: AgentBrowserToolPresentation;
  qaAttachedTarget: QaAttachedTarget | undefined;
  qaPreset: QaPresetAnalysis | undefined;
  sourceLookup: Awaited<ReturnType<typeof analyzeSourceLookupResults>> | undefined;
}

function redactClipboardPermissionDetails(run: OutputRun, errorText: string): string {
  const { commandInfo } = run.plan;
  const clipboardWritePayloadCandidates = getClipboardWritePayloadCandidates(
    run.prepared.commandTokens,
  );
  const redactedErrorText = redactClipboardPermissionEcho(commandInfo, errorText);
  if (run.envelope?.error !== undefined)
    run.envelope = {
      ...run.envelope,
      error: redactClipboardPermissionErrorValue(
        commandInfo,
        run.envelope.error,
        clipboardWritePayloadCandidates,
      ),
    };
  return redactedErrorText;
}

function resolveErrorText(run: OutputRun, plainTextInspection: boolean): string | undefined {
  const { prepared, processResult } = run;
  const errorText = getAgentBrowserErrorText({
    aborted: processResult.aborted,
    command: run.command,
    effectiveArgs: prepared.redactedProcessArgs,
    envelope: run.envelope,
    exitCode: processResult.exitCode,
    parseError: run.parseError,
    plainTextInspection,
    staleRefArgs: getStaleRefArgs(prepared.commandTokens, prepared.runtimeToolStdin),
    spawnError: processResult.spawnError,
    stderr: processResult.stderr,
    timedOut: processResult.timedOut,
    timeoutMs: processResult.timeoutMs,
    wrapperRecoveryHint: buildWrapperRecoveryHint({
      pinnedBatchUnwrapMode: prepared.pinnedBatchUnwrapMode,
      sessionTabCorrection: run.sessionTabCorrection,
    }),
  });
  return errorText ? redactClipboardPermissionDetails(run, errorText) : errorText;
}

function buildPlainTextPresentation(
  run: OutputRun,
  inspectionText: string | undefined,
): AgentBrowserToolPresentation {
  return {
    artifacts: undefined,
    batchFailure: undefined,
    batchSteps: undefined,
    content: [{ type: "text" as const, text: inspectionText ?? "" }],
    data: undefined,
    fullOutputPath: undefined,
    fullOutputPaths: undefined,
    imagePath: undefined,
    imagePaths: undefined,
    savedFile: undefined,
    savedFilePath: undefined,
    summary: `${run.prepared.redactedArgs.join(" ")} completed`,
  };
}

function buildRunPresentation(
  run: OutputRun,
  inputs: PresentationInputs,
  errorText: string | undefined,
): Promise<AgentBrowserToolPresentation> {
  const { input, plan, prepared } = run;
  return buildToolPresentation({
    args: prepared.redactedProcessArgs,
    artifactManifest: run.tracked.artifactManifest,
    artifactMaxUpdatedAtMs: Date.now(),
    artifactMinUpdatedAtMs: input.artifactRunStartedAtMs,
    artifactRequest: inputs.screenshots.screenshotArtifactRequest,
    batchArtifactRequests: inputs.screenshots.batchScreenshotArtifactRequests,
    commandInfo: plan.commandInfo,
    compiledSemanticAction: prepared.compiledSemanticAction,
    cwd: run.cwd,
    envelope: run.envelope,
    errorText,
    namespace: plan.namespace,
    networkRouteDiagnostics: inputs.diagnostics.networkRouteDiagnostics,
    networkRoutes: inputs.diagnostics.activeNetworkRoutes,
    persistentArtifactStore: inputs.persistentArtifactStore,
    sessionName: plan.sessionName,
  });
}

function applyPresentationFailure(
  run: OutputRun,
  presentation: AgentBrowserToolPresentation,
  inputs: PresentationInputs,
): void {
  const { electronHandoff } = inputs.electron;
  if (inputs.observedPageValidationError) presentation.failureCategory = "validation-error";
  if (electronHandoff?.error && electronHandoff.failureCategory)
    presentation.failureCategory = electronHandoff.failureCategory;
  run.tracked.networkRoutesBySession = applyBatchNetworkRouteState({
    data: run.envelope?.data,
    routesBySession: run.tracked.networkRoutesBySession,
    sessionName: run.sessionStateKey,
    succeeded: run.succeeded,
  });
  if (presentation.resultCategory === "failure" && run.succeeded)
    markRunFailed(run, presentation.summary);
}

function applyScrollNoopFailure(run: OutputRun, presentation: AgentBrowserToolPresentation): void {
  run.succeeded = false;
  presentation.resultCategory = "failure";
  presentation.failureCategory = "upstream-error";
  run.envelope = { ...run.envelope, error: SCROLL_NO_MOVEMENT_MESSAGE, success: false };
  presentation.summary = SCROLL_NO_MOVEMENT_MESSAGE;
  if (isRecord(presentation.data))
    presentation.data = { ...presentation.data, noMovement: true, scrolled: false };
  const [first] = presentation.content;
  if (first?.type !== "text") {
    presentation.content.unshift({ type: "text", text: SCROLL_NO_MOVEMENT_MESSAGE });
    return;
  }
  const details = isRecord(presentation.data)
    ? JSON.stringify(toModelVisibleData(omitUpstreamLifecycle(presentation.data)), null, 2)
    : first.text;
  presentation.content[0] = { ...first, text: `${SCROLL_NO_MOVEMENT_MESSAGE}\n\n${details}` };
}

function attachParseFailureNotice(
  presentation: AgentBrowserToolPresentation,
  parseFailureOutput: ParseFailureOutput,
): void {
  if (parseFailureOutput.artifactManifest) {
    presentation.artifactManifest = parseFailureOutput.artifactManifest;
    presentation.artifactRetentionSummary = parseFailureOutput.artifactRetentionSummary;
  }
  if (!parseFailureOutput.fullOutputPath && !parseFailureOutput.fullOutputUnavailable) return;
  const existingText = presentation.content[0]?.type === "text" ? presentation.content[0].text : "";
  const notice = [
    parseFailureOutput.fullOutputPath
      ? `Full output path: ${parseFailureOutput.fullOutputPath}`
      : `Full raw output unavailable: ${parseFailureOutput.fullOutputUnavailable}`,
    parseFailureOutput.artifactRetentionSummary,
  ]
    .filter((item): item is string => item !== undefined)
    .join("\n");
  presentation.content[0] = {
    type: "text",
    text: existingText.length > 0 ? `${existingText}\n\n${notice}` : notice,
  };
}

function prependPresentationText(presentation: AgentBrowserToolPresentation, text: string): void {
  const [first] = presentation.content;
  if (first?.type === "text")
    presentation.content[0] = { ...first, text: `${text}\n\n${first.text}` };
  else presentation.content.unshift({ type: "text", text });
}

function replaceTextContent(presentation: AgentBrowserToolPresentation, text: string): void {
  const nonTextContent = presentation.content.filter((item) => item.type !== "text");
  presentation.content = [{ type: "text", text }, ...nonTextContent];
}

function analyzeRunQaPreset(run: OutputRun): QaPresetAnalysis | undefined {
  const compiled = run.prepared.compiledQaPreset;
  if (!compiled) return undefined;
  const data = run.envelope?.data;
  if (!run.processResult.timedOut) return analyzeQaPresetResults(data, compiled);
  return analyzeQaPresetTimeout(compiled) ?? analyzeQaPresetResults(data, compiled);
}

function collectRunQaAttachedTarget(run: OutputRun): Promise<QaAttachedTarget | undefined> {
  if (!run.prepared.compiledQaPreset?.checks.attached) return Promise.resolve(undefined);
  return collectQaAttachedTarget({
    currentTarget: run.currentSessionTabTarget ?? run.prepared.priorSessionTabTarget,
    cwd: run.cwd,
    namespace: run.plan.namespace,
    sessionName: run.plan.sessionName,
    signal: run.signal,
  });
}

async function analyzeRunSourceLookup(run: OutputRun): Promise<PresentedResult["sourceLookup"]> {
  const { plan, prepared } = run;
  const compiled = prepared.compiledSourceLookup;
  if (!compiled) return undefined;
  const electronContext = getSourceLookupElectronContext({
    currentTarget: run.currentSessionTabTarget,
    electronLaunchRecords: run.electronLaunchRecords,
    namespace: plan.namespace,
    priorTarget: prepared.priorSessionTabTarget,
    sessionName: plan.sessionName,
  });
  return analyzeSourceLookupResults(run.envelope?.data, compiled, run.cwd, {
    electronContext,
    workspaceRoot: run.cwd,
  });
}

async function analyzeRunNetworkSourceLookup(
  run: OutputRun,
): Promise<PresentedResult["networkSourceLookup"]> {
  const compiled = run.prepared.compiledNetworkSourceLookup;
  if (!compiled) return undefined;
  return redactNetworkSourceLookupAnalysis(
    await analyzeNetworkSourceLookupResults(run.envelope?.data, compiled, run.cwd),
  );
}

function applyQaPresetOutcome(
  run: OutputRun,
  presentation: AgentBrowserToolPresentation,
  qaPreset: QaPresetAnalysis | undefined,
  qaAttachedTarget: QaAttachedTarget | undefined,
): void {
  const compiled = run.prepared.compiledQaPreset;
  if (!qaPreset || !compiled) return;
  const qaFailed = !qaPreset.passed && presentation.failureCategory !== "artifact-missing";
  if (!qaFailed && !(qaPreset.passed && run.succeeded)) return;
  const report = {
    batchStepCount: presentation.batchSteps?.length ?? compiled.steps.length,
    checks: compiled.checks,
    page: extractQaPageContext({
      attachedTarget: qaAttachedTarget,
      batchData: run.envelope?.data,
      compiled,
    }),
    qaPreset,
  };
  if (qaFailed) {
    run.succeeded = false;
    presentation.failureCategory = "qa-failure";
    presentation.summary = qaPreset.summary;
    replaceTextContent(presentation, buildQaCompactFailureText(report));
    return;
  }
  const compactText = buildQaCompactPassText({
    ...report,
    artifactVerification: presentation.artifactVerification,
  });
  presentation.summary = qaPreset.summary;
  replaceTextContent(presentation, compactText);
}

function buildQaAttachedBanner(
  run: OutputRun,
  qaAttachedTarget: QaAttachedTarget | undefined,
): string {
  const checks = run.prepared.compiledQaPreset?.checks;
  const qaAttachedDiagnosticsText =
    checks?.attached &&
    !checks.diagnosticsResetAtStart &&
    (checks.checkNetwork || checks.checkConsole || checks.checkErrors)
      ? QA_ATTACHED_DIAGNOSTICS_NOTE
      : undefined;
  return [formatQaAttachedTargetText(qaAttachedTarget), qaAttachedDiagnosticsText]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join("\n");
}

async function applyLookupsAndQa(
  run: OutputRun,
  presentation: AgentBrowserToolPresentation,
): Promise<Omit<PresentedResult, "errorText" | "presentation">> {
  const qaPreset = analyzeRunQaPreset(run);
  const qaAttachedTarget = await collectRunQaAttachedTarget(run);
  const sourceLookup = await analyzeRunSourceLookup(run);
  const networkSourceLookup = await analyzeRunNetworkSourceLookup(run);
  if (networkSourceLookup) prependPresentationText(presentation, networkSourceLookup.summary);
  if (sourceLookup) prependPresentationText(presentation, sourceLookup.summary);
  applyQaPresetOutcome(run, presentation, qaPreset, qaAttachedTarget);
  const qaAttachedBannerText = buildQaAttachedBanner(run, qaAttachedTarget);
  const skipAttachedTargetBanner =
    qaPreset?.passed && run.prepared.compiledQaPreset?.checks.attached;
  if (!skipAttachedTargetBanner && qaAttachedBannerText)
    prependPresentationText(presentation, qaAttachedBannerText);
  return { networkSourceLookup, qaAttachedTarget, qaPreset, sourceLookup };
}

function syncManagedOutcomeSuccess(run: OutputRun): void {
  const outcome = run.managedSessionOutcome;
  if (outcome && outcome.succeeded !== run.succeeded)
    run.managedSessionOutcome = { ...outcome, succeeded: run.succeeded };
}

export async function presentCommandResult(
  run: OutputRun,
  inputs: PresentationInputs,
): Promise<PresentedResult> {
  const { inspectionText, parseFailureOutput, plainTextInspection } = inputs.processOutcome;
  const errorText = resolveErrorText(run, plainTextInspection);
  const presentation = plainTextInspection
    ? buildPlainTextPresentation(run, inspectionText)
    : await buildRunPresentation(run, inputs, errorText);
  applyPresentationFailure(run, presentation, inputs);
  if (inputs.diagnostics.scrollNoopDiagnostic) applyScrollNoopFailure(run, presentation);
  attachParseFailureNotice(presentation, parseFailureOutput);
  if (presentation.artifactManifest) run.tracked.artifactManifest = presentation.artifactManifest;
  const lookups = await applyLookupsAndQa(run, presentation);
  syncManagedOutcomeSuccess(run);
  return { ...lookups, errorText, presentation };
}
