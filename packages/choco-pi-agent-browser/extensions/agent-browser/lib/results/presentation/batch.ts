import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { isCloseCommand } from "../../command-taxonomy.ts";
import { hasRuntimeType, isRecord } from "../../parsing.ts";
import { getAgentBrowserSessionIdentityKey } from "../../argv-grammar.ts";
import {
  extractUpstreamCommandTokens,
  parseCommandInfo,
  redactInvocationArgs,
  redactSensitiveText,
  redactSensitiveValue,
  type CommandInfo,
} from "../../runtime.ts";
import type { PersistentSessionArtifactStore } from "../../temp.ts";
import { buildAgentBrowserNextActions } from "../action-recommendations.ts";
import {
  formatSessionArtifactRetentionSummary,
  isPendingRecordingArtifact,
} from "../artifact-manifest.ts";
import { classifyAgentBrowserFailureCategory } from "../categories.ts";
import { detectConfirmationRequired } from "../confirmation.ts";
import type {
  AgentBrowserBatchResult,
  AgentBrowserEnvelope,
  AgentBrowserNextAction,
  AgentBrowserResultRecord,
  AgentBrowserResultValue,
  BatchFailurePresentationDetails,
  BatchStepPresentationDetails,
  FileArtifactMetadata,
  NetworkRouteDiagnostic,
  NetworkRouteRecord,
  SessionArtifactManifest,
  ToolPresentation,
} from "../contracts.ts";
import { parseAgentBrowserResultValue } from "../runtime-guards.ts";
import { applyNetworkRouteRecords, buildNetworkRouteDiagnostics } from "../network-routes.ts";
import {
  appendUniqueAgentBrowserNextActions,
  applyNamespaceToNextActions,
  withOptionalSessionArgs,
} from "../next-actions.ts";
import { stringifyModelFacing } from "./common.ts";
import {
  buildArtifactVerificationSummary,
  classifyPresentationSuccessCategory,
  manifestHasNewNoticeWorthyEntries,
  type ArtifactRequestContext,
} from "./artifacts.ts";
import {
  formatBatchStepCommand,
  getPresentationImages,
  getPresentationPaths,
  getPresentationText,
  isStringArray,
} from "./content.ts";
import { buildPageChangeSummary } from "./navigation.ts";
import {
  appendSelectorRecoveryHint,
  getClipboardWritePayloadCandidates,
  redactClipboardPermissionErrorValue,
} from "./errors.ts";

export interface BuildNestedToolPresentationOptions {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  artifactRequest?: ArtifactRequestContext;
  args?: string[];
  commandInfo: CommandInfo;
  cwd: string;
  envelope?: AgentBrowserEnvelope;
  networkRouteDiagnostics?: NetworkRouteDiagnostic[];
  namespace?: string;
  persistentArtifactStore?: PersistentSessionArtifactStore;
  sessionName?: string;
}

type BuildNestedToolPresentation = (
  options: BuildNestedToolPresentationOptions,
) => Promise<ToolPresentation>;

export function isAgentBrowserBatchResultArray<Value>(
  value: Value,
): value is Value & AgentBrowserBatchResult[] {
  return Array.isArray(value) && value.every(isRecord);
}

function isWaitTextAssertionCommand(command: string[] | undefined): boolean {
  return command?.[0] === "wait" && command.includes("--text");
}

function buildWaitTextAssertionFailureNextAction(
  sessionName: string | undefined,
): AgentBrowserNextAction {
  return {
    id: "inspect-after-text-assertion-failure",
    params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
    reason:
      "Inspect the current page after the text assertion failed before concluding the expected text is absent.",
    safety:
      "Read-only snapshot; use current refs or visible text from this page before retrying the assertion.",
    tool: "agent_browser",
  };
}

function mergePresentationNextActions(
  ...groups: Array<AgentBrowserNextAction[] | undefined>
): AgentBrowserNextAction[] | undefined {
  const actions: AgentBrowserNextAction[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const action of group ?? []) {
      if (seen.has(action.id)) continue;
      actions.push(action);
      seen.add(action.id);
    }
  }
  return actions.length > 0 ? actions : undefined;
}

function formatBatchStepError(error: RuntimeValue): string {
  const errorText = stringifyModelFacing(error).trim();
  const formattedErrorText =
    errorText.length > 0 ? `Error: ${errorText}` : "Error: batch step failed.";
  return appendSelectorRecoveryHint(formattedErrorText);
}

function getBatchFailureDetails(
  steps: Array<{ details: BatchStepPresentationDetails }>,
): BatchFailurePresentationDetails | undefined {
  const failedSteps = steps.filter((step) => !step.details.success);
  if (failedSteps.length === 0) return undefined;
  const successCount = steps.length - failedSteps.length;
  return {
    failedStep: failedSteps[0].details,
    failureCount: failedSteps.length,
    successCount,
    totalCount: steps.length,
  };
}

function hasModelFacingArgRedaction(args: string[] | undefined): boolean {
  return (
    args?.some(
      (arg) => arg === "[REDACTED]" || arg.includes("%5BREDACTED%5D") || arg.includes("[REDACTED]"),
    ) === true
  );
}

function getStatefulCommandSensitiveValues(command: string[] | undefined): string[] {
  if (!command) return [];
  const tokens = extractUpstreamCommandTokens(command);
  const values: string[] = [];
  if (tokens[0] === "cookies" && tokens[1] === "set" && tokens[3]) values.push(tokens[3]);
  if (
    tokens[0] === "storage" &&
    ["local", "session"].includes(tokens[1] ?? "") &&
    tokens[2] === "set" &&
    tokens[4]
  )
    values.push(tokens[4]);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--password" && tokens[index + 1]) values.push(tokens[index + 1]);
    else if (token?.startsWith("--password=")) values.push(token.slice("--password=".length));
  }
  return values.filter((value) => value.length > 0);
}

function isAgentBrowserResultRecord(
  value: AgentBrowserResultValue,
): value is AgentBrowserResultRecord {
  return hasRuntimeType(value, "object") && value !== null && !Array.isArray(value);
}

function redactParsedExactValues(
  value: AgentBrowserResultValue,
  sensitiveValues: string[],
): AgentBrowserResultValue {
  if (sensitiveValues.length === 0)
    return parseAgentBrowserResultValue(redactSensitiveValue(value));
  if (hasRuntimeType(value, "string")) {
    let redacted = value;
    for (const sensitiveValue of sensitiveValues)
      redacted = redacted.split(sensitiveValue).join("[REDACTED]");
    return redactSensitiveText(redacted);
  }
  if (Array.isArray(value))
    return value.map((item) => redactParsedExactValues(item, sensitiveValues));
  if (!isAgentBrowserResultRecord(value)) return value;
  const redactedEntries = Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [
      key,
      redactParsedExactValues(entryValue, sensitiveValues),
    ]),
  );
  return parseAgentBrowserResultValue(redactSensitiveValue(redactedEntries));
}

function redactExactValues(
  value: RuntimeValue,
  sensitiveValues: string[],
): AgentBrowserResultValue {
  return redactParsedExactValues(parseAgentBrowserResultValue(value), sensitiveValues);
}

function getTypedTextLength(command: string[] | undefined): number | undefined {
  return command?.[0] === "keyboard" &&
    command[1] === "type" &&
    hasRuntimeType(command[2], "string")
    ? Array.from(command[2]).length
    : undefined;
}

function getWaitDelayMs(command: string[] | undefined): string | undefined {
  return command?.[0] === "wait" && hasRuntimeType(command[1], "string") && /^\d+$/.test(command[1])
    ? command[1]
    : undefined;
}

function formatBatchStepDetails(
  details: BatchStepPresentationDetails,
  presentation: ToolPresentation,
): string {
  const inlineImageCount = getPresentationImages(presentation).length;
  const status = details.success ? "succeeded" : "failed";
  const lines = [`Step ${details.index + 1} — ${details.commandText} (${status})`];
  if (details.text.length > 0) lines.push(details.text);
  if (inlineImageCount > 0)
    lines.push(
      `(${inlineImageCount} inline image attachment${inlineImageCount === 1 ? "" : "s"} below)`,
    );
  return lines.join("\n");
}

interface BatchStepPresentation {
  details: BatchStepPresentationDetails;
  presentation: ToolPresentation;
}

interface TypedSequenceSummary {
  nextIndex: number;
  text: string;
}

interface TypedStepRun {
  delayMs?: string;
  nextIndex: number;
  typedCharCount: number;
  typedStepCount: number;
}

function getSuccessfulStepCommand(
  steps: BatchStepPresentation[],
  index: number,
): string[] | undefined {
  const details = steps[index]?.details;
  return details?.success ? details.command : undefined;
}

function getStringCommandOperand(
  command: string[] | undefined,
  commandName: string,
): string | undefined {
  return command?.[0] === commandName && hasRuntimeType(command[1], "string")
    ? command[1]
    : undefined;
}

function getRepeatedTypingDelay(steps: BatchStepPresentation[], index: number): string | undefined {
  const nextDelay = getWaitDelayMs(steps[index]?.details.command);
  const followingTypedLength = getTypedTextLength(steps[index + 1]?.details.command);
  if (nextDelay === undefined || followingTypedLength === undefined) return undefined;
  if (!steps[index]?.details.success || !steps[index + 1]?.details.success) return undefined;
  return nextDelay;
}

function consumeTypedSteps(
  steps: BatchStepPresentation[],
  startIndex: number,
): TypedStepRun | undefined {
  const run: TypedStepRun = { nextIndex: startIndex, typedCharCount: 0, typedStepCount: 0 };
  while (run.nextIndex < steps.length) {
    const typedLength = getTypedTextLength(getSuccessfulStepCommand(steps, run.nextIndex));
    if (typedLength === undefined) break;
    run.typedCharCount += typedLength;
    run.typedStepCount += 1;
    run.nextIndex += 1;
    const nextDelay = getRepeatedTypingDelay(steps, run.nextIndex);
    if (nextDelay === undefined) continue;
    if (run.delayMs !== undefined && run.delayMs !== nextDelay) return undefined;
    run.delayMs = nextDelay;
    run.nextIndex += 1;
  }
  return run;
}

function formatTypedSequenceStepRange(
  steps: BatchStepPresentation[],
  firstDetails: BatchStepPresentationDetails,
  nextIndex: number,
): string {
  const firstStep = firstDetails.index + 1;
  const lastStep = steps[nextIndex - 1]?.details.index + 1;
  return lastStep && lastStep > firstStep ? `${firstStep}-${lastStep}` : String(firstStep);
}

function formatTypedSequenceSummary(
  steps: BatchStepPresentation[],
  startIndex: number,
): TypedSequenceSummary | undefined {
  const firstDetails = steps[startIndex]?.details;
  if (!firstDetails?.success) return undefined;
  const target = getStringCommandOperand(firstDetails.command, "focus");
  const run = consumeTypedSteps(steps, target === undefined ? startIndex : startIndex + 1);
  if (!run || run.typedStepCount < 2) return undefined;
  const pressedKey = getStringCommandOperand(
    getSuccessfulStepCommand(steps, run.nextIndex),
    "press",
  );
  const nextIndex = pressedKey === undefined ? run.nextIndex : run.nextIndex + 1;
  const stepRange = formatTypedSequenceStepRange(steps, firstDetails, nextIndex);
  const commandLabel = target ? `type ${target}` : "keyboard type";
  const { delayMs, typedCharCount } = run;
  const lines = [
    `Step ${stepRange} — ${commandLabel} (succeeded)`,
    `Typed ${typedCharCount} char${typedCharCount === 1 ? "" : "s"}${delayMs ? ` with delay_ms=${delayMs}` : ""}.`,
  ];
  if (pressedKey) lines.push(`Pressed ${pressedKey}.`);
  return { nextIndex, text: lines.join("\n") };
}

function formatBatchStepsText(steps: BatchStepPresentation[]): string {
  if (steps.length === 0) return "(no batch steps)";
  const lines: string[] = [];
  for (let index = 0; index < steps.length;) {
    const typedSequence = formatTypedSequenceSummary(steps, index);
    if (typedSequence) {
      lines.push(typedSequence.text);
      index = typedSequence.nextIndex;
      continue;
    }
    const step = steps[index];
    if (step) lines.push(formatBatchStepDetails(step.details, step.presentation));
    index += 1;
  }
  return lines.join("\n\n");
}

interface BatchStepPresentationRequest {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  artifactRequest?: ArtifactRequestContext;
  buildNestedToolPresentation: BuildNestedToolPresentation;
  cwd: string;
  index: number;
  item: AgentBrowserBatchResult;
  namespace?: string;
  networkRoutes?: NetworkRouteRecord[];
  persistentArtifactStore?: PersistentSessionArtifactStore;
  sessionName?: string;
}

interface BatchStepIdentity {
  command?: string[];
  commandText: string;
  lifecycle: BatchStepPresentationDetails["lifecycle"];
  redactedCommand?: string[];
}

function getBatchStepIdentity(item: AgentBrowserBatchResult, index: number): BatchStepIdentity {
  const command = isStringArray(item.command) ? item.command : undefined;
  const redactedCommand = command ? redactInvocationArgs(command) : undefined;
  return {
    command,
    commandText: formatBatchStepCommand(
      hasModelFacingArgRedaction(redactedCommand) ? redactedCommand : command,
      index,
    ),
    lifecycle: extractBatchStepLifecycle(item.result),
    redactedCommand,
  };
}

function redactBatchStepError(
  command: string[] | undefined,
  error: AgentBrowserBatchResult["error"],
): RuntimeValue {
  if (command?.[0] !== "clipboard")
    return redactExactValues(error, getStatefulCommandSensitiveValues(command));
  return redactSensitiveValue(
    redactClipboardPermissionErrorValue(
      { command: "clipboard", subcommand: command[1] },
      error,
      getClipboardWritePayloadCandidates(command),
    ),
  );
}

function buildFailedBatchStepPresentation(
  request: BatchStepPresentationRequest,
  identity: BatchStepIdentity,
): BatchStepPresentation {
  const { index, item, namespace, sessionName } = request;
  const { command } = identity;
  const redactedErrorData = redactBatchStepError(command, item.error);
  const errorText = formatBatchStepError(redactedErrorData);
  const failureCategory = classifyAgentBrowserFailureCategory({
    args: command,
    command: command?.[0],
    errorText,
  });
  const confirmationRequired = detectConfirmationRequired(item.error);
  const nextActions = applyNamespaceToNextActions(
    mergePresentationNextActions(
      isWaitTextAssertionCommand(command)
        ? [buildWaitTextAssertionFailureNextAction(sessionName)]
        : undefined,
      buildAgentBrowserNextActions({
        args: command,
        command: command?.[0],
        confirmationId: confirmationRequired?.id,
        failureCategory,
        resultCategory: "failure",
        sessionName,
      }),
    ),
    namespace,
  );
  const presentation: ToolPresentation = {
    content: [{ type: "text", text: errorText }],
    failureCategory,
    nextActions,
    resultCategory: "failure",
    summary: errorText,
  };
  return {
    details: {
      artifactVerification: presentation.artifactVerification,
      artifacts: presentation.artifacts,
      command: identity.redactedCommand,
      commandText: identity.commandText,
      data: redactedErrorData,
      failureCategory,
      index,
      lifecycle: identity.lifecycle,
      nextActions,
      resultCategory: "failure",
      success: false,
      summary: errorText,
      text: errorText,
    },
    presentation,
  };
}

async function buildNestedStepPresentation(
  request: BatchStepPresentationRequest,
  command: string[] | undefined,
  commandInfoWithTokens: CommandInfo,
): Promise<ToolPresentation> {
  const networkRouteDiagnostics =
    commandInfoWithTokens.command === "network" && commandInfoWithTokens.subcommand === "requests"
      ? buildNetworkRouteDiagnostics(request.item.result, request.networkRoutes)
      : undefined;
  return request.buildNestedToolPresentation({
    artifactManifest: request.artifactManifest,
    artifactMaxUpdatedAtMs: request.artifactMaxUpdatedAtMs,
    artifactMinUpdatedAtMs: request.artifactMinUpdatedAtMs,
    artifactRequest: request.artifactRequest,
    commandInfo: commandInfoWithTokens,
    cwd: request.cwd,
    args: command,
    envelope: { data: request.item.result, success: true },
    networkRouteDiagnostics,
    namespace: request.namespace,
    persistentArtifactStore: request.persistentArtifactStore,
    sessionName: request.sessionName,
  });
}

function buildSucceededStepNextActions(
  presentation: ToolPresentation,
  command: string[] | undefined,
  stepSucceeded: boolean,
  request: BatchStepPresentationRequest,
): AgentBrowserNextAction[] | undefined {
  return applyNamespaceToNextActions(
    presentation.nextActions ??
      buildAgentBrowserNextActions({
        artifacts: presentation.artifacts,
        args: command,
        command: command?.[0],
        failureCategory: presentation.failureCategory,
        resultCategory: stepSucceeded ? "success" : "failure",
        savedFilePath: presentation.savedFilePath,
        sessionName: request.sessionName,
        successCategory: presentation.successCategory,
      }),
    request.namespace,
  );
}

function getStepSuccessCategory(
  presentation: ToolPresentation,
  stepSucceeded: boolean,
): BatchStepPresentationDetails["successCategory"] {
  if (!stepSucceeded) return undefined;
  return classifyPresentationSuccessCategory({
    artifactVerification: presentation.artifactVerification,
    artifacts: presentation.artifacts,
    savedFile: presentation.savedFile,
  });
}

async function buildSucceededBatchStepPresentation(
  request: BatchStepPresentationRequest,
  identity: BatchStepIdentity,
): Promise<BatchStepPresentation> {
  const { command } = identity;
  const commandInfo = parseCommandInfo(command ?? []);
  const commandInfoWithTokens = command ? { ...commandInfo, commandTokens: command } : commandInfo;
  const presentation = await buildNestedStepPresentation(request, command, commandInfoWithTokens);
  const fullOutputPaths = getPresentationPaths({
    primaryPath: presentation.fullOutputPath,
    secondaryPaths: presentation.fullOutputPaths,
  });
  const imagePaths = getPresentationPaths({
    primaryPath: presentation.imagePath,
    secondaryPaths: presentation.imagePaths,
  });
  const stepSucceeded = presentation.resultCategory !== "failure";
  const nextActions = buildSucceededStepNextActions(presentation, command, stepSucceeded, request);
  const pageChangeSummary = buildPageChangeSummary({
    artifacts: presentation.artifacts,
    commandInfo: commandInfoWithTokens,
    data: presentation.data,
    nextActions,
    savedFilePath: presentation.savedFilePath,
    summary: presentation.summary,
  });
  return {
    details: {
      artifactVerification: presentation.artifactVerification,
      artifacts: presentation.artifacts,
      command: identity.redactedCommand,
      commandText: identity.commandText,
      data: presentation.data,
      failureCategory: stepSucceeded ? undefined : presentation.failureCategory,
      fullOutputPath: fullOutputPaths[0],
      fullOutputPaths: fullOutputPaths.length > 0 ? fullOutputPaths : undefined,
      imagePath: imagePaths[0],
      imagePaths: imagePaths.length > 0 ? imagePaths : undefined,
      index: request.index,
      lifecycle: identity.lifecycle,
      networkRouteDiagnostics: presentation.networkRouteDiagnostics,
      nextActions,
      pageChangeSummary,
      resultCategory: stepSucceeded ? "success" : "failure",
      savedFile: presentation.savedFile,
      savedFilePath: presentation.savedFilePath,
      success: stepSucceeded,
      successCategory: getStepSuccessCategory(presentation, stepSucceeded),
      summary: presentation.summary,
      text: getPresentationText(presentation) || presentation.summary,
    },
    presentation,
  };
}

async function buildBatchStepPresentation(
  request: BatchStepPresentationRequest,
): Promise<BatchStepPresentation> {
  const identity = getBatchStepIdentity(request.item, request.index);
  if (request.item.success === false) return buildFailedBatchStepPresentation(request, identity);
  return buildSucceededBatchStepPresentation(request, identity);
}

function extractBatchStepLifecycle(
  result: RuntimeValue,
): BatchStepPresentationDetails["lifecycle"] {
  if (
    !isRecord(result) ||
    !isRecord(result.lifecycle) ||
    !isRecord(result.lifecycle.effectiveLaunch)
  )
    return undefined;
  const browserLaunched = result.lifecycle.effectiveLaunch.browserLaunched;
  return hasRuntimeType(browserLaunched, "boolean")
    ? { effectiveLaunch: { browserLaunched } }
    : undefined;
}

function abandonedRecordingArtifact(artifact: FileArtifactMetadata): FileArtifactMetadata {
  const {
    recordingState: _recordingState,
    willExistOnStop: _willExistOnStop,
    ...terminal
  } = artifact;
  return { ...terminal, exists: false, status: "missing", subcommand: "close-abandoned" };
}

class BatchRecordingArtifactCoalescer {
  private readonly artifacts: FileArtifactMetadata[] = [];
  private readonly pendingIndexesBySession = new Map<string, number[]>();
  private readonly removedPendingIndexes = new Set<number>();

  addStepArtifacts(step: BatchStepPresentation): void {
    for (const artifact of step.presentation.artifacts ?? []) {
      const index = this.artifacts.push(artifact) - 1;
      if (artifact.command === "record" && artifact.kind === "video")
        this.trackRecordingArtifact(artifact, index);
    }
  }

  abandonPendingRecordings(sessionKey: string): void {
    for (const pendingIndex of this.pendingIndexesBySession.get(sessionKey) ?? []) {
      const pending = this.artifacts[pendingIndex];
      if (pending && !this.removedPendingIndexes.has(pendingIndex))
        this.artifacts[pendingIndex] = abandonedRecordingArtifact(pending);
    }
  }

  getArtifacts(): FileArtifactMetadata[] {
    return this.artifacts.filter((_, index) => !this.removedPendingIndexes.has(index));
  }

  private trackRecordingArtifact(artifact: FileArtifactMetadata, index: number): void {
    const session = artifact.session
      ? getAgentBrowserSessionIdentityKey(artifact.session, artifact.namespace)
      : "";
    if (isPendingRecordingArtifact(artifact)) {
      const pendingIndexes = this.pendingIndexesBySession.get(session) ?? [];
      pendingIndexes.push(index);
      this.pendingIndexesBySession.set(session, pendingIndexes);
      return;
    }
    const pendingIndex = this.pendingIndexesBySession.get(session)?.pop();
    if (pendingIndex !== undefined) this.removedPendingIndexes.add(pendingIndex);
  }
}

function isSuccessfulCloseStep(step: BatchStepPresentation): boolean {
  const command = step.details.command;
  return (
    step.details.success &&
    command !== undefined &&
    isCloseCommand(extractUpstreamCommandTokens(command)[0])
  );
}

function coalesceTerminalBatchRecordingArtifacts(
  steps: BatchStepPresentation[],
  sessionName?: string,
  namespace?: string,
): FileArtifactMetadata[] {
  const coalescer = new BatchRecordingArtifactCoalescer();
  for (const step of steps) {
    coalescer.addStepArtifacts(step);
    if (!isSuccessfulCloseStep(step)) continue;
    coalescer.abandonPendingRecordings(
      sessionName ? getAgentBrowserSessionIdentityKey(sessionName, namespace) : "",
    );
  }
  return coalescer.getArtifacts();
}

export interface BatchPresentationOptions {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  artifactRequests?: Array<ArtifactRequestContext | undefined>;
  buildNestedToolPresentation: BuildNestedToolPresentation;
  cwd: string;
  data: AgentBrowserBatchResult[];
  namespace?: string;
  networkRoutes?: NetworkRouteRecord[];
  persistentArtifactStore?: PersistentSessionArtifactStore;
  sessionName?: string;
  summary: string;
}

interface PresentedBatchSteps {
  artifactManifest?: SessionArtifactManifest;
  steps: BatchStepPresentation[];
}

function getStepOutputPaths(step: BatchStepPresentation): string[] {
  return getPresentationPaths({
    primaryPath: step.presentation.fullOutputPath,
    secondaryPaths: step.presentation.fullOutputPaths,
  });
}

function getStepImagePaths(step: BatchStepPresentation): string[] {
  return getPresentationPaths({
    primaryPath: step.presentation.imagePath,
    secondaryPaths: step.presentation.imagePaths,
  });
}

async function presentBatchSteps(options: BatchPresentationOptions): Promise<PresentedBatchSteps> {
  const { persistentArtifactStore } = options;
  const steps: BatchStepPresentation[] = [];
  const protectedPersistentPaths: string[] = [];
  let currentArtifactManifest = options.artifactManifest;
  let currentNetworkRoutes = options.networkRoutes;
  for (const [index, item] of options.data.entries()) {
    const step = await buildBatchStepPresentation({
      artifactManifest: currentArtifactManifest,
      artifactMaxUpdatedAtMs: options.artifactMaxUpdatedAtMs,
      artifactMinUpdatedAtMs: options.artifactMinUpdatedAtMs,
      artifactRequest: options.artifactRequests?.[index],
      buildNestedToolPresentation: options.buildNestedToolPresentation,
      cwd: options.cwd,
      index,
      item,
      namespace: options.namespace,
      networkRoutes: currentNetworkRoutes,
      persistentArtifactStore: persistentArtifactStore
        ? { ...persistentArtifactStore, protectedPaths: protectedPersistentPaths }
        : undefined,
      sessionName: options.sessionName,
    });
    steps.push(step);
    currentArtifactManifest = step.presentation.artifactManifest ?? currentArtifactManifest;
    currentNetworkRoutes = applyNetworkRouteRecords(
      currentNetworkRoutes,
      isStringArray(item.command) ? extractUpstreamCommandTokens(item.command) : undefined,
      item.success !== false && step.details.success,
    );
    protectedPersistentPaths.push(...getStepOutputPaths(step));
  }
  return { artifactManifest: currentArtifactManifest, steps };
}

function formatBatchFailureHeader(
  batchFailure: BatchFailurePresentationDetails,
  batchSummary: string,
): string {
  return [
    batchSummary,
    `First failing step: ${batchFailure.failedStep.index + 1} — ${batchFailure.failedStep.commandText}`,
    batchFailure.failureCount > 1
      ? `${batchFailure.failureCount} steps failed. See the per-step results below.`
      : "See the per-step results below.",
  ].join("\n");
}

function formatBatchContentText(
  steps: BatchStepPresentation[],
  batchFailure: BatchFailurePresentationDetails | undefined,
  batchSummary: string,
): string {
  const stepText = formatBatchStepsText(steps);
  if (batchFailure === undefined) return stepText;
  return `${formatBatchFailureHeader(batchFailure, batchSummary)}\n\n${stepText}`;
}

function buildBatchNextActions(
  artifacts: FileArtifactMetadata[],
  batchFailure: BatchFailurePresentationDetails | undefined,
  options: BatchPresentationOptions,
): AgentBrowserNextAction[] | undefined {
  const artifactLifecycleActions = applyNamespaceToNextActions(
    buildAgentBrowserNextActions({
      artifacts,
      command: "batch",
      resultCategory: batchFailure ? "failure" : "success",
      sessionName: options.sessionName,
    }),
    options.namespace,
  );
  if (!batchFailure) return artifactLifecycleActions;
  return appendUniqueAgentBrowserNextActions(
    [...(batchFailure.failedStep.nextActions ?? [])],
    artifactLifecycleActions,
  );
}

function buildBatchPageChangeSummary(
  steps: BatchStepPresentation[],
  artifacts: FileArtifactMetadata[],
  nextActions: AgentBrowserNextAction[] | undefined,
  options: BatchPresentationOptions,
  batchSummary: string,
): ToolPresentation["pageChangeSummary"] {
  if (artifacts.length > 0) {
    return buildPageChangeSummary({
      artifacts,
      commandInfo: { command: "batch" },
      data: options.data,
      nextActions,
      summary: batchSummary,
    });
  }
  const changedStepCount = steps.filter(
    (step) => step.details.pageChangeSummary !== undefined,
  ).length;
  if (changedStepCount === 0) return undefined;
  return {
    changeType: "mutation",
    command: "batch",
    nextActionIds: nextActions?.map((action) => action.id),
    summary: `batch → mutation → ${changedStepCount} changed step${changedStepCount === 1 ? "" : "s"}`,
  };
}

interface RedactedBatchStepData {
  command?: string[];
  error?: string;
  result?: RuntimeValue;
  success: boolean;
}

function redactBatchStepData(details: BatchStepPresentationDetails): RedactedBatchStepData {
  return details.success
    ? { command: details.command, result: details.data, success: true }
    : { command: details.command, error: details.text, success: false };
}

export async function buildBatchPresentation(
  options: BatchPresentationOptions,
): Promise<ToolPresentation> {
  const { namespace, sessionName } = options;
  const { artifactManifest: currentArtifactManifest, steps } = await presentBatchSteps(options);
  const batchFailure = getBatchFailureDetails(steps);
  const images = steps.flatMap((step) => getPresentationImages(step.presentation));
  const artifacts = coalesceTerminalBatchRecordingArtifacts(steps, sessionName, namespace);
  const artifactVerification = buildArtifactVerificationSummary(artifacts);
  const fullOutputPaths = steps.flatMap(getStepOutputPaths);
  const imagePaths = steps.flatMap(getStepImagePaths);
  const batchSummary =
    batchFailure === undefined
      ? options.summary
      : `Batch failed: ${batchFailure.successCount}/${batchFailure.totalCount} succeeded`;
  const text = formatBatchContentText(steps, batchFailure, batchSummary);
  const artifactRetentionSummary = currentArtifactManifest
    ? formatSessionArtifactRetentionSummary(currentArtifactManifest)
    : undefined;
  const contentText =
    artifactRetentionSummary &&
    manifestHasNewNoticeWorthyEntries(options.artifactManifest, currentArtifactManifest)
      ? `${text}\n\n${artifactRetentionSummary}`
      : text;
  const nextActions = buildBatchNextActions(artifacts, batchFailure, options);

  return {
    artifactManifest: currentArtifactManifest,
    artifactRetentionSummary,
    artifactVerification,
    artifacts: artifacts.length > 0 ? artifacts : undefined,
    batchFailure,
    batchSteps: steps.map((step) => step.details),
    content: [{ type: "text", text: contentText }, ...images],
    failureCategory: batchFailure?.failedStep.failureCategory,
    data: steps.map(({ details }) => redactBatchStepData(details)),
    fullOutputPath: fullOutputPaths[0],
    fullOutputPaths: fullOutputPaths.length > 0 ? fullOutputPaths : undefined,
    imagePath: imagePaths[0],
    imagePaths: imagePaths.length > 0 ? imagePaths : undefined,
    nextActions,
    pageChangeSummary: buildBatchPageChangeSummary(
      steps,
      artifacts,
      nextActions,
      options,
      batchSummary,
    ),
    resultCategory: batchFailure ? "failure" : "success",
    successCategory: batchFailure
      ? undefined
      : classifyPresentationSuccessCategory({ artifactVerification, artifacts }),
    summary: batchSummary,
  };
}
