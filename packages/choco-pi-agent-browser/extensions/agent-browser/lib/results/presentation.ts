import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import type { CompiledAgentBrowserSemanticAction } from "../input-modes/types.ts";
import { isRecord } from "../parsing.ts";
import { extractUpstreamCommandTokens, type CommandInfo } from "../runtime.ts";
import type { PersistentSessionArtifactStore } from "../temp.ts";
import { buildAgentBrowserNextActions } from "./action-recommendations.ts";
import { buildAgentBrowserResultCategoryDetails } from "./categories.ts";
import { detectConfirmationRequired } from "./confirmation.ts";
import type {
  AgentBrowserEnvelope,
  AgentBrowserNextAction,
  AgentBrowserResultValue,
  FileArtifactMetadata,
  NetworkRouteDiagnostic,
  NetworkRouteRecord,
  SessionArtifactManifest,
  ToolPresentation,
} from "./contracts.ts";
import { buildSnapshotPresentation } from "./snapshot.ts";
import {
  parseJsonPreviewString,
  redactModelFacingText,
  stringifyModelFacing,
} from "./presentation/common.ts";
import {
  applyArtifactManifest,
  attachInlineImage,
  buildArtifactVerificationSummary,
  buildManifestEntriesForFileArtifacts,
  classifyPresentationSuccessCategory,
  extractFileArtifacts,
  extractImagePath,
  formatArtifactMetadataLines,
  formatArtifactSummary,
  formatMissingArtifactFailureText,
  getSavedFileDetails,
  hasMissingFileArtifact,
  isManifestFileArtifact,
  type ArtifactRequestContext,
} from "./presentation/artifacts.ts";
import { buildBatchPresentation, isAgentBrowserBatchResultArray } from "./presentation/batch.ts";
import { getPresentationPaths } from "./presentation/content.ts";
import {
  buildNetworkRequestsNextActions,
  buildStreamNextActions,
  enrichStreamStatusData,
  formatNetworkRouteDiagnosticsText,
  redactPresentationData,
} from "./presentation/diagnostics.ts";
import { buildErrorPresentation } from "./presentation/errors.ts";
import { compactLargePresentationOutput } from "./presentation/large-output.ts";
import { buildPageChangeSummary } from "./presentation/navigation.ts";
import {
  formatPresentationContentText,
  formatPresentationSummary,
} from "./presentation/registry.ts";
import { resolvePresentationCommandInfo } from "./presentation/semantic-action.ts";

function sanitizeModelFacingPresentation(presentation: ToolPresentation): ToolPresentation {
  presentation.content = presentation.content.map((item) => {
    if (item.type !== "text") return item;
    const parsed = parseJsonPreviewString(item.text);
    return parsed === item.text ? item : { ...item, text: stringifyModelFacing(parsed) };
  });
  presentation.summary = redactModelFacingText(presentation.summary);
  return presentation;
}

function mergeNextActions(
  ...groups: Array<AgentBrowserNextAction[] | undefined>
): AgentBrowserNextAction[] | undefined {
  const merged = groups.flatMap((group) => group ?? []);
  return merged.length > 0 ? merged : undefined;
}

function shouldAddAnnotatedScreenshotGuidance(
  commandInfo: CommandInfo,
  args: string[] | undefined,
): boolean {
  return commandInfo.command === "screenshot" && (args?.includes("--annotate") ?? false);
}

export interface ToolPresentationOptions {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  args?: string[];
  artifactRequest?: ArtifactRequestContext;
  batchArtifactRequests?: Array<ArtifactRequestContext | undefined>;
  commandInfo: CommandInfo;
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction;
  cwd: string;
  envelope?: AgentBrowserEnvelope;
  errorText?: string;
  namespace?: string;
  networkRouteDiagnostics?: NetworkRouteDiagnostic[];
  networkRoutes?: NetworkRouteRecord[];
  persistentArtifactStore?: PersistentSessionArtifactStore;
  sessionName?: string;
}

interface ToolPresentationContext {
  artifacts: FileArtifactMetadata[];
  commandInfoWithTokens: CommandInfo;
  data: RuntimeValue;
  options: ToolPresentationOptions;
  presentationCommandInfo: CommandInfo;
  presentationData: AgentBrowserResultValue;
}

const ANNOTATED_SCREENSHOT_GUIDANCE =
  "Annotated screenshot note: dense pages can produce overlapping labels. If the labels are noisy, capture a scoped element screenshot, take a non-annotated screenshot, or use snapshot -i high-value refs as the machine-readable map.";

function withCommandTokens(commandInfo: CommandInfo, args: string[] | undefined): CommandInfo {
  if (commandInfo.commandTokens || !args) return commandInfo;
  return { ...commandInfo, commandTokens: extractUpstreamCommandTokens(args) };
}

function prependPrimaryText(presentation: ToolPresentation, prefix: string): void {
  const primary = presentation.content[0];
  if (primary?.type !== "text") return;
  presentation.content[0] = { ...primary, text: `${prefix}\n\n${primary.text}` };
}

function appendPrimaryText(presentation: ToolPresentation, suffix: string): void {
  const primary = presentation.content[0];
  if (primary?.type !== "text") return;
  presentation.content[0] = { ...primary, text: `${primary.text}\n\n${suffix}` };
}

async function buildCommandPresentation(
  context: ToolPresentationContext,
  summary: string,
  artifactVerification: ToolPresentation["artifactVerification"],
): Promise<ToolPresentation> {
  const { artifacts, commandInfoWithTokens, data, options } = context;
  if (options.commandInfo.command === "batch" && isAgentBrowserBatchResultArray(data)) {
    return buildBatchPresentation({
      artifactManifest: options.artifactManifest,
      artifactMaxUpdatedAtMs: options.artifactMaxUpdatedAtMs,
      artifactMinUpdatedAtMs: options.artifactMinUpdatedAtMs,
      artifactRequests: options.batchArtifactRequests,
      buildNestedToolPresentation: buildToolPresentation,
      cwd: options.cwd,
      data,
      namespace: options.namespace,
      networkRoutes: options.networkRoutes,
      persistentArtifactStore: options.persistentArtifactStore,
      sessionName: options.sessionName,
      summary,
    });
  }
  if (options.commandInfo.command === "snapshot" && isRecord(data)) {
    return buildSnapshotPresentation(
      data,
      options.persistentArtifactStore,
      options.artifactManifest,
    );
  }
  const artifactText =
    artifacts.length > 0 ? formatArtifactMetadataLines(artifacts).join("\n") : undefined;
  return {
    artifactVerification,
    artifacts: artifacts.length > 0 ? artifacts : undefined,
    content: [
      {
        type: "text",
        text:
          artifactText ??
          formatPresentationContentText(
            commandInfoWithTokens,
            data,
            options.compiledSemanticAction,
          ),
      },
    ],
    data: context.presentationData,
    summary,
  };
}

function attachNetworkRouteDiagnostics(
  presentation: ToolPresentation,
  networkRouteDiagnostics: NetworkRouteDiagnostic[] | undefined,
): void {
  if (!networkRouteDiagnostics || networkRouteDiagnostics.length === 0) return;
  if (presentation.content[0]?.type !== "text") return;
  const diagnosticText = formatNetworkRouteDiagnosticsText(networkRouteDiagnostics);
  if (diagnosticText) prependPrimaryText(presentation, diagnosticText);
  presentation.networkRouteDiagnostics = networkRouteDiagnostics;
}

function attachSavedFile(
  presentation: ToolPresentation,
  commandInfo: CommandInfo,
  data: RuntimeValue,
): void {
  if (!isRecord(data)) return;
  const savedFile = getSavedFileDetails(commandInfo, data);
  if (!savedFile) return;
  presentation.savedFile = savedFile;
  presentation.savedFilePath = savedFile.path;
}

async function buildDecoratedPresentation(
  context: ToolPresentationContext,
): Promise<ToolPresentation> {
  const { artifacts, commandInfoWithTokens, data, options } = context;
  const artifactVerification = buildArtifactVerificationSummary(artifacts);
  const summary =
    formatArtifactSummary(artifacts) ??
    formatPresentationSummary(commandInfoWithTokens, data, options.compiledSemanticAction);
  const presentation = await buildCommandPresentation(context, summary, artifactVerification);
  attachNetworkRouteDiagnostics(presentation, options.networkRouteDiagnostics);
  if (artifacts.length > 0 && !presentation.artifacts) {
    presentation.artifacts = artifacts;
  }
  presentation.artifactVerification = presentation.artifactVerification ?? artifactVerification;
  attachSavedFile(presentation, options.commandInfo, data);
  if (shouldAddAnnotatedScreenshotGuidance(options.commandInfo, options.args)) {
    appendPrimaryText(presentation, ANNOTATED_SCREENSHOT_GUIDANCE);
  }
  return presentation;
}

async function finalizePresentationArtifacts(
  context: ToolPresentationContext,
  presentation: ToolPresentation,
): Promise<ToolPresentation> {
  const { artifacts, options } = context;
  const imagePath =
    options.artifactRequest?.absolutePath ??
    extractImagePath(options.commandInfo, options.cwd, context.data);
  const presentationWithImage = imagePath
    ? await attachInlineImage(presentation, imagePath)
    : presentation;
  const compactedPresentation = await compactLargePresentationOutput({
    artifactManifest: options.artifactManifest,
    commandInfo: options.commandInfo,
    data: context.presentationData,
    persistentArtifactStore: options.persistentArtifactStore,
    presentation: presentationWithImage,
  });
  const presentationWithManifest = applyArtifactManifest(
    compactedPresentation,
    compactedPresentation.artifactManifest ?? options.artifactManifest,
    buildManifestEntriesForFileArtifacts(artifacts.filter(isManifestFileArtifact)),
  );
  const currentSpillPaths = new Set(
    getPresentationPaths({
      primaryPath: presentationWithManifest.fullOutputPath,
      secondaryPaths: presentationWithManifest.fullOutputPaths,
    }),
  );
  presentationWithManifest.artifactVerification =
    buildArtifactVerificationSummary(
      artifacts,
      presentationWithManifest.artifactManifest,
      currentSpillPaths,
    ) ?? presentationWithManifest.artifactVerification;
  return presentationWithManifest;
}

function applyMissingArtifactFailure(presentation: ToolPresentation): void {
  const missingArtifactFailureText = formatMissingArtifactFailureText(presentation.artifacts);
  if (!missingArtifactFailureText || !hasMissingFileArtifact(presentation.artifacts)) return;
  presentation.resultCategory = "failure";
  presentation.failureCategory = "artifact-missing";
  presentation.successCategory = undefined;
  presentation.summary = missingArtifactFailureText;
  if (presentation.content[0]?.type === "text") {
    prependPrimaryText(presentation, missingArtifactFailureText);
  } else {
    presentation.content.unshift({ type: "text", text: missingArtifactFailureText });
  }
}

function classifyArtifactSuccess(
  presentation: ToolPresentation,
): ToolPresentation["successCategory"] {
  return classifyPresentationSuccessCategory({
    artifactVerification: presentation.artifactVerification,
    artifacts: presentation.artifacts,
    savedFile: presentation.savedFile,
  });
}

function applyResultCategories(
  presentation: ToolPresentation,
  context: ToolPresentationContext,
  confirmationRequired: boolean,
): void {
  const { envelope } = context.options;
  if (!presentation.resultCategory) {
    const categoryDetails = buildAgentBrowserResultCategoryDetails({
      artifacts: presentation.artifacts,
      command: context.presentationCommandInfo.command,
      confirmationRequired,
      errorText: envelope?.success === false ? presentation.summary : undefined,
      savedFile: presentation.savedFile,
      succeeded: envelope?.success !== false,
    });
    presentation.resultCategory = categoryDetails.resultCategory;
    presentation.successCategory =
      categoryDetails.resultCategory === "success"
        ? classifyArtifactSuccess(presentation)
        : categoryDetails.successCategory;
    presentation.failureCategory = categoryDetails.failureCategory;
  }
  if (presentation.resultCategory === "success") {
    presentation.successCategory = classifyArtifactSuccess(presentation);
  }
}

function buildSuccessDiagnosticNextActions(
  presentation: ToolPresentation,
  context: ToolPresentationContext,
): Array<AgentBrowserNextAction[] | undefined> {
  if (presentation.resultCategory !== "success") return [undefined, undefined];
  const { commandInfoWithTokens, data } = context;
  const { sessionName } = context.options;
  const networkNextActions =
    commandInfoWithTokens.command === "network" && commandInfoWithTokens.subcommand === "requests"
      ? buildNetworkRequestsNextActions(data, sessionName, presentation.networkRouteDiagnostics)
      : undefined;
  return [networkNextActions, buildStreamNextActions(commandInfoWithTokens, data, sessionName)];
}

function attachNextActions(
  presentation: ToolPresentation,
  context: ToolPresentationContext,
  confirmationId: string | undefined,
): void {
  const { args, sessionName } = context.options;
  const genericNextActions = presentation.nextActions
    ? undefined
    : buildAgentBrowserNextActions({
        artifacts: presentation.artifacts,
        args,
        command: context.presentationCommandInfo.command,
        confirmationId,
        failureCategory: presentation.failureCategory,
        resultCategory: presentation.resultCategory ?? "success",
        savedFilePath: presentation.savedFilePath,
        sessionName,
        successCategory: presentation.successCategory,
      });
  presentation.nextActions = mergeNextActions(
    presentation.nextActions,
    genericNextActions,
    ...buildSuccessDiagnosticNextActions(presentation, context),
  );
}

async function buildToolPresentationContext(
  options: ToolPresentationOptions,
  commandInfoWithTokens: CommandInfo,
  presentationCommandInfo: CommandInfo,
): Promise<ToolPresentationContext> {
  const data = enrichStreamStatusData(commandInfoWithTokens, options.envelope?.data);
  const presentationData = redactPresentationData(commandInfoWithTokens, data);
  const artifacts = await extractFileArtifacts({
    artifactManifest: options.artifactManifest,
    artifactMaxUpdatedAtMs: options.artifactMaxUpdatedAtMs,
    artifactMinUpdatedAtMs: options.artifactMinUpdatedAtMs,
    artifactRequest: options.artifactRequest,
    commandInfo: presentationCommandInfo,
    cwd: options.cwd,
    data,
    namespace: options.namespace,
    sessionName: options.sessionName,
  });
  return {
    artifacts,
    commandInfoWithTokens,
    data,
    options,
    presentationCommandInfo,
    presentationData,
  };
}

export async function buildToolPresentation(
  options: ToolPresentationOptions,
): Promise<ToolPresentation> {
  const { args, commandInfo, errorText, sessionName } = options;
  const commandInfoWithTokens = withCommandTokens(commandInfo, args);
  const presentationCommandInfo = resolvePresentationCommandInfo(
    commandInfoWithTokens,
    options.compiledSemanticAction,
  );
  if (errorText) {
    return buildErrorPresentation({ args, commandInfo, errorText, sessionName });
  }
  const context = await buildToolPresentationContext(
    options,
    commandInfoWithTokens,
    presentationCommandInfo,
  );
  const presentation = await finalizePresentationArtifacts(
    context,
    await buildDecoratedPresentation(context),
  );
  const confirmationRequired = detectConfirmationRequired(context.data);
  applyMissingArtifactFailure(presentation);
  applyResultCategories(presentation, context, confirmationRequired !== undefined);
  attachNextActions(presentation, context, confirmationRequired?.id);
  presentation.pageChangeSummary =
    presentation.pageChangeSummary ??
    buildPageChangeSummary({
      artifacts: presentation.artifacts,
      commandInfo: presentationCommandInfo,
      data: context.data,
      nextActions: presentation.nextActions,
      savedFilePath: presentation.savedFilePath,
      summary: presentation.summary,
    });
  return sanitizeModelFacingPresentation(presentation);
}
