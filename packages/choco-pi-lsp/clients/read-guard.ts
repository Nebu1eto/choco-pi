import { assignOptionalProperties } from "./optional-properties.ts";
import { isString, type LspDictionaryValue } from "./runtime-guards.ts";
import * as fs from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { createFileTime, type FileTime } from "./file-time.ts";
import { hashDiagnosticContent } from "./lsp/diagnostic-binding.ts";
import { pathExists } from "./path-exists.ts";
import { normalizeEphemeralMapKey, normalizeFilePathLexical } from "./path-utils.ts";
import { logReadGuardEvent } from "./read-guard-logger.ts";

type CurrentLinesMatchReadSnapshotResultContract = {
  checked: boolean;
  matches: boolean;
  missingLines: number[];
  mismatchedLines: number[];
};
type GetSummaryResultContract = {
  totalEdits: number;
  totalBlocks: number;
  byReason: Record<string, number>;
  byFile: Record<string, { edits: number; blocks: number }>;
  lspExpansionsHelped: number;
};
type ImportStateResultContract = {
  imported: number;
  dropped: number;
};
type ValidateRangeSnapshotResultContract = {
  status: "match" | "mismatch" | "unavailable";
  matchingReadIndex: number;
  missingLines: number[];
  mismatchedLines: number[];
  candidateReadCount: number;
  checkedCandidateCount: number;
  unavailableCandidateCount: number;
  shouldBlock: boolean;
};
type CheckCoverageResultContract = { covered: boolean; viaSymbol: boolean };

export interface ReadRecord {
  filePath: string;
  requestedOffset: number;
  requestedLimit: number;
  effectiveOffset: number;
  effectiveLimit: number;
  expandedByLsp: boolean;
  enclosingSymbol?: {
    name: string;
    kind: string;
    startLine: number;
    endLine: number;
  };
  lineHashes?: Record<number, string>;
  contentBinding?: ReadContentBinding;
  turnIndex: number;
  writeIndex: number;
  timestamp: number;
  source?: string;
}

export interface ReadContentBinding {
  hash: string;
  fullFile: boolean;
  offset: number;
  limit: number;
}

export interface EditRecord {
  filePath: string;
  tool: "write" | "edit";
  touchedLines: [start: number, end: number];
  precedingReads: ReadRecord[];
  verdict: "allowed" | "blocked" | "warned";
  reason?: string;
  timestamp: number;
}

export interface ReadGuardVerdict {
  action: "allow" | "block" | "warn";
  reason?: string;
  details?: {
    editRange: [number, number];
    readRanges: Array<{ start: number; end: number }>;
    symbolRanges: Array<{ name: string; start: number; end: number }>;
    snapshot?: {
      status: "match" | "mismatch" | "unavailable";
      mismatchedLines: number[];
      missingLines: number[];
    };
    relocation?: {
      from: [number, number];
      to: [number, number];
    };
  };
  relocation?: {
    from: [number, number];
    to: [number, number];
  };
}

export interface ReadGuardConfig {
  enabled: boolean;
  mode: "block" | "warn" | "off";
  contextLines: number;
  exemptions: Array<{
    pattern: string;
    mode: "allow" | "warn" | "block";
  }>;
}

export interface PersistedReadGuardState {
  version: number;
  reads: Array<[string, ReadRecord[]]>;
}

export const READ_GUARD_STATE_VERSION = 1;

const DEFAULT_CONFIG: ReadGuardConfig = {
  enabled: true,
  mode: "block",
  contextLines: 3,
  exemptions: [
    { pattern: "*.md", mode: "warn" },
    { pattern: "*.txt", mode: "allow" },
    { pattern: "*.log", mode: "allow" },
  ],
};

const OWN_EDIT_STALE_GRACE_MS = Math.max(
  0,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_OWN_EDIT_GRACE_MS ?? "120000", 10) || 120000,
);

const READ_HASH_MAX_LINES = Math.max(
  0,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_HASH_MAX_LINES ?? "3000", 10) || 3000,
);

const READ_BINDING_MAX_BYTES = 4 * 1024 * 1024;
const READ_GUARD_MAX_FILES = 256;
const READ_GUARD_MAX_UNCONSUMED_FILES = 4096;
const READ_GUARD_IDLE_EVICT_MS_DEFAULT = 30 * 60_000;

function contentBindingFrom(
  content: string,
  offset: number,
  limit: number,
): ReadContentBinding | undefined {
  const lines = splitLinesThrough(content, READ_HASH_MAX_LINES + 1);
  if (lines.length <= READ_HASH_MAX_LINES) {
    return {
      hash: hashDiagnosticContent(content),
      fullFile: true,
      offset: 1,
      limit: lines.length,
    };
  }
  const scopedOffset = Math.max(1, offset);
  const scopedLimit = Math.min(Math.max(0, limit), READ_HASH_MAX_LINES);
  if (scopedLimit === 0) return undefined;
  const rangeLines = splitLinesThrough(content, scopedOffset - 1 + scopedLimit);
  const scopedContent = rangeLines
    .slice(scopedOffset - 1, scopedOffset - 1 + scopedLimit)
    .join("\n");
  return {
    hash: hashDiagnosticContent(scopedContent),
    fullFile: false,
    offset: scopedOffset,
    limit: scopedLimit,
  };
}

export async function captureReadContentBindingAsync(
  filePath: string,
  offset: number,
  limit: number,
): Promise<ReadContentBinding | undefined> {
  try {
    if ((await stat(filePath)).size > READ_BINDING_MAX_BYTES) return undefined;
    return contentBindingFrom(await readFile(filePath, "utf-8"), offset, limit);
  } catch {
    return undefined;
  }
}

function contentMatchesBinding(content: string | undefined, binding: ReadContentBinding): boolean {
  if (content === undefined) return false;
  const boundContent = binding.fullFile
    ? content
    : splitLines(content)
        .slice(binding.offset - 1, binding.offset - 1 + binding.limit)
        .join("\n");
  return hashDiagnosticContent(boundContent) === binding.hash;
}

function readLinesSync(filePath: string): string[] | undefined {
  try {
    return splitLines(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return undefined;
  }
}

async function readText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

async function readLines(filePath: string): Promise<string[] | undefined> {
  const content = await readText(filePath);
  return content === undefined ? undefined : splitLines(content);
}

async function readMtimeMs(filePath: string): Promise<number | undefined> {
  try {
    return (await stat(filePath)).mtimeMs;
  } catch {
    return undefined;
  }
}

const RELOCATION_WINDOW_MIN = Math.max(
  1,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_RELOCATION_WINDOW_MIN ?? "40", 10) || 40,
);
const RELOCATION_WINDOW_PER_EDIT = Math.max(
  0,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_RELOCATION_WINDOW_PER_EDIT ?? "20", 10) || 20,
);
const RELOCATION_WINDOW_MAX = Math.max(
  RELOCATION_WINDOW_MIN,
  Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_RELOCATION_WINDOW_MAX ?? "400", 10) || 400,
);

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function splitLinesThrough(text: string, maxLines: number): string[] {
  if (maxLines <= 0) return [];
  const lines: string[] = [];
  let start = 0;
  while (lines.length < maxLines) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) {
      lines.push(text.slice(start));
      break;
    }
    const end = newline > start && text[newline - 1] === "\r" ? newline - 1 : newline;
    lines.push(text.slice(start, end));
    start = newline + 1;
    if (start === text.length && lines.length < maxLines) {
      lines.push("");
      break;
    }
  }
  return lines;
}

export function lineContentHash(line: string): string {
  const normalized = line.replace(/\s+/g, "");
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash = Math.imul(hash ^ normalized.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function readRangeCoversLine(read: ReadRecord, lineNo: number): boolean {
  return lineNo >= read.effectiveOffset && lineNo <= read.effectiveOffset + read.effectiveLimit - 1;
}

function readEffectiveRangeCoversRange(
  read: ReadRecord,
  [startLine, endLine]: [number, number],
): boolean {
  return readRangeCoversLine(read, startLine) && readRangeCoversLine(read, endLine);
}

function isHashableLimit(limit: number): boolean {
  return limit > 0 && limit <= READ_HASH_MAX_LINES;
}

function lineHashesFromLines(
  lines: readonly string[] | undefined,
  offset: number,
  limit: number,
): Record<number, string> | undefined {
  if (!lines || !isHashableLimit(limit)) return undefined;
  const hashes: Record<number, string> = {};
  const end = Math.min(lines.length, offset + limit - 1);
  for (let lineNo = Math.max(1, offset); lineNo <= end; lineNo++) {
    hashes[lineNo] = lineContentHash(lines[lineNo - 1] ?? "");
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined;
}

function captureLineHashes(
  filePath: string,
  offset: number,
  limit: number,
): Record<number, string> | undefined {
  if (!isHashableLimit(limit)) return undefined;
  return lineHashesFromLines(readLinesSync(filePath), offset, limit);
}

async function captureLineHashesAsync(
  filePath: string,
  offset: number,
  limit: number,
): Promise<Record<number, string> | undefined> {
  if (!isHashableLimit(limit)) return undefined;
  return lineHashesFromLines(await readLines(filePath), offset, limit);
}

export function currentLinesMatchReadSnapshot(
  lines: readonly string[] | undefined,
  read: ReadRecord,
  [startLine, endLine]: [number, number],
): CurrentLinesMatchReadSnapshotResultContract {
  const hashes = read.lineHashes ?? {};
  const missingLines: number[] = [];
  const mismatchedLines: number[] = [];
  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    if (!readRangeCoversLine(read, lineNo) || hashes[lineNo] === undefined) {
      missingLines.push(lineNo);
    }
  }
  if (missingLines.length > 0) {
    return { checked: false, matches: false, missingLines, mismatchedLines };
  }

  if (!lines) {
    return {
      checked: true,
      matches: false,
      missingLines,
      mismatchedLines: Array.from(
        Array(endLine - startLine + 1).keys(),
        (index) => startLine + index,
      ),
    };
  }

  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    if (lineNo < 1 || lineNo > lines.length) {
      mismatchedLines.push(lineNo);
      continue;
    }
    if (lineContentHash(lines[lineNo - 1] ?? "") !== hashes[lineNo]) {
      mismatchedLines.push(lineNo);
    }
  }

  return {
    checked: true,
    matches: mismatchedLines.length === 0,
    missingLines,
    mismatchedLines,
  };
}

type EditGateMode = "block" | "warn" | undefined;
type LineRange = [number, number];
type VerdictMetadata = Record<string, LspDictionaryValue>;

interface CheckEditOptions {
  skipSnapshotCheck?: boolean;
  oldTextResolved?: boolean;
}

interface EditCheck {
  readonly filePath: string;
  readonly file: EditFileState;
  readonly touchedLines: LineRange | undefined;
  readonly editRanges: LineRange[] | undefined;
  readonly options: CheckEditOptions | undefined;
  readonly effectiveMode: EditGateMode;
}

interface StalenessWaiver {
  ignoredOwnEditStaleness: boolean;
  ignoredHashStaleness: boolean;
}

interface EditFileState {
  readonly mtimeMs: number | undefined;
  readonly content: string | undefined;
  readonly lines: string[] | undefined;
  readonly changedSinceRead: boolean;
}

interface ImportCandidate {
  readonly filePath: string;
  readonly records: ReadRecord[];
}

interface ImportDecision {
  readonly imported: ReadRecord[];
  readonly dropped: number;
}

function symbolReadRecord(
  filePath: string,
  symbol: { name: string; kind: string; startLine: number; endLine: number },
  turnIndex: number,
  writeIndex: number,
): ReadRecord {
  const span = Math.max(1, symbol.endLine - symbol.startLine + 1);
  return {
    filePath,
    requestedOffset: symbol.startLine,
    requestedLimit: span,
    effectiveOffset: symbol.startLine,
    effectiveLimit: span,
    expandedByLsp: false,
    enclosingSymbol: {
      name: symbol.name,
      kind: symbol.kind,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
    },
    turnIndex,
    writeIndex,
    timestamp: Date.now(),
  };
}

function creationReadRecord(
  filePath: string,
  lineCount: number,
  turnIndex: number,
  writeIndex: number,
): ReadRecord {
  return {
    filePath,
    requestedOffset: 1,
    requestedLimit: lineCount,
    effectiveOffset: 1,
    effectiveLimit: lineCount,
    expandedByLsp: false,
    turnIndex,
    writeIndex,
    timestamp: Date.now(),
  };
}

interface ReadFreshness {
  verdict?: ReadGuardVerdict;
  waiver: StalenessWaiver;
}

interface RelocationTarget {
  from: LineRange;
  to: LineRange;
}

const RANGE_STALE_GRACE_MS = 60_000;

const VERDICT_EVENTS = {
  allow: "edit_allowed",
  warn: "edit_warned",
  block: "edit_blocked",
} satisfies Record<ReadGuardVerdict["action"], string>;

function editRangesToCheck(
  touchedLines: LineRange | undefined,
  editRanges: LineRange[] | undefined,
): LineRange[] | undefined {
  if (!touchedLines) return undefined;
  return editRanges && editRanges.length > 1 ? editRanges : [touchedLines];
}

function readRangesOf(fileReads: ReadRecord[]): Array<{ start: number; end: number }> {
  return fileReads.map((r) => ({
    start: r.effectiveOffset,
    end: r.effectiveOffset + r.effectiveLimit - 1,
  }));
}

function symbolRangesOf(
  fileReads: ReadRecord[],
): Array<{ name: string; start: number; end: number }> {
  return fileReads.flatMap((r) =>
    r.enclosingSymbol
      ? [
          {
            name: r.enclosingSymbol.name,
            start: r.enclosingSymbol.startLine,
            end: r.enclosingSymbol.endLine,
          },
        ]
      : [],
  );
}

function rereadCommand(filePath: string, [editStart, editEnd]: LineRange): string {
  return `\`read path="${filePath}" offset=${Math.max(1, editStart - 5)} limit=${Math.min(30, editEnd - editStart + 10)}\``;
}

function hashSequence(
  hashes: Record<number, string> | undefined,
  startLine: number,
  endLine: number,
): string[] | undefined {
  if (!hashes) return undefined;
  const sequence: string[] = [];
  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    const hash = hashes[lineNo];
    if (hash === undefined) return undefined;
    sequence.push(hash);
  }
  return sequence;
}

function latestReadHashSequence(
  reads: ReadRecord[],
  startLine: number,
  endLine: number,
): string[] | undefined {
  for (let i = reads.length - 1; i >= 0; i -= 1) {
    const sequence = hashSequence(reads[i].lineHashes, startLine, endLine);
    if (sequence) return sequence;
  }
  return undefined;
}

function sequenceStarts(currentHashes: string[], wanted: string[]): number[] {
  const lastStart = currentHashes.length - wanted.length;
  const starts: number[] = [];
  for (let i = 0; i <= lastStart; i += 1) {
    if (wanted.every((hash, j) => currentHashes[i + j] === hash)) starts.push(i + 1);
  }
  return starts;
}

export class ReadGuard {
  private readonly config: ReadGuardConfig;
  private readonly reads = new Map<string, ReadRecord[]>();
  private readonly edits = new Map<string, EditRecord[]>();
  private readonly fileLastUsed = new Map<string, number>();
  private readonly fileIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly consumedReadFiles = new Set<string>();
  private readonly fileTime: FileTime;
  private readonly exemptions = new Set<string>();
  private readonly pendingCreations = new Map<string, { turnIndex: number; writeIndex: number }>();
  private readonly writtenThisSession = new Set<string>();
  private readonly knownPathIndex = new Map<string, string>();
  private readonly unstampedCreationReads = new Set<string>();
  private readonly pendingReads = new Map<string, Set<Promise<void>>>();
  private readonly sessionId: string;
  private readonly sessionStartMs: number;

  constructor(sessionId: string, config: Partial<ReadGuardConfig> = {}) {
    this.sessionId = sessionId;
    this.sessionStartMs = Date.now();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.fileTime = createFileTime(sessionId);
  }

  private key(filePath: string): string {
    return normalizeFilePathLexical(filePath);
  }

  private idleEvictMs(): number {
    const value = Number.parseInt(process.env.CHOCO_PI_LSP_READ_GUARD_IDLE_EVICT_MS ?? "", 10);
    return Number.isSafeInteger(value) && value > 0 ? value : READ_GUARD_IDLE_EVICT_MS_DEFAULT;
  }

  private clearFileTimer(filePath: string): void {
    const timer = this.fileIdleTimers.get(filePath);
    if (timer) clearTimeout(timer);
    this.fileIdleTimers.delete(filePath);
  }

  private evictFile(filePath: string): void {
    this.clearFileTimer(filePath);
    this.reads.delete(filePath);
    this.edits.delete(filePath);
    this.fileLastUsed.delete(filePath);
    this.consumedReadFiles.delete(filePath);
    this.writtenThisSession.delete(filePath);
    for (const [syntacticKey, stored] of this.knownPathIndex) {
      if (stored === filePath) this.knownPathIndex.delete(syntacticKey);
    }
  }

  private touchFile(filePath: string): void {
    const now = Date.now();
    this.fileLastUsed.set(filePath, now);
    this.clearFileTimer(filePath);
    if (this.reads.has(filePath) && !this.consumedReadFiles.has(filePath)) return;
    const stamp = now;
    const timer = setTimeout(() => {
      if (this.fileLastUsed.get(filePath) !== stamp) return;
      if (this.reads.has(filePath) && !this.consumedReadFiles.has(filePath)) return;
      this.evictFile(filePath);
    }, this.idleEvictMs());
    timer.unref?.();
    this.fileIdleTimers.set(filePath, timer);
  }

  private enforceFileCap(): void {
    while (this.reads.size > READ_GUARD_MAX_FILES) {
      const victim = [...this.reads.keys()]
        .filter((filePath) => this.consumedReadFiles.has(filePath))
        .sort((a, b) => (this.fileLastUsed.get(a) ?? 0) - (this.fileLastUsed.get(b) ?? 0))[0];
      if (!victim) break;
      this.evictFile(victim);
    }
    while (this.reads.size > READ_GUARD_MAX_UNCONSUMED_FILES) {
      const victim = [...this.reads.keys()]
        .filter((filePath) => !this.consumedReadFiles.has(filePath))
        .sort((a, b) => (this.fileLastUsed.get(a) ?? 0) - (this.fileLastUsed.get(b) ?? 0))[0];
      if (!victim) break;
      this.evictFile(victim);
    }
  }

  recordRead(record: ReadRecord): void {
    const filePath = this.key(record.filePath);
    this.storeRead(
      record,
      record.lineHashes ??
        captureLineHashes(filePath, record.effectiveOffset, record.effectiveLimit),
    );
    this.fileTime.read(filePath);
  }

  async recordReadAsync(record: ReadRecord): Promise<void> {
    const filePath = this.key(record.filePath);
    const [lineHashes] = await Promise.all([
      record.lineHashes ??
        captureLineHashesAsync(filePath, record.effectiveOffset, record.effectiveLimit),
      this.fileTime.readAsync(filePath),
    ]);
    this.storeRead(record, lineHashes);
  }

  trackPendingRead(filePath: string, recording: Promise<void>): void {
    const key = this.key(filePath);
    const pending = this.pendingReads.get(key) ?? new Set<Promise<void>>();
    this.pendingReads.set(key, pending);
    const settled: Promise<void> = recording
      .catch((cause: unknown) => {
        logReadGuardEvent({
          event: "read_record_failed",
          sessionId: this.sessionId,
          filePath: key,
          metadata: { error: String(cause) },
        });
      })
      .finally(() => {
        pending.delete(settled);
        if (pending.size === 0 && this.pendingReads.get(key) === pending)
          this.pendingReads.delete(key);
      });
    pending.add(settled);
  }

  async settlePendingReads(filePath: string): Promise<void> {
    const pending = this.pendingReads.get(this.key(filePath));
    if (pending !== undefined) await Promise.all(pending);
  }

  private storeRead(record: ReadRecord, lineHashes: Record<number, string> | undefined): void {
    const filePath = this.key(record.filePath);
    this.knownPathIndex.set(normalizeEphemeralMapKey(record.filePath), filePath);
    const storedRecord: ReadRecord = {
      ...record,
      filePath,
      lineHashes,
    };
    const arr = this.reads.get(storedRecord.filePath) ?? [];
    this.consumedReadFiles.delete(storedRecord.filePath);
    arr.push(storedRecord);
    this.reads.set(storedRecord.filePath, arr);
    this.touchFile(storedRecord.filePath);
    this.enforceFileCap();

    logReadGuardEvent({
      event: "read_recorded",
      sessionId: this.sessionId,
      filePath: storedRecord.filePath,
      requestedOffset: storedRecord.requestedOffset,
      requestedLimit: storedRecord.requestedLimit,
      effectiveOffset: storedRecord.effectiveOffset,
      effectiveLimit: storedRecord.effectiveLimit,
      symbol: storedRecord.enclosingSymbol?.name,
      symbolKind: storedRecord.enclosingSymbol?.kind,
      symbolStartLine: storedRecord.enclosingSymbol?.startLine,
      symbolEndLine: storedRecord.enclosingSymbol?.endLine,
      metadata: {
        expandedByLsp: storedRecord.expandedByLsp,
        turnIndex: storedRecord.turnIndex,
        writeIndex: storedRecord.writeIndex,
        readCountForFile: arr.length,
        hashLineCount: Object.keys(storedRecord.lineHashes ?? {}).length,
        ...(storedRecord.source !== undefined && {
          source: storedRecord.source,
        }),
      },
    });
  }

  recordSymbolRead(
    filePath: string,
    symbol: { name: string; kind: string; startLine: number; endLine: number },
    turnIndex: number,
    writeIndex: number,
  ): void {
    this.recordRead(symbolReadRecord(filePath, symbol, turnIndex, writeIndex));
  }

  async recordSymbolReadAsync(
    filePath: string,
    symbol: { name: string; kind: string; startLine: number; endLine: number },
    turnIndex: number,
    writeIndex: number,
  ): Promise<void> {
    await this.recordReadAsync(symbolReadRecord(filePath, symbol, turnIndex, writeIndex));
  }

  async checkEdit(
    filePath: string,
    touchedLines?: LineRange,
    editRanges?: LineRange[],
    options?: CheckEditOptions,
  ): Promise<ReadGuardVerdict> {
    const key = this.key(filePath);
    await this.settlePendingReads(key);
    const file = await this.loadEditFileState(key);
    const verdict = this.checkLoadedEdit({
      filePath: key,
      file,
      touchedLines,
      editRanges,
      options,
      effectiveMode: undefined,
    });
    if (this.unstampedCreationReads.delete(key)) await this.fileTime.readAsync(key);
    return verdict;
  }

  private async loadEditFileState(filePath: string): Promise<EditFileState> {
    const [mtimeMs, content, changedSinceRead] = await Promise.all([
      readMtimeMs(filePath),
      readText(filePath),
      this.fileTime.hasChangedAsync(filePath),
    ]);
    return {
      mtimeMs,
      content,
      lines: content === undefined ? undefined : splitLines(content),
      changedSinceRead,
    };
  }

  private checkLoadedEdit(request: EditCheck): ReadGuardVerdict {
    const { filePath, touchedLines } = request;
    if (this.reads.has(filePath) || this.edits.has(filePath)) this.touchFile(filePath);

    if (this.exemptions.has(filePath)) {
      this.exemptions.delete(filePath);
      return this.allowEdit(filePath, touchedLines, { reasonKind: "manual_exemption" });
    }
    const exemptionMode = this.getExemptionMode(filePath);
    if (exemptionMode === "allow") {
      return this.allowEdit(filePath, touchedLines, {
        reasonKind: "pattern_exemption",
        exemptionMode,
      });
    }

    const check: EditCheck = {
      ...request,
      effectiveMode: exemptionMode === "warn" ? "warn" : undefined,
    };
    const fileReads = this.reads.get(filePath);
    if (!fileReads || fileReads.length === 0) return this.checkUnreadEdit(check);
    const freshness = this.checkReadFreshness(check, fileReads);
    if (freshness.verdict) return freshness.verdict;
    if (!touchedLines) {
      return this.allowEdit(filePath, touchedLines, { reasonKind: "no_line_info" });
    }
    return this.checkEditRanges(check, fileReads, touchedLines, freshness.waiver);
  }

  private allowEdit(
    filePath: string,
    touchedLines: LineRange | undefined,
    metadata: VerdictMetadata,
  ): ReadGuardVerdict {
    const verdict = this.allow();
    this.recordVerdict(filePath, "edit", touchedLines, verdict, metadata);
    return verdict;
  }

  private settleEdit(
    check: EditCheck,
    verdict: ReadGuardVerdict,
    metadata: VerdictMetadata,
  ): ReadGuardVerdict {
    this.recordVerdict(check.filePath, "edit", check.touchedLines, verdict, metadata);
    return verdict;
  }

  private checkUnreadEdit(check: EditCheck): ReadGuardVerdict {
    const { filePath } = check;
    if (this.wasWrittenThisSession(filePath, check.file.mtimeMs)) {
      if (this.storeCreationRead(filePath, check.file.lines, 0, 0)) {
        this.unstampedCreationReads.add(filePath);
      }
      return this.allowEdit(filePath, check.touchedLines, { reasonKind: "session_authored" });
    }
    const verdict = this.blockOrWarn(
      "zero-read",
      `🔄 RETRYABLE — Edit without read\n\nYou are trying to edit \`${filePath}\` but have not read it in this conversation.\n\nRead the file first, then retry the edit: \`read path="${filePath}"\``,
      undefined,
      check.effectiveMode,
    );
    return this.settleEdit(check, verdict, { reasonKind: "zero_read" });
  }

  private checkContentBinding(
    check: EditCheck,
    fileReads: ReadRecord[],
  ): ReadGuardVerdict | undefined {
    const { filePath } = check;
    const lastBoundRead = [...fileReads]
      .reverse()
      .find((read) => read.contentBinding !== undefined);
    if (!lastBoundRead?.contentBinding) return undefined;
    if (contentMatchesBinding(check.file.content, lastBoundRead.contentBinding)) return undefined;
    const verdict = this.blockOrWarn(
      "file-modified",
      `🔄 RETRYABLE — File modified since read\n\nYou last read \`${filePath}\` at ${new Date(lastBoundRead.timestamp).toISOString()}.\nThe file content no longer matches the bridge-recorded read.\n\nYour mental model is out of sync with the actual file content.\nTo proceed:\n  1. Re-read the file: \`read path="${filePath}"\``,
      undefined,
      check.effectiveMode,
    );
    return this.settleEdit(check, verdict, {
      reasonKind: "file_modified",
      lastReadTimestamp: lastBoundRead.timestamp,
      contentBindingMismatch: true,
    });
  }

  private checkReadFreshness(check: EditCheck, fileReads: ReadRecord[]): ReadFreshness {
    const { filePath } = check;
    const waiver: StalenessWaiver = { ignoredOwnEditStaleness: false, ignoredHashStaleness: false };
    const bindingVerdict = this.checkContentBinding(check, fileReads);
    if (bindingVerdict) return { verdict: bindingVerdict, waiver };
    if (!check.file.changedSinceRead) return { waiver };

    const lastRead = fileReads[fileReads.length - 1];
    if (this.canTreatStalenessAsOwnPriorEdit(filePath, lastRead.timestamp)) {
      waiver.ignoredOwnEditStaleness = true;
      return { waiver };
    }
    if (
      this.canIgnoreStalenessByHashes(
        check.file.lines,
        fileReads,
        check.touchedLines,
        check.editRanges,
      )
    ) {
      waiver.ignoredHashStaleness = true;
      return { waiver };
    }
    const verdict = this.blockOrWarn(
      "file-modified",
      `🔄 RETRYABLE — File modified since read\n\nYou last read \`${filePath}\` at ${new Date(lastRead.timestamp).toISOString()}.\nThe file has been modified on disk since then (auto-format, external tool, or previous edit).\n\nYour mental model is out of sync with the actual file content.\nTo proceed:\n  1. Re-read the file: \`read path="${filePath}"\``,
      undefined,
      check.effectiveMode,
    );
    this.settleEdit(check, verdict, {
      reasonKind: "file_modified",
      lastReadTimestamp: lastRead.timestamp,
    });
    return { verdict, waiver };
  }

  private checkEditRanges(
    check: EditCheck,
    fileReads: ReadRecord[],
    touchedLines: LineRange,
    waiver: StalenessWaiver,
  ): ReadGuardVerdict {
    const rangesToCheck = editRangesToCheck(touchedLines, check.editRanges) ?? [touchedLines];
    let viaSymbol = false;
    for (const range of rangesToCheck) {
      const snapshotValidation = this.validateRangeSnapshot(
        check.filePath,
        range,
        check.file.lines,
      );
      const coverage = this.checkCoverage(check.filePath, range);
      if (!coverage.covered) return this.refuseOutOfRange(check, fileReads, range);
      if (snapshotValidation.shouldBlock && !check.options?.skipSnapshotCheck) {
        return this.refuseStaleRange(check, fileReads, range, {
          snapshotValidation,
          waiver,
          rangeCount: rangesToCheck.length,
        });
      }
      if (coverage.viaSymbol) viaSymbol = true;
    }
    return this.allowEdit(check.filePath, touchedLines, {
      reasonKind: viaSymbol ? "symbol_coverage" : "range_coverage",
      viaSymbol,
      ignoredOwnEditStaleness: waiver.ignoredOwnEditStaleness,
      ignoredHashStaleness: waiver.ignoredHashStaleness,
    });
  }

  private refuseOutOfRange(
    check: EditCheck,
    fileReads: ReadRecord[],
    range: LineRange,
  ): ReadGuardVerdict {
    const { filePath } = check;
    const lastRead = fileReads[fileReads.length - 1];
    const [editStart, editEnd] = range;
    const lastReadEnd = lastRead.effectiveOffset + lastRead.effectiveLimit - 1;
    const symbolNote = lastRead.enclosingSymbol
      ? ` (${lastRead.enclosingSymbol.kind} \`${lastRead.enclosingSymbol.name}\`)`
      : "";
    const oldTextResolved = check.options?.oldTextResolved;
    const verdict = this.blockOrWarn(
      "out-of-range",
      `🔄 RETRYABLE — Edit outside read range\n\nYou read \`${filePath}\` lines ${lastRead.effectiveOffset}-${lastReadEnd}${symbolNote}, but your edit touches lines ${editStart}-${editEnd}.\n\nRead the relevant section first, then retry the edit:\n  ${rereadCommand(filePath, range)}`,
      {
        editRange: range,
        readRanges: readRangesOf(fileReads),
        symbolRanges: symbolRangesOf(fileReads),
      },
      oldTextResolved ? "warn" : check.effectiveMode,
    );
    return this.settleEdit(check, verdict, {
      reasonKind: "out_of_range",
      oldTextResolved: oldTextResolved ?? false,
    });
  }

  private refuseStaleRange(
    check: EditCheck,
    fileReads: ReadRecord[],
    range: LineRange,
    staleness: {
      snapshotValidation: ValidateRangeSnapshotResultContract;
      waiver: StalenessWaiver;
      rangeCount: number;
    },
  ): ReadGuardVerdict {
    const { filePath } = check;
    const { snapshotValidation } = staleness;
    const [editStart, editEnd] = range;
    const lastRead = fileReads[fileReads.length - 1];
    const graceActive =
      staleness.waiver.ignoredOwnEditStaleness &&
      Date.now() - lastRead.timestamp < RANGE_STALE_GRACE_MS;
    const relocation = this.findRelocation(filePath, fileReads, range, check.file.lines);
    const relocationNote = relocation
      ? `\n\n📍 The content you read at lines ${relocation.from[0]}-${relocation.from[1]} now appears unchanged at lines ${relocation.to[0]}-${relocation.to[1]} — it shifted position. Re-target your edit to lines ${relocation.to[0]}-${relocation.to[1]}.`
      : "";
    const details = assignOptionalProperties(
      {
        editRange: range,
        readRanges: readRangesOf(fileReads),
        symbolRanges: symbolRangesOf(fileReads),
        snapshot: {
          status: snapshotValidation.status,
          mismatchedLines: snapshotValidation.mismatchedLines,
          missingLines: snapshotValidation.missingLines,
        },
      },
      relocation,
      () => ({ relocation }),
    );
    const verdict = this.blockOrWarn(
      "range-stale",
      `🔄 RETRYABLE — Edit range changed since read\n\nYou are editing \`${filePath}\` lines ${editStart}-${editEnd}, but those lines no longer match the content you read earlier.${relocationNote}\n\nRe-read the relevant section, then retry the edit using the current line range/content:\n  ${rereadCommand(filePath, range)}`,
      details,
      graceActive ? "warn" : check.effectiveMode,
    );
    if (relocation && staleness.rangeCount === 1) verdict.relocation = relocation;
    return this.settleEdit(check, verdict, {
      reasonKind: "range_stale",
      range,
      mismatchedLines: snapshotValidation.mismatchedLines.slice(0, 20),
      graceActive,
      relocatedTo: relocation?.to ?? null,
      relocationAutoApplyOffered: !!verdict.relocation,
    });
  }

  async isNewFile(filePath: string): Promise<boolean> {
    return !(await pathExists(filePath));
  }

  hasKnownPath(filePath: string): boolean {
    const stored = this.knownPathIndex.get(normalizeEphemeralMapKey(filePath));
    return stored !== undefined && (this.reads.has(stored) || this.writtenThisSession.has(stored));
  }

  forgetPath(filePath: string): void {
    const stored = this.knownPathIndex.get(normalizeEphemeralMapKey(filePath));
    this.evictFile(stored ?? this.key(filePath));
  }

  noteCreatedFile(filePath: string, turnIndex: number, writeIndex: number): void {
    this.pendingCreations.set(this.key(filePath), { turnIndex, writeIndex });
  }

  recordWritten(rawFilePath: string): void {
    const filePath = this.key(rawFilePath);
    this.fileTime.read(filePath);
    const creation = this.notePathWritten(rawFilePath);
    if (
      creation &&
      this.storeCreationRead(
        filePath,
        readLinesSync(filePath),
        creation.turnIndex,
        creation.writeIndex,
      )
    ) {
      this.fileTime.read(filePath);
    }
  }

  async recordWrittenAsync(rawFilePath: string): Promise<void> {
    const filePath = this.key(rawFilePath);
    const creation = this.pendingCreations.get(filePath);
    const [, lines] = await Promise.all([
      this.fileTime.readAsync(filePath),
      creation ? readLines(filePath) : undefined,
    ]);
    const pending = this.notePathWritten(rawFilePath);
    if (!pending) return;
    const creationLines = pending === creation ? lines : await readLines(filePath);
    this.storeCreationRead(filePath, creationLines, pending.turnIndex, pending.writeIndex);
  }

  private notePathWritten(
    rawFilePath: string,
  ): { turnIndex: number; writeIndex: number } | undefined {
    const filePath = this.key(rawFilePath);
    this.knownPathIndex.set(normalizeEphemeralMapKey(rawFilePath), filePath);
    this.writtenThisSession.add(filePath);
    if (this.reads.has(filePath)) this.consumedReadFiles.add(filePath);
    this.touchFile(filePath);
    this.enforceFileCap();
    const creation = this.pendingCreations.get(filePath);
    if (creation) this.pendingCreations.delete(filePath);
    return creation;
  }

  addExemption(filePath: string): void {
    this.exemptions.add(this.key(filePath));
    logReadGuardEvent({
      event: "exemption_added",
      sessionId: this.sessionId,
      filePath,
      metadata: {
        source: "lens-allow-edit",
      },
    });
  }

  getSummary(): GetSummaryResultContract {
    let totalEdits = 0;
    let totalBlocks = 0;
    let lspExpansionsHelped = 0;
    const byReason: Record<string, number> = {};
    const byFile: Record<string, { edits: number; blocks: number }> = {};

    for (const [filePath, records] of this.edits) {
      for (const record of records) {
        totalEdits++;
        byFile[filePath] = byFile[filePath] ?? { edits: 0, blocks: 0 };
        byFile[filePath].edits++;

        if (record.verdict === "blocked") {
          totalBlocks++;
          byFile[filePath].blocks++;
        }

        if (record.reason) {
          byReason[record.reason] = (byReason[record.reason] ?? 0) + 1;
        }

        if (record.precedingReads.some((r) => r.expandedByLsp) && record.verdict === "allowed") {
          lspExpansionsHelped++;
        }
      }
    }

    return {
      totalEdits,
      totalBlocks,
      byReason,
      byFile,
      lspExpansionsHelped,
    };
  }

  getReadHistory(filePath: string): ReadRecord[] {
    const key = this.key(filePath);
    if (this.reads.has(key)) this.touchFile(key);
    return this.reads.get(key) ?? [];
  }

  exportState(): PersistedReadGuardState {
    return {
      version: READ_GUARD_STATE_VERSION,
      reads: [...this.reads.entries()].map(([key, records]) => [
        key,
        records.map((record) => ({ ...record })),
      ]),
    };
  }

  importState(state: PersistedReadGuardState | undefined): ImportStateResultContract {
    const result = { imported: 0, dropped: 0 };
    for (const candidate of this.importCandidates(state)) {
      const decision = this.decideImport(candidate, readLinesSync(candidate.filePath));
      for (const record of decision.imported) this.recordRead(record);
      result.imported += decision.imported.length;
      result.dropped += decision.dropped;
    }
    return result;
  }

  async importStateAsync(
    state: PersistedReadGuardState | undefined,
    isCurrent: () => boolean = () => true,
  ): Promise<ImportStateResultContract> {
    const candidates = this.importCandidates(state);
    const decisions = await mapBounded(candidates, FS_FAN_OUT_LIMIT, async (candidate) =>
      this.decideImport(candidate, await readLines(candidate.filePath)),
    );
    const result = { imported: 0, dropped: 0 };
    if (!isCurrent()) return result;
    const importedFiles = candidates
      .filter((_candidate, index) => decisions[index].imported.length > 0)
      .map((candidate) => candidate.filePath);
    await mapBounded(importedFiles, FS_FAN_OUT_LIMIT, (filePath) =>
      this.fileTime.readAsync(filePath),
    );
    if (!isCurrent()) return result;
    for (const decision of decisions) {
      for (const record of decision.imported) this.storeRead(record, record.lineHashes);
      result.imported += decision.imported.length;
      result.dropped += decision.dropped;
    }
    return result;
  }

  private importCandidates(state: PersistedReadGuardState | undefined): ImportCandidate[] {
    if (!state || state.version !== READ_GUARD_STATE_VERSION) return [];
    if (!Array.isArray(state.reads)) return [];
    const candidates: ImportCandidate[] = [];
    for (const entry of state.reads) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [rawPath, records] = entry;
      if (!isString(rawPath)) continue;
      if (!Array.isArray(records) || records.length === 0) continue;
      candidates.push({ filePath: this.key(rawPath), records });
    }
    return candidates;
  }

  private decideImport(
    candidate: ImportCandidate,
    lines: readonly string[] | undefined,
  ): ImportDecision {
    if (!lines) return { imported: [], dropped: candidate.records.length };
    const imported: ReadRecord[] = [];
    for (const record of candidate.records) {
      const rehydrated: ReadRecord = { ...record, filePath: candidate.filePath };
      if (this.readHashesStillMatch(rehydrated, lines)) imported.push(rehydrated);
    }
    return { imported, dropped: candidate.records.length - imported.length };
  }

  getEditHistory(filePath: string): EditRecord[] {
    const key = this.key(filePath);
    if (this.edits.has(key)) this.touchFile(key);
    return this.edits.get(key) ?? [];
  }

  private storeCreationRead(
    filePath: string,
    lines: readonly string[] | undefined,
    turnIndex: number,
    writeIndex: number,
  ): boolean {
    if (!lines || lines.length === 0) return false;
    this.storeRead(
      creationReadRecord(filePath, lines.length, turnIndex, writeIndex),
      lineHashesFromLines(lines, 1, lines.length),
    );
    return true;
  }

  private wasWrittenThisSession(filePath: string, mtimeMs: number | undefined): boolean {
    if (this.writtenThisSession.has(filePath)) return true;
    return mtimeMs !== undefined && mtimeMs >= this.sessionStartMs;
  }

  private canTreatStalenessAsOwnPriorEdit(filePath: string, lastReadTimestamp: number): boolean {
    const edits = this.edits.get(filePath) ?? [];
    const latest = edits.at(-1);
    if (!latest) return false;
    if (latest.verdict !== "allowed" && latest.verdict !== "warned") return false;
    if (latest.timestamp < lastReadTimestamp) return false;
    return Date.now() - latest.timestamp <= OWN_EDIT_STALE_GRACE_MS;
  }

  private canIgnoreStalenessByHashes(
    lines: string[] | undefined,
    reads: ReadRecord[],
    touchedLines?: [number, number],
    editRanges?: [number, number][],
  ): boolean {
    if (!lines) return false;

    const rangesToCheck = editRangesToCheck(touchedLines, editRanges);
    if (!rangesToCheck) {
      const lastRead = reads.at(-1);
      return !!lastRead && this.readHashesStillMatch(lastRead, lines);
    }

    return rangesToCheck.every((range) =>
      reads.some(
        (read) =>
          this.readCoversRange(read, range) && this.readRangeHashesStillMatch(read, lines, range),
      ),
    );
  }

  private readCoversRange(read: ReadRecord, [editStart, editEnd]: [number, number]): boolean {
    const readStart = Math.max(1, read.effectiveOffset - this.config.contextLines);
    const readEnd = read.effectiveOffset + read.effectiveLimit - 1 + this.config.contextLines;
    if (editStart >= readStart && editEnd <= readEnd) return true;
    if (!read.enclosingSymbol) return false;
    return read.enclosingSymbol.startLine <= editStart && read.enclosingSymbol.endLine >= editEnd;
  }

  private validateRangeSnapshot(
    filePath: string,
    range: [number, number],
    lines: readonly string[] | undefined,
  ): ValidateRangeSnapshotResultContract {
    const reads = this.reads.get(filePath) ?? [];
    const candidates = reads.filter((read) => this.readCoversRange(read, range));
    let status: "match" | "mismatch" | "unavailable" = "unavailable";
    let matchingReadIndex = -1;
    let missingLines: number[] = [];
    let mismatchedLines: number[] = [];
    let checkedCandidateCount = 0;
    let unavailableCandidateCount = 0;
    let hashUnavailableCandidateCount = 0;
    let lastMismatchTimestamp = -Infinity;
    let lastUnavailableTimestamp = -Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      const validation = currentLinesMatchReadSnapshot(lines, candidates[i], range);
      if (!validation.checked) {
        unavailableCandidateCount += 1;
        if (readEffectiveRangeCoversRange(candidates[i], range)) {
          hashUnavailableCandidateCount += 1;
        }
        if (status === "unavailable") {
          missingLines = validation.missingLines;
        }
        lastUnavailableTimestamp = Math.max(lastUnavailableTimestamp, candidates[i].timestamp);
        continue;
      }
      checkedCandidateCount += 1;
      if (validation.matches) {
        status = "match";
        matchingReadIndex = i;
        missingLines = [];
        mismatchedLines = [];
        break;
      }
      status = "mismatch";
      missingLines = [];
      mismatchedLines = validation.mismatchedLines;
      lastMismatchTimestamp = Math.max(lastMismatchTimestamp, candidates[i].timestamp);
    }

    const shouldBlock =
      status === "mismatch" &&
      lastUnavailableTimestamp <= lastMismatchTimestamp &&
      checkedCandidateCount > 0 &&
      hashUnavailableCandidateCount === 0;

    logReadGuardEvent({
      event: "range_snapshot_validation",
      sessionId: this.sessionId,
      filePath,
      metadata: {
        range,
        status,
        candidateReadCount: candidates.length,
        checkedCandidateCount,
        unavailableCandidateCount,
        hashUnavailableCandidateCount,
        matchingReadIndex,
        missingLineCount: missingLines.length,
        mismatchedLineCount: mismatchedLines.length,
        missingLines: missingLines.slice(0, 20),
        mismatchedLines: mismatchedLines.slice(0, 20),
        enforced: shouldBlock || status === "match",
      },
    });

    return {
      status,
      matchingReadIndex,
      missingLines,
      mismatchedLines,
      candidateReadCount: candidates.length,
      checkedCandidateCount,
      unavailableCandidateCount,
      shouldBlock,
    };
  }

  private readRangeHashesStillMatch(
    read: ReadRecord,
    lines: readonly string[],
    [startLine, endLine]: [number, number],
  ): boolean {
    const hashes = read.lineHashes ?? {};
    for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
      if (!readRangeCoversLine(read, lineNo) || hashes[lineNo] === undefined) {
        return false;
      }
      if (lineNo < 1 || lineNo > lines.length) return false;
      if (lineContentHash(lines[lineNo - 1] ?? "") !== hashes[lineNo]) {
        return false;
      }
    }
    return true;
  }

  private findRelocation(
    filePath: string,
    reads: ReadRecord[],
    [startLine, endLine]: LineRange,
    lines: readonly string[] | undefined,
  ): RelocationTarget | undefined {
    const span = endLine - startLine + 1;
    if (span < 2) return undefined;
    const wanted = latestReadHashSequence(reads, startLine, endLine);
    if (!wanted) return undefined;
    if (!lines) return undefined;
    const currentHashes = lines.map((line) => lineContentHash(line));
    const newStart = this.pickRelocationStart(filePath, sequenceStarts(currentHashes, wanted), [
      startLine,
      endLine,
    ]);
    if (newStart === undefined || newStart === startLine) return undefined;
    return { from: [startLine, endLine], to: [newStart, newStart + span - 1] };
  }

  private pickRelocationStart(
    filePath: string,
    matchStarts: number[],
    [startLine, endLine]: LineRange,
  ): number | undefined {
    if (matchStarts.length === 1) return matchStarts[0];
    if (matchStarts.length === 0) return undefined;
    const appliedEdits = (this.edits.get(filePath) ?? []).filter(
      (record) => record.verdict !== "blocked",
    ).length;
    const window = Math.min(
      RELOCATION_WINDOW_MAX,
      Math.max(RELOCATION_WINDOW_MIN, appliedEdits * RELOCATION_WINDOW_PER_EDIT),
    );
    const local = matchStarts.filter(
      (start) => start >= startLine - window && start <= endLine + window,
    );
    return local.length === 1 ? local[0] : undefined;
  }

  private readHashesStillMatch(read: ReadRecord, lines: readonly string[]): boolean {
    const entries = Object.entries(read.lineHashes ?? {});
    if (entries.length === 0) return false;
    for (const [lineText, expected] of entries) {
      const lineNo = Number(lineText);
      if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lines.length) {
        return false;
      }
      if (lineContentHash(lines[lineNo - 1] ?? "") !== expected) return false;
    }
    return true;
  }

  private checkCoverage(
    filePath: string,
    touchedLines: [number, number],
  ): CheckCoverageResultContract {
    const [editStart, editEnd] = touchedLines;

    const reads = this.reads.get(filePath) ?? [];

    for (const read of reads) {
      const readStart = Math.max(1, read.effectiveOffset - this.config.contextLines);
      const readEnd = read.effectiveOffset + read.effectiveLimit - 1 + this.config.contextLines;

      if (editStart >= readStart && editEnd <= readEnd) {
        return { covered: true, viaSymbol: false };
      }

      if (read.enclosingSymbol) {
        const symStart = read.enclosingSymbol.startLine;
        const symEnd = read.enclosingSymbol.endLine;
        if (symStart <= editStart && symEnd >= editEnd) {
          return { covered: true, viaSymbol: true };
        }
      }
    }

    const intervals = reads.map((read): [number, number] => [
      Math.max(1, read.effectiveOffset - this.config.contextLines),
      read.effectiveOffset + read.effectiveLimit - 1 + this.config.contextLines,
    ]);

    intervals.sort((a, b) => a[0] - b[0]);

    const merged: Array<[number, number]> = [];
    for (const [s, e] of intervals) {
      if (merged.length > 0 && s <= merged[merged.length - 1][1] + 1) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      } else {
        merged.push([s, e]);
      }
    }

    for (const [s, e] of merged) {
      if (editStart >= s && editEnd <= e) {
        return { covered: true, viaSymbol: false };
      }
    }

    return { covered: false, viaSymbol: false };
  }

  private getExemptionMode(filePath: string): "allow" | "warn" | "block" | null {
    for (const exemption of this.config.exemptions) {
      if (this.matchesPattern(filePath, exemption.pattern)) {
        return exemption.mode;
      }
    }
    return null;
  }

  private matchesPattern(filePath: string, pattern: string): boolean {
    if (pattern.startsWith("*")) {
      const suffix = pattern.slice(1);
      return filePath.endsWith(suffix);
    }
    if (pattern.includes("*")) {
      const regex = new RegExp(
        `^${pattern.replace(/\\/g, "\\\\").replace(/\./g, "\\.").replace(/\*/g, ".*")}$`,
      );
      return regex.test(filePath);
    }
    return filePath === pattern;
  }

  private blockOrWarn(
    _reason: string,
    message: string,
    details?: ReadGuardVerdict["details"],
    overrideMode?: "block" | "warn",
  ): ReadGuardVerdict {
    const mode = overrideMode ?? this.config.mode;
    if (mode === "warn") {
      return { action: "warn", reason: message, details };
    }
    return { action: "block", reason: message, details };
  }

  private allow(): ReadGuardVerdict {
    return { action: "allow" };
  }

  private recordEdit(
    filePath: string,
    tool: "write" | "edit",
    touchedLines: [number, number],
    verdict: ReadGuardVerdict,
  ): void {
    this.touchFile(filePath);
    const arr = this.edits.get(filePath) ?? [];
    arr.push({
      filePath,
      tool,
      touchedLines,
      precedingReads: this.reads.get(filePath) ?? [],
      verdict: mapVerdictAction(verdict.action),
      reason: verdict.reason,
      timestamp: Date.now(),
    });
    this.edits.set(filePath, arr);
  }

  private recordVerdict(
    filePath: string,
    tool: "write" | "edit",
    touchedLines: [number, number] | undefined,
    verdict: ReadGuardVerdict,

    metadata: Record<string, LspDictionaryValue> = {},
  ): void {
    const normalizedTouchedLines = touchedLines ?? [1, 1];
    this.recordEdit(filePath, tool, normalizedTouchedLines, verdict);
    const reads = this.reads.get(filePath) ?? [];
    logReadGuardEvent({
      event: VERDICT_EVENTS[verdict.action],
      sessionId: this.sessionId,
      filePath,
      metadata: {
        tool,
        touchedLines: touchedLines ?? null,
        normalizedTouchedLines,
        readCount: reads.length,
        reads: reads.map((read) => ({
          requestedOffset: read.requestedOffset,
          requestedLimit: read.requestedLimit,
          effectiveOffset: read.effectiveOffset,
          effectiveLimit: read.effectiveLimit,
          expandedByLsp: read.expandedByLsp,
          enclosingSymbol: read.enclosingSymbol ?? null,
          timestamp: read.timestamp,
        })),
        verdictAction: verdict.action,
        details: verdict.details,
        ...metadata,
      },
    });
  }
}

function mapVerdictAction(action: ReadGuardVerdict["action"]): EditRecord["verdict"] {
  if (action === "allow") return "allowed";
  if (action === "block") return "blocked";
  return "warned";
}

export function createReadGuard(sessionId: string, config?: Partial<ReadGuardConfig>): ReadGuard {
  return new ReadGuard(sessionId, config);
}
