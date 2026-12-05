import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  readObjectProperty,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import { readFile } from "node:fs/promises";
import {
  hostWouldApplyOldText,
  normalizeForGuardMatch,
  normalizeToLF,
  stripBom,
} from "./host-edit-normalize.ts";
import type { PartiallyApplicableEdit } from "./partial-edit-apply.ts";
import {
  boundedIndexesForCount,
  createReadGuardEditBatchSummary,
  logReadGuardEvent,
  type EditBatchRejection,
  type ReadGuardEditBatchSummary,
} from "./read-guard-logger.ts";
import { isToolCallEventType } from "./tool-event.ts";

export interface GuardLineResult {
  touchedLines: [number, number] | undefined;
  editRanges?: [number, number][];
  preflightError?: string;
  partiallyApplicable?: PartiallyApplicableEdit[];
  editBatchSummary?: ReadGuardEditBatchSummary;
  contentMatchValidated?: boolean;
}

const recentOldTextFailures = new Map<string, { count: number; lastTs: number }>();
const REPEAT_FAILURE_TTL_MS = 300_000;
const MAX_FAILURE_TRACKER_SIZE = 200;

function trackOldTextFailure(filePath: string, preview: string): number {
  const key = `${filePath}::${preview}`;
  const now = Date.now();
  const prev = recentOldTextFailures.get(key);
  const count = prev && now - prev.lastTs < REPEAT_FAILURE_TTL_MS ? prev.count + 1 : 1;
  if (recentOldTextFailures.size >= MAX_FAILURE_TRACKER_SIZE) {
    const oldest = recentOldTextFailures.keys().next().value;
    if (oldest !== undefined) recentOldTextFailures.delete(oldest);
  }
  recentOldTextFailures.set(key, { count, lastTs: now });
  return count;
}

function findFirstLineOfOldText(content: string, oldText: string): number | undefined {
  const firstLine = oldText.replace(/\r\n/g, "\n").split("\n")[0].trim();
  if (firstLine.length < 5) return undefined;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === firstLine) return i + 1;
  }
  return undefined;
}

function tokenizeForSimilarity(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
}

function tokenSimilarity(a: string, b: string): number {
  const ta = new Set(tokenizeForSimilarity(a));
  const tb = new Set(tokenizeForSimilarity(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const token of ta) if (tb.has(token)) intersection += 1;
  return intersection / (ta.size + tb.size - intersection);
}

function findSimilarLines(
  content: string,
  target: string,
  options: { nearLine?: number; window?: number; max?: number; minScore?: number } = {},
): Array<{ line: number; score: number }> {
  const { nearLine, window = 60, max = 3, minScore = 0.5 } = options;
  const needle = target.trim();
  if (needle.length < 4) return [];
  const lines = content.split("\n");
  const start = nearLine ? Math.max(0, nearLine - 1 - window) : 0;
  const end = nearLine ? Math.min(lines.length, nearLine - 1 + window) : lines.length;
  const scored: Array<{ line: number; score: number }> = [];
  for (let i = start; i < end; i += 1) {
    const text = lines[i];
    if (text.trim() === "") continue;
    const score = tokenSimilarity(needle, text);
    if (score >= minScore) scored.push({ line: i + 1, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, max);
}

function formatSimilarLines(suggestions: Array<{ line: number }>, rawLineAligned: string): string {
  const rawLines = rawLineAligned.split("\n");
  const pad = (n: number) => String(n).padStart(4, " ");
  const rows = suggestions.map(
    ({ line }) => `      ${pad(line)} │ ${(rawLines[line - 1] ?? "").trimEnd()}`,
  );
  return `\n\nDid you mean one of these current lines?\n${rows.join("\n")}`;
}

function countContentLines(content: string | undefined): number {
  if (content === undefined || content.length === 0) return 1;
  return content.split(/\r?\n/).length;
}

export async function countFileLines(filePath: string): Promise<number> {
  return countContentLines(await readRawContent(filePath));
}

function normalizeContent(text: string): string {
  return normalizeForGuardMatch(text);
}

function lineNumberAt(content: string, index: number): number {
  return content.substring(0, index).split("\n").length;
}

function parseHashlineAnchor(anchor: LspBoundaryValue): number | undefined {
  if (!isString(anchor)) return undefined;
  const trimmed = anchor.trim();
  const separator = trimmed.indexOf(":");
  const lineText = separator === -1 ? trimmed : trimmed.slice(0, separator);
  if (!/^\d+$/.test(lineText)) return undefined;
  const line = Number(lineText);
  return Number.isInteger(line) && line > 0 ? line : undefined;
}

function combineRanges(ranges: [number, number][]): GuardLineResult {
  const starts = ranges.map(([start]) => start);
  const ends = ranges.map(([, end]) => end);
  return {
    touchedLines: [Math.min(...starts), Math.max(...ends)],
    editRanges: ranges.length > 1 ? ranges : undefined,
  };
}

const HASHLINE_SINGLE_OPERATION_KEYS = ["set_line", "replace_lines", "replace_symbol"] as const;

function getHashlineOperations(input: LspBoundaryValue): LspBoundaryValue[] {
  const operations = readObjectProperty(input, "operations");
  if (Array.isArray(operations)) return operations;
  const ops = readObjectProperty(input, "ops");
  if (Array.isArray(ops)) return ops;
  const hasSingleOperation = HASHLINE_SINGLE_OPERATION_KEYS.some((key) =>
    Boolean(readObjectProperty(input, key)),
  );
  return hasSingleOperation ? [input] : [];
}

type HashlineOperationRange = { range: [number, number] } | { error: string };

function hashlineOperationRange(op: LspBoundaryValue, index: number): HashlineOperationRange {
  const setLine = readObjectProperty(op, "set_line");
  if (setLine) {
    const line = parseHashlineAnchor(readObjectProperty(setLine, "anchor"));
    return line
      ? { range: [line, line] }
      : { error: `operation[${index}].set_line.anchor is malformed` };
  }
  const replaceLines = readObjectProperty(op, "replace_lines");
  if (replaceLines) {
    const start = parseHashlineAnchor(readObjectProperty(replaceLines, "start_anchor"));
    const end = parseHashlineAnchor(readObjectProperty(replaceLines, "end_anchor"));
    if (!start || !end) return { error: `operation[${index}].replace_lines anchors are malformed` };
    if (start > end) return { error: `operation[${index}].replace_lines range is inverted` };
    return { range: [start, end] };
  }
  if (readObjectProperty(op, "replace_symbol")) {
    return {
      error: `operation[${index}].replace_symbol cannot be resolved safely yet; use line anchors or a native ranged edit`,
    };
  }
  return { error: `operation[${index}] is not a recognized hashline edit` };
}

interface HashlineLogContext {
  filePath: string | undefined;
  sessionId: string | undefined;
  correlationId: string | undefined;
}

function blockedHashlineResult(
  operationCount: number,
  errors: string[],
  log: HashlineLogContext,
): GuardLineResult {
  const { filePath, sessionId, correlationId } = log;
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes: boundedIndexesForCount(operationCount),
    requestedTotal: operationCount,
    rejectedReasons: boundedIndexesForCount(operationCount).map((index) => ({
      index,
      code: "preflight_blocked" as const,
    })),
    rejectedTotal: operationCount,
    durationMs: 0,
    terminalStatus: "blocked",
  });
  if (filePath) {
    logReadGuardEvent({
      event: "edit_preflight_blocked",
      correlationId,
      sessionId,
      filePath,
      metadata: {
        tool: "edit",
        source: "hashline_edit",
        reasonKind: "unsupported_hashline_edit_target",
        operationCount,
        errorCount: errors.length,
        errors: errors.slice(0, 10),
      },
    });
    logReadGuardEvent({
      event: "edit_batch_summary",
      correlationId,
      filePath,
      metadata: { tool: "edit", editBatchSummary },
    });
  }
  const target = filePath ? `\`${filePath}\`` : "the file";
  const retryHint = `Re-read ${target} to get current #line anchors, then retry using set_line / replace_lines with those anchors — or use a native ranged edit.`;
  return {
    touchedLines: undefined,
    preflightError: `🔴 BLOCKED — Unsupported hashline edit target\n\n${errors.join("\n")}\n\n${retryHint}`,
    editBatchSummary,
  };
}

function resolveHashlineEditInput(
  input: LspBoundaryValue,
  filePath: string | undefined,
  sessionId: string | undefined,
  correlationId?: string,
): GuardLineResult | undefined {
  const operations = getHashlineOperations(input);
  if (operations.length === 0) return undefined;
  const ranges: [number, number][] = [];
  const errors: string[] = [];
  operations.forEach((op, index) => {
    const outcome = hashlineOperationRange(op, index);
    if ("range" in outcome) ranges.push(outcome.range);
    else errors.push(outcome.error);
  });

  if (errors.length > 0) {
    return blockedHashlineResult(operations.length, errors, { filePath, sessionId, correlationId });
  }
  if (ranges.length === 0) return undefined;
  const result = combineRanges(ranges);
  if (filePath) {
    logReadGuardEvent({
      event: "touched_lines_detected",
      correlationId,
      sessionId,
      filePath,
      metadata: {
        tool: "edit",
        source:
          ranges.length === 1 && ranges[0][0] === ranges[0][1]
            ? "hashline_set_line"
            : "hashline_replace_lines",
        touchedLines: result.touchedLines,
        editRanges: result.editRanges,
        operationCount: operations.length,
      },
    });
  }
  return result;
}

function findOccurrenceLines(content: string, needle: string): number[] {
  const lines: number[] = [];
  let pos = 0;
  while (pos < content.length) {
    const idx = content.indexOf(needle, pos);
    if (idx === -1) break;
    lines.push(lineNumberAt(content, idx));
    pos = idx + needle.length;
  }
  return lines;
}

function formatOccurrenceContext(
  content: string,
  occurrenceLines: number[],
  matchSpanLines: number,
  maxOccurrences = 5,
): string {
  const fileLines = content.split("\n");
  const shown = occurrenceLines.slice(0, maxOccurrences);
  const extra = occurrenceLines.length - shown.length;
  const pad = (n: number) => String(n).padStart(4, " ");
  const blocks = shown.map((startLine) => {
    const endLine = startLine + matchSpanLines - 1;
    const before = startLine > 1 ? fileLines[startLine - 2] : undefined;
    const after = endLine < fileLines.length ? fileLines[endLine] : undefined;
    const lines: string[] = [`  • Line ${startLine}:`];
    if (before !== undefined) lines.push(`      ${pad(startLine - 1)} │ ${before}`);
    if (matchSpanLines === 1) {
      lines.push(`      ${pad(startLine)} │ ${fileLines[startLine - 1] ?? ""}  ← match`);
    } else {
      lines.push(`      ${pad(startLine)} │ ${fileLines[startLine - 1] ?? ""}  ← match start`);
      if (matchSpanLines > 2) {
        lines.push(
          `      ${pad(0)} │ … (${matchSpanLines - 2} more line${matchSpanLines - 2 === 1 ? "" : "s"})`,
        );
      }
      lines.push(`      ${pad(endLine)} │ ${fileLines[endLine - 1] ?? ""}  ← match end`);
    }
    if (after !== undefined) lines.push(`      ${pad(endLine + 1)} │ ${after}`);
    return lines.join("\n");
  });
  const tail = extra > 0 ? `\n  • … and ${extra} more occurrence${extra === 1 ? "" : "s"}` : "";
  return blocks.join("\n") + tail;
}

function countRawOccurrences(content: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (pos < content.length) {
    const idx = content.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function exactOldTextForApply(
  rawContentLf: string,
  oldText: string,
  candidate: string,
): string | undefined {
  const oldTextLf = oldText.replace(/\r\n/g, "\n");
  if (countRawOccurrences(rawContentLf, oldTextLf) === 1) return oldTextLf;
  if (candidate !== oldTextLf && countRawOccurrences(rawContentLf, candidate) === 1) {
    return candidate;
  }
  return undefined;
}

type OldTextEdit = { oldText?: string; newText?: string; originalIndex?: number };
type ReadGuardEventEntry = Parameters<typeof logReadGuardEvent>[0];

interface OldTextResolution {
  readonly filePath: string;
  readonly sessionId: string | undefined;
  readonly correlationId: string | undefined;
  readonly logBatchEvent: (entry: ReadGuardEventEntry) => void;
  readonly rawContent: string;
  readonly rawContentLf: string;
  readonly content: string;
  readonly requestedIndexes: number[];
  readonly errors: string[];
  readonly failureKinds: string[];
  readonly failedEditIndexes: number[];
  readonly failedOldTextPreviews: string[];
  readonly rejectedReasons: EditBatchRejection[];
  readonly resolvedIndexes: number[];
  readonly resolvedRanges: [number, number][];
  readonly passedEdits: PartiallyApplicableEdit[];
  maxFailCount: number;
}

const BATCH_RECORD_LIMIT = 100;

function oldTextPreview(oldText: string): string {
  return oldText.trimStart().substring(0, 60).replace(/\n/g, "↵");
}

function unreadableFileResult(
  edits: OldTextEdit[],
  filePath: string,
  sessionId: string | undefined,
  logBatchEvent: (entry: ReadGuardEventEntry) => void,
): GuardLineResult {
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes: edits.map((edit, index) => edit.originalIndex ?? index),
    rejectedReasons: edits.map((edit, index) => ({
      index: edit.originalIndex ?? index,
      code: "preflight_blocked" as const,
    })),
  });
  logBatchEvent({
    event: "touched_lines_missing",
    sessionId,
    filePath,
    metadata: { tool: "edit", source: "edits_without_ranges", editCount: edits.length },
  });
  logBatchEvent({
    event: "edit_batch_summary",
    filePath,
    metadata: { tool: "edit", editBatchSummary },
  });
  return { touchedLines: undefined, editBatchSummary };
}

interface LocatedOldText {
  needle: string;
  occurrenceLines: number[];
}

function locateOldText(
  state: OldTextResolution,
  oldText: string,
  editIndex: number,
): LocatedOldText {
  const needle = normalizeContent(oldText);
  const occurrenceLines = findOccurrenceLines(state.content, needle);
  if (occurrenceLines.length > 0) return { needle, occurrenceLines };
  const corrected = tryCorrectIndentationMismatchFromContent(oldText, state.rawContentLf);
  if (corrected === undefined) return { needle, occurrenceLines };
  const correctedNeedle = normalizeContent(corrected);
  const correctedLines = findOccurrenceLines(state.content, correctedNeedle);
  if (correctedLines.length > 0) {
    state.logBatchEvent({
      event: "oldtext_indent_corrected",
      sessionId: state.sessionId,
      filePath: state.filePath,
      metadata: { tool: "edit", source: "edits_without_ranges", editIndex },
    });
  }
  return { needle: correctedNeedle, occurrenceLines: correctedLines };
}

function recordRejection(
  state: OldTextResolution,
  code: "oldtext_not_found" | "oldtext_duplicate",
  editIndex: number,
  preview: string,
): void {
  state.failureKinds.push(code);
  if (state.failedEditIndexes.length < BATCH_RECORD_LIMIT) {
    state.failedEditIndexes.push(editIndex);
    state.failedOldTextPreviews.push(preview);
  }
  if (state.rejectedReasons.length < BATCH_RECORD_LIMIT) {
    state.rejectedReasons.push({ index: editIndex, code });
  }
}

function quoteStyleHint(content: string, needle: string): string | undefined {
  const quoteSwapCandidates: string[] = [];
  if (needle.includes('"')) quoteSwapCandidates.push(needle.replace(/"/g, "'"));
  if (needle.includes("'")) quoteSwapCandidates.push(needle.replace(/'/g, '"'));
  const quoteHit = quoteSwapCandidates.find(
    (s) => s !== needle && findOccurrenceLines(content, s).length === 1,
  );
  if (quoteHit === undefined) return undefined;
  const usesDouble = needle.includes('"');
  return ` The file uses a different quote style — your oldText has ${usesDouble ? "double" : "single"} quotes but the file has ${usesDouble ? "single" : "double"} quotes. Fix the quote style in both oldText and newText before retrying.`;
}

function missingTextHint(failCount: number): string {
  if (failCount >= 2) {
    return (
      ` This is attempt #${failCount} — this text does not appear anywhere in the file,` +
      ` even ignoring whitespace differences. Do NOT retry from memory.` +
      ` Re-read the relevant section before rebuilding your edit.`
    );
  }
  return (
    ` This text does not appear anywhere in the file, even ignoring indentation differences —` +
    ` the file has likely changed significantly. Re-read the relevant section before retrying.`
  );
}

function contentDriftHint(lineHint: number, failCount: number): string {
  const offsetHint = `\`offset=${Math.max(1, lineHint - 2)} limit=20\``;
  if (failCount >= 2) {
    return (
      ` This is attempt #${failCount} — the first line of your oldText appears near line ${lineHint}` +
      ` but the surrounding content no longer matches. This is a content-drift failure,` +
      ` not an indentation issue (indentation autopatch already ran and did not fix it).` +
      ` Re-read ${offsetHint} and rebuild oldText verbatim from the current file.`
    );
  }
  return (
    ` The first line of your oldText appears near line ${lineHint} but the rest doesn't match.` +
    ` The file has likely changed since your last read — this is a content-drift issue, not indentation.` +
    ` Re-read ${offsetHint} and rebuild oldText from the verbatim file content.`
  );
}

function similarLinesHint(state: OldTextResolution, oldText: string): string {
  const { content } = state;
  const similarLines = findSimilarLines(content, oldText.replace(/\r\n/g, "\n").split("\n")[0], {
    nearLine: findFirstLineOfOldText(content, oldText),
  });
  if (similarLines.length === 0) return "";
  return formatSimilarLines(similarLines, normalizeToLF(stripBom(state.rawContent).text));
}

function notFoundMessage(
  state: OldTextResolution,
  located: LocatedOldText,
  oldText: string,
  failure: { editIndex: number; preview: string; failCount: number },
): string {
  const { content } = state;
  const lineHint = findFirstLineOfOldText(content, oldText);
  const guidance =
    quoteStyleHint(content, located.needle) ??
    (lineHint === undefined
      ? missingTextHint(failure.failCount)
      : contentDriftHint(lineHint, failure.failCount));
  const message = `edits[${failure.editIndex}].oldText ("${failure.preview}") was not found in the current file content.${guidance}`;
  return message.includes("quote style") ? message : message + similarLinesHint(state, oldText);
}

function recordNotFound(
  state: OldTextResolution,
  located: LocatedOldText,
  oldText: string,
  editIndex: number,
): void {
  const preview = oldTextPreview(oldText);
  recordRejection(state, "oldtext_not_found", editIndex, preview);
  const failCount = trackOldTextFailure(state.filePath, preview);
  if (failCount > state.maxFailCount) state.maxFailCount = failCount;
  state.errors.push(notFoundMessage(state, located, oldText, { editIndex, preview, failCount }));
  const hostMatch = hostWouldApplyOldText(state.rawContent, oldText);
  state.logBatchEvent({
    event: "oldtext_not_found",
    sessionId: state.sessionId,
    filePath: state.filePath,
    metadata: {
      tool: "edit",
      source: "edits_without_ranges",
      editIndex,
      oldTextPreview: preview,
      repeatFailureCount: failCount,
      hostWouldApply: hostMatch.wouldApply,
      hostOccurrences: hostMatch.occurrences,
      hostUsedFuzzyMatch: hostMatch.usedFuzzyMatch,
    },
  });
}

function recordResolved(
  state: OldTextResolution,
  located: LocatedOldText,
  edit: OldTextEdit & { oldText: string },
  editIndex: number,
): void {
  const startLine = located.occurrenceLines[0];
  const endLine = startLine + located.needle.split("\n").length - 1;
  state.resolvedRanges.push([startLine, endLine]);
  if (state.resolvedIndexes.length < BATCH_RECORD_LIMIT) state.resolvedIndexes.push(editIndex);
  const applyOldText = exactOldTextForApply(state.rawContentLf, edit.oldText, located.needle);
  if (applyOldText !== undefined) {
    state.passedEdits.push({
      oldText: applyOldText,
      newText: edit.newText,
      originalIndex: editIndex,
    });
  }
  state.logBatchEvent({
    event: "oldtext_resolved",
    sessionId: state.sessionId,
    filePath: state.filePath,
    metadata: {
      tool: "edit",
      source: "edits_without_ranges",
      editIndex,
      touchedLines: [startLine, endLine],
    },
  });
}

function recordDuplicate(
  state: OldTextResolution,
  located: LocatedOldText,
  oldText: string,
  editIndex: number,
): void {
  const { occurrenceLines } = located;
  const preview = oldTextPreview(oldText);
  recordRejection(state, "oldtext_duplicate", editIndex, preview);
  const matchSpanLines = located.needle.split("\n").length;
  const contextBlock = formatOccurrenceContext(state.content, occurrenceLines, matchSpanLines);
  state.errors.push(
    `edits[${editIndex}].oldText ("${preview}") appears ${occurrenceLines.length} times:\n${contextBlock}\nPick the location you want and extend your oldText with the unique line above or below it (shown as context).`,
  );
  state.logBatchEvent({
    event: "oldtext_duplicate",
    sessionId: state.sessionId,
    filePath: state.filePath,
    metadata: {
      tool: "edit",
      source: "edits_without_ranges",
      editIndex,
      occurrenceLines: occurrenceLines.slice(0, BATCH_RECORD_LIMIT),
      occurrenceCount: occurrenceLines.length,
      oldTextPreview: preview,
    },
  });
}

function resolveOldTextEdit(state: OldTextResolution, edit: OldTextEdit, editIndex: number): void {
  const { oldText } = edit;
  if (!oldText) return;
  const located = locateOldText(state, oldText, editIndex);
  const occurrences = located.occurrenceLines.length;
  if (occurrences === 0) recordNotFound(state, located, oldText, editIndex);
  else if (occurrences === 1) recordResolved(state, located, { ...edit, oldText }, editIndex);
  else recordDuplicate(state, located, oldText, editIndex);
}

const UNRESOLVED_TARGETS_MESSAGE =
  "One or more edit targets could not be resolved to exact lines. Re-read the relevant section and retry with the exact content as it appears in the file.";

function partialApplyNote(passedEdits: PartiallyApplicableEdit[]): string {
  if (passedEdits.length === 0) return "";
  const single = passedEdits.length === 1;
  const applied = passedEdits.map((e) => `edits[${e.originalIndex}]`).join(", ");
  return `\n\n${applied} ${single ? "was" : "were"} applied — do NOT re-submit ${single ? "it" : "them"}.`;
}

function blockedPreflightHeader(maxFailCount: number, filePath: string): string {
  if (maxFailCount >= 2) {
    return `🛑 RE-READ REQUIRED — You have submitted this oldText before and it still does not match.\n\nDo NOT retry from memory. Re-read \`${filePath}\` to get the current content, then rebuild your edit from the verbatim file text.`;
  }
  return `🔄 RETRYABLE — Edit target not found`;
}

interface OldTextBatch {
  editCount: number;
  oldTextEditCount: number;
  startedAt: number;
}

function blockedOldTextResult(state: OldTextResolution, batch: OldTextBatch): GuardLineResult {
  const { errors, resolvedRanges, passedEdits, correlationId, filePath } = state;
  const { oldTextEditCount } = batch;
  const failureDetails = errors.length > 0 ? errors : [UNRESOLVED_TARGETS_MESSAGE];
  const uniqueFailureKinds = [...new Set(state.failureKinds)];
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes: state.requestedIndexes,
    requestedTotal: batch.editCount,
    resolvedIndexes: state.resolvedIndexes,
    resolvedTotal: resolvedRanges.length,
    rejectedReasons: state.rejectedReasons,
    rejectedTotal: Math.max(0, oldTextEditCount - resolvedRanges.length),
    durationMs: Date.now() - batch.startedAt,
    terminalStatus: "blocked",
  });
  state.logBatchEvent({
    event: "edit_preflight_blocked",
    correlationId,
    sessionId: state.sessionId,
    filePath,
    metadata: {
      tool: "edit",
      source: "edits_without_ranges",
      reasonKind:
        uniqueFailureKinds.length === 1 ? uniqueFailureKinds[0] : "oldtext_resolution_failed",
      failureKinds: uniqueFailureKinds,
      editCount: batch.editCount,
      oldTextEditCount,
      resolvedOldTextEditCount: resolvedRanges.length,
      unresolvedOldTextEditCount: oldTextEditCount - resolvedRanges.length,
      failedEditIndexes: state.failedEditIndexes,
      oldTextPreviews: state.failedOldTextPreviews.slice(0, 5),
      errorCount: errors.length,
    },
  });
  const appliedNote = partialApplyNote(passedEdits);
  const header = blockedPreflightHeader(state.maxFailCount, filePath);
  state.logBatchEvent({
    event: "edit_batch_summary",
    correlationId,
    filePath,
    metadata: { tool: "edit", editBatchSummary },
  });
  return {
    touchedLines: undefined,
    preflightError: `${header}\n\n${failureDetails.join("\n\n")}${appliedNote}`,
    partiallyApplicable: passedEdits.length > 0 ? passedEdits : undefined,
    editBatchSummary,
  };
}

function nothingResolvedResult(state: OldTextResolution, batch: OldTextBatch): GuardLineResult {
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes: state.requestedIndexes,
    requestedTotal: batch.editCount,
    rejectedTotal: batch.oldTextEditCount,
    terminalStatus: "blocked",
  });
  state.logBatchEvent({
    event: "touched_lines_missing",
    sessionId: state.sessionId,
    filePath: state.filePath,
    metadata: { tool: "edit", source: "edits_without_ranges", editCount: batch.editCount },
  });
  state.logBatchEvent({
    event: "edit_batch_summary",
    filePath: state.filePath,
    metadata: { tool: "edit", editBatchSummary },
  });
  return { touchedLines: undefined, editBatchSummary };
}

function resolvedOldTextResult(state: OldTextResolution, batch: OldTextBatch): GuardLineResult {
  const { resolvedRanges } = state;
  const starts = resolvedRanges.map(([s]) => s);
  const ends = resolvedRanges.map(([, e]) => e);
  const touchedLines: [number, number] = [Math.min(...starts), Math.max(...ends)];
  const editRanges = resolvedRanges.length > 1 ? resolvedRanges : undefined;
  state.logBatchEvent({
    event: "touched_lines_detected",
    sessionId: state.sessionId,
    filePath: state.filePath,
    metadata: {
      tool: "edit",
      source: "oldtext_resolved",
      touchedLines,
      resolvedEditCount: resolvedRanges.length,
      totalEditCount: batch.editCount,
    },
  });
  const editBatchSummary = createReadGuardEditBatchSummary({
    requestedIndexes: state.requestedIndexes,
    requestedTotal: batch.editCount,
    resolvedIndexes: state.resolvedIndexes,
    resolvedTotal: resolvedRanges.length,
    durationMs: Date.now() - batch.startedAt,
    terminalStatus: "success",
  });
  return { touchedLines, editRanges, contentMatchValidated: true, editBatchSummary };
}

async function readRawContent(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

function resolveOldTextEdits(
  edits: OldTextEdit[],
  filePath: string,
  rawContent: string | undefined,
  sessionId: string | undefined,
  correlationId?: string,
): GuardLineResult {
  const startedAt = Date.now();
  const logBatchEvent = (entry: ReadGuardEventEntry): void => {
    logReadGuardEvent({ ...entry, correlationId });
  };
  if (rawContent === undefined) {
    return unreadableFileResult(edits, filePath, sessionId, logBatchEvent);
  }

  const state: OldTextResolution = {
    filePath,
    sessionId,
    correlationId,
    logBatchEvent,
    rawContent,
    rawContentLf: rawContent.replace(/\r\n/g, "\n"),
    content: normalizeContent(rawContent),
    requestedIndexes: [],
    errors: [],
    failureKinds: [],
    failedEditIndexes: [],
    failedOldTextPreviews: [],
    rejectedReasons: [],
    resolvedIndexes: [],
    resolvedRanges: [],
    passedEdits: [],
    maxFailCount: 0,
  };
  for (let i = 0; i < edits.length; i++) {
    const editIndex = edits[i].originalIndex ?? i;
    if (state.requestedIndexes.length < BATCH_RECORD_LIMIT) state.requestedIndexes.push(editIndex);
    resolveOldTextEdit(state, edits[i], editIndex);
  }

  const batch: OldTextBatch = {
    editCount: edits.length,
    oldTextEditCount: edits.filter((edit) => !!edit.oldText).length,
    startedAt,
  };
  if (state.errors.length > 0 || state.resolvedRanges.length !== batch.oldTextEditCount) {
    return blockedOldTextResult(state, batch);
  }
  if (state.resolvedRanges.length === 0) return nothingResolvedResult(state, batch);
  return resolvedOldTextResult(state, batch);
}

export function stripOldTextTrailingWhitespace(value: string): string {
  const lines = value
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd());
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

export function tryCorrectIndentationMismatchFromContent(
  oldText: string,
  content: string,
): string | undefined {
  const normalized = oldText.replace(/\r\n/g, "\n");
  if (content.includes(normalized)) return undefined;

  const conversions = [
    (s: string) =>
      s
        .split("\n")
        .map((l) => l.replace(/^\t+/, (m) => "  ".repeat(m.length)))
        .join("\n"),
    (s: string) =>
      s
        .split("\n")
        .map((l) => l.replace(/^\t+/, (m) => "    ".repeat(m.length)))
        .join("\n"),
    (s: string) =>
      s
        .split("\n")
        .map((l) => l.replace(/^( {2})+/, (m) => "\t".repeat(m.length / 2)))
        .join("\n"),
    (s: string) =>
      s
        .split("\n")
        .map((l) => l.replace(/^( {4})+/, (m) => "\t".repeat(m.length / 4)))
        .join("\n"),
  ];

  for (const convert of conversions) {
    const candidate = convert(normalized);
    if (candidate !== normalized && content.includes(candidate)) return candidate;
  }

  const indentationInsensitiveCandidate = findIndentationInsensitiveCandidate(content, normalized);
  if (indentationInsensitiveCandidate !== undefined) {
    return indentationInsensitiveCandidate;
  }

  const blankLineCandidate = findBlankLineInsensitiveCandidate(content, normalized);
  if (blankLineCandidate !== undefined) {
    return blankLineCandidate;
  }

  const whitespaceCandidate = findWhitespaceInsensitiveCandidate(content, normalized);
  if (whitespaceCandidate !== undefined) {
    return whitespaceCandidate;
  }

  const unicodeCandidate = findUnicodePunctuationInsensitiveCandidate(content, normalized);
  if (unicodeCandidate !== undefined) {
    return unicodeCandidate;
  }

  return undefined;
}

export async function tryCorrectIndentationMismatch(
  oldText: string,
  filePath: string,
): Promise<string | undefined> {
  const content = await readRawContent(filePath);
  if (content === undefined) return undefined;
  return tryCorrectIndentationMismatchFromContent(oldText, content.replace(/\r\n/g, "\n"));
}

function findIndentationInsensitiveCandidate(content: string, oldText: string): string | undefined {
  const contentLines = content.split("\n");
  const oldLines = oldText.split("\n");
  const stripIndent = (line: string) => line.replace(/^[\t ]+/, "").trimEnd();
  const expected = oldLines.map(stripIndent);

  for (let start = 0; start <= contentLines.length - oldLines.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < oldLines.length; offset += 1) {
      if (stripIndent(contentLines[start + offset] ?? "") !== expected[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const candidate = contentLines.slice(start, start + oldLines.length).join("\n");
      if (candidate !== oldText) return candidate;
    }
  }

  return undefined;
}

function findBlankLineInsensitiveCandidate(content: string, oldText: string): string | undefined {
  const stripIndent = (line: string) => line.replace(/^[\t ]+/, "").trimEnd();
  const isBlank = (line: string) => stripIndent(line) === "";

  const contentLines = content.split("\n");
  const oldNonBlank = oldText
    .split("\n")
    .map(stripIndent)
    .filter((line) => line !== "");
  if (oldNonBlank.length < 2) return undefined;

  const spans: Array<[number, number]> = [];
  for (let start = 0; start < contentLines.length; start += 1) {
    if (stripIndent(contentLines[start]) !== oldNonBlank[0]) continue;
    let contentIdx = start + 1;
    let oldIdx = 1;
    let end = start;
    let ok = true;
    while (oldIdx < oldNonBlank.length) {
      while (contentIdx < contentLines.length && isBlank(contentLines[contentIdx])) contentIdx += 1;
      if (
        contentIdx >= contentLines.length ||
        stripIndent(contentLines[contentIdx]) !== oldNonBlank[oldIdx]
      ) {
        ok = false;
        break;
      }
      end = contentIdx;
      oldIdx += 1;
      contentIdx += 1;
    }
    if (ok) spans.push([start, end]);
  }

  if (spans.length !== 1) return undefined;
  const [start, end] = spans[0];
  const candidate = contentLines.slice(start, end + 1).join("\n");
  return candidate === oldText ? undefined : candidate;
}

function findWhitespaceInsensitiveCandidate(content: string, oldText: string): string | undefined {
  const collapse = (line: string) => line.replace(/\s+/g, "");
  const isBlank = (line: string) => collapse(line) === "";

  const contentLines = content.split("\n");
  const oldSignature = oldText
    .split("\n")
    .map(collapse)
    .filter((line) => line !== "");
  if (oldSignature.length < 2) return undefined;

  const spans: Array<[number, number]> = [];
  for (let start = 0; start < contentLines.length; start += 1) {
    if (collapse(contentLines[start]) !== oldSignature[0]) continue;
    let contentIdx = start + 1;
    let sigIdx = 1;
    let end = start;
    let ok = true;
    while (sigIdx < oldSignature.length) {
      while (contentIdx < contentLines.length && isBlank(contentLines[contentIdx])) contentIdx += 1;
      if (
        contentIdx >= contentLines.length ||
        collapse(contentLines[contentIdx]) !== oldSignature[sigIdx]
      ) {
        ok = false;
        break;
      }
      end = contentIdx;
      sigIdx += 1;
      contentIdx += 1;
    }
    if (ok) spans.push([start, end]);
  }

  if (spans.length !== 1) return undefined;
  const [start, end] = spans[0];
  const candidate = contentLines.slice(start, end + 1).join("\n");
  return candidate === oldText ? undefined : candidate;
}

function normalizeUnicodePunctuation(text: string): string {
  return text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/[  -   　]/g, " ");
}

function findUnicodePunctuationInsensitiveCandidate(
  content: string,
  oldText: string,
): string | undefined {
  const fold = (line: string) => normalizeUnicodePunctuation(line).replace(/\s+/g, "");
  const isBlank = (line: string) => fold(line) === "";

  const contentLines = content.split("\n");
  const oldSignature = oldText
    .split("\n")
    .map(fold)
    .filter((line) => line !== "");
  if (oldSignature.length < 2) return undefined;

  const spans: Array<[number, number]> = [];
  for (let start = 0; start < contentLines.length; start += 1) {
    if (fold(contentLines[start]) !== oldSignature[0]) continue;
    let contentIdx = start + 1;
    let sigIdx = 1;
    let end = start;
    let ok = true;
    while (sigIdx < oldSignature.length) {
      while (contentIdx < contentLines.length && isBlank(contentLines[contentIdx])) contentIdx += 1;
      if (
        contentIdx >= contentLines.length ||
        fold(contentLines[contentIdx]) !== oldSignature[sigIdx]
      ) {
        ok = false;
        break;
      }
      end = contentIdx;
      sigIdx += 1;
      contentIdx += 1;
    }
    if (ok) spans.push([start, end]);
  }

  if (spans.length !== 1) return undefined;
  const [start, end] = spans[0];
  const candidate = contentLines.slice(start, end + 1).join("\n");
  return candidate === oldText ? undefined : candidate;
}

function rangePosition(range: LspBoundaryValue, edge: "start" | "end"): LspBoundaryValue {
  return readObjectProperty(range, edge);
}

function shiftPositionLine(position: LspBoundaryValue, delta: number): void {
  if (!isObjectRecord(position)) return;
  const line = position.line;
  if (isFiniteNumber(line)) position.line = line + delta;
}

function relocateOldRange(
  oldRange: LspBoundaryValue,
  from: [number, number],
  delta: number,
): boolean {
  const start = rangePosition(oldRange, "start");
  const end = rangePosition(oldRange, "end");
  const startLine = readObjectProperty(start, "line");
  const endLine = readObjectProperty(end, "line");
  if (startLine !== from[0] || endLine !== from[1]) return false;
  shiftPositionLine(start, delta);
  shiftPositionLine(end, delta);
  return true;
}

function relocateEditEntryRange(
  edit: LspBoundaryValue,
  from: [number, number],
  delta: number,
): boolean {
  const range = readObjectProperty(edit, "range");
  const start = rangePosition(range, "start");
  const end = rangePosition(range, "end");
  const startLine = readObjectProperty(start, "line");
  const endLine = readObjectProperty(end, "line") ?? startLine;
  if (startLine !== from[0] || endLine !== from[1]) return false;
  shiftPositionLine(start, delta);
  shiftPositionLine(end, delta);
  return true;
}

export function relocateEditRange(
  input: LspBoundaryValue,
  from: [number, number],
  to: [number, number],
): boolean {
  const delta = to[0] - from[0];
  if (delta === 0 || !input || !isObjectRecord(input)) return false;

  let applied = relocateOldRange(input.oldRange, from, delta);
  const edits = input.edits;
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (relocateEditEntryRange(edit, from, delta)) applied = true;
    }
  }
  return applied;
}

interface GuardEditEntry {
  oldText?: string;
  newText?: string;
  startLine?: number;
  endLine?: number;
}

function optionalLine(value: LspBoundaryValue): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}

function optionalText(value: LspBoundaryValue): string | undefined {
  return isString(value) ? value : undefined;
}

function readGuardEditEntry(edit: LspBoundaryValue): GuardEditEntry {
  const range = readObjectProperty(edit, "range");
  const startLine = optionalLine(readObjectProperty(readObjectProperty(range, "start"), "line"));
  const endLine = optionalLine(readObjectProperty(readObjectProperty(range, "end"), "line"));
  return {
    oldText: optionalText(readObjectProperty(edit, "oldText")),
    newText: optionalText(readObjectProperty(edit, "newText")),
    startLine,
    endLine: endLine ?? startLine,
  };
}

function nativeOldRange(input: LspBoundaryValue): [number, number] | undefined {
  const oldRange = readObjectProperty(input, "oldRange");
  if (!oldRange) return undefined;
  const start = readObjectProperty(readObjectProperty(oldRange, "start"), "line");
  const end = readObjectProperty(readObjectProperty(oldRange, "end"), "line");
  return isFiniteNumber(start) && isFiniteNumber(end) ? [start, end] : undefined;
}

function rangedEditLines(edit: GuardEditEntry): [number, number] | undefined {
  const { startLine, endLine } = edit;
  return startLine !== undefined && endLine !== undefined ? [startLine, endLine] : undefined;
}

interface GuardLogContext {
  filePath: string | undefined;
  rawContent: string | undefined;
  sessionId: string | undefined;
  correlationId: string | undefined;
}

function oldTextTouchedRanges(
  edits: GuardEditEntry[],
  log: GuardLogContext,
): GuardLineResult | undefined {
  const unresolvedOldTextEdits = edits
    .map((edit, index) => ({ ...edit, originalIndex: index }))
    .filter((edit) => edit.startLine === undefined && !!edit.oldText);
  if (unresolvedOldTextEdits.length === 0 || !log.filePath) return undefined;
  return resolveOldTextEdits(
    unresolvedOldTextEdits,
    log.filePath,
    log.rawContent,
    log.sessionId,
    log.correlationId,
  );
}

function combinedEditRanges(
  rangedEdits: [number, number][],
  oldText: GuardLineResult | undefined,
): GuardLineResult {
  const starts = rangedEdits.map(([start]) => start);
  const ends = rangedEdits.map(([, end]) => end);
  const oldTextTouchedLines = oldText?.touchedLines;
  if (oldTextTouchedLines) {
    starts.push(oldTextTouchedLines[0]);
    ends.push(oldTextTouchedLines[1]);
  }
  const allEditRanges = [...rangedEdits];
  if (oldText?.editRanges?.length) {
    allEditRanges.push(...oldText.editRanges);
  } else if (oldTextTouchedLines) {
    allEditRanges.push(oldTextTouchedLines);
  }
  return {
    touchedLines: [Math.min(...starts), Math.max(...ends)],
    editRanges: allEditRanges.length > 1 ? allEditRanges : undefined,
  };
}

function nativeEditsTouchedLines(edits: GuardEditEntry[], log: GuardLogContext): GuardLineResult {
  const rangedEdits = edits.flatMap((edit) => {
    const lines = rangedEditLines(edit);
    return lines ? [lines] : [];
  });
  if (rangedEdits.length === 0) {
    if (log.filePath) {
      return resolveOldTextEdits(
        edits,
        log.filePath,
        log.rawContent,
        log.sessionId,
        log.correlationId,
      );
    }
    return { touchedLines: undefined };
  }
  const oldText = oldTextTouchedRanges(edits, log);
  if (oldText?.preflightError) return oldText;
  const result = combinedEditRanges(rangedEdits, oldText);
  const resolvedOldTextEditCount = edits.filter(
    (edit) => edit.startLine === undefined && !!edit.oldText,
  ).length;
  if (log.filePath) {
    logReadGuardEvent({
      event: "touched_lines_detected",
      correlationId: log.correlationId,
      sessionId: log.sessionId,
      filePath: log.filePath,
      metadata: {
        tool: "edit",
        source: resolvedOldTextEditCount > 0 ? "edits_mixed" : "edits_ranges",
        touchedLines: result.touchedLines,
        rangedEditCount: rangedEdits.length,
        resolvedOldTextEditCount,
        totalEditCount: edits.length,
      },
    });
  }
  return result;
}

function logUnknownEditSchema(input: LspBoundaryValue, log: GuardLogContext): void {
  if (!log.filePath) return;
  logReadGuardEvent({
    event: "touched_lines_missing",
    correlationId: log.correlationId,
    sessionId: log.sessionId,
    filePath: log.filePath,
    metadata: {
      tool: "edit",
      source: "unknown_edit_schema",
      topLevelKeys: isObjectRecord(input) ? Object.keys(input) : [],
      hasNativeOldRange: !!readObjectProperty(input, "oldRange"),
      hasNativeEdits: Array.isArray(readObjectProperty(input, "edits")),
      hasHashlineSetLine: !!readObjectProperty(input, "set_line"),
      hasHashlineReplaceLines: !!readObjectProperty(input, "replace_lines"),
      hasHashlineReplaceSymbol: !!readObjectProperty(input, "replace_symbol"),
      hasHashlineBatch:
        Array.isArray(readObjectProperty(input, "operations")) ||
        Array.isArray(readObjectProperty(input, "ops")),
      strictModeWouldBlock: true,
    },
  });
}

function editTouchedLines(input: LspBoundaryValue, log: GuardLogContext): GuardLineResult {
  const hashlineResult = resolveHashlineEditInput(
    input,
    log.filePath,
    log.sessionId,
    log.correlationId,
  );
  if (hashlineResult) return hashlineResult;
  const oldRange = nativeOldRange(input);
  if (oldRange) {
    if (log.filePath) {
      logReadGuardEvent({
        event: "touched_lines_detected",
        correlationId: log.correlationId,
        sessionId: log.sessionId,
        filePath: log.filePath,
        metadata: { tool: "edit", source: "oldRange", touchedLines: oldRange },
      });
    }
    return { touchedLines: oldRange };
  }
  const edits = readObjectProperty(input, "edits");
  if (Array.isArray(edits) && edits.length > 0) {
    return nativeEditsTouchedLines(edits.map(readGuardEditEntry), log);
  }
  logUnknownEditSchema(input, log);
  return { touchedLines: undefined };
}

function writeTouchedLines(log: GuardLogContext): GuardLineResult {
  const lineCount = countContentLines(log.rawContent);
  const touchedLines: [number, number] = [1, lineCount];
  if (log.filePath) {
    logReadGuardEvent({
      event: "touched_lines_detected",
      correlationId: log.correlationId,
      sessionId: log.sessionId,
      filePath: log.filePath,
      metadata: { tool: "write", source: "full_file_write", touchedLines, lineCount },
    });
  }
  return { touchedLines };
}

export async function getTouchedLinesForGuard(
  event: LspBoundaryValue,
  filePath?: string,
  sessionId?: string,
  correlationId?: string,
): Promise<GuardLineResult> {
  const isEdit = isToolCallEventType("edit", event);
  if (!isEdit && !isToolCallEventType("write", event)) return { touchedLines: undefined };
  const rawContent = filePath ? await readRawContent(filePath) : undefined;
  const log: GuardLogContext = { filePath, rawContent, sessionId, correlationId };
  if (isEdit) return editTouchedLines(readObjectProperty(event, "input"), log);
  return writeTouchedLines(log);
}
