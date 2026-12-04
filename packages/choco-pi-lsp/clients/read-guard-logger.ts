import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  readObjectProperty,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";
import * as path from "node:path";
import { isTestMode } from "./env-utils.ts";
import { getGlobalPiLensDir } from "./file-utils.ts";
import { createNdjsonLogger } from "./ndjson-logger.ts";

const READ_GUARD_LOG_DIR = getGlobalPiLensDir();
const READ_GUARD_LOG_FILE = path.join(READ_GUARD_LOG_DIR, "read-guard.log");
const READ_GUARD_LOG_BACKUP_FILE = path.join(READ_GUARD_LOG_DIR, "read-guard.log.1");
const MAX_LOG_BYTES = Math.max(
  128 * 1024,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_MAX_BYTES ?? "1048576", 10) || 1048576,
);
const writer = createNdjsonLogger({
  filePath: READ_GUARD_LOG_FILE,
  maxBytes: MAX_LOG_BYTES,
  backupPath: READ_GUARD_LOG_BACKUP_FILE,
});
const VERBOSE_READ_GUARD_LOG =
  process.env.CHOCO_PI_LSP_READ_GUARD_VERBOSE === "1" ||
  process.env.CHOCO_PI_LSP_READ_GUARD_LOG === "verbose";
const LOG_ALLOWED_EDITS = process.env.CHOCO_PI_LSP_READ_GUARD_LOG_ALLOWS === "1";
const SNAPSHOT_LOG_SETTING = (
  process.env.CHOCO_PI_LSP_READ_GUARD_LOG_SNAPSHOTS ?? "1"
).toLowerCase();
const LOG_SNAPSHOT_VALIDATION = !["0", "false", "off"].includes(SNAPSHOT_LOG_SETTING);

export const MAX_EDIT_BATCH_ITEMS = 100;

export type EditBatchRejectionCode =
  | "oldtext_not_found"
  | "oldtext_duplicate"
  | "replace_once_skipped"
  | "preflight_blocked"
  | "write_failed"
  | "pipeline_failed";

export interface EditBatchRejection {
  index: number;
  code: EditBatchRejectionCode;
}

export interface ReadGuardEditBatchSummary {
  requestedCount: number;
  requestedTotal: number;
  requestedIndexes: number[];
  resolvedCount: number;
  resolvedTotal: number;
  resolvedIndexes: number[];
  rejectedCount: number;
  rejectedTotal: number;
  rejectedIndexes: number[];
  rejectedReasons: EditBatchRejection[];
  appliedCount: number;
  appliedTotal: number;
  appliedIndexes: number[];
  participantIds: string[];
  participantTotal: number;
  participantIdsTruncated: boolean;
  indexesTruncated: boolean;
  commitStatus: "not_attempted" | "committed" | "no_changes" | "failed";
  postEditStatus: "not_run" | "succeeded" | "failed";
  terminalStatus: "success" | "failed" | "blocked" | "skipped";
  durationMs: number;
}

let generatedCorrelationCounter = 0;

export function sanitizeCorrelationId(value: LspBoundaryValue): string | undefined {
  if (!isString(value) && !isFiniteNumber(value)) return undefined;
  const sanitized = String(value)
    .trim()
    .replace(/[^a-zA-Z0-9._:-]/g, "_")
    .slice(0, 64);
  return sanitized.length > 0 ? sanitized : undefined;
}

export function getReadGuardCorrelationId(event: LspBoundaryValue): string {
  const details = readObjectProperty(event, "details");
  for (const candidate of [
    readObjectProperty(details, "readGuardCorrelationId"),
    readObjectProperty(details, "toolCallId"),
    readObjectProperty(event, "toolCallId"),
    readObjectProperty(event, "callId"),
    readObjectProperty(event, "requestId"),
    readObjectProperty(event, "id"),
  ]) {
    const sanitized = sanitizeCorrelationId(candidate);
    if (sanitized) return sanitized;
  }
  generatedCorrelationCounter = (generatedCorrelationCounter + 1) % 1_000_000;
  return `rg-${Date.now().toString(36)}-${generatedCorrelationCounter}`;
}

function validIndexes(indexes: number[]): number[] {
  return indexes.filter((index) => Number.isInteger(index) && index >= 0);
}

export function boundedEditIndexes(indexes: number[]): number[] {
  return [...new Set(validIndexes(indexes))].slice(0, MAX_EDIT_BATCH_ITEMS);
}

export function boundedIndexesForCount(count: number): number[] {
  const boundedCount = Math.max(0, Math.floor(count));
  return Array.from({ length: Math.min(boundedCount, MAX_EDIT_BATCH_ITEMS) }, (_, index) => index);
}

export function formatBoundedEditIndexes(indexes: number[]): string {
  return boundedEditIndexes(indexes)
    .map((index) => `edits[${index}]`)
    .join(", ");
}

export interface ReadGuardEditBatchInput {
  requestedIndexes: number[];
  requestedTotal?: number;
  resolvedIndexes?: number[];
  resolvedTotal?: number;
  rejectedReasons?: EditBatchRejection[];
  rejectedTotal?: number;
  appliedIndexes?: number[];
  appliedTotal?: number;
  participantIds?: string[];
  participantTotal?: number;
  commitStatus?: ReadGuardEditBatchSummary["commitStatus"];
  postEditStatus?: ReadGuardEditBatchSummary["postEditStatus"];
  terminalStatus?: ReadGuardEditBatchSummary["terminalStatus"];
  durationMs?: number;
}

interface EditBatchSources {
  readonly requested: number[];
  readonly resolved: number[];
  readonly rejected: EditBatchRejection[];
  readonly applied: number[];
  readonly participants: string[];
}

function editBatchSources(args: ReadGuardEditBatchInput): EditBatchSources {
  return {
    requested: validIndexes(args.requestedIndexes),
    resolved: validIndexes(args.resolvedIndexes ?? []),
    rejected: (args.rejectedReasons ?? []).filter(
      (entry) => Number.isInteger(entry.index) && entry.index >= 0,
    ),
    applied: validIndexes(args.appliedIndexes ?? []),
    participants: (args.participantIds ?? []).filter(
      (id): id is string => isString(id) && id.length > 0,
    ),
  };
}

interface EditBatchTotals {
  readonly requested: number;
  readonly resolved: number;
  readonly rejected: number;
  readonly applied: number;
  readonly participants: number;
}

function editBatchTotals(
  args: ReadGuardEditBatchInput,
  sources: EditBatchSources,
): EditBatchTotals {
  return {
    requested: args.requestedTotal ?? sources.requested.length,
    resolved: args.resolvedTotal ?? sources.resolved.length,
    rejected: args.rejectedTotal ?? sources.rejected.length,
    applied: args.appliedTotal ?? sources.applied.length,
    participants: args.participantTotal ?? sources.participants.length,
  };
}

function derivedTerminalStatus(
  commitStatus: ReadGuardEditBatchSummary["commitStatus"],
  postEditStatus: ReadGuardEditBatchSummary["postEditStatus"],
  hasRejections: boolean,
): ReadGuardEditBatchSummary["terminalStatus"] {
  if (postEditStatus === "failed" || commitStatus === "failed") return "failed";
  if (commitStatus === "not_attempted" && hasRejections) return "blocked";
  return commitStatus === "no_changes" ? "skipped" : "success";
}

export function createReadGuardEditBatchSummary(
  args: ReadGuardEditBatchInput,
): ReadGuardEditBatchSummary {
  const sources = editBatchSources(args);
  const totals = editBatchTotals(args, sources);
  const requestedIndexes = boundedEditIndexes(sources.requested);
  const resolvedIndexes = boundedEditIndexes(sources.resolved);
  const rejectedReasons = sources.rejected.slice(0, MAX_EDIT_BATCH_ITEMS);
  const rejectedIndexes = boundedEditIndexes(sources.rejected.map((entry) => entry.index));
  const appliedIndexes = boundedEditIndexes(sources.applied);
  const participantIds = [...new Set(sources.participants)].slice(0, MAX_EDIT_BATCH_ITEMS);
  const commitStatus = args.commitStatus ?? "not_attempted";
  const postEditStatus = args.postEditStatus ?? "not_run";
  return {
    requestedCount: sources.requested.length,
    requestedTotal: totals.requested,
    requestedIndexes,
    resolvedCount: sources.resolved.length,
    resolvedTotal: totals.resolved,
    resolvedIndexes,
    rejectedCount: sources.rejected.length,
    rejectedTotal: totals.rejected,
    rejectedIndexes,
    rejectedReasons,
    appliedCount: sources.applied.length,
    appliedTotal: totals.applied,
    appliedIndexes,
    participantIds,
    participantTotal: totals.participants,
    participantIdsTruncated: totals.participants > participantIds.length,
    indexesTruncated:
      totals.requested > requestedIndexes.length ||
      totals.resolved > resolvedIndexes.length ||
      totals.rejected > rejectedIndexes.length ||
      totals.applied > appliedIndexes.length,
    commitStatus,
    postEditStatus,
    terminalStatus:
      args.terminalStatus ??
      derivedTerminalStatus(commitStatus, postEditStatus, sources.rejected.length > 0),
    durationMs: Math.max(0, Math.min(args.durationMs ?? 0, 86_400_000)),
  };
}

export interface ReadGuardLogEntry {
  event: string;
  sessionId?: string;
  correlationId?: string;
  filePath: string;
  requestedOffset?: number;
  requestedLimit?: number;
  effectiveOffset?: number;
  effectiveLimit?: number;
  symbol?: string;
  symbolKind?: string;
  symbolStartLine?: number;
  symbolEndLine?: number;

  metadata?: Record<string, LspDictionaryValue>;
}

const ALWAYS_LOGGED_EVENTS = new Set([
  "edit_blocked",
  "edit_warned",
  "exemption_added",
  "oldtext_not_found",
  "oldtext_duplicate",
  "oldtext_indent_autopatched",
  "oldtext_trailing_ws_autopatched",
  "oldtext_escape_autopatched",
  "edit_range_relocated",
  "edit_preflight_blocked",
  "edit_partial_apply",
  "edit_partial_apply_skipped",
  "edit_post_edit_pipeline_failed",
  "edit_batch_summary",
  "edit_batch_summary_overflow",
  "touched_lines_missing",
]);

function shouldLogEvent(event: string): boolean {
  if (VERBOSE_READ_GUARD_LOG) return true;
  if (event === "edit_allowed") return LOG_ALLOWED_EDITS;
  if (event === "range_snapshot_validation") return LOG_SNAPSHOT_VALIDATION;
  return ALWAYS_LOGGED_EVENTS.has(event);
}

const MAX_TELEMETRY_STRING = 512;
const MAX_TELEMETRY_KEYS = 64;

type BoundedTelemetry = {
  value: unknown;
  truncated: boolean;
  arrayTotals: Record<string, number>;
};

function boundTelemetryValue(
  value: LspBoundaryValue,
  pathName: string,
  depth: number,
): BoundedTelemetry {
  if (isString(value)) {
    return value.length > MAX_TELEMETRY_STRING
      ? {
          value: `${value.slice(0, MAX_TELEMETRY_STRING)}…`,
          truncated: true,
          arrayTotals: {},
        }
      : { value, truncated: false, arrayTotals: {} };
  }
  if (Array.isArray(value)) {
    const sampled = value.slice(0, MAX_EDIT_BATCH_ITEMS);
    const bounded = sampled.map((item, index) =>
      boundTelemetryValue(item, `${pathName}[${index}]`, depth + 1),
    );
    const arrayTotals: Record<string, number> =
      value.length > MAX_EDIT_BATCH_ITEMS ? { [pathName || "array"]: value.length } : {};
    let truncated = value.length > MAX_EDIT_BATCH_ITEMS;
    for (const item of bounded) {
      truncated ||= item.truncated;
      Object.assign(arrayTotals, item.arrayTotals);
    }
    return {
      value: bounded.map((item) => item.value),
      truncated,
      arrayTotals,
    };
  }

  if (!value || !isObjectRecord(value) || depth >= 4) {
    return { value, truncated: false, arrayTotals: {} };
  }

  const output: Record<string, LspDictionaryValue> = {};
  let truncated = false;
  const arrayTotals: Record<string, number> = {};
  for (const [key, child] of Object.entries(value).slice(0, MAX_TELEMETRY_KEYS)) {
    const bounded = boundTelemetryValue(child, pathName ? `${pathName}.${key}` : key, depth + 1);
    output[key] = bounded.value;
    truncated ||= bounded.truncated;
    Object.assign(arrayTotals, bounded.arrayTotals);
  }
  if (Object.keys(value).length > MAX_TELEMETRY_KEYS) truncated = true;
  return { value: output, truncated, arrayTotals };
}

export function logReadGuardEvent(entry: ReadGuardLogEntry): void {
  if (isTestMode() || !shouldLogEvent(entry.event)) {
    return;
  }
  const rawMetadata = entry.correlationId
    ? { ...entry.metadata, correlationId: entry.correlationId }
    : entry.metadata;
  const bounded = boundTelemetryValue(rawMetadata, "metadata", 0);

  let metadata: Record<string, LspDictionaryValue> | undefined;
  if (bounded.value && isObjectRecord(bounded.value)) {
    const boundedMetadata = bounded.value;
    metadata = bounded.truncated
      ? {
          ...boundedMetadata,
          telemetryTruncated: true,
          telemetryArrayTotals: bounded.arrayTotals,
        }
      : boundedMetadata;
  }
  const { correlationId: _correlationId, ...logEntry } = entry;
  writer.log({ ts: new Date().toISOString(), ...logEntry, metadata });
}

export function getReadGuardLogPath(): string {
  return READ_GUARD_LOG_FILE;
}

export function flushReadGuardLog(): Promise<void> {
  return writer.flush();
}
