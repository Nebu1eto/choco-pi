import type { EditToolInput } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import { detectLineEnding, normalizeToLF, restoreLineEndings } from "./host-edit-normalize.ts";
import {
  boundedEditIndexes,
  createReadGuardEditBatchSummary,
  formatBoundedEditIndexes,
  logReadGuardEvent,
  type ReadGuardEditBatchSummary,
} from "./read-guard-logger.ts";

type ReplaceOnceResultContract = {
  content: string;
  changed: boolean;
};

type HostEdit = EditToolInput["edits"][number];

export interface PartiallyApplicableEdit {
  oldText: HostEdit["oldText"];
  newText: HostEdit["newText"] | undefined;
  originalIndex: number;
}

export interface PartialEditApplyResult {
  appliedCount: number;
  appliedTotal?: number;
  appliedIndices: string;
  postEditOutput?: string;
  skippedCount?: number;
  skippedTotal?: number;
  skippedIndices?: string;
  indexesTruncated?: boolean;
  postEditStatus?: "not_run" | "succeeded" | "failed";
  summary?: ReadGuardEditBatchSummary;
}

function replaceOnce(content: string, oldText: string, newText: string): ReplaceOnceResultContract {
  const idx = content.indexOf(oldText);

  if (idx === -1) return { content, changed: false };

  return {
    content: content.slice(0, idx) + newText + content.slice(idx + oldText.length),
    changed: true,
  };
}

interface PartialEditApplyArgs {
  filePath: string;
  edits: PartiallyApplicableEdit[];
  afterWrite?: () => Promise<string | undefined>;
  summary?: ReadGuardEditBatchSummary;
  correlationId?: string;
}

interface ReplaceOnceOutcome {
  content: string;
  applied: number[];
  skipped: number[];
}

interface PostEditOutcome {
  postEditOutput: string | undefined;
  postEditStatus: ReadGuardEditBatchSummary["postEditStatus"];
}

function replaceEachOnce(content: string, edits: PartiallyApplicableEdit[]): ReplaceOnceOutcome {
  const outcome: ReplaceOnceOutcome = { content, applied: [], skipped: [] };
  for (const edit of edits) {
    const oldText = normalizeToLF(edit.oldText);
    const newText = normalizeToLF(edit.newText ?? "");
    const replaced = replaceOnce(outcome.content, oldText, newText);
    if (!replaced.changed) {
      outcome.skipped.push(edit.originalIndex);
      continue;
    }
    outcome.content = replaced.content;
    outcome.applied.push(edit.originalIndex);
  }
  return outcome;
}

function requestedEditIndexes(edits: PartiallyApplicableEdit[]): number[] {
  return boundedEditIndexes(edits.slice(0, 100).map((edit) => edit.originalIndex));
}

function wantsBatchSummary(args: PartialEditApplyArgs): boolean {
  return args.summary !== undefined || Boolean(args.correlationId);
}

function logCommitFailure(args: PartialEditApplyArgs, startedAt: number): void {
  const summary = createReadGuardEditBatchSummary({
    ...(args.summary ?? {
      requestedIndexes: requestedEditIndexes(args.edits),
      requestedTotal: args.edits.length,
    }),
    appliedIndexes: [],
    appliedTotal: 0,
    participantIds: args.correlationId ? [args.correlationId] : undefined,
    participantTotal: args.correlationId ? 1 : undefined,
    commitStatus: "failed",
    terminalStatus: "failed",
    durationMs: Date.now() - startedAt,
  });
  logReadGuardEvent({
    event: "edit_batch_summary",
    correlationId: args.correlationId,
    filePath: args.filePath,
    metadata: { tool: "edit", editBatchSummary: summary },
  });
}

async function runPostEdit(
  args: PartialEditApplyArgs,
  appliedCount: number,
): Promise<PostEditOutcome> {
  if (appliedCount === 0 || !args.afterWrite) {
    return { postEditOutput: undefined, postEditStatus: "not_run" };
  }
  try {
    return { postEditOutput: await args.afterWrite(), postEditStatus: "succeeded" };
  } catch (error) {
    if (!wantsBatchSummary(args)) throw error;
    return { postEditOutput: undefined, postEditStatus: "failed" };
  }
}

function partialTerminalStatus(
  postEditStatus: ReadGuardEditBatchSummary["postEditStatus"],
  appliedCount: number,
): ReadGuardEditBatchSummary["terminalStatus"] {
  if (postEditStatus === "failed") return "failed";
  return appliedCount === 0 ? "skipped" : "success";
}

function partialBatchSummary(
  args: PartialEditApplyArgs,
  replaced: ReplaceOnceOutcome,
  postEditStatus: ReadGuardEditBatchSummary["postEditStatus"],
  startedAt: number,
): ReadGuardEditBatchSummary {
  const { applied, skipped } = replaced;
  const baseSummary =
    args.summary ??
    createReadGuardEditBatchSummary({
      requestedIndexes: requestedEditIndexes(args.edits),
      requestedTotal: args.edits.length,
      resolvedIndexes: requestedEditIndexes(args.edits),
      resolvedTotal: args.edits.length,
    });
  return createReadGuardEditBatchSummary({
    ...baseSummary,
    rejectedReasons: [
      ...baseSummary.rejectedReasons,
      ...skipped.slice(0, 100).map((index) => ({
        index,
        code: "replace_once_skipped" as const,
      })),
    ],
    rejectedTotal: baseSummary.rejectedTotal + skipped.length,
    appliedIndexes: applied,
    appliedTotal: applied.length,
    participantIds: args.correlationId
      ? [...baseSummary.participantIds, args.correlationId]
      : baseSummary.participantIds,
    participantTotal: args.correlationId
      ? baseSummary.participantTotal + 1
      : baseSummary.participantTotal,
    commitStatus: applied.length > 0 ? "committed" : "no_changes",
    postEditStatus,
    terminalStatus: partialTerminalStatus(postEditStatus, applied.length),
    durationMs: Date.now() - startedAt,
  });
}

export async function applyPartiallyApplicableEdits(
  args: PartialEditApplyArgs,
): Promise<PartialEditApplyResult> {
  const startedAt = Date.now();
  const raw = await readFile(args.filePath, "utf-8");
  const ending = detectLineEnding(raw);
  const replaced = replaceEachOnce(normalizeToLF(raw), args.edits);
  const { applied, skipped } = replaced;

  const commitStatus: ReadGuardEditBatchSummary["commitStatus"] =
    applied.length > 0 ? "committed" : "no_changes";
  try {
    if (applied.length > 0) {
      await writeFile(args.filePath, restoreLineEndings(replaced.content, ending), "utf-8");
    }
  } catch (error) {
    if (wantsBatchSummary(args)) logCommitFailure(args, startedAt);
    throw error;
  }

  const { postEditOutput, postEditStatus } = await runPostEdit(args, applied.length);
  if (!wantsBatchSummary(args)) {
    return {
      appliedCount: applied.length,
      appliedIndices: formatBoundedEditIndexes(applied),
      postEditOutput,
    };
  }
  const summary = partialBatchSummary(args, replaced, postEditStatus, startedAt);
  if (postEditStatus === "failed") {
    logReadGuardEvent({
      event: "edit_post_edit_pipeline_failed",
      correlationId: args.correlationId,
      filePath: args.filePath,
      metadata: {
        tool: "edit",
        commitStatus,
        appliedCount: applied.length,
        appliedIndexes: applied.slice(0, 100),
        appliedTotal: applied.length,
      },
    });
  }
  logReadGuardEvent({
    event: "edit_batch_summary",
    correlationId: args.correlationId,
    filePath: args.filePath,
    metadata: { tool: "edit", editBatchSummary: summary },
  });
  return {
    appliedCount: applied.length,
    appliedTotal: applied.length,
    appliedIndices: formatBoundedEditIndexes(applied),
    postEditOutput,
    skippedCount: skipped.length,
    skippedTotal: skipped.length,
    skippedIndices: formatBoundedEditIndexes(skipped),
    indexesTruncated: applied.length > 100 || skipped.length > 100 || summary.indexesTruncated,
    postEditStatus,
    summary,
  };
}
