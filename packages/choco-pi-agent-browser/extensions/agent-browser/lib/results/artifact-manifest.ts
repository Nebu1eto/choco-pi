import { getAgentBrowserSessionIdentityKey } from "../argv-grammar.ts";
import { hasRuntimeType, isAbsentOr, isRecord, type RuntimeValue } from "../parsing.ts";
import type {
  FileArtifactKind,
  FileArtifactMetadata,
  SessionArtifactManifest,
  SessionArtifactManifestEntry,
} from "./contracts.ts";

export function isPendingRecordingCommand(
  command: string | undefined,
  subcommand: string | undefined,
  kind: FileArtifactKind | "spill" | undefined,
): boolean {
  return (
    command === "record" &&
    (subcommand === "start" || subcommand === "restart") &&
    (kind === "video" || kind === "image")
  );
}

export function isPendingRecordingArtifact(artifact: FileArtifactMetadata): boolean {
  return isPendingRecordingCommand(artifact.command, artifact.subcommand, artifact.kind);
}

export const SESSION_ARTIFACT_MANIFEST_VERSION = 1;
export const SESSION_ARTIFACT_MANIFEST_MAX_ENTRIES_ENV =
  "PI_AGENT_BROWSER_SESSION_ARTIFACT_MANIFEST_MAX_ENTRIES";
export const DEFAULT_SESSION_ARTIFACT_MANIFEST_MAX_ENTRIES = 100;

function parsePositiveSafeInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

export function getSessionArtifactManifestMaxEntries(env: NodeJS.ProcessEnv = process.env): number {
  return (
    parsePositiveSafeInteger(env[SESSION_ARTIFACT_MANIFEST_MAX_ENTRIES_ENV]) ??
    DEFAULT_SESSION_ARTIFACT_MANIFEST_MAX_ENTRIES
  );
}

const MANIFEST_RETENTION_STATES = ["evicted", "ephemeral", "live", "missing"];
const MANIFEST_STORAGE_SCOPES = ["explicit-path", "persistent-session", "process-temp"];
const OPTIONAL_MANIFEST_STRING_KEYS = [
  "absolutePath",
  "command",
  "cwd",
  "extension",
  "mediaType",
  "namespace",
  "requestedPath",
  "session",
  "subcommand",
] as const;

function isNonBlankString<Value>(value: Value): value is Value & string {
  return hasRuntimeType(value, "string") && value.trim().length > 0;
}

function isFiniteNumber<Value>(value: Value): value is Value & number {
  return hasRuntimeType(value, "number") && Number.isFinite(value);
}

function isNonNegativeFiniteNumber<Value>(value: Value): value is Value & number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeSafeInteger<Value>(value: Value): value is Value & number {
  return hasRuntimeType(value, "number") && Number.isSafeInteger(value) && value >= 0;
}

function isOneOf(value: RuntimeValue, allowed: readonly string[]): boolean {
  return hasRuntimeType(value, "string") && allowed.includes(value);
}

function isString<Value>(value: Value): value is Value & string {
  return hasRuntimeType(value, "string");
}

function isBoolean<Value>(value: Value): value is Value & boolean {
  return hasRuntimeType(value, "boolean");
}

function isManifestEntry<Value>(value: Value): value is Value & SessionArtifactManifestEntry {
  if (!isRecord(value)) return false;
  return (
    isNonBlankString(value.path) &&
    isFiniteNumber(value.createdAtMs) &&
    isOneOf(value.retentionState, MANIFEST_RETENTION_STATES) &&
    isOneOf(value.storageScope, MANIFEST_STORAGE_SCOPES) &&
    isNonBlankString(value.kind) &&
    OPTIONAL_MANIFEST_STRING_KEYS.every((key) => isAbsentOr(value[key], isString)) &&
    isAbsentOr(value.evictedAtMs, isFiniteNumber) &&
    isAbsentOr(value.exists, isBoolean) &&
    isAbsentOr(value.sizeBytes, isNonNegativeFiniteNumber)
  );
}

export function isSessionArtifactManifest<Value>(
  value: Value,
): value is Value & SessionArtifactManifest {
  if (!isRecord(value)) return false;
  if (value.version !== SESSION_ARTIFACT_MANIFEST_VERSION) return false;
  return (
    Array.isArray(value.entries) &&
    value.entries.every(isManifestEntry) &&
    isFiniteNumber(value.updatedAtMs) &&
    isNonNegativeSafeInteger(value.maxEntries) &&
    value.maxEntries > 0 &&
    isNonNegativeSafeInteger(value.liveCount) &&
    isNonNegativeSafeInteger(value.evictedCount)
  );
}

export function buildEvictedSessionArtifactEntries(
  evictedArtifacts: Array<{ mtimeMs: number; path: string; sizeBytes: number }>,
  nowMs: number,
): SessionArtifactManifestEntry[] {
  return evictedArtifacts.map((artifact) => ({
    createdAtMs: artifact.mtimeMs,
    evictedAtMs: nowMs,
    kind: "spill",
    path: artifact.path,
    retentionState: "evicted",
    sizeBytes: artifact.sizeBytes,
    storageScope: "persistent-session",
  }));
}

export function formatSessionArtifactRetentionSummary(manifest: SessionArtifactManifest): string {
  const ephemeralCount = manifest.entries.filter(
    (entry) => entry.retentionState === "ephemeral",
  ).length;
  const missingCount = manifest.entries.filter(
    (entry) => entry.retentionState === "missing",
  ).length;
  const parts = [`${manifest.liveCount} live`, `${manifest.evictedCount} evicted`];
  if (ephemeralCount > 0) parts.push(`${ephemeralCount} ephemeral`);
  if (missingCount > 0) parts.push(`${missingCount} missing`);
  return `Session artifacts: ${parts.join(", ")} (${manifest.entries.length}/${manifest.maxEntries} recent).`;
}

export function getSessionArtifactManifestEntryKey(entry: SessionArtifactManifestEntry): string {
  const pathKey =
    entry.storageScope === "explicit-path" && entry.absolutePath
      ? `${entry.storageScope}:${entry.absolutePath}`
      : `${entry.storageScope}:${entry.path}`;
  const recordingSessionKey =
    entry.command === "record" && entry.kind === "video" && entry.session
      ? getAgentBrowserSessionIdentityKey(entry.session, entry.namespace)
      : undefined;
  return recordingSessionKey ? `${pathKey}\0${recordingSessionKey}` : pathKey;
}

export function retirePendingRecordingManifestEntries(
  manifest: SessionArtifactManifest,
  sessionName: string | undefined,
  namespace?: string,
  nowMs = Date.now(),
): SessionArtifactManifest {
  let changed = false;
  const sessionKey = sessionName
    ? getAgentBrowserSessionIdentityKey(sessionName, namespace)
    : undefined;
  const entries = manifest.entries.map((entry) => {
    if (
      !sessionKey ||
      !entry.session ||
      getAgentBrowserSessionIdentityKey(entry.session, entry.namespace) !== sessionKey ||
      entry.kind !== "video" ||
      !isPendingRecordingCommand(entry.command, entry.subcommand, entry.kind)
    )
      return entry;
    changed = true;
    return { ...entry, retentionState: "missing" as const, subcommand: "close-abandoned" };
  });
  if (!changed) return manifest;
  return {
    ...manifest,
    entries,
    evictedCount: entries.filter((entry) => entry.retentionState === "evicted").length,
    liveCount: entries.filter((entry) => entry.retentionState === "live").length,
    updatedAtMs: nowMs,
  };
}

function isRecordingVideoEntry(entry: SessionArtifactManifestEntry): boolean {
  return entry.command === "record" && entry.kind === "video";
}

function getRecordingSessionKey(entry: SessionArtifactManifestEntry): string | undefined {
  return entry.session
    ? getAgentBrowserSessionIdentityKey(entry.session, entry.namespace)
    : undefined;
}

function isSameRecordingSession(
  candidate: SessionArtifactManifestEntry,
  entrySessionKey: string | undefined,
): boolean {
  if (entrySessionKey === undefined) return candidate.session === undefined;
  return (
    candidate.session !== undefined &&
    getAgentBrowserSessionIdentityKey(candidate.session, candidate.namespace) === entrySessionKey
  );
}

function dropSupersededPendingRecordings(
  byPath: Map<string, SessionArtifactManifestEntry>,
  entry: SessionArtifactManifestEntry,
  key: string,
): void {
  const entrySessionKey = getRecordingSessionKey(entry);
  for (const [candidateKey, candidate] of byPath) {
    if (
      candidateKey !== key &&
      isSameRecordingSession(candidate, entrySessionKey) &&
      candidate.kind === "video" &&
      isPendingRecordingCommand(candidate.command, candidate.subcommand, candidate.kind)
    ) {
      byPath.delete(candidateKey);
    }
  }
}

function mergeManifestEntry(
  existing: SessionArtifactManifestEntry | undefined,
  entry: SessionArtifactManifestEntry,
  nowMs: number,
): SessionArtifactManifestEntry {
  return {
    ...existing,
    ...entry,
    createdAtMs: isRecordingVideoEntry(entry)
      ? entry.createdAtMs
      : (existing?.createdAtMs ?? entry.createdAtMs),
    evictedAtMs:
      entry.retentionState === "evicted" ? (entry.evictedAtMs ?? nowMs) : entry.evictedAtMs,
  };
}

function sortByCreation(entries: SessionArtifactManifestEntry[]): SessionArtifactManifestEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (left, right) => left.entry.createdAtMs - right.entry.createdAtMs || left.index - right.index,
    )
    .map(({ entry }) => entry);
}

function compareForRetention(
  left: SessionArtifactManifestEntry,
  right: SessionArtifactManifestEntry,
): number {
  const leftTime = left.evictedAtMs ?? left.createdAtMs;
  const rightTime = right.evictedAtMs ?? right.createdAtMs;
  return (
    rightTime - leftTime ||
    Number(isPendingRecordingCommand(right.command, right.subcommand, right.kind)) -
      Number(isPendingRecordingCommand(left.command, left.subcommand, left.kind)) ||
    left.path.localeCompare(right.path)
  );
}

export function mergeSessionArtifactManifest(options: {
  base?: SessionArtifactManifest;
  entries?: SessionArtifactManifestEntry[];
  nowMs?: number;
}): SessionArtifactManifest | undefined {
  const nowMs = options.nowMs ?? Date.now();
  const maxEntries = getSessionArtifactManifestMaxEntries();
  const byPath = new Map<string, SessionArtifactManifestEntry>();
  for (const entry of options.base?.entries ?? []) {
    byPath.set(getSessionArtifactManifestEntryKey(entry), entry);
  }
  for (const entry of sortByCreation(options.entries ?? [])) {
    const key = getSessionArtifactManifestEntryKey(entry);
    if (isRecordingVideoEntry(entry)) dropSupersededPendingRecordings(byPath, entry, key);
    byPath.set(key, mergeManifestEntry(byPath.get(key), entry, nowMs));
  }
  if (byPath.size === 0) return undefined;
  const entries = [...byPath.values()].sort(compareForRetention).slice(0, maxEntries);
  return {
    entries,
    evictedCount: entries.filter((entry) => entry.retentionState === "evicted").length,
    liveCount: entries.filter((entry) => entry.retentionState === "live").length,
    maxEntries,
    updatedAtMs: nowMs,
    version: SESSION_ARTIFACT_MANIFEST_VERSION,
  };
}
