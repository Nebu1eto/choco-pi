import { parseJsonValue } from "@choco-pi/shared/json";
import {
  cleanupElectronLaunchResources,
  type ElectronCleanupResult,
} from "../../electron/cleanup.ts";
import type {
  ElectronCdpTarget,
  ElectronLaunchFailure,
  ElectronLaunchRecord,
} from "../../electron/launch.ts";
import {
  getCompiledSemanticActionCommandIndex,
  getCompiledSemanticActionSessionPrefix,
  isCompiledSemanticActionFindCommand,
} from "../../input-modes/semantic-action.ts";
import {
  redactNetworkSourceLookupSurface,
  redactNetworkSourceLookupUrl,
} from "../../input-modes/lookups.ts";
import {
  type CompiledAgentBrowserElectron,
  type CompiledAgentBrowserSemanticAction,
} from "../../input-modes/types.ts";
import { buildAgentBrowserNextActions } from "../../results/action-recommendations.ts";
import {
  buildPlaywrightSelectorHint,
  buildUnicodeSelectorHint,
} from "../../results/selector-hints.ts";
import {
  buildAgentBrowserResultCategoryDetails,
  classifyAgentBrowserDiagnostic,
} from "../../results/categories.ts";
import { extractUpstreamErrorCode, isAgentBrowserEnvelope } from "../../results/envelope.ts";
import { toModelVisibleData, toSnakeCaseKeys } from "../../results/tool-output-keys.ts";
import { formatAgentBrowserDiagnosticText } from "../../results/presentation/errors.ts";
import { type AgentBrowserEnvelope, type AgentBrowserNextAction } from "../../results/contracts.ts";
import { formatSessionArtifactRetentionSummary } from "../../results/artifact-manifest.ts";
import {
  alignPageChangeSummaryNextActionIds,
  appendUniqueAgentBrowserNextActions,
  applyNamespaceToNextActions,
  isStandaloneSnapshotNextAction,
  withOptionalSessionArgs,
} from "../../results/next-actions.ts";
import {
  buildConnectedSessionNextActions,
  buildNoActivePageNextActions,
  buildSessionAwareStaleRefNextActions,
  buildSessionTabRecoveryNextActions,
} from "../../results/recovery-next-actions.ts";
import {
  buildRichInputRecoveryDiagnostic,
  buildRichInputRecoveryNextActions,
  buildVisibleRefFallbackNextActions,
  formatRichInputRecoveryText,
  formatVisibleRefFallbackText,
  sanitizeVisibleRefFallbackDiagnostic,
} from "../../results/selector-recovery.ts";
import {
  buildNoActivePageRefSnapshotInvalidation,
  isNoActivePageSnapshotFailure,
  type SessionPageState,
  type SessionRefSnapshot,
  type SessionRefSnapshotInvalidation,
} from "../../session-page-state.ts";
import { extractExplicitSessionName } from "../../argv-grammar.ts";
import {
  redactInvocationArgs,
  redactSensitiveText,
  redactSensitiveValue,
  type OpenResultTabCorrection,
} from "../../runtime.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../parsing.ts";
import {
  buildClickDispatchNextActions,
  formatClickDispatchDiagnosticText,
} from "./click-dispatch.ts";
import {
  buildComboboxFocusNextActions,
  buildElectronBroadGetTextScopeNextActions,
  buildFillVerificationNextActions,
  buildOverlayBlockerNextActions,
  buildScrollNoopNextActions,
  buildSelectorTextVisibilityNextActions,
  buildSourceLookupElectronNextActions,
  collectVisibleRefFallbackDiagnostic,
  formatArtifactCleanupGuidanceText,
  formatComboboxFocusDiagnosticText,
  formatElectronBroadGetTextScopeText,
  formatEvalResultWarningText,
  formatEvalStdinHintText,
  formatFillVerificationText,
  formatOverlayBlockerText,
  formatRecordingDependencyWarningText,
  formatScrollNoopDiagnosticText,
  formatSelectorTextVisibilityText,
} from "./diagnostics.ts";
import { formatTimeoutPartialProgressText } from "./timeout-progress.ts";
import {
  buildElectronIdentifiers,
  buildElectronLifecycleNextActions,
  buildElectronMismatchNextActions,
  buildElectronRefFreshnessNextActions,
  buildManagedSessionFreshFailureNextActions,
  buildManagedSessionOutcome,
  buildSessionDetailFields,
  getSessionContextKey,
  formatElectronRefFreshnessText,
  formatManagedSessionOutcomeText,
} from "./session-state.ts";
import type {
  AboutBlankSessionMismatch,
  AgentBrowserExecutionPlan,
  AgentBrowserToolPresentation,
  AgentBrowserToolResult,
  FinalRecoveryState,
  FinalResultInput,
  ManagedSessionOutcome,
  PinnedBatchUnwrapMode,
} from "./types.ts";
import {
  ELECTRON_EXISTING_AUTH_GUIDANCE,
  ELECTRON_PROFILE_ISOLATION_NOTE,
} from "../electron-host/profile-isolation.ts";

export function buildMissingBinaryMessage(): string {
  return [
    "agent-browser is required but was not found on PATH.",
    "This project does not bundle agent-browser.",
    "Run `pi-agent-browser-doctor` for package/PATH diagnostics, then install agent-browser using the upstream docs:",
    "- https://agent-browser.dev/",
    "- https://github.com/vercel-labs/agent-browser",
  ].join("\n");
}

const SEMANTIC_ACTION_CANDIDATE_ACTION_IDS = new Set([
  "try-button-name-candidate",
  "try-link-name-candidate",
]);

export function formatSemanticActionCandidateText(
  actions: AgentBrowserNextAction[],
): string | undefined {
  const candidateActions = actions.filter(
    (action) => SEMANTIC_ACTION_CANDIDATE_ACTION_IDS.has(action.id) && action.params?.args,
  );
  if (candidateActions.length === 0) return undefined;
  return [
    "Agent-browser candidate fallbacks:",
    ...candidateActions.map(
      (action) =>
        `- ${action.id}: agent_browser ${JSON.stringify({ args: action.params?.args })} — ${action.reason}`,
    ),
  ].join("\n");
}

export function buildSemanticActionCandidateActions(
  compiled: CompiledAgentBrowserSemanticAction,
): AgentBrowserNextAction[] {
  const commandIndex = getCompiledSemanticActionCommandIndex(compiled);
  if (commandIndex < 0 || compiled.args[commandIndex] !== "find") return [];
  const locator = compiled.args[commandIndex + 1];
  const value = compiled.args[commandIndex + 2];
  if (!locator || !value) return [];
  const sessionPrefix = getCompiledSemanticActionSessionPrefix(compiled);
  const buildRoleCandidate = (role: string, id: string, reason: string): AgentBrowserNextAction => {
    const args = [...sessionPrefix, "find", "role", role, compiled.action];
    args.push("--name", value);
    return {
      id,
      params: { args: redactInvocationArgs(args) },
      reason,
      safety:
        "Candidate locator fallback only; inspect the page if multiple elements could match the same accessible name.",
      tool: "agent_browser" as const,
    };
  };
  if (locator === "text" && compiled.action === "click") {
    return [
      buildRoleCandidate(
        "button",
        "try-button-name-candidate",
        "Retry against a button with the same accessible name when text lookup misses.",
      ),
      buildRoleCandidate(
        "link",
        "try-link-name-candidate",
        "Retry against a link with the same accessible name when text lookup misses.",
      ),
    ];
  }
  return [];
}

export function buildWrapperRecoveryHint(options: {
  pinnedBatchUnwrapMode?: PinnedBatchUnwrapMode;
  sessionTabCorrection?: OpenResultTabCorrection;
}): string | undefined {
  const wrapperManagedContexts = [
    options.sessionTabCorrection ? "session tab correction" : undefined,
    options.pinnedBatchUnwrapMode ? "pinned batch routing" : undefined,
  ].filter((item): item is string => item !== undefined);
  if (wrapperManagedContexts.length === 0) return undefined;
  return `Wrapper recovery hint: this call used ${wrapperManagedContexts.join(" and ")}. Inspect details.effectiveArgs and details.sessionTabCorrection; if the selected tab looks wrong, run tab list for the same session before retrying.`;
}

export function redactExactSensitiveText(text: string, sensitiveValues: string[]): string {
  let redacted = text;
  for (const value of sensitiveValues) redacted = redacted.split(value).join("[REDACTED]");
  return redacted;
}

export function redactExactSensitiveValue(
  value: RuntimeValue,
  sensitiveValues: string[],
): RuntimeValue {
  if (sensitiveValues.length === 0) return value;
  if (hasRuntimeType(value, "string")) return redactExactSensitiveText(value, sensitiveValues);
  if (isRuntimeArray(value))
    return value.map((item) => redactExactSensitiveValue(item, sensitiveValues));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [
      key,
      redactExactSensitiveValue(entryValue, sensitiveValues),
    ]),
  );
}

export function redactToolDetails(details: RuntimeValue, sensitiveValues: string[]): RuntimeValue {
  return redactSensitiveValue(redactExactSensitiveValue(details, sensitiveValues));
}

export function redactEnvelopeExactValues(
  envelope: AgentBrowserEnvelope,
  sensitiveValues: string[],
): AgentBrowserEnvelope {
  const redacted = redactExactSensitiveValue(envelope, sensitiveValues);
  return isAgentBrowserEnvelope(redacted) ? redacted : { success: envelope.success };
}

export function redactRecoveryHint(
  recoveryHint: AgentBrowserExecutionPlan["recoveryHint"] | undefined,
): AgentBrowserExecutionPlan["recoveryHint"] | undefined {
  if (!recoveryHint) return undefined;
  const exampleArgs = redactInvocationArgs(recoveryHint.exampleArgs);
  return {
    ...recoveryHint,
    exampleArgs,
    exampleParams: { ...recoveryHint.exampleParams, args: exampleArgs },
  };
}

export function buildJsonVisibleContent(options: {
  error: unknown;
  presentation: AgentBrowserToolPresentation;
  succeeded: boolean;
  warnings?: string[];
}): AgentBrowserToolResult["content"] {
  const { error, presentation, succeeded, warnings } = options;
  const payload = redactSensitiveValue({
    artifacts: toSnakeCaseKeys(presentation.artifacts),
    data: toModelVisibleData(presentation.data),
    error,
    success: succeeded,
    warnings: warnings && warnings.length > 0 ? warnings : undefined,
  });
  if (
    isRecord(payload) &&
    isRecord(payload.data) &&
    isRecord(presentation.data) &&
    hasRuntimeType(presentation.data.wsUrl, "string")
  )
    payload.data.ws_url = presentation.data.wsUrl;
  const images = presentation.content.filter(
    (item): item is { data: string; mimeType: string; type: "image" } => item.type === "image",
  );
  return [{ type: "text", text: JSON.stringify(payload, null, 2) }, ...images];
}

export function getElectronLaunchFailureCategory(
  failure: ElectronLaunchFailure,
): "aborted" | "policy-blocked" | "timeout" | "upstream-error" | "validation-error" {
  if (failure.reason === "aborted") return "aborted";
  if (failure.reason === "policy-blocked") return "policy-blocked";
  if (failure.reason === "timeout") return "timeout";
  if (failure.reason === "non-electron-target") return "validation-error";
  return "upstream-error";
}

type ElectronLaunchDiagnostics = NonNullable<ElectronLaunchFailure["diagnostics"]>;
type DevToolsActivePortDiagnostics = NonNullable<ElectronLaunchDiagnostics["devToolsActivePort"]>;

const ELECTRON_LAUNCH_RETRY_GUIDANCE =
  "Retry guidance: increase electron.timeout_ms, try target_type:'any', pass an explicit app_path/executable_path, quit any already-running singleton instance, then retry launch.";

function describeLaunchPidState(pidAlive: boolean | undefined): string {
  if (pidAlive === undefined) return "state unknown";
  return pidAlive ? "alive before cleanup" : "not alive before cleanup";
}

function formatLaunchPidLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  if (diagnostics.pid === undefined) return [];
  return [`- PID: ${diagnostics.pid} (${describeLaunchPidState(diagnostics.pidAlive)}).`];
}

function formatLaunchExitLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  if (diagnostics.exitCode === undefined && diagnostics.exitSignal === undefined) return [];
  const exitParts = [
    diagnostics.exitCode !== undefined ? `code ${diagnostics.exitCode}` : undefined,
    diagnostics.exitSignal ? `signal ${diagnostics.exitSignal}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  return [`- Process exit: ${exitParts || "not observed before cleanup"}.`];
}

function formatLaunchProfileLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  return diagnostics.userDataDir ? [`- Wrapper profile: ${diagnostics.userDataDir}`] : [];
}

function describeDevToolsActivePort(activePort: DevToolsActivePortDiagnostics): string {
  if (activePort.port) return `found port ${activePort.port}`;
  const errorSuffix = activePort.error ? ` (${activePort.error})` : "";
  return activePort.found ? `found but invalid${errorSuffix}` : `missing${errorSuffix}`;
}

function formatLaunchDevToolsPortLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  const activePort = diagnostics.devToolsActivePort;
  if (!activePort) return [];
  return [`- DevToolsActivePort: ${describeDevToolsActivePort(activePort)} at ${activePort.path}.`];
}

function formatLaunchCdpLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  return diagnostics.cdpVersionReached === false
    ? ["- CDP /json/version: did not return a valid payload before timeout."]
    : [];
}

function formatLaunchTimingLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  if (diagnostics.timeoutMs === undefined && diagnostics.elapsedMs === undefined) return [];
  const timeoutText =
    diagnostics.timeoutMs !== undefined ? ` of ${diagnostics.timeoutMs}ms timeout` : "";
  return [`- Timing: ${diagnostics.elapsedMs ?? "unknown"}ms elapsed${timeoutText}.`];
}

function formatLaunchOutputCaptureLines(diagnostics: ElectronLaunchDiagnostics): string[] {
  return diagnostics.outputCaptured
    ? []
    : ["- App stdout/stderr: not captured by this wrapper launch path."];
}

const ELECTRON_LAUNCH_DIAGNOSTIC_LINE_FORMATTERS = [
  formatLaunchPidLines,
  formatLaunchExitLines,
  formatLaunchProfileLines,
  formatLaunchDevToolsPortLines,
  formatLaunchCdpLines,
  formatLaunchTimingLines,
  formatLaunchOutputCaptureLines,
];

function formatElectronLaunchFailureDiagnostics(
  failure: ElectronLaunchFailure | undefined,
): string | undefined {
  const diagnostics = failure?.diagnostics;
  if (!diagnostics) return undefined;
  const lines = [
    "Electron launch diagnostics:",
    ...ELECTRON_LAUNCH_DIAGNOSTIC_LINE_FORMATTERS.flatMap((formatLines) =>
      formatLines(diagnostics),
    ),
  ];
  if (failure?.reason !== "aborted") lines.push(ELECTRON_LAUNCH_RETRY_GUIDANCE);
  return lines.join("\n");
}

export function buildElectronHostFailureResult(options: {
  compiledElectron: CompiledAgentBrowserElectron;
  errorText: string;
  failureCategory?:
    | "aborted"
    | "cleanup-failed"
    | "policy-blocked"
    | "timeout"
    | "upstream-error"
    | "validation-error";
  launchFailure?: ElectronLaunchFailure;
  managedSessionOutcome?: ManagedSessionOutcome;
  status?: string;
}): AgentBrowserToolResult {
  const categoryDetails = buildAgentBrowserResultCategoryDetails({
    args: [],
    command: "electron",
    errorText: options.errorText,
    failureCategory: options.failureCategory,
    succeeded: false,
    timedOut: options.failureCategory === "timeout",
  });
  const text = [
    options.errorText,
    categoryDetails.diagnostic
      ? formatAgentBrowserDiagnosticText(categoryDetails.diagnostic)
      : undefined,
    formatElectronLaunchFailureDiagnostics(options.launchFailure),
    options.launchFailure?.cleanupError
      ? `Electron launch cleanup warning: ${options.launchFailure.cleanupError}`
      : undefined,
  ]
    .filter((item): item is string => item !== undefined && item.length > 0)
    .join("\n");
  const args: string[] = [];
  const details = {
    args,
    compiledElectron: options.compiledElectron,
    electron: {
      action: options.compiledElectron.action,
      error: options.errorText,
      failure: options.launchFailure,
      status: options.status ?? "failed",
    },
    managedSessionOutcome: options.managedSessionOutcome,
    ...categoryDetails,
    summary: options.errorText,
  };
  return {
    content: [{ type: "text", text: redactSensitiveText(text) }],
    details: redactToolDetails(details, []),
    isError: true,
  };
}

export function formatElectronTargetLines(targets: ElectronCdpTarget[], limit = 8): string[] {
  const shownTargets = targets.slice(0, limit);
  const lines = shownTargets.map((target) => {
    const typeAndTitle = [target.type, target.title].filter(Boolean).join(" ");
    const label =
      [typeAndTitle, target.id].find((part) => part !== undefined && part !== "") ?? "target";
    return `- ${label}${target.url ? ` — ${target.url}` : ""}`;
  });
  if (targets.length > shownTargets.length)
    lines.push(`- ... ${targets.length - shownTargets.length} more target(s) omitted`);
  return lines;
}

export function formatElectronLaunchText(options: {
  handoff?: FinalResultInput["electronHandoff"];
  record: ElectronLaunchRecord;
  targets: ElectronCdpTarget[];
  upstreamText: string;
}): string {
  const lines = [
    `Electron launch: ${options.record.appName} attached as ${options.record.sessionName ?? "managed session"} (launch_id ${options.record.launchId}, port ${options.record.port}).`,
    `Identifiers: launch_id ${options.record.launchId} for electron.status/electron.cleanup/electron.probe; session_name ${options.record.sessionName ?? "not attached"} for browser snapshot/tab commands.`,
    ELECTRON_PROFILE_ISOLATION_NOTE,
    ELECTRON_EXISTING_AUTH_GUIDANCE,
    ...formatElectronTargetLines(options.targets),
  ];
  if (options.handoff?.handoff === "snapshot")
    lines.push(
      options.handoff.refSnapshot && options.handoff.refSnapshot.refIds.length > 0
        ? `Snapshot handoff: ${options.handoff.refSnapshot.refIds.length} interactive ref(s)${options.handoff.snapshotRetryCount ? ` after ${options.handoff.snapshotRetryCount} retry attempt(s)` : ""}.`
        : "Snapshot handoff: no interactive refs returned after a short readiness retry; run snapshot -i once more before assuming the Electron UI is unusable.",
    );
  else if (options.handoff?.handoff === "tabs")
    lines.push(
      "Tabs handoff completed: safer diagnostic starting point; no interactive refs were captured.",
    );
  else if (options.handoff?.handoff === "connect")
    lines.push("Connect handoff completed: run snapshot -i before using interactive refs.");
  lines.push(
    `Cleanup: use details.nextActions cleanup-electron-launch or call electron.cleanup with launch_id ${options.record.launchId} when finished.`,
  );
  if (options.handoff?.error) lines.push(`Handoff warning: ${options.handoff.error}`);
  if (options.upstreamText.trim().length > 0) lines.push("", options.upstreamText.trim());
  return lines.join("\n");
}

function selectPresentationContent(options: {
  plainTextInspection: boolean;
  presentation: AgentBrowserToolPresentation;
  presentationEnvelope?: AgentBrowserEnvelope;
  succeeded: boolean;
  userRequestedJson: boolean;
  warningText?: string;
}): AgentBrowserToolResult["content"] {
  const { presentation, warningText } = options;
  if (options.userRequestedJson && !options.plainTextInspection)
    return buildJsonVisibleContent({
      error: options.presentationEnvelope?.error,
      presentation,
      succeeded: options.succeeded,
      warnings: warningText ? [warningText] : undefined,
    });
  return warningText ? [...presentation.content] : presentation.content;
}

export function buildRedactedPresentationContent(options: {
  exactSensitiveValues: string[];
  plainTextInspection: boolean;
  presentation: AgentBrowserToolPresentation;
  presentationEnvelope?: AgentBrowserEnvelope;
  succeeded: boolean;
  userRequestedJson: boolean;
  warningText?: string;
}): AgentBrowserToolResult["content"] {
  const {
    exactSensitiveValues,
    plainTextInspection,
    presentation,
    presentationEnvelope,
    succeeded,
    userRequestedJson,
    warningText,
  } = options;
  const contentWithSessionWarnings = selectPresentationContent({
    plainTextInspection,
    presentation,
    presentationEnvelope,
    succeeded,
    userRequestedJson,
    warningText,
  });
  if (warningText && !userRequestedJson) {
    if (contentWithSessionWarnings[0]?.type === "text")
      contentWithSessionWarnings[0] = {
        ...contentWithSessionWarnings[0],
        text: `${warningText}\n\n${contentWithSessionWarnings[0].text}`,
      };
    else contentWithSessionWarnings.unshift({ type: "text", text: warningText });
  }
  const redactedContent: NonNullable<AgentBrowserToolResult["content"]> =
    contentWithSessionWarnings.map((item) => {
      if (item.type !== "text") return item;
      const exactRedactedText = redactExactSensitiveText(item.text, exactSensitiveValues);
      return userRequestedJson && !plainTextInspection
        ? { ...item, text: exactRedactedText }
        : { ...item, text: redactSensitiveText(exactRedactedText) };
    });
  return redactedContent;
}

interface FinalResultRecoveryOptions {
  aboutBlankSessionMismatch?: AboutBlankSessionMismatch;
  batchRefSnapshotState?: {
    snapshot?: SessionRefSnapshot;
    invalidation?: SessionRefSnapshotInvalidation;
  };
  commandTokens: string[];
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction;
  currentRefSnapshot?: SessionRefSnapshot;
  currentRefSnapshotInvalidation?: SessionRefSnapshotInvalidation;
  currentSessionTabTarget?: FinalResultInput["currentSessionTabTarget"];
  cwd: string;
  electronPostCommandHealth?: FinalResultInput["electronPostCommandHealth"];
  errorText?: string;
  executionPlan: AgentBrowserExecutionPlan;
  parseError?: string;
  plainTextInspection: boolean;
  presentation: AgentBrowserToolPresentation;
  processResult: FinalResultInput["processResult"];
  redactedProcessArgs: string[];
  runtimeToolArgs: string[];
  sessionPageState: SessionPageState;
  sessionPageStateUpdate: ReturnType<SessionPageState["beginUpdate"]>;
  sessionTabCorrection?: FinalResultInput["sessionTabCorrection"];
  signal?: AbortSignal;
  succeeded: boolean;
}

type RecoveryRefSnapshotState = Pick<
  FinalRecoveryState,
  "currentRefSnapshot" | "currentRefSnapshotInvalidation"
>;

interface SelectorRecovery {
  refSnapshotState?: RecoveryRefSnapshotState;
  visibleRefFallbackDiagnostic: FinalRecoveryState["visibleRefFallbackDiagnostic"];
}

function hasTabDriftEvidence(options: FinalResultRecoveryOptions): boolean {
  return (
    options.aboutBlankSessionMismatch !== undefined ||
    options.electronPostCommandHealth !== undefined ||
    options.sessionTabCorrection !== undefined
  );
}

function buildRecoveryCategoryDetails(options: FinalResultRecoveryOptions) {
  const { presentation } = options;
  return buildAgentBrowserResultCategoryDetails({
    artifacts: presentation.artifacts,
    args: options.redactedProcessArgs,
    command: options.executionPlan.commandInfo.command,
    confirmationRequired: presentation.summary.startsWith("Confirmation required"),
    errorText: options.errorText ?? presentation.summary,
    failureCategory:
      presentation.failureCategory ??
      presentation.batchFailure?.failedStep.failureCategory ??
      (options.electronPostCommandHealth ? "tab-drift" : undefined),
    inspection: options.plainTextInspection,
    parseError: options.parseError,
    savedFile: presentation.savedFile,
    spawnError: options.processResult.spawnError?.message,
    succeeded: options.succeeded,
    tabDrift: !options.succeeded && hasTabDriftEvidence(options),
    timedOut: options.processResult.timedOut,
    validationError: undefined,
  });
}

async function recoverMissingSelector(
  options: FinalResultRecoveryOptions,
  sessionName: string | undefined,
): Promise<SelectorRecovery> {
  const { namespace } = options.executionPlan;
  const visibleRefFallbackDiagnostic = await collectVisibleRefFallbackDiagnostic({
    commandTokens: options.presentation.batchFailure?.failedStep.command ?? options.commandTokens,
    compiledSemanticAction: options.compiledSemanticAction,
    cwd: options.cwd,
    namespace,
    sessionName,
    signal: options.signal,
  });
  const sessionKey = getSessionContextKey(sessionName, namespace);
  if (!visibleRefFallbackDiagnostic || !sessionKey) return { visibleRefFallbackDiagnostic };
  const refUpdate = options.sessionPageState.applyRefSnapshot({
    fallbackTarget: options.currentSessionTabTarget,
    sessionName: sessionKey,
    snapshot: visibleRefFallbackDiagnostic.snapshot,
    update: options.sessionPageStateUpdate,
  });
  return {
    refSnapshotState: {
      currentRefSnapshot: refUpdate.refSnapshot,
      currentRefSnapshotInvalidation: refUpdate.refSnapshotInvalidation,
    },
    visibleRefFallbackDiagnostic,
  };
}

function isNoActivePageRecoveryFailure(
  options: FinalResultRecoveryOptions,
  categoryDetails: FinalRecoveryState["categoryDetails"],
): boolean {
  if (categoryDetails.resultCategory !== "failure") return false;
  return (
    isNoActivePageSnapshotFailure(
      options.executionPlan.commandInfo.command,
      options.errorText ?? options.presentation.summary,
    ) || options.batchRefSnapshotState?.invalidation?.reason === "no-active-page"
  );
}

function invalidateNoActivePageRefs(
  options: FinalResultRecoveryOptions,
): RecoveryRefSnapshotState | undefined {
  const executionSessionKey = getSessionContextKey(
    options.executionPlan.sessionName,
    options.executionPlan.namespace,
  );
  if (!executionSessionKey) return undefined;
  const refUpdate = options.sessionPageState.applyRefSnapshotInvalidation({
    invalidation: buildNoActivePageRefSnapshotInvalidation(),
    sessionName: executionSessionKey,
    update: options.sessionPageStateUpdate,
  });
  return {
    currentRefSnapshot: refUpdate.refSnapshot,
    currentRefSnapshotInvalidation: refUpdate.refSnapshotInvalidation,
  };
}

function resolveRecoveryRefSnapshotState(
  options: FinalResultRecoveryOptions,
  selectorRecovery: SelectorRecovery,
  noActivePageSnapshotFailure: boolean,
): RecoveryRefSnapshotState {
  const invalidated = noActivePageSnapshotFailure ? invalidateNoActivePageRefs(options) : undefined;
  return (
    invalidated ??
    selectorRecovery.refSnapshotState ?? {
      currentRefSnapshot: options.currentRefSnapshot,
      currentRefSnapshotInvalidation: options.currentRefSnapshotInvalidation,
    }
  );
}

export async function prepareFinalResultRecoveryState(
  options: FinalResultRecoveryOptions,
): Promise<FinalRecoveryState> {
  const categoryDetails = buildRecoveryCategoryDetails(options);
  const visibleRefFallbackSessionName =
    options.executionPlan.sessionName ?? extractExplicitSessionName(options.runtimeToolArgs);
  const selectorRecovery: SelectorRecovery =
    categoryDetails.failureCategory === "selector-not-found"
      ? await recoverMissingSelector(options, visibleRefFallbackSessionName)
      : { visibleRefFallbackDiagnostic: undefined };
  const { visibleRefFallbackDiagnostic } = selectorRecovery;
  const noActivePageSnapshotFailure = isNoActivePageRecoveryFailure(options, categoryDetails);
  const refSnapshotState = resolveRecoveryRefSnapshotState(
    options,
    selectorRecovery,
    noActivePageSnapshotFailure,
  );
  return {
    categoryDetails,
    currentRefSnapshot: refSnapshotState.currentRefSnapshot,
    currentRefSnapshotInvalidation: refSnapshotState.currentRefSnapshotInvalidation,
    noActivePageSnapshotFailure,
    richInputRecoveryDiagnostic: buildRichInputRecoveryDiagnostic(visibleRefFallbackDiagnostic),
    visibleRefFallbackDiagnostic,
    visibleRefFallbackSessionName,
  };
}

function formatTimeoutStepReference(stepIndex: number | undefined, prefix: string): string {
  return stepIndex === undefined ? "" : `${prefix}${stepIndex}`;
}

function buildTimeoutRetryNextAction(
  options: FinalResultInput,
  retryArgs: string[],
  freshSessionAbandoned: boolean,
): AgentBrowserNextAction {
  const stepReference = formatTimeoutStepReference(
    options.timeoutPartialProgress?.retryStep?.index,
    " ",
  );
  return {
    id: "retry-timeout-step",
    params: freshSessionAbandoned
      ? { args: retryArgs, session_mode: "fresh" }
      : { args: withOptionalSessionArgs(options.executionPlan.sessionName, retryArgs) },
    reason: freshSessionAbandoned
      ? `Retry the first incomplete timed-out step${stepReference} in a fresh browser session because the timed-out fresh session was not proven live.`
      : `Retry the first incomplete timed-out step${stepReference} against the current browser session.`,
    safety:
      "Only read-only or idempotent timeout steps get executable retry args; inspect current page/artifact state before using the action.",
    tool: "agent_browser" as const,
  };
}

function buildTimeoutInspectNextAction(
  sessionName: string,
  stepIndex: number | undefined,
): AgentBrowserNextAction {
  return {
    id: "inspect-current-page-after-timeout",
    params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
    reason: `Inspect the current page after timeout before deciding how to resume${formatTimeoutStepReference(stepIndex, " from incomplete step ")}.`,
    safety:
      "Read details.timeoutPartialProgress first. Do not blindly retry mutating steps such as clicks, fills, key presses, selects, or checks; split the remaining flow into shorter batches around the next navigation or DOM mutation boundary.",
    tool: "agent_browser" as const,
  };
}

function buildTimeoutPartialProgressNextActions(
  options: FinalResultInput,
): AgentBrowserNextAction[] {
  const progress = options.timeoutPartialProgress;
  const retryArgs = progress?.retryStep?.retry?.args;
  const freshSessionAbandoned =
    options.sessionMode === "fresh" && progress?.liveUrlRecovered !== true;
  if (retryArgs) return [buildTimeoutRetryNextAction(options, retryArgs, freshSessionAbandoned)];
  const { sessionName } = options.executionPlan;
  if (!progress || freshSessionAbandoned || !sessionName) return [];
  return [buildTimeoutInspectNextAction(sessionName, progress.retryStep?.index)];
}

function buildDialogTimeoutNextActions(options: {
  command?: string;
  sessionName?: string;
}): AgentBrowserNextAction[] {
  if (
    options.command !== "dialog" &&
    options.command !== "click" &&
    options.command !== "tap" &&
    options.command !== "find" &&
    options.command !== "eval"
  )
    return [];
  return [
    {
      id: "inspect-dialog-after-timeout",
      params: { args: withOptionalSessionArgs(options.sessionName, ["dialog", "status"]) },
      reason:
        "Check whether a blocking JavaScript dialog is pending after the timed-out interaction.",
      safety:
        "Read-only dialog status; this wrapper bounds dialog commands so recovery attempts do not wait for the full default watchdog.",
      tool: "agent_browser" as const,
    },
    {
      id: "dismiss-dialog-after-timeout",
      params: { args: withOptionalSessionArgs(options.sessionName, ["dialog", "dismiss"]) },
      reason:
        "Dismiss a pending alert/confirm/prompt when the workflow can safely abandon the dialog.",
      safety: "Only run when dismissing/canceling the dialog is acceptable for the user flow.",
      tool: "agent_browser" as const,
    },
    {
      id: "recover-fresh-session-after-dialog-timeout",
      params: { args: ["open", "about:blank"], session_mode: "fresh" as const },
      reason:
        "Start a clean browser session if the current session remains blocked behind a JavaScript dialog.",
      safety:
        "Replace about:blank with the intended recovery URL; this abandons the blocked managed session.",
      tool: "agent_browser" as const,
    },
  ];
}

interface NextActionContributor {
  collect: (options: FinalResultInput) => AgentBrowserNextAction[] | undefined;
  unique: boolean;
}

function appendNextActions(collect: NextActionContributor["collect"]): NextActionContributor {
  return { collect, unique: false };
}

function appendUniqueNextActions(collect: NextActionContributor["collect"]): NextActionContributor {
  return { collect, unique: true };
}

function applyNextActionContributors(
  nextActions: AgentBrowserNextAction[],
  options: FinalResultInput,
  contributors: NextActionContributor[],
): void {
  for (const { collect, unique } of contributors) {
    const actions = collect(options);
    if (unique) appendUniqueAgentBrowserNextActions(nextActions, actions);
    else if (actions && actions.length > 0) nextActions.push(...actions);
  }
}

function hasFailureCategory(
  options: FinalResultInput,
  failureCategory: FinalResultInput["categoryDetails"]["failureCategory"],
): boolean {
  return options.categoryDetails.failureCategory === failureCategory;
}

function collectConnectedSessionNextActions(options: FinalResultInput) {
  const connected =
    options.categoryDetails.resultCategory === "success" &&
    options.executionPlan.commandInfo.command === "connect" &&
    !options.electronLaunchRecord;
  return connected
    ? buildConnectedSessionNextActions(options.executionPlan.sessionName)
    : undefined;
}

function collectNoActivePageNextActions(options: FinalResultInput) {
  return options.noActivePageSnapshotFailure
    ? buildNoActivePageNextActions(options.executionPlan.sessionName)
    : undefined;
}

const SESSION_STATE_NEXT_ACTION_CONTRIBUTORS = [
  appendUniqueNextActions(collectConnectedSessionNextActions),
  appendUniqueNextActions(collectNoActivePageNextActions),
];

function collectAboutBlankRecoveryNextActions(
  options: FinalResultInput,
  mismatch: NonNullable<FinalResultInput["aboutBlankSessionMismatch"]>,
) {
  return buildSessionTabRecoveryNextActions({
    kind: "about-blank",
    recoveryApplied: mismatch.recoveryApplied,
    sessionName: options.executionPlan.sessionName,
    tabCorrection: mismatch.recoveryApplied ? options.sessionTabCorrection : undefined,
    target: { title: mismatch.targetTitle, url: mismatch.targetUrl },
  });
}

function collectTabDriftRecoveryNextActions(options: FinalResultInput) {
  const tabCorrection = options.sessionTabCorrection ?? options.openResultTabCorrection;
  if (options.categoryDetails.resultCategory !== "success" || !tabCorrection) return undefined;
  return buildSessionTabRecoveryNextActions({
    kind: "tab-drift",
    recoveryApplied: true,
    sessionName: options.executionPlan.sessionName,
    tabCorrection,
    target: options.currentSessionTabTarget ?? options.priorSessionTabTarget,
  });
}

function applySessionTabRecoveryNextActions(
  nextActions: AgentBrowserNextAction[],
  options: FinalResultInput,
): AgentBrowserNextAction[] {
  const mismatch = options.aboutBlankSessionMismatch;
  if (!mismatch) {
    appendUniqueAgentBrowserNextActions(nextActions, collectTabDriftRecoveryNextActions(options));
    return nextActions;
  }
  appendUniqueAgentBrowserNextActions(
    nextActions,
    collectAboutBlankRecoveryNextActions(options, mismatch),
  );
  return mismatch.recoveryApplied
    ? nextActions
    : nextActions.filter((action) => !isStandaloneSnapshotNextAction(action));
}

function collectVisibleRefFallbackNextActions(options: FinalResultInput) {
  if (!options.visibleRefFallbackDiagnostic) return undefined;
  return buildVisibleRefFallbackNextActions({
    diagnostic: options.visibleRefFallbackDiagnostic,
    sessionName: options.visibleRefFallbackSessionName,
  });
}

function collectRichInputRecoveryNextActions(options: FinalResultInput) {
  if (!options.richInputRecoveryDiagnostic) return undefined;
  return buildRichInputRecoveryNextActions({
    diagnostic: options.richInputRecoveryDiagnostic,
    sessionName: options.visibleRefFallbackSessionName,
  });
}

function collectElectronHealthNextActions(options: FinalResultInput) {
  const launchId = options.electronPostCommandHealth?.launchId;
  const electronRecord =
    launchId === undefined ? undefined : options.electronLaunchRecords.get(launchId);
  return electronRecord ? buildElectronLifecycleNextActions(electronRecord) : undefined;
}

function collectElectronMismatchNextActions(options: FinalResultInput) {
  const mismatch = options.electronSessionMismatch;
  const electronRecord = mismatch
    ? options.electronLaunchRecords.get(mismatch.launchId)
    : undefined;
  if (!mismatch || !electronRecord) return undefined;
  return buildElectronMismatchNextActions(electronRecord, mismatch.liveTarget);
}

function buildSelectorHintInput(options: FinalResultInput) {
  return {
    commandTokens: redactInvocationArgs(
      options.presentation.batchFailure?.failedStep.command ?? options.commandTokens,
    ),
    sessionName: options.executionPlan.sessionName,
  };
}

function collectPlaywrightSelectorHintNextActions(options: FinalResultInput) {
  if (!hasFailureCategory(options, "selector-not-found")) return undefined;
  return buildPlaywrightSelectorHint(buildSelectorHintInput(options));
}

function collectUnicodeSelectorHintNextActions(options: FinalResultInput) {
  if (!hasFailureCategory(options, "selector-not-found") || options.currentRefSnapshotInvalidation)
    return undefined;
  return buildUnicodeSelectorHint({
    ...buildSelectorHintInput(options),
    snapshot: options.currentRefSnapshot,
  });
}

function collectSemanticActionCandidateNextActions(options: FinalResultInput) {
  const semanticAction = options.redactedCompiledSemanticAction;
  if (!hasFailureCategory(options, "selector-not-found") || !semanticAction) return undefined;
  return buildSemanticActionCandidateActions(semanticAction);
}

function collectOverlayBlockerNextActions(options: FinalResultInput) {
  if (!options.overlayBlockerDiagnostic) return undefined;
  return buildOverlayBlockerNextActions({
    diagnostic: options.overlayBlockerDiagnostic,
    sessionName: options.executionPlan.sessionName,
  });
}

function collectFillVerificationNextActions(options: FinalResultInput) {
  if (!options.fillVerificationDiagnostic) return undefined;
  return buildFillVerificationNextActions(
    options.fillVerificationDiagnostic,
    options.executionPlan.sessionName,
  );
}

function collectElectronRefFreshnessNextActions(options: FinalResultInput) {
  return options.electronRefFreshnessDiagnostic
    ? buildElectronRefFreshnessNextActions(options.executionPlan.sessionName)
    : undefined;
}

function collectSelectorTextVisibilityNextActions(options: FinalResultInput) {
  if (options.selectorTextVisibilityDiagnostics.length === 0) return undefined;
  return buildSelectorTextVisibilityNextActions({
    diagnostics: options.selectorTextVisibilityDiagnostics,
    sessionName: options.executionPlan.sessionName,
  });
}

function collectElectronGetTextScopeNextActions(options: FinalResultInput) {
  if (options.electronBroadGetTextScopeDiagnostics.length === 0) return undefined;
  return buildElectronBroadGetTextScopeNextActions({
    diagnostics: options.electronBroadGetTextScopeDiagnostics,
    sessionName: options.executionPlan.sessionName,
  });
}

function collectSourceLookupElectronNextActions(options: FinalResultInput) {
  return options.sourceLookup?.electronContext
    ? buildSourceLookupElectronNextActions(options.sourceLookup)
    : undefined;
}

function collectClickDispatchNextActions(options: FinalResultInput) {
  if (!options.clickDispatchDiagnostic) return undefined;
  return buildClickDispatchNextActions({
    commandTokens: options.commandTokens,
    diagnostic: options.clickDispatchDiagnostic,
    sessionName: options.executionPlan.sessionName,
  });
}

function collectScrollNoopNextActions(options: FinalResultInput) {
  return options.scrollNoopDiagnostic
    ? buildScrollNoopNextActions(options.executionPlan.sessionName)
    : undefined;
}

function collectComboboxFocusNextActions(options: FinalResultInput) {
  return options.comboboxFocusDiagnostic
    ? buildComboboxFocusNextActions(options.executionPlan.sessionName)
    : undefined;
}

function collectManagedSessionNextActions(options: FinalResultInput) {
  return options.managedSessionOutcome
    ? buildManagedSessionFreshFailureNextActions(options.managedSessionOutcome)
    : undefined;
}

function isWatchdogTimeout(options: FinalResultInput): boolean {
  return hasFailureCategory(options, "timeout") && options.processResult.timedOut;
}

function collectTimeoutProgressNextActions(options: FinalResultInput) {
  return isWatchdogTimeout(options) ? buildTimeoutPartialProgressNextActions(options) : undefined;
}

function collectDialogTimeoutNextActions(options: FinalResultInput) {
  if (!isWatchdogTimeout(options)) return undefined;
  return buildDialogTimeoutNextActions({
    command: options.executionPlan.commandInfo.command,
    sessionName: options.executionPlan.sessionName,
  });
}

function collectStaleRefSemanticRetryNextActions(
  options: FinalResultInput,
): AgentBrowserNextAction[] | undefined {
  const semanticAction = options.redactedCompiledSemanticAction;
  if (
    !hasFailureCategory(options, "stale-ref") ||
    !semanticAction ||
    !isCompiledSemanticActionFindCommand(options.compiledSemanticAction)
  )
    return undefined;
  return [
    {
      id: "retry-semantic-action-after-stale-ref",
      params: { args: semanticAction.args },
      reason:
        "Retry the same semantic target via its compiled find command after the upstream stale-ref failure proves the prior action did not execute.",
      safety:
        "Use only for the same intended target; direct stale @refs still require a fresh snapshot or stable locator before retrying.",
      tool: "agent_browser" as const,
    },
  ];
}

function collectElectronLaunchNextActions(options: FinalResultInput) {
  const record = options.electronLaunchRecord;
  if (!record) return undefined;
  return buildAgentBrowserNextActions({
    electron: {
      launchId: record.launchId,
      sessionName: record.sessionName,
      status: record.cleanupState,
    },
    failureCategory: options.categoryDetails.failureCategory,
    resultCategory: options.categoryDetails.resultCategory,
    successCategory: options.categoryDetails.successCategory,
  });
}

const DIAGNOSTIC_NEXT_ACTION_CONTRIBUTORS = [
  appendNextActions(collectVisibleRefFallbackNextActions),
  appendNextActions(collectRichInputRecoveryNextActions),
  appendUniqueNextActions(collectElectronHealthNextActions),
  appendUniqueNextActions(collectElectronMismatchNextActions),
  appendNextActions(collectPlaywrightSelectorHintNextActions),
  appendNextActions(collectUnicodeSelectorHintNextActions),
  appendNextActions(collectSemanticActionCandidateNextActions),
  appendNextActions(collectOverlayBlockerNextActions),
  appendUniqueNextActions(collectFillVerificationNextActions),
  appendUniqueNextActions(collectElectronRefFreshnessNextActions),
  appendNextActions(collectSelectorTextVisibilityNextActions),
  appendNextActions(collectElectronGetTextScopeNextActions),
  appendUniqueNextActions(collectSourceLookupElectronNextActions),
  appendNextActions(collectClickDispatchNextActions),
  appendNextActions(collectScrollNoopNextActions),
  appendNextActions(collectComboboxFocusNextActions),
  appendUniqueNextActions(collectManagedSessionNextActions),
  appendUniqueNextActions(collectTimeoutProgressNextActions),
  appendUniqueNextActions(collectDialogTimeoutNextActions),
  appendNextActions(collectStaleRefSemanticRetryNextActions),
  appendNextActions(collectElectronLaunchNextActions),
];

function buildResultNextActions(options: FinalResultInput): AgentBrowserNextAction[] | undefined {
  const presentedNextActions = options.presentation.nextActions
    ? [...options.presentation.nextActions]
    : [];
  applyNextActionContributors(
    presentedNextActions,
    options,
    SESSION_STATE_NEXT_ACTION_CONTRIBUTORS,
  );
  const recoveredNextActions = applySessionTabRecoveryNextActions(presentedNextActions, options);
  const nextActions = hasFailureCategory(options, "stale-ref")
    ? [...buildSessionAwareStaleRefNextActions(options.executionPlan.sessionName)]
    : recoveredNextActions;
  applyNextActionContributors(nextActions, options, DIAGNOSTIC_NEXT_ACTION_CONTRIBUTORS);
  return nextActions.length > 0 ? nextActions : undefined;
}

function withFinalDiagnostic(options: FinalResultInput): FinalResultInput {
  const { categoryDetails } = options;
  if (options.succeeded || categoryDetails.failureCategory === undefined) return options;
  return {
    ...options,
    categoryDetails: {
      ...categoryDetails,
      diagnostic: classifyAgentBrowserDiagnostic({
        command: options.executionPlan.commandInfo.command,
        errorText: options.errorText ?? options.presentation.summary,
        failureCategory: categoryDetails.failureCategory,
        parseError: options.parseError,
        spawnError: options.processResult.spawnError?.message,
        timedOut: options.processResult.timedOut,
        upstreamErrorCode: extractUpstreamErrorCode(options.presentationEnvelope),
      }),
    },
  };
}

export function addDiagnosticToJsonContent(
  content: AgentBrowserToolResult["content"],
  diagnostic: FinalResultInput["categoryDetails"]["diagnostic"],
  exactSensitiveValues: string[],
): AgentBrowserToolResult["content"] {
  const first = content[0];
  if (!diagnostic || first?.type !== "text") return content;
  let payload: RuntimeValue;
  try {
    payload = parseJsonValue(first.text);
  } catch {
    return content;
  }
  if (!isRecord(payload) || payload.success !== false) return content;
  const fields: RuntimeRecord<RuntimeValue> = payload;
  const text = redactExactSensitiveText(
    JSON.stringify({ ...fields, diagnostic: toSnakeCaseKeys(diagnostic) }, null, 2),
    exactSensitiveValues,
  );
  return [{ ...first, text }, ...content.slice(1)];
}

function formatFailureNextActionsText(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
): string | undefined {
  if (
    options.categoryDetails.resultCategory !== "failure" ||
    !nextActions ||
    nextActions.length === 0
  )
    return undefined;
  const lines = nextActions.slice(0, 6).map((action) => {
    const params = action.params ? { ...action.params } : undefined;
    if (params && action.params?.stdin !== undefined)
      params.stdin = "[omitted; use details.nextActions]";
    const payload = action.artifactPath ? { artifact_path: action.artifactPath } : params;
    return `- ${action.id}${payload ? ` ${JSON.stringify(payload)}` : ""}: ${action.reason}`;
  });
  return [
    "Next actions:",
    ...lines,
    "Use the exact redacted payloads in details.nextActions when available.",
  ].join("\n");
}

function onlyWhenSeveral<Item>(items: Item[]): Item[] | undefined {
  return items.length > 1 ? items : undefined;
}

function buildCompiledInputDetails(options: FinalResultInput) {
  return {
    args: options.redactedArgs,
    compiledElectron: options.redactedCompiledElectron,
    compiledJob: options.redactedCompiledJob,
    compiledQaPreset: options.redactedCompiledQaPreset,
    compiledSourceLookup: options.redactedCompiledSourceLookup,
    compiledNetworkSourceLookup: options.redactedCompiledNetworkSourceLookup,
  };
}

function getArtifactRetentionSummary(options: FinalResultInput) {
  const manifest = options.resultArtifactManifest;
  return (
    options.presentation.artifactRetentionSummary ??
    (manifest ? formatSessionArtifactRetentionSummary(manifest) : undefined)
  );
}

function buildArtifactDetails(options: FinalResultInput) {
  const { presentation } = options;
  return {
    artifactManifest: options.resultArtifactManifest,
    artifactRetentionSummary: getArtifactRetentionSummary(options),
    artifactCleanup: options.artifactCleanup,
    artifactVerification: presentation.artifactVerification,
    artifacts: presentation.artifacts,
    batchFailure: presentation.batchFailure,
    batchSteps: presentation.batchSteps,
  };
}

function buildElectronLaunchDetails(options: FinalResultInput) {
  const record = options.electronLaunchRecord;
  if (!record) return undefined;
  return {
    action: "launch" as const,
    cleanup: options.electronFailedConnectCleanup,
    handoff: options.electronHandoff,
    identifiers: buildElectronIdentifiers(record),
    launch: record,
    profileIsolation: options.electronProfileIsolationDetails,
    status: options.succeeded ? ("succeeded" as const) : ("failed" as const),
    targets: options.electronLaunch?.targets,
    version: options.electronLaunch?.version,
  };
}

function buildCommandDetails(options: FinalResultInput) {
  const { commandInfo } = options.executionPlan;
  return {
    command: commandInfo.command,
    compiledSemanticAction: options.redactedCompiledSemanticAction,
    compatibilityWorkaround: options.compatibilityWorkaround,
    subcommand: commandInfo.subcommand,
    data: options.presentation.data,
    error: options.plainTextInspection ? undefined : options.presentationEnvelope?.error,
    inspection: options.plainTextInspection || undefined,
    navigationSummary: options.navigationSummary,
    electron: buildElectronLaunchDetails(options),
  };
}

function buildProcessDetails(options: FinalResultInput) {
  const { parseFailureOutput, presentation, processResult } = options;
  return {
    agentBrowserStarted: processResult.agentBrowserStarted,
    aboutBlankSessionMismatch: options.aboutBlankSessionMismatch,
    electronPostCommandHealth: options.electronPostCommandHealth,
    electronRefFreshness: options.electronRefFreshnessDiagnostic,
    electronSessionMismatch: options.electronSessionMismatch,
    openResultTabCorrection: options.openResultTabCorrection,
    effectiveArgs: options.redactedProcessArgs,
    exitCode: processResult.exitCode,
    fullOutputPath: parseFailureOutput.fullOutputPath ?? presentation.fullOutputPath,
    fullOutputPaths: presentation.fullOutputPaths,
    fullOutputUnavailable: parseFailureOutput.fullOutputUnavailable,
    managedSessionHeadedAutosaveDisabled: options.managedSessionHeadedAutosaveDisabled,
    managedSessionHeadedAutosaveInterval: options.managedSessionHeadedAutosaveInterval,
    managedSessionOutcome: options.managedSessionOutcome,
    imagePath: presentation.imagePath,
    imagePaths: presentation.imagePaths,
  };
}

function buildResultPageChangeSummary(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
) {
  const { pageChangeSummary } = options.presentation;
  const rawPageChangeSummary =
    (options.scrollNoopDiagnostic || options.comboboxFocusDiagnostic) && pageChangeSummary
      ? { ...pageChangeSummary, nextActionIds: nextActions?.map((action) => action.id) }
      : pageChangeSummary;
  return alignPageChangeSummaryNextActionIds(rawPageChangeSummary, nextActions);
}

function buildDiagnosticDetails(options: FinalResultInput) {
  const getTextScope = options.electronBroadGetTextScopeDiagnostics;
  const textVisibility = options.selectorTextVisibilityDiagnostics;
  return {
    clickDispatch: options.clickDispatchDiagnostic,
    overlayBlockers: options.overlayBlockerDiagnostic,
    fillVerification: options.fillVerificationDiagnostic,
    visibleRefFallback: options.visibleRefFallbackDiagnostic
      ? sanitizeVisibleRefFallbackDiagnostic(options.visibleRefFallbackDiagnostic)
      : undefined,
    richInputRecovery: options.richInputRecoveryDiagnostic,
    comboboxFocus: options.comboboxFocusDiagnostic,
    recordingDependencyWarning: options.recordingDependencyWarning,
    scrollNoop: options.scrollNoopDiagnostic,
    qaPreset: options.qaPreset,
    qaAttachedTarget: options.qaAttachedTarget,
    electronGetTextScopeWarning: getTextScope[0],
    electronGetTextScopeWarnings: onlyWhenSeveral(getTextScope),
    selectorTextVisibility: textVisibility[0],
    selectorTextVisibilityAll: onlyWhenSeveral(textVisibility),
    evalStdinHint: options.evalStdinHint,
    evalResultWarning: options.evalResultWarning,
    timeoutPartialProgress: options.timeoutPartialProgress,
  };
}

function buildOutputAndSessionDetails(options: FinalResultInput) {
  const { presentation } = options;
  return {
    parseError: options.plainTextInspection ? undefined : options.parseError,
    savedFile: presentation.savedFile,
    savedFilePath: presentation.savedFilePath,
    sourceLookup: options.sourceLookup,
    networkSourceLookup: options.networkSourceLookup,
    networkRouteDiagnostics: presentation.networkRouteDiagnostics,
    sessionMode: options.sessionMode,
    sessionTabCorrection: options.sessionTabCorrection,
    sessionTabTarget: options.currentSessionTabTarget,
    sessionTabTargetUnknown: options.currentSessionTabTargetUnknown,
    refSnapshot: options.currentRefSnapshot,
    refSnapshotInvalidation: options.currentRefSnapshotInvalidation,
    namespace: options.executionPlan.namespace,
  };
}

function buildTrailingProcessDetails(options: FinalResultInput) {
  const { processResult } = options;
  return {
    sessionRecoveryHint: options.redactedRecoveryHint,
    startupScopedFlags: options.executionPlan.startupScopedFlags,
    stderr: processResult.stderr,
    stdout: options.plainTextInspection ? (options.inspectionText ?? "") : undefined,
    summary: options.presentation.summary,
    timedOut: processResult.timedOut || undefined,
    timeoutMs: processResult.timeoutMs,
  };
}

function buildAgentBrowserResultDetails(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
) {
  const { executionPlan } = options;
  return {
    ...buildCompiledInputDetails(options),
    ...buildArtifactDetails(options),
    ...buildCommandDetails(options),
    ...options.categoryDetails,
    ...buildProcessDetails(options),
    nextActions,
    pageChangeSummary: buildResultPageChangeSummary(options, nextActions),
    ...buildDiagnosticDetails(options),
    ...buildOutputAndSessionDetails(options),
    ...buildSessionDetailFields(
      executionPlan.sessionName,
      executionPlan.usedImplicitSession,
      executionPlan.namespace,
      options.managedSessionRestoreDisabled,
    ),
    ...buildTrailingProcessDetails(options),
  };
}

type FinalResultContent = AgentBrowserToolResult["content"];
type FinalResultContentItem = FinalResultContent[number];

function formatFinalDiagnosticSections(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
): Array<string | undefined> {
  return [
    options.categoryDetails.diagnostic
      ? formatAgentBrowserDiagnosticText(options.categoryDetails.diagnostic)
      : undefined,
    formatVisibleRefFallbackText(options.visibleRefFallbackDiagnostic),
    formatRichInputRecoveryText(options.richInputRecoveryDiagnostic),
    nextActions ? formatSemanticActionCandidateText(nextActions) : undefined,
    options.clickDispatchDiagnostic
      ? formatClickDispatchDiagnosticText(options.clickDispatchDiagnostic)
      : undefined,
    options.overlayBlockerDiagnostic
      ? formatOverlayBlockerText(options.overlayBlockerDiagnostic)
      : undefined,
    formatFillVerificationText(options.fillVerificationDiagnostic),
    formatElectronRefFreshnessText(options.electronRefFreshnessDiagnostic),
    formatSelectorTextVisibilityText(options.selectorTextVisibilityDiagnostics),
    formatElectronBroadGetTextScopeText(options.electronBroadGetTextScopeDiagnostics),
    formatScrollNoopDiagnosticText(options.scrollNoopDiagnostic),
    formatComboboxFocusDiagnosticText(options.comboboxFocusDiagnostic),
    formatRecordingDependencyWarningText(options.recordingDependencyWarning),
    formatEvalStdinHintText(options.evalStdinHint),
    formatEvalResultWarningText(options.evalResultWarning),
    formatArtifactCleanupGuidanceText(options.artifactCleanup),
    options.timeoutPartialProgress
      ? formatTimeoutPartialProgressText(options.timeoutPartialProgress)
      : undefined,
    formatManagedSessionOutcomeText(options.managedSessionOutcome),
    formatFailureNextActionsText(options, nextActions),
  ];
}

function formatAppendedDiagnosticText(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
): string {
  const rawAppendedDiagnosticText = formatFinalDiagnosticSections(options, nextActions)
    .filter((item): item is string => item !== undefined)
    .join("\n\n");
  return redactSensitiveText(
    redactExactSensitiveText(rawAppendedDiagnosticText, options.exactSensitiveValues),
  );
}

function appendDiagnosticTextToContent(
  options: FinalResultInput,
  appendedDiagnosticText: string,
): FinalResultContent {
  const shouldAppendDiagnosticText =
    appendedDiagnosticText.length > 0 &&
    (!options.userRequestedJson || options.plainTextInspection);
  const first = options.redactedContent[0];
  if (!shouldAppendDiagnosticText || first?.type !== "text") return options.redactedContent;
  return [
    { ...first, text: `${first.text}\n\n${appendedDiagnosticText}` },
    ...options.redactedContent.slice(1),
  ];
}

function applyElectronLaunchText(
  options: FinalResultInput,
  content: FinalResultContent,
): FinalResultContent {
  const first = content[0];
  if (!options.electronLaunchRecord || !options.succeeded || first?.type !== "text") return content;
  return [
    {
      ...first,
      text: redactSensitiveText(
        formatElectronLaunchText({
          handoff: options.electronHandoff,
          record: options.electronLaunchRecord,
          targets: options.electronLaunch?.targets ?? [],
          upstreamText: first.text,
        }),
      ),
    },
    ...content.slice(1),
  ];
}

function buildFinalResultContent(
  options: FinalResultInput,
  nextActions: AgentBrowserNextAction[] | undefined,
): FinalResultContent {
  const appendedDiagnosticText = formatAppendedDiagnosticText(options, nextActions);
  const content = applyElectronLaunchText(
    options,
    appendDiagnosticTextToContent(options, appendedDiagnosticText),
  );
  if (!options.userRequestedJson || options.plainTextInspection) return content;
  return addDiagnosticToJsonContent(
    content,
    options.categoryDetails.diagnostic,
    options.exactSensitiveValues,
  );
}

function redactNetworkSourceLookupText(text: string): string {
  return redactNetworkSourceLookupUrl(text) ?? text;
}

function redactNetworkSourceLookupContentItem(
  item: FinalResultContentItem,
): FinalResultContentItem {
  if (item.type !== "text") return item;
  return { ...item, text: redactNetworkSourceLookupText(item.text) };
}

function redactNetworkSourceLookupResult(result: AgentBrowserToolResult): AgentBrowserToolResult {
  return {
    content: result.content.map(redactNetworkSourceLookupContentItem),
    details: redactNetworkSourceLookupSurface(result.details),
    isError: result.isError,
  };
}

export function buildFinalAgentBrowserToolResult(
  rawOptions: FinalResultInput,
): AgentBrowserToolResult {
  const options = withFinalDiagnostic(rawOptions);
  const nextActions = applyNamespaceToNextActions(
    buildResultNextActions(options),
    options.executionPlan.namespace,
  );
  const details = buildAgentBrowserResultDetails(options, nextActions);
  const result: AgentBrowserToolResult = {
    content: buildFinalResultContent(options, nextActions),
    details: redactToolDetails(details, options.exactSensitiveValues),
    isError: !options.succeeded,
  };
  if (!options.compiledNetworkSourceLookup) return result;
  return redactNetworkSourceLookupResult(result);
}

export function isMissingAgentBrowserBinary(
  processResult: FinalResultInput["processResult"],
): processResult is FinalResultInput["processResult"] & { spawnError: Error } {
  return processResult.spawnError?.message.includes("ENOENT") === true;
}

interface MissingBinaryFailureOptions {
  compatibilityWorkaround?: FinalResultInput["compatibilityWorkaround"];
  electronLaunch?: FinalResultInput["electronLaunch"];
  executionPlan: AgentBrowserExecutionPlan;
  implicitSessionCloseTimeoutMs: number;
  managedSessionActive: boolean;
  managedSessionName: string;
  managedSessionNamespace?: string;
  processResult: FinalResultInput["processResult"];
  redactedArgs: string[];
  redactedProcessArgs: string[];
  sessionMode: "auto" | "fresh";
  sessionTabCorrection?: FinalResultInput["sessionTabCorrection"];
}

function buildMissingBinaryManagedSessionOutcome(options: MissingBinaryFailureOptions) {
  return buildManagedSessionOutcome({
    activeAfter: options.managedSessionActive,
    activeBefore: options.managedSessionActive,
    attemptedSessionName: options.executionPlan.managedSessionName,
    command: options.executionPlan.commandInfo.command,
    currentSessionName: options.managedSessionName,
    currentSessionNamespace: options.managedSessionNamespace,
    previousSessionName: options.managedSessionName,
    sessionMode: options.sessionMode,
    succeeded: false,
  });
}

function buildMissingBinaryCategoryDetails(
  options: MissingBinaryFailureOptions,
  errorText: string,
  spawnError: string,
) {
  const { command } = options.executionPlan.commandInfo;
  return {
    ...buildAgentBrowserResultCategoryDetails({
      args: options.redactedProcessArgs,
      command,
      errorText,
      failureCategory: "missing-binary",
      spawnError,
      succeeded: false,
    }),
    diagnostic: classifyAgentBrowserDiagnostic({
      command,
      errorText,
      failureCategory: "missing-binary",
      spawnError,
    }),
  };
}

async function cleanupMissingBinaryElectronLaunch(
  options: MissingBinaryFailureOptions,
): Promise<ElectronCleanupResult | undefined> {
  if (!options.electronLaunch) return undefined;
  return cleanupElectronLaunchResources({
    child: options.electronLaunch.child,
    record: options.electronLaunch.record,
    timeoutMs: options.implicitSessionCloseTimeoutMs,
  });
}

function buildMissingBinaryElectronDetails(
  options: MissingBinaryFailureOptions,
  electronCleanup: ElectronCleanupResult | undefined,
) {
  if (!electronCleanup) return undefined;
  return {
    action: "launch" as const,
    cleanup: electronCleanup,
    launch: electronCleanup.record,
    status: "failed" as const,
    targets: options.electronLaunch?.targets,
    version: options.electronLaunch?.version,
  };
}

export async function buildMissingBinaryFailureResult(
  options: MissingBinaryFailureOptions,
): Promise<AgentBrowserToolResult | undefined> {
  if (!isMissingAgentBrowserBinary(options.processResult)) return undefined;
  const spawnError = options.processResult.spawnError.message;
  const errorText = buildMissingBinaryMessage();
  const managedSessionOutcome = buildMissingBinaryManagedSessionOutcome(options);
  const categoryDetails = buildMissingBinaryCategoryDetails(options, errorText, spawnError);
  const managedSessionRecoveryNextActions =
    applyNamespaceToNextActions(
      buildManagedSessionFreshFailureNextActions(managedSessionOutcome),
      options.executionPlan.namespace,
    ) ?? [];
  const electronCleanup = await cleanupMissingBinaryElectronLaunch(options);
  const textParts = [
    errorText,
    formatAgentBrowserDiagnosticText(categoryDetails.diagnostic),
    formatManagedSessionOutcomeText(managedSessionOutcome),
    electronCleanup
      ? `Electron cleanup after failed attach: ${electronCleanup.summary}`
      : undefined,
  ].filter((part): part is string => part !== undefined && part.length > 0);
  return {
    content: [{ type: "text", text: textParts.join("\n\n") }],
    details: {
      agentBrowserStarted: options.processResult.agentBrowserStarted,
      args: options.redactedArgs,
      compatibilityWorkaround: options.compatibilityWorkaround,
      effectiveArgs: options.redactedProcessArgs,
      electron: buildMissingBinaryElectronDetails(options, electronCleanup),
      managedSessionOutcome,
      namespace: options.executionPlan.namespace,
      nextActions:
        managedSessionRecoveryNextActions.length > 0
          ? managedSessionRecoveryNextActions
          : undefined,
      sessionMode: options.sessionMode,
      sessionTabCorrection: options.sessionTabCorrection,
      ...categoryDetails,
      spawnError,
    },
    isError: true,
  };
}
