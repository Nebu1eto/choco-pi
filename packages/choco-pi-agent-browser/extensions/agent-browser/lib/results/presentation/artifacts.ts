import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

import { getAgentBrowserSessionIdentityKey } from "../../argv-grammar.ts";
import { hasRuntimeType, isRecord, parsePositiveInteger, isRuntimeArray } from "../../parsing.ts";
import type { CommandInfo } from "../../runtime.ts";
import {
  formatSessionArtifactRetentionSummary,
  getSessionArtifactManifestEntryKey,
  isPendingRecordingArtifact,
  isPendingRecordingCommand,
  mergeSessionArtifactManifest,
} from "../artifact-manifest.ts";
import { classifyAgentBrowserSuccessCategory } from "../categories.ts";
import type {
  ArtifactVerificationEntry,
  ArtifactVerificationSummary,
  FileArtifactKind,
  FileArtifactMetadata,
  SavedFilePresentationDetails,
  SessionArtifactManifest,
  SessionArtifactManifestEntry,
  ToolPresentation,
} from "../contracts.ts";

interface MediaTypeByExtension {
  [extension: string]: string;
}

const IMAGE_EXTENSION_TO_MIME_TYPE: MediaTypeByExtension = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const INLINE_IMAGE_MAX_BYTES_ENV = "PI_AGENT_BROWSER_INLINE_IMAGE_MAX_BYTES";

const DEFAULT_INLINE_IMAGE_MAX_BYTES = 5 * 1_024 * 1_024;
const ARTIFACT_MTIME_TOLERANCE_MS = 2_000;

function getImageMimeType(filePath: string): string | undefined {
  const extension = extname(filePath).toLowerCase();
  return IMAGE_EXTENSION_TO_MIME_TYPE[extension];
}

function getInlineImageMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInteger(env[INLINE_IMAGE_MAX_BYTES_ENV]) ?? DEFAULT_INLINE_IMAGE_MAX_BYTES;
}

function formatByteCount(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

function appendPresentationNotice(presentation: ToolPresentation, message: string): void {
  const existingText = presentation.content[0]?.type === "text" ? presentation.content[0].text : "";
  presentation.content[0] = {
    type: "text",
    text: existingText.length > 0 ? `${existingText}\n\n${message}` : message,
  };
}

function shouldAppendArtifactRetentionNotice(entries: SessionArtifactManifestEntry[]): boolean {
  return entries.some(
    (entry) => entry.retentionState === "evicted" || entry.storageScope !== "explicit-path",
  );
}

export function manifestHasNewNoticeWorthyEntries(
  base: SessionArtifactManifest | undefined,
  current: SessionArtifactManifest | undefined,
): boolean {
  if (!current) return false;
  const baseKeys = new Set((base?.entries ?? []).map(getSessionArtifactManifestEntryKey));
  return current.entries.some(
    (entry) =>
      !baseKeys.has(getSessionArtifactManifestEntryKey(entry)) &&
      (entry.retentionState === "evicted" || entry.storageScope !== "explicit-path"),
  );
}

export function applyArtifactManifest(
  presentation: ToolPresentation,
  baseManifest: SessionArtifactManifest | undefined,
  entries: SessionArtifactManifestEntry[],
): ToolPresentation {
  if (entries.length === 0) return presentation;
  const artifactManifest = mergeSessionArtifactManifest({ base: baseManifest, entries });
  if (!artifactManifest) return presentation;
  presentation.artifactManifest = artifactManifest;
  presentation.artifactRetentionSummary = formatSessionArtifactRetentionSummary(artifactManifest);
  if (shouldAppendArtifactRetentionNotice(entries)) {
    appendPresentationNotice(presentation, presentation.artifactRetentionSummary);
  }
  return presentation;
}

export function getScreenshotSummary<Value>(data: Record<string, Value>): string | undefined {
  if (hasRuntimeType(data.path, "string")) return `Saved image: ${data.path}`;
  return data.changed === false ? "Screenshot unchanged; no new image was written." : undefined;
}

const PATH_FIELD_CANDIDATES = [
  "path",
  "file",
  "filePath",
  "outputPath",
  "downloadPath",
  "diffPath",
  "harPath",
  "savedPath",
  "statePath",
  "tracePath",
  "profilePath",
  "videoPath",
  "contactSheetPath",
] as const;

const ARTIFACT_EXTENSION_TO_MEDIA_TYPE: MediaTypeByExtension = {
  ".cpuprofile": "application/json",
  ".har": "application/json",
  ".html": "text/html",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ...IMAGE_EXTENSION_TO_MIME_TYPE,
};

function isDownloadWaitSubcommand(subcommand: string | undefined): boolean {
  return subcommand === "--download" || subcommand === "-d";
}

const COMMAND_ARTIFACT_KINDS = new Map<string, FileArtifactKind>([
  ["screenshot", "image"],
  ["pdf", "pdf"],
  ["download", "download"],
  ["trace", "trace"],
  ["profiler", "profile"],
]);

function isContactSheetPath(path: string | undefined): boolean {
  const lowerPath = path?.toLowerCase();
  return (
    lowerPath?.endsWith(".contact-sheet.png") === true ||
    lowerPath?.endsWith("-contact-sheet.png") === true
  );
}

function getArtifactKind(commandInfo: CommandInfo, path?: string): FileArtifactKind | undefined {
  const { command, subcommand } = commandInfo;
  const commandKind = COMMAND_ARTIFACT_KINDS.get(command ?? "");
  if (commandKind) return commandKind;
  if (command === "diff") return subcommand === "screenshot" ? "image" : undefined;
  if (command === "wait") return isDownloadWaitSubcommand(subcommand) ? "download" : undefined;
  if (command === "state") return subcommand === "save" ? "file" : undefined;
  if (command === "record") return isContactSheetPath(path) ? "image" : "video";
  if (command === "network") return subcommand === "har" ? "har" : undefined;
  return undefined;
}

function isNonFileArtifactPathCandidate(path: string): boolean {
  return /^(?:data|blob|https?|javascript|mailto):/i.test(path.trim());
}

function isFilePathCandidate(value: RuntimeValue): value is string {
  return (
    hasRuntimeType(value, "string") &&
    value.trim().length > 0 &&
    !isNonFileArtifactPathCandidate(value)
  );
}

function extractPathStrings(data: RuntimeValue): string[] {
  if (hasRuntimeType(data, "string")) {
    return data.trim().length > 0 && !isNonFileArtifactPathCandidate(data) ? [data] : [];
  }
  if (!isRecord(data)) {
    return [];
  }
  const paths = new Set<string>();
  for (const key of PATH_FIELD_CANDIDATES) {
    const value = data[key];
    const candidates = isRuntimeArray(value) ? value : [value];
    for (const candidate of candidates) if (isFilePathCandidate(candidate)) paths.add(candidate);
  }
  return [...paths];
}

export interface ArtifactRequestContext {
  absolutePath: string;
  path: string;
  status?: FileArtifactMetadata["status"];
  tempPath?: string;
}

function artifactMtimeIsOutsideCommandWindow(
  updatedAtMs: number,
  minUpdatedAtMs?: number,
  maxUpdatedAtMs?: number,
): boolean {
  return (
    minUpdatedAtMs !== undefined &&
    (updatedAtMs < minUpdatedAtMs - ARTIFACT_MTIME_TOLERANCE_MS ||
      (maxUpdatedAtMs !== undefined && updatedAtMs > maxUpdatedAtMs + ARTIFACT_MTIME_TOLERANCE_MS))
  );
}

interface FileArtifactRequest {
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  artifactRequest?: ArtifactRequestContext;
  commandInfo: CommandInfo;
  cwd: string;
  namespace?: string;
  path: string;
  sessionName?: string;
}

interface ArtifactFileState {
  exists: boolean | undefined;
  sizeBytes: number | undefined;
  stale: boolean;
  updatedAtMs: number | undefined;
}

async function inspectArtifactFile(
  absolutePath: string,
  options: FileArtifactRequest,
): Promise<ArtifactFileState> {
  try {
    const fileStats = await stat(absolutePath);
    const commandCreatesArtifact = !isDownloadWaitCommand(options.commandInfo);
    return {
      exists: true,
      sizeBytes: fileStats.size,
      stale:
        commandCreatesArtifact &&
        artifactMtimeIsOutsideCommandWindow(
          fileStats.mtimeMs,
          options.artifactMinUpdatedAtMs,
          options.artifactMaxUpdatedAtMs,
        ),
      updatedAtMs: fileStats.mtimeMs,
    };
  } catch {
    return { exists: false, sizeBytes: undefined, stale: false, updatedAtMs: undefined };
  }
}

function getFileArtifactStatus(
  pendingRecording: boolean,
  fileState: ArtifactFileState,
  requestStatus: FileArtifactMetadata["status"],
): FileArtifactMetadata["status"] {
  if (pendingRecording) return "pending";
  if (fileState.exists === false) return "missing";
  if (fileState.stale) return "stale";
  return requestStatus ?? "saved";
}

const PENDING_ARTIFACT_FILE_STATE: ArtifactFileState = {
  exists: undefined,
  sizeBytes: undefined,
  stale: false,
  updatedAtMs: undefined,
};

async function buildFileArtifactMetadata(
  options: FileArtifactRequest,
): Promise<FileArtifactMetadata | undefined> {
  const kind = getArtifactKind(options.commandInfo, options.path);
  if (!kind) {
    return undefined;
  }
  const { artifactRequest, commandInfo } = options;
  const absolutePath = artifactRequest?.absolutePath ?? resolve(options.cwd, options.path);
  const extension = extname(absolutePath || options.path).toLowerCase() || undefined;
  const pendingRecording = isPendingRecordingCommand(
    commandInfo.command,
    commandInfo.subcommand,
    kind,
  );
  const fileState = pendingRecording
    ? PENDING_ARTIFACT_FILE_STATE
    : await inspectArtifactFile(absolutePath, options);
  return {
    absolutePath,
    artifactType: kind,
    command: commandInfo.command,
    cwd: options.cwd,
    exists: fileState.exists,
    extension,
    kind,
    mediaType: extension ? ARTIFACT_EXTENSION_TO_MEDIA_TYPE[extension] : undefined,
    namespace: options.namespace,
    path: artifactRequest?.path ?? options.path,
    recordingState: pendingRecording ? "openRecording" : undefined,
    requestedPath: artifactRequest?.path,
    session: options.sessionName,
    sizeBytes: fileState.sizeBytes,
    status: getFileArtifactStatus(pendingRecording, fileState, artifactRequest?.status),
    subcommand: commandInfo.subcommand,
    tempPath: artifactRequest?.tempPath,
    updatedAtMs: fileState.updatedAtMs,
    willExistOnStop: pendingRecording ? true : undefined,
  };
}

interface PreviousRecordingRequest {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  commandInfo: CommandInfo;
  cwd: string;
  namespace?: string;
  sessionName?: string;
}

function isPreviousRecordingEntry(
  entry: SessionArtifactManifestEntry,
  sessionKey: string | undefined,
): boolean {
  if (entry.command !== "record" || entry.kind !== "video") return false;
  if (entry.subcommand !== "start" && entry.subcommand !== "restart") return false;
  if (!sessionKey) return true;
  return Boolean(
    entry.session &&
    getAgentBrowserSessionIdentityKey(entry.session, entry.namespace) === sessionKey,
  );
}

function findPreviousRecording(
  options: PreviousRecordingRequest,
): SessionArtifactManifestEntry | undefined {
  const sessionKey = options.sessionName
    ? getAgentBrowserSessionIdentityKey(options.sessionName, options.namespace)
    : undefined;
  return options.artifactManifest?.entries.find((entry) =>
    isPreviousRecordingEntry(entry, sessionKey),
  );
}

interface PreviousRecordingIdentity {
  cwd: string;
  extension: string | undefined;
  namespace: string | undefined;
  session: string | undefined;
}

function getPreviousRecordingIdentity(
  previousRecording: SessionArtifactManifestEntry,
  options: PreviousRecordingRequest,
  absolutePath: string,
): PreviousRecordingIdentity {
  return {
    cwd: previousRecording.cwd ?? options.cwd,
    extension: previousRecording.extension ?? (extname(absolutePath).toLowerCase() || undefined),
    namespace: previousRecording.namespace ?? options.namespace,
    session: previousRecording.session ?? options.sessionName,
  };
}

async function buildPreviousRestartRecordingArtifact(
  options: PreviousRecordingRequest,
): Promise<FileArtifactMetadata | undefined> {
  if (options.commandInfo.command !== "record" || options.commandInfo.subcommand !== "restart")
    return undefined;
  const previousRecording = findPreviousRecording(options);
  if (!previousRecording) return undefined;
  const absolutePath =
    previousRecording.absolutePath ?? resolve(options.cwd, previousRecording.path);
  const identity = getPreviousRecordingIdentity(previousRecording, options, absolutePath);
  try {
    const fileStats = await stat(absolutePath);
    const stale = artifactMtimeIsOutsideCommandWindow(
      fileStats.mtimeMs,
      options.artifactMinUpdatedAtMs,
      options.artifactMaxUpdatedAtMs,
    );
    return {
      absolutePath,
      artifactType: "video",
      command: "record",
      cwd: identity.cwd,
      exists: true,
      extension: identity.extension,
      kind: "video",
      mediaType: previousRecording.mediaType,
      namespace: identity.namespace,
      path: previousRecording.path,
      requestedPath: previousRecording.requestedPath,
      session: identity.session,
      sizeBytes: fileStats.size,
      status: stale ? "stale" : "saved",
      subcommand: "restart-previous",
      updatedAtMs: fileStats.mtimeMs,
    };
  } catch {
    return {
      absolutePath,
      artifactType: "video",
      command: "record",
      cwd: identity.cwd,
      exists: false,
      extension: identity.extension,
      kind: "video",
      mediaType: previousRecording.mediaType,
      namespace: identity.namespace,
      path: previousRecording.path,
      requestedPath: previousRecording.requestedPath,
      session: identity.session,
      status: "missing",
      subcommand: "restart-previous",
    };
  }
}

export async function extractFileArtifacts(options: {
  artifactManifest?: SessionArtifactManifest;
  artifactMaxUpdatedAtMs?: number;
  artifactMinUpdatedAtMs?: number;
  artifactRequest?: ArtifactRequestContext;
  commandInfo: CommandInfo;
  cwd: string;
  data: unknown;
  namespace?: string;
  sessionName?: string;
}): Promise<FileArtifactMetadata[]> {
  const candidates = extractPathStrings(options.data);
  const currentArtifacts = (
    await Promise.all(candidates.map((path) => buildFileArtifactMetadata({ ...options, path })))
  ).filter((artifact): artifact is FileArtifactMetadata => artifact !== undefined);
  const previousRestartRecordingArtifact = await buildPreviousRestartRecordingArtifact({
    artifactManifest: options.artifactManifest,
    artifactMaxUpdatedAtMs: options.artifactMaxUpdatedAtMs,
    artifactMinUpdatedAtMs: options.artifactMinUpdatedAtMs,
    commandInfo: options.commandInfo,
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
  });
  return previousRestartRecordingArtifact
    ? [previousRestartRecordingArtifact, ...currentArtifacts]
    : currentArtifacts;
}

export function buildManifestEntriesForFileArtifacts(
  artifacts: FileArtifactMetadata[],
  nowMs = Date.now(),
): SessionArtifactManifestEntry[] {
  return artifacts.map((artifact) => ({
    absolutePath: artifact.absolutePath,
    command: artifact.command,
    createdAtMs: nowMs,
    cwd: artifact.cwd,
    exists: artifact.exists,
    extension: artifact.extension,
    kind: artifact.kind,
    mediaType: artifact.mediaType,
    namespace: artifact.namespace,
    path: artifact.path,
    requestedPath: artifact.requestedPath,
    retentionState: artifact.exists === false || artifact.status === "stale" ? "missing" : "live",
    session: artifact.session,
    sizeBytes: artifact.sizeBytes,
    storageScope: "explicit-path",
    subcommand: artifact.subcommand,
  }));
}

export function isManifestFileArtifact(artifact: FileArtifactMetadata): boolean {
  if (artifact.status === "stale") {
    return (
      artifact.kind === "video" &&
      artifact.command === "record" &&
      artifact.subcommand === "restart-previous"
    );
  }
  return artifact.command === "record" && (artifact.kind === "video" || artifact.kind === "image")
    ? true
    : !isPendingRecordingArtifact(artifact);
}

function getArtifactVerificationState(
  artifact: FileArtifactMetadata,
): ArtifactVerificationEntry["state"] {
  if (artifact.status === "stale") return "unverified";
  if (artifact.exists === true) return "verified";
  return artifact.exists === false ? "missing" : "unverified";
}

function getArtifactVerificationLimitation(
  artifact: FileArtifactMetadata,
  state: ArtifactVerificationEntry["state"],
): string | undefined {
  if (artifact.status === "stale")
    return "The reported path's modification time fell outside this command's bounded artifact window. Treat the artifact as stale until regenerated.";
  if (state === "missing")
    return "The wrapper did not find the reported artifact at absolutePath. Treat the path as unverified until recovered or regenerated.";
  if (state === "unverified")
    return "The wrapper could not prove local filesystem existence for this artifact.";
  return undefined;
}

function getPendingRecordingVerificationEntry(
  artifact: FileArtifactMetadata,
): ArtifactVerificationEntry {
  return {
    absolutePath: artifact.absolutePath,
    exists: artifact.exists,
    kind: artifact.kind,
    limitation: "Recording output is pending until record stop completes.",
    mediaType: artifact.mediaType,
    path: artifact.path,
    recordingState: artifact.recordingState ?? "openRecording",
    requestedPath: artifact.requestedPath,
    retentionState: undefined,
    sizeBytes: artifact.sizeBytes,
    state: "pending",
    status: artifact.status ?? "pending",
    storageScope: undefined,
    willExistOnStop: artifact.willExistOnStop ?? true,
  };
}

function getArtifactVerificationEntry(artifact: FileArtifactMetadata): ArtifactVerificationEntry {
  if (isPendingRecordingArtifact(artifact)) return getPendingRecordingVerificationEntry(artifact);
  const state = getArtifactVerificationState(artifact);
  return {
    absolutePath: artifact.absolutePath,
    exists: artifact.exists,
    kind: artifact.kind,
    limitation: getArtifactVerificationLimitation(artifact, state),
    mediaType: artifact.mediaType,
    path: artifact.path,
    requestedPath: artifact.requestedPath,
    retentionState: artifact.exists === false ? "missing" : "live",
    sizeBytes: artifact.sizeBytes,
    state,
    status: artifact.status,
    storageScope: "explicit-path",
    updatedAtMs: artifact.updatedAtMs,
  };
}

const MANIFEST_RETENTION_VERIFICATION_STATES = new Map<
  SessionArtifactManifestEntry["retentionState"],
  ArtifactVerificationEntry["state"]
>([
  ["live", "verified"],
  ["missing", "missing"],
  ["evicted", "missing"],
]);

const MANIFEST_RETENTION_LIMITATIONS = new Map<
  SessionArtifactManifestEntry["retentionState"],
  string
>([
  ["ephemeral", "This spill file is process-temporary and may not survive reload or restart."],
  ["evicted", "This persisted spill file was evicted from the bounded session artifact store."],
]);

function getManifestVerificationEntry(
  entry: SessionArtifactManifestEntry,
): ArtifactVerificationEntry | undefined {
  if (entry.storageScope === "explicit-path") return undefined;
  return {
    absolutePath: entry.absolutePath,
    exists: entry.exists,
    kind: entry.kind,
    limitation: MANIFEST_RETENTION_LIMITATIONS.get(entry.retentionState),
    mediaType: entry.mediaType,
    path: entry.path,
    requestedPath: entry.requestedPath,
    retentionState: entry.retentionState,
    sizeBytes: entry.sizeBytes,
    state: MANIFEST_RETENTION_VERIFICATION_STATES.get(entry.retentionState) ?? "unverified",
    storageScope: entry.storageScope,
  };
}

export function buildArtifactVerificationSummary(
  artifacts: FileArtifactMetadata[],
  manifest?: SessionArtifactManifest,
  manifestPaths?: ReadonlySet<string>,
): ArtifactVerificationSummary | undefined {
  const entries = [
    ...artifacts.map(getArtifactVerificationEntry),
    ...(manifest?.entries.flatMap((entry) => {
      if (manifestPaths && !manifestPaths.has(entry.path)) return [];
      const verificationEntry = getManifestVerificationEntry(entry);
      return verificationEntry ? [verificationEntry] : [];
    }) ?? []),
  ];
  if (entries.length === 0) return undefined;
  const verifiedCount = entries.filter((entry) => entry.state === "verified").length;
  const missingCount = entries.filter((entry) => entry.state === "missing").length;
  const pendingCount = entries.filter((entry) => entry.state === "pending").length;
  const unverifiedCount = entries.filter((entry) => entry.state === "unverified").length;
  return {
    artifacts: entries,
    missingCount,
    pendingCount,
    unverifiedCount,
    verified: entries.length > 0 && verifiedCount === entries.length,
    verifiedCount,
  };
}

export function hasMissingFileArtifact(artifacts: FileArtifactMetadata[] | undefined): boolean {
  return (artifacts ?? []).some(
    (artifact) =>
      !isPendingRecordingArtifact(artifact) &&
      (artifact.exists === false || artifact.status === "stale"),
  );
}

export function formatMissingArtifactFailureText(
  artifacts: FileArtifactMetadata[] | undefined,
): string | undefined {
  const failedArtifacts = (artifacts ?? []).filter(
    (artifact) =>
      !isPendingRecordingArtifact(artifact) &&
      (artifact.exists === false || artifact.status === "stale"),
  );
  if (failedArtifacts.length === 0) return undefined;
  if (failedArtifacts.length === 1) {
    const artifact = failedArtifacts[0];
    return artifact.status === "stale"
      ? `Artifact verification failed: requested ${artifact.kind} path ${artifact.absolutePath} has a modification time outside the current command window.`
      : `Artifact verification failed: requested ${artifact.kind} was not found at ${artifact.absolutePath}.`;
  }
  return `Artifact verification failed: ${failedArtifacts.length} requested artifacts were missing or stale.`;
}

export function classifyPresentationSuccessCategory(options: {
  artifactVerification?: ArtifactVerificationSummary;
  artifacts?: FileArtifactMetadata[];
  inspection?: boolean;
  savedFile?: SavedFilePresentationDetails;
}) {
  if (
    (options.artifactVerification?.missingCount ?? 0) > 0 ||
    (options.artifactVerification?.unverifiedCount ?? 0) > 0
  ) {
    return "artifact-unverified" as const;
  }
  return classifyAgentBrowserSuccessCategory(options);
}

function formatDownloadArtifactLabel(artifact: FileArtifactMetadata): string {
  const fromDownloadWait =
    artifact.command === "wait" && isDownloadWaitSubcommand(artifact.subcommand);
  if (artifact.exists !== true) {
    return fromDownloadWait
      ? "Download event reported; file not verified"
      : "Download reported; file not verified";
  }
  return fromDownloadWait ? "Download saved and verified" : "Downloaded file verified";
}

function formatImageArtifactLabel(artifact: FileArtifactMetadata): string {
  const isDiffImage = artifact.command === "diff" && artifact.subcommand === "screenshot";
  if (artifact.exists !== true)
    return isDiffImage
      ? "Diff image reported; file not verified"
      : "Image reported; file not verified";
  return isDiffImage ? "Saved diff image" : "Saved image";
}

function formatVideoArtifactLabel(artifact: FileArtifactMetadata): string {
  if (artifact.command === "record" && artifact.subcommand === "restart-previous") {
    if (artifact.status === "stale") return "Previous recording stale";
    if (artifact.exists === false) return "Previous recording missing";
    return "Previous recording saved";
  }
  if (!isPendingRecordingArtifact(artifact)) return "Saved recording";
  return artifact.subcommand === "restart"
    ? "Recording restarted; output will be written on stop"
    : "Recording started in a fresh active page; output will be written on stop";
}

type ArtifactLabelFormatter = (artifact: FileArtifactMetadata) => string;

const ARTIFACT_LABEL_FORMATTERS = {
  download: formatDownloadArtifactLabel,
  file: (artifact) => (artifact.command === "state" ? "State file" : "Saved file"),
  har: () => "Saved HAR",
  image: formatImageArtifactLabel,
  pdf: () => "Saved PDF",
  profile: () => "Saved profile",
  trace: () => "Saved trace",
  video: formatVideoArtifactLabel,
} satisfies { [Kind in FileArtifactKind]: ArtifactLabelFormatter };

function formatArtifactLabel(artifact: FileArtifactMetadata): string {
  return ARTIFACT_LABEL_FORMATTERS[artifact.kind](artifact);
}

export function formatArtifactSummary(artifacts: FileArtifactMetadata[]): string | undefined {
  if (artifacts.length === 0) {
    return undefined;
  }
  if (artifacts.length === 1) {
    const artifact = artifacts[0];
    return `${formatArtifactLabel(artifact)}: ${artifact.path}`;
  }
  const restartArtifact = artifacts.find(
    (artifact) => isPendingRecordingArtifact(artifact) && artifact.subcommand === "restart",
  );
  const previousRecordingArtifacts = artifacts.filter(
    (artifact) => artifact.command === "record" && artifact.subcommand === "restart-previous",
  );
  if (restartArtifact && previousRecordingArtifacts.length > 0) {
    return [...previousRecordingArtifacts, restartArtifact]
      .map((artifact) => `${formatArtifactLabel(artifact)}: ${artifact.path}`)
      .join("\n");
  }
  return `Saved ${artifacts.length} artifacts: ${artifacts.map((artifact) => `${artifact.kind} ${artifact.path}`).join(", ")}`;
}

function joinDefinedLines(lines: (string | undefined)[]): string {
  return lines.filter((item): item is string => item !== undefined).join("\n");
}

function formatPendingRecordingMetadata(artifact: FileArtifactMetadata, index: number): string {
  return joinDefinedLines([
    `${formatArtifactLabel(artifact)}: ${artifact.path}`,
    `Artifact type: ${artifact.kind}`,
    `Requested path: ${artifact.requestedPath ?? artifact.path}`,
    `Absolute path: ${artifact.absolutePath}`,
    "Exists: pending until record stop",
    `Status: ${artifact.status ?? "pending"}`,
    `Recording state: ${artifact.recordingState ?? "openRecording"}`,
    `Will exist on stop: ${artifact.willExistOnStop !== false}`,
    artifact.subcommand === "start"
      ? "Page state: record start uses a fresh active page for video capture; prior in-page DOM and JavaScript state does not carry over. Take a fresh snapshot before continuing."
      : undefined,
    artifact.session ? `Session: ${artifact.session}` : undefined,
    artifact.cwd ? `CWD: ${artifact.cwd}` : undefined,
    `Machine data: details.artifacts[${index}]`,
  ]);
}

function formatArtifactSizeLines(sizeBytes: number | undefined): (string | undefined)[] {
  if (!hasRuntimeType(sizeBytes, "number")) return [undefined, undefined];
  return [`Size: ${formatByteCount(sizeBytes)}`, `Size bytes: ${sizeBytes}`];
}

function formatSavedArtifactMetadata(artifact: FileArtifactMetadata, index: number): string {
  const missing = artifact.exists === false;
  return joinDefinedLines([
    `${formatArtifactLabel(artifact)}: ${artifact.path}`,
    `Artifact type: ${artifact.kind}`,
    `Requested path: ${artifact.requestedPath ?? artifact.path}`,
    `Absolute path: ${artifact.absolutePath}`,
    `Exists: ${artifact.exists === true}`,
    missing ? "not found on disk" : undefined,
    ...formatArtifactSizeLines(artifact.sizeBytes),
    `Status: ${artifact.status ?? (missing ? "missing" : "saved")}`,
    artifact.tempPath ? `Temp path: ${artifact.tempPath}` : undefined,
    artifact.mediaType ? `Media type: ${artifact.mediaType}` : undefined,
    artifact.session ? `Session: ${artifact.session}` : undefined,
    artifact.cwd ? `CWD: ${artifact.cwd}` : undefined,
    `Machine data: details.artifacts[${index}]`,
  ]);
}

export function formatArtifactMetadataLines(artifacts: FileArtifactMetadata[]): string[] {
  return artifacts.map((artifact, index) =>
    isPendingRecordingArtifact(artifact)
      ? formatPendingRecordingMetadata(artifact, index)
      : formatSavedArtifactMetadata(artifact, index),
  );
}

function isDownloadWaitCommand(commandInfo: CommandInfo): boolean {
  return commandInfo.command === "wait" && isDownloadWaitSubcommand(commandInfo.subcommand);
}

function extractSavedFilePath<Value>(data: Record<string, Value>): string | undefined {
  return hasRuntimeType(data.path, "string") && data.path.trim().length > 0 ? data.path : undefined;
}

function getSavedFileCommand(
  commandInfo: CommandInfo,
): SavedFilePresentationDetails["command"] | undefined {
  if (isDownloadWaitCommand(commandInfo)) return "wait";
  if (commandInfo.command === "download" || commandInfo.command === "pdf")
    return commandInfo.command;
  return undefined;
}

export function getSavedFileDetails<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): SavedFilePresentationDetails | undefined {
  const path = extractSavedFilePath(data);
  if (!path || isNonFileArtifactPathCandidate(path)) {
    return undefined;
  }
  const savedFileCommand = getSavedFileCommand(commandInfo);
  if (!savedFileCommand) {
    return undefined;
  }

  const { path: _path, ...metadata } = data;
  const details: SavedFilePresentationDetails = {
    command: savedFileCommand,
    kind: savedFileCommand === "pdf" ? "pdf" : "download",
    path,
  };
  if (Object.keys(metadata).length > 0) {
    // SAFETY: this is the upstream saved-file JSON payload with only the validated path field removed; known metadata fields follow the CLI contract and extension fields remain intact at runtime.
    details.metadata = metadata;
  }
  if (commandInfo.subcommand) {
    details.subcommand = commandInfo.subcommand;
  }
  return details;
}

function isTrustedScreenshotOutput(commandInfo: CommandInfo): boolean {
  return commandInfo.command === "screenshot";
}

export function extractImagePath(
  commandInfo: CommandInfo,
  cwd: string,
  data: RuntimeValue,
): string | undefined {
  if (!isTrustedScreenshotOutput(commandInfo)) {
    return undefined;
  }
  if (hasRuntimeType(data, "string")) {
    const mimeType = getImageMimeType(data);
    return mimeType ? resolve(cwd, data) : undefined;
  }
  if (!isRecord(data) || !hasRuntimeType(data.path, "string")) {
    return undefined;
  }
  const mimeType = getImageMimeType(data.path);
  return mimeType ? resolve(cwd, data.path) : undefined;
}

export async function attachInlineImage(
  presentation: ToolPresentation,
  imagePath: string,
): Promise<ToolPresentation> {
  const mimeType = getImageMimeType(imagePath);
  if (!mimeType) {
    return presentation;
  }

  try {
    const fileStats = await stat(imagePath);
    const inlineImageMaxBytes = getInlineImageMaxBytes();
    if (fileStats.size > inlineImageMaxBytes) {
      appendPresentationNotice(
        presentation,
        `Image attachment skipped: ${formatByteCount(fileStats.size)} exceeds the inline limit of ${formatByteCount(inlineImageMaxBytes)}.`,
      );
      presentation.imagePath = imagePath;
      return presentation;
    }

    const file = await readFile(imagePath);
    presentation.content.push({ type: "image", data: file.toString("base64"), mimeType });
    presentation.imagePath = imagePath;
    return presentation;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendPresentationNotice(presentation, `Image attachment failed: ${message}`);
    presentation.imagePath = imagePath;
    return presentation;
  }
}
