import { type LspBoundaryValue } from "./runtime-guards.ts";
import * as path from "node:path";
import {
  createReadGuardEditBatchSummary,
  getReadGuardCorrelationId,
  logReadGuardEvent,
  type ReadGuardEditBatchSummary,
} from "./read-guard-logger.ts";
import {
  appendProjectChange,
  appendProjectChangeAsync,
  type ProjectChangeEntry,
} from "./project-changes.ts";
import type { AppliedWorkspaceEdit } from "./lsp/edits.ts";
import { normalizeMapKey } from "./path-utils.ts";

type CombineResultsResultContract = {
  requestedTotal: number;
  appliedTotal: number;
  appliedIndexes: number[];
  files: string[];
  fileDetails: AppliedWorkspaceEdit["fileDetails"];
  textEdits: number;
  create: number;
  rename: number;
  delete: number;
  paths: string[];
};

export interface LspMutationRuntime {
  bumpFileSeq?: (filePath: string) => { projectSeq: number; fileSeq: number };
  telemetrySessionId?: string;
  turnIndex?: number;
}

export interface LspMutationCacheManager {
  addModifiedRange: (
    filePath: string,
    range: { start: number; end: number },
    importsChanged: boolean,
    cwd: string,
    sessionId?: string,
  ) => LspBoundaryValue;
  addModifiedRangeAsync: (
    filePath: string,
    range: { start: number; end: number },
    importsChanged: boolean,
    cwd: string,
    sessionId?: string,
  ) => Promise<LspBoundaryValue>;
}

export interface LspMutationReadGuard {
  recordWritten: (filePath: string) => void;
  recordWrittenAsync: (filePath: string) => Promise<void>;
}

export interface LspMutationContext {
  cwd: string;
  correlationId: string;
  tool: string;
  source: "lsp-edit" | "autofix";
  runtime?: LspMutationRuntime;
  readGuard?: LspMutationReadGuard;
  cacheManager?: LspMutationCacheManager;
  publishFilesTouched?: (paths: string[]) => void;
  recordAutofix?: (filePath: string) => void;
  dbg?: (message: string) => void;
  emitSummary?: boolean;
  summaryEmitted?: boolean;
  summaryCount?: number;
  summaryOverflowed?: boolean;
  autofixRecordedPaths?: Set<string>;
}

export interface LspMutationSummaryOptions {
  requestedTotal?: number;
  considered?: number;
  completed?: number;
  failedCount?: number;
  results?: AppliedWorkspaceEdit[];
  bookkeep?: boolean;
  status?: "success" | "failed" | "skipped";
}

export interface LspMutationTelemetry {
  editBatchSummary: ReadGuardEditBatchSummary;
  operationCounts: {
    requested: number;
    applied: number;
    textEdits: number;
    create: number;
    rename: number;
    delete: number;
  };
  sampledPaths: string[];
  sampledPathsTotal: number;
  sampledPathsTruncated: boolean;
  considered?: number;
  completed?: number;
  failedCount?: number;
}

const MAX_SAMPLES = 100;
const MAX_SUMMARIES_PER_CONTEXT = 100;

export function newLspMutationCorrelationId(toolCallId?: string): string {
  return getReadGuardCorrelationId(toolCallId ? { toolCallId } : {});
}

function allResults(options: LspMutationSummaryOptions): AppliedWorkspaceEdit[] {
  return options.results ?? [];
}

function combineResults(results: AppliedWorkspaceEdit[]): CombineResultsResultContract {
  const files = new Set<string>();
  const fileDetails: AppliedWorkspaceEdit["fileDetails"] = [];
  const appliedIndexes: number[] = [];
  const paths: string[] = [];
  let requestedTotal = 0;
  let appliedTotal = 0;
  let textEdits = 0;
  let create = 0;
  let rename = 0;
  let deleteCount = 0;
  for (const result of results) {
    requestedTotal += result.operationTotal;
    appliedTotal += result.appliedOperationTotal;
    textEdits += result.operationCounts.textEdits;
    create += result.operationCounts.create;
    rename += result.operationCounts.rename;
    deleteCount += result.operationCounts.delete;
    for (const index of result.appliedOperationIndexes) appliedIndexes.push(index);
    for (const file of result.files) {
      if (!files.has(file)) {
        files.add(file);
        paths.push(file);
      }
    }
    fileDetails.push(...result.fileDetails);
  }

  return {
    requestedTotal,
    appliedTotal,
    appliedIndexes,
    files: [...files],
    fileDetails,
    textEdits,
    create,
    rename,
    delete: deleteCount,
    paths,
  };
}

function uniqueDetails(
  files: string[],
  fileDetails: AppliedWorkspaceEdit["fileDetails"],
): AppliedWorkspaceEdit["fileDetails"] {
  const byPath = new Map<string, AppliedWorkspaceEdit["fileDetails"][number]>();
  for (const detail of fileDetails) {
    const key = normalizeMapKey(path.resolve(detail.filePath));
    const previous = byPath.get(key);
    if (!previous) {
      byPath.set(key, detail);
      continue;
    }
    byPath.set(key, {
      filePath: previous.filePath,
      range:
        previous.range && detail.range
          ? {
              start: Math.min(previous.range.start, detail.range.start),
              end: Math.max(previous.range.end, detail.range.end),
            }
          : (previous.range ?? detail.range),
      importsChanged: (previous.importsChanged ?? false) || detail.importsChanged,
    });
  }
  return files.map(
    (filePath) =>
      byPath.get(normalizeMapKey(path.resolve(filePath))) ?? {
        filePath,
        range: { start: 1, end: 1 },
        importsChanged: true,
      },
  );
}

type MutationFileDetail = ReturnType<typeof uniqueDetails>[number];

function stampReadGuard(context: LspMutationContext, filePath: string): void {
  if (!context.readGuard) return;
  try {
    context.readGuard.recordWritten(filePath);
  } catch (err) {
    reportStampFailure(context, filePath, String(err));
  }
}

async function stampReadGuardAsync(context: LspMutationContext, filePath: string): Promise<void> {
  if (!context.readGuard) return;
  try {
    await context.readGuard.recordWrittenAsync(filePath);
  } catch (err) {
    reportStampFailure(context, filePath, String(err));
  }
}

function reportStampFailure(context: LspMutationContext, filePath: string, detail: string): void {
  context.dbg?.(`lsp mutation read-guard stamp failed for ${filePath}: ${detail}`);
}

function mutationProjectChangeEntry(
  context: LspMutationContext,
  filePath: string,
  detail: MutationFileDetail,
): ProjectChangeEntry | undefined {
  const runtime = context.runtime;
  if (!runtime?.bumpFileSeq) return undefined;
  const { projectSeq, fileSeq } = runtime.bumpFileSeq(filePath);
  return {
    seq: projectSeq,
    timestamp: new Date().toISOString(),
    sessionId: runtime.telemetrySessionId ?? "unknown",
    turnIndex: runtime.turnIndex ?? 0,

    source: context.source,
    filePath,
    fileSeq,
    changedRange: detail.range,
  };
}

function appendMutationProjectChange(
  context: LspMutationContext,
  filePath: string,
  detail: MutationFileDetail,
): void {
  const entry = mutationProjectChangeEntry(context, filePath, detail);
  if (!entry) return;
  try {
    appendProjectChange(context.cwd, entry);
  } catch (err) {
    reportAppendFailure(context, filePath, String(err));
  }
}

async function appendMutationProjectChangeAsync(
  context: LspMutationContext,
  filePath: string,
  detail: MutationFileDetail,
): Promise<void> {
  const entry = mutationProjectChangeEntry(context, filePath, detail);
  if (!entry) return;
  try {
    await appendProjectChangeAsync(context.cwd, entry);
  } catch (err) {
    reportAppendFailure(context, filePath, String(err));
  }
}

function reportAppendFailure(context: LspMutationContext, filePath: string, detail: string): void {
  context.dbg?.(`lsp mutation project change append failed for ${filePath}: ${detail}`);
}

function trackMutationRange(
  context: LspMutationContext,
  filePath: string,
  detail: MutationFileDetail,
): void {
  if (!context.cacheManager) return;
  try {
    context.cacheManager.addModifiedRange(
      filePath,
      detail.range ?? { start: 1, end: 1 },
      detail.importsChanged ?? true,
      context.cwd,
      context.runtime?.telemetrySessionId,
    );
  } catch (err) {
    reportTrackFailure(context, filePath, String(err));
  }
}

async function trackMutationRangeAsync(
  context: LspMutationContext,
  filePath: string,
  detail: MutationFileDetail,
): Promise<void> {
  if (!context.cacheManager) return;
  try {
    await context.cacheManager.addModifiedRangeAsync(
      filePath,
      detail.range ?? { start: 1, end: 1 },
      detail.importsChanged ?? true,
      context.cwd,
      context.runtime?.telemetrySessionId,
    );
  } catch (err) {
    reportTrackFailure(context, filePath, String(err));
  }
}

function reportTrackFailure(context: LspMutationContext, filePath: string, detail: string): void {
  context.dbg?.(`lsp mutation modified-range tracking failed for ${filePath}: ${detail}`);
}

function recordAutofixOnce(context: LspMutationContext, filePath: string): void {
  if (!context.recordAutofix || context.source !== "autofix") return;
  const key = normalizeMapKey(filePath);
  const seen = context.autofixRecordedPaths ?? new Set<string>();
  context.autofixRecordedPaths = seen;
  if (seen.has(key)) return;
  if (seen.size >= MAX_SAMPLES) {
    const oldest = seen.values().next().value;
    if (oldest) seen.delete(oldest);
  }
  seen.add(key);
  context.recordAutofix(filePath);
}

function bookkeepLspMutation(
  context: LspMutationContext,
  files: string[],
  fileDetails: AppliedWorkspaceEdit["fileDetails"],
): void {
  for (const detail of uniqueDetails(files, fileDetails)) {
    const filePath = path.resolve(detail.filePath);
    stampReadGuard(context, filePath);
    appendMutationProjectChange(context, filePath, detail);
    trackMutationRange(context, filePath, detail);
    recordAutofixOnce(context, filePath);
  }
  if (context.publishFilesTouched && files.length > 0) {
    context.publishFilesTouched(files);
  }
}

async function bookkeepLspMutationAsync(
  context: LspMutationContext,
  files: string[],
  fileDetails: AppliedWorkspaceEdit["fileDetails"],
): Promise<void> {
  for (const detail of uniqueDetails(files, fileDetails)) {
    const filePath = path.resolve(detail.filePath);
    await stampReadGuardAsync(context, filePath);
    await appendMutationProjectChangeAsync(context, filePath, detail);
    await trackMutationRangeAsync(context, filePath, detail);
    recordAutofixOnce(context, filePath);
  }
  if (context.publishFilesTouched && files.length > 0) {
    context.publishFilesTouched(files);
  }
}

function mutationCommitStatus(
  status: string,
  appliedTotal: number,
): "failed" | "committed" | "no_changes" {
  if (status === "failed") return "failed";
  return appliedTotal > 0 ? "committed" : "no_changes";
}

function telemetryFor(
  context: LspMutationContext,
  options: LspMutationSummaryOptions,
): LspMutationTelemetry {
  const combined = combineResults(allResults(options));
  const requestedTotal = options.requestedTotal ?? combined.requestedTotal;
  const appliedTotal = combined.appliedTotal;
  const requestedIndexes = Array.from(
    { length: Math.min(requestedTotal, MAX_SAMPLES) },
    (_, index) => index,
  );
  const rejectedTotal = Math.max(0, requestedTotal - appliedTotal);
  const rejectedReasons = Array.from(
    { length: Math.min(rejectedTotal, MAX_SAMPLES) },
    (_, index) => ({ index, code: "write_failed" as const }),
  );
  const status = options.status ?? (appliedTotal > 0 ? "success" : "skipped");
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes,
    requestedTotal,
    resolvedIndexes: requestedIndexes,
    resolvedTotal: requestedTotal,
    rejectedReasons,
    rejectedTotal,
    appliedIndexes: combined.appliedIndexes,
    appliedTotal,
    participantIds: [context.correlationId],
    participantTotal: 1,
    commitStatus: mutationCommitStatus(status, appliedTotal),
    terminalStatus: status,
  });
  return {
    editBatchSummary,
    operationCounts: {
      requested: requestedTotal,
      applied: appliedTotal,
      textEdits: combined.textEdits,
      create: combined.create,
      rename: combined.rename,
      delete: combined.delete,
    },
    sampledPaths: combined.paths.slice(0, MAX_SAMPLES),
    sampledPathsTotal: combined.paths.length,
    sampledPathsTruncated: combined.paths.length > MAX_SAMPLES,
    considered: options.considered,
    completed: options.completed,
    failedCount: options.failedCount,
  };
}

export function recordLspMutation(
  context: LspMutationContext,
  options: LspMutationSummaryOptions = {},
): LspMutationTelemetry {
  const combined = combineResults(allResults(options));
  if (options.bookkeep !== false && combined.files.length > 0) {
    bookkeepLspMutation(context, combined.files, combined.fileDetails);
  }
  return emitLspMutationSummary(context, options, combined.files);
}

async function bookkeepRequestedMutationAsync(
  context: LspMutationContext,
  options: LspMutationSummaryOptions,
): Promise<string[]> {
  const combined = combineResults(allResults(options));
  if (options.bookkeep !== false && combined.files.length > 0) {
    await bookkeepLspMutationAsync(context, combined.files, combined.fileDetails);
  }
  return combined.files;
}

export async function recordLspMutationAsync(
  context: LspMutationContext,
  options: LspMutationSummaryOptions = {},
): Promise<LspMutationTelemetry> {
  const files = await bookkeepRequestedMutationAsync(context, options);
  return emitLspMutationSummary(context, options, files);
}

function emitLspMutationSummary(
  context: LspMutationContext,
  options: LspMutationSummaryOptions,
  files: string[],
): LspMutationTelemetry {
  const telemetry = telemetryFor(context, options);
  if (context.emitSummary !== false) {
    const summaryCount = context.summaryCount ?? 0;
    context.summaryEmitted = true;
    if (summaryCount < MAX_SUMMARIES_PER_CONTEXT) {
      context.summaryCount = summaryCount + 1;
      logReadGuardEvent({
        event: "edit_batch_summary",
        correlationId: context.correlationId,
        filePath: files[0] ?? context.cwd,
        metadata: {
          tool: context.tool,
          source: context.source,
          outcome: telemetry.editBatchSummary.terminalStatus,
          summaryIndex: summaryCount,
          editBatchSummary: telemetry.editBatchSummary,
          operationCounts: telemetry.operationCounts,
          sampledPaths: telemetry.sampledPaths,
          sampledPathsTotal: telemetry.sampledPathsTotal,
          sampledPathsTruncated: telemetry.sampledPathsTruncated,
          considered: telemetry.considered,
          completed: telemetry.completed,
          failedCount: telemetry.failedCount,
        },
      });
    } else if (!context.summaryOverflowed) {
      context.summaryOverflowed = true;
      logReadGuardEvent({
        event: "edit_batch_summary_overflow",
        correlationId: context.correlationId,
        filePath: files[0] ?? context.cwd,
        metadata: {
          tool: context.tool,
          source: context.source,
          summaryLimit: MAX_SUMMARIES_PER_CONTEXT,
          suppressedSummaries: "one or more",
        },
      });
    }
  }
  return telemetry;
}

export async function recordLspMutationBatch(
  context: LspMutationContext,
  options: LspMutationSummaryOptions,
): Promise<LspMutationTelemetry> {
  const files = await bookkeepRequestedMutationAsync(context, options);
  const previous = context.emitSummary;
  context.emitSummary = true;
  try {
    return emitLspMutationSummary(context, options, files);
  } finally {
    context.emitSummary = previous;
  }
}

export function recordLspMutationOutcome(
  context: LspMutationContext,
  status: "success" | "failed" | "skipped",
): LspMutationTelemetry {
  return emitLspMutationSummary(context, { status, requestedTotal: 0 }, []);
}
