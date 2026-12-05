import {
  compile,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { isFiniteNumber, type LspBoundaryValue } from "./runtime-guards.ts";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import type { CacheManager, ModifiedRange } from "./cache-manager.ts";
import type { Diagnostic } from "./dispatch/types.ts";
import type { LSPCodeAction, LSPDiagnostic } from "./lsp/client.ts";
import {
  applyWorkspaceEdit,
  isWorkspaceEditEnvelope,
  partialAppliedWorkspaceEdit,
  type AppliedWorkspaceEdit,
} from "./lsp/edits.ts";
import { getLSPService } from "./lsp/index.ts";
import { normalizeMapKey } from "./path-utils.ts";
import { pathExists } from "./path-exists.ts";
import { recordLspMutationBatch, type LspMutationContext } from "./lsp-mutation.ts";
import { toRunnerDisplayPath } from "./dispatch/runner-context.ts";
import { logActionableWarningsEvent } from "./actionable-warnings-logger.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { commitBoundedDurableStoreAsync } from "./durable-store.ts";

export interface ActionableWarningAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  hasEdit: boolean;
  hasCommand: boolean;
  autoFixEligible: boolean;
  skipReason?: string;
}

export interface ActionableWarningRecord {
  id: string;
  filePath: string;
  displayPath: string;
  line?: number;
  column?: number;
  severity: "warning" | "error" | "info" | "hint";
  tool: string;
  source?: string;
  code?: string;
  rule?: string;
  message: string;
  fixSuggestion?: string;
  fixKind?: string;
  autoFixAvailable?: boolean;
  actions: ActionableWarningAction[];
  suppressed: boolean;
  suppressionReason?: string;
  origin: "dispatch" | "lsp" | "merged";
}

export interface ActionableWarningsReport {
  generatedAt: string;
  scope: "turn_delta";
  sessionId: string;
  turnIndex: number;
  projectSeqStart?: number;
  projectSeqEnd?: number;
  deltaOnly: boolean;
  includeLspCodeActions: boolean;
  files: Array<{
    filePath: string;
    displayPath: string;
    fileSeq?: number;
    warnings: ActionableWarningRecord[];
  }>;
  summary: {
    warnings: number;
    unsuppressed: number;
    suppressed: number;
    files: number;
    actions: number;
    autoFixEligible: number;
    byTier?: { warning: number; info: number; hint: number; error: number };
  };
}

const WarningSuppressionEntrySchema = obj(
  {
    status: opt(oneOf(["suppressed", "active", "resolved"])),
    reason: opt(str()),
    firstSeenAt: opt(str()),
    lastSeenAt: opt(str()),
    resolvedAt: opt(str()),
    seenCount: opt(num()),
  },
  { open: true },
);
const isWarningSuppressionEntry = compile(WarningSuppressionEntrySchema).check;

type WarningSuppressionEntry = Static<typeof WarningSuppressionEntrySchema>;

interface WarningStateFile {
  warnings?: Record<string, WarningSuppressionEntry>;
}

const WarningStateFileSchema = obj({ warnings: opt(nullable(map(unknown()))) }, { open: true });
const isWarningStateFile = compile(WarningStateFileSchema).check;

let beforeWarningStateLockForTests: (() => void) | null = null;

export function _setBeforeWarningStateLockForTests(hook: (() => void) | null): void {
  beforeWarningStateLockForTests = hook;
}

function normalizeMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().toLowerCase();
}

function hashText(value: string, length = 10): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function relativeFile(filePath: string, cwd: string): string {
  const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : normalizeMapKey(filePath);
}

export function createActionableWarningId(args: {
  cwd: string;
  filePath: string;
  tool?: string;
  source?: string;
  code?: string | number;
  rule?: string;
  message: string;
  line?: number;
}): string {
  const parts = [
    relativeFile(args.filePath, args.cwd),
    args.tool ?? "",
    args.source ?? "",
    String(args.code ?? ""),
    args.rule ?? "",
    normalizeMessage(args.message),
    String(args.line ?? ""),
  ];
  return `aw:${hashText(parts.join("|"))}`;
}

function actionSafety(action: LSPCodeAction) {
  const kind = action.kind ?? "";
  if (!kind.startsWith("quickfix")) return { eligible: false, reason: "not_quickfix" };
  if (!action.isPreferred) return { eligible: false, reason: "not_preferred" };
  if (!action.edit) return { eligible: false, reason: "no_edit" };
  if (action.command) return { eligible: false, reason: "has_command" };
  return { eligible: true };
}

function serializeAction(action: LSPCodeAction): ActionableWarningAction {
  const safety = actionSafety(action);
  return {
    title: action.title,
    kind: action.kind,
    isPreferred: action.isPreferred,
    hasEdit: Boolean(action.edit),
    hasCommand: Boolean(action.command),
    autoFixEligible: safety.eligible,
    skipReason: safety.reason,
  };
}

type ParsedWarningStateFile = Static<typeof WarningStateFileSchema>;

function validSuppressionEntries(
  warnings: ParsedWarningStateFile["warnings"],
): Record<string, WarningSuppressionEntry> | undefined {
  if (!warnings) return undefined;
  const entries: Record<string, WarningSuppressionEntry> = {};
  for (const [id, entry] of Object.entries(warnings)) {
    if (isWarningSuppressionEntry(entry)) entries[id] = entry;
  }
  return entries;
}

function deserializeSuppressionState(contents: string | undefined): WarningStateFile {
  try {
    const parsed: LspBoundaryValue = JSON.parse(contents ?? "");
    if (!isWarningStateFile(parsed)) return {};
    return { ...parsed, warnings: validSuppressionEntries(parsed.warnings) };
  } catch {
    return {};
  }
}

function warningStatePathIn(dataDir: string): string {
  return path.join(dataDir, "cache", "actionable-warning-state.json");
}

function readSuppressionState(cwd: string): WarningStateFile {
  const statePath = warningStatePathIn(getProjectDataDir(cwd));
  try {
    return deserializeSuppressionState(fs.readFileSync(statePath, "utf8"));
  } catch {
    return {};
  }
}

async function readSuppressionStateAsync(cwd: string): Promise<WarningStateFile> {
  try {
    const statePath = warningStatePathIn(await getProjectDataDirAsync(cwd));
    return deserializeSuppressionState(await fsp.readFile(statePath, "utf8"));
  } catch {
    return {};
  }
}

async function updateWarningState(cwd: string, warnings: ActionableWarningRecord[]): Promise<void> {
  const statePath = warningStatePathIn(await getProjectDataDirAsync(cwd));
  await fsp.mkdir(path.dirname(statePath), { recursive: true });
  const hook = beforeWarningStateLockForTests;
  beforeWarningStateLockForTests = null;
  hook?.();
  await commitBoundedDurableStoreAsync({
    path: statePath,
    deserialize: deserializeSuppressionState,
    merge: (state) => {
      const now = new Date().toISOString();
      state.warnings ??= {};
      for (const warning of warnings) {
        const existing = state.warnings[warning.id] ?? {};
        state.warnings[warning.id] = {
          ...existing,
          status: existing.status ?? "active",
          firstSeenAt: existing.firstSeenAt ?? now,
          lastSeenAt: now,
          seenCount: (existing.seenCount ?? 0) + 1,
        };
      }
      return state;
    },
    serialize: (state) => JSON.stringify(state, null, 2),
    waitMs: 2_000,
    retryMs: 10,
    timeoutMessage: "timed out acquiring actionable warning store lock",
    onContention: "skip-log",
    logContention: () => {
      logActionableWarningsEvent({
        event: "warning_state_write_dropped",
        metadata: { reason: "lock_contention" },
      });
    },
  });
}

interface WarningSuppression {
  suppressed: boolean;
  reason: string | undefined;
}

function suppressionIn(state: WarningStateFile, id: string): WarningSuppression {
  const entry = state.warnings?.[id];
  return {
    suppressed: entry?.status === "suppressed",
    reason: entry?.reason,
  };
}

function dispatchWarningIdentity(
  diagnostic: Diagnostic,
  cwd: string,
): { id: string; filePath: string } | undefined {
  if (diagnostic.semantic !== "warning") return undefined;
  if (diagnostic.severity === "error") return undefined;
  if (!diagnostic.fixable && !diagnostic.fixSuggestion) return undefined;
  const filePath = path.resolve(cwd, diagnostic.filePath);
  const id = createActionableWarningId({
    cwd,
    filePath,
    tool: diagnostic.tool,
    code: diagnostic.code,
    rule: diagnostic.rule,
    message: diagnostic.message,
    line: diagnostic.line,
  });
  return { id, filePath };
}

export function recordFromDispatchDiagnostic(
  diagnostic: Diagnostic,
  cwd: string,
): ActionableWarningRecord | undefined {
  const identity = dispatchWarningIdentity(diagnostic, cwd);
  if (!identity) return undefined;
  const suppression = suppressionIn(readSuppressionState(cwd), identity.id);
  return dispatchWarningRecord(diagnostic, cwd, identity, suppression);
}

export async function recordFromDispatchDiagnosticAsync(
  diagnostic: Diagnostic,
  cwd: string,
): Promise<ActionableWarningRecord | undefined> {
  const identity = dispatchWarningIdentity(diagnostic, cwd);
  if (!identity) return undefined;
  const suppression = suppressionIn(await readSuppressionStateAsync(cwd), identity.id);
  return dispatchWarningRecord(diagnostic, cwd, identity, suppression);
}

function dispatchWarningRecord(
  diagnostic: Diagnostic,
  cwd: string,
  { id, filePath }: { id: string; filePath: string },
  suppression: WarningSuppression,
): ActionableWarningRecord {
  return {
    id,
    filePath,
    displayPath: toRunnerDisplayPath(cwd, filePath),
    line: diagnostic.line,
    column: diagnostic.column,
    severity: diagnostic.severity,
    tool: diagnostic.tool,
    code: diagnostic.code,
    rule: diagnostic.rule,
    message: diagnostic.message,
    fixSuggestion: diagnostic.fixSuggestion,
    fixKind: diagnostic.fixKind,
    autoFixAvailable: diagnostic.autoFixAvailable,
    actions: [],
    suppressed: suppression.suppressed,
    suppressionReason: suppression.reason,
    origin: "dispatch",
  };
}

function lineInModifiedRanges(line: number | undefined, ranges: ModifiedRange[]): boolean {
  if (line === undefined) return true;
  if (ranges.length === 0) return true;
  return ranges.some((range) => line >= range.start - 2 && line <= range.end + 2);
}

async function recordFromLspDiagnostic(
  diag: LSPDiagnostic,
  filePath: string,
  cwd: string,
): Promise<ActionableWarningRecord> {
  const line = diag.range.start.line + 1;
  const column = diag.range.start.character + 1;
  const source = diag.source ?? "lsp";
  const code = diag.code === undefined ? undefined : String(diag.code);
  const id = createActionableWarningId({
    cwd,
    filePath,
    tool: "lsp",
    source,
    code,
    message: diag.message,
    line,
  });
  const suppression = suppressionIn(await readSuppressionStateAsync(cwd), id);
  return {
    id,
    filePath,
    displayPath: toRunnerDisplayPath(cwd, filePath),
    line,
    column,
    severity: "warning",
    tool: "lsp",
    source,
    code,
    rule: code ? `${source}:${code}` : source,
    message: diag.message,
    actions: [],
    suppressed: suppression.suppressed,
    suppressionReason: suppression.reason,
    origin: "lsp",
  };
}

function mergeWarnings(records: ActionableWarningRecord[]): ActionableWarningRecord[] {
  const byId = new Map<string, ActionableWarningRecord>();
  for (const record of records) {
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, { ...record, actions: [...record.actions] });
      continue;
    }
    existing.origin = existing.origin === record.origin ? existing.origin : "merged";
    existing.fixSuggestion ??= record.fixSuggestion;
    existing.fixKind ??= record.fixKind;
    if (existing.autoFixAvailable !== true) existing.autoFixAvailable = record.autoFixAvailable;
    const seenActions = new Set(existing.actions.map((a) => `${a.kind ?? ""}|${a.title}`));
    for (const action of record.actions) {
      const key = `${action.kind ?? ""}|${action.title}`;
      if (!seenActions.has(key)) {
        existing.actions.push(action);
        seenActions.add(key);
      }
    }
  }
  return [...byId.values()].sort(
    (a, b) => a.displayPath.localeCompare(b.displayPath) || (a.line ?? 0) - (b.line ?? 0),
  );
}

interface ActionableWarningsRequest {
  cwd: string;
  sessionId: string;
  turnIndex: number;
  files: string[];
  modifiedRangesByFile: Map<string, ModifiedRange[]>;
  dispatchWarnings: ActionableWarningRecord[];
  includeLspCodeActions: boolean;
  projectSeqStart?: number;
  projectSeqEnd?: number;
  fileSeqByPath?: Map<string, number>;
  deltaOnly?: boolean;
  dbg?: (msg: string) => void;
}

interface WarningCollection {
  readonly request: ActionableWarningsRequest;
  readonly cwd: string;
  readonly lspService: ReturnType<typeof getLSPService>;
  readonly records: ActionableWarningRecord[];
}

interface FileLspDiagnostics {
  readonly diags: LSPDiagnostic[];
  readonly lspSource: "cache" | "fresh";
}

async function readCurrentContent(filePath: string): Promise<string | undefined> {
  if (!(await pathExists(filePath))) return undefined;
  return fsp.readFile(filePath, "utf-8");
}

async function fileLspDiagnostics(
  collection: WarningCollection,
  filePath: string,
): Promise<FileLspDiagnostics | undefined> {
  const { lspService, request } = collection;
  const currentContent = await readCurrentContent(filePath);
  const contentHash =
    currentContent !== undefined
      ? createHash("sha256").update(currentContent).digest("hex")
      : undefined;
  const cached =
    contentHash !== undefined
      ? lspService.getLastKnownDiagnostics(filePath, contentHash)
      : undefined;
  if (cached !== undefined) return { diags: cached, lspSource: "cache" };
  try {
    if (currentContent) await lspService.openFile(filePath, currentContent);
    return { diags: await lspService.getDiagnostics(filePath), lspSource: "fresh" };
  } catch (err) {
    request.dbg?.(`actionable_warnings: LSP diagnostics failed for ${filePath}: ${String(err)}`);
    logActionableWarningsEvent({
      event: "lsp_file_skipped",
      sessionId: request.sessionId,
      filePath,
      metadata: { reason: "lsp_error", error: String(err) },
    });
    return undefined;
  }
}

async function warningWithCodeActions(
  collection: WarningCollection,
  filePath: string,
  diag: LSPDiagnostic,
): Promise<ActionableWarningRecord> {
  const record = await recordFromLspDiagnostic(diag, filePath, collection.cwd);
  try {
    const actions = await collection.lspService.codeAction(
      filePath,
      diag.range.start.line,
      diag.range.start.character,
      diag.range.end.line,
      diag.range.end.character,
    );
    record.actions = actions.map(serializeAction).slice(0, 5);
  } catch (err) {
    collection.request.dbg?.(
      `actionable_warnings: LSP codeAction failed for ${filePath}: ${String(err)}`,
    );
  }
  return record;
}

async function collectLspFileWarnings(collection: WarningCollection, file: string): Promise<void> {
  const { request } = collection;
  const filePath = path.resolve(collection.cwd, file);
  if (!collection.lspService.supportsLSP(filePath)) {
    logActionableWarningsEvent({
      event: "lsp_file_skipped",
      sessionId: request.sessionId,
      filePath,
      metadata: { reason: "no_lsp_support" },
    });
    return;
  }
  const lsp = await fileLspDiagnostics(collection, filePath);
  if (!lsp) return;
  const ranges = request.modifiedRangesByFile.get(normalizeMapKey(filePath)) ?? [];
  const diagsWarning = lsp.diags.filter((d) => d.severity === 2);
  let deltaFiltered = 0;
  let enriched = 0;
  for (const diag of diagsWarning) {
    const line = diag.range.start.line + 1;
    if (request.deltaOnly !== false && !lineInModifiedRanges(line, ranges)) {
      deltaFiltered++;
      continue;
    }
    const record = await warningWithCodeActions(collection, filePath, diag);
    if (record.actions.length === 0) continue;
    collection.records.push(record);
    enriched++;
  }
  logActionableWarningsEvent({
    event: "lsp_file_checked",
    sessionId: request.sessionId,
    filePath,
    metadata: {
      diagsTotal: lsp.diags.length,
      diagsWarning: diagsWarning.length,
      deltaFiltered,
      enriched,
      modifiedRangesCount: ranges.length,
      lspSource: lsp.lspSource,
    },
  });
}

function warningsByFile(
  cwd: string,
  merged: ActionableWarningRecord[],
  fileSeqByPath: Map<string, number> | undefined,
): ActionableWarningsReport["files"] {
  const byFile = new Map<string, ActionableWarningRecord[]>();
  for (const warning of merged) {
    const arr = byFile.get(warning.filePath) ?? [];
    arr.push(warning);
    byFile.set(warning.filePath, arr);
  }
  return [...byFile.entries()].map(([filePath, warnings]) => ({
    filePath,
    displayPath: toRunnerDisplayPath(cwd, filePath),
    fileSeq: fileSeqByPath?.get(normalizeMapKey(filePath)),
    warnings,
  }));
}

function summarizeWarnings(
  merged: ActionableWarningRecord[],
  fileCount: number,
): ActionableWarningsReport["summary"] {
  const allActions = merged.flatMap((warning) => warning.actions);
  const unsuppressed = merged.filter((warning) => !warning.suppressed);
  const countTier = (tier: ActionableWarningRecord["severity"]): number =>
    unsuppressed.filter((warning) => warning.severity === tier).length;
  return {
    warnings: merged.length,
    unsuppressed: unsuppressed.length,
    byTier: {
      error: countTier("error"),
      warning: countTier("warning"),
      info: countTier("info"),
      hint: countTier("hint"),
    },
    suppressed: merged.filter((warning) => warning.suppressed).length,
    files: fileCount,
    actions: allActions.length,
    autoFixEligible: allActions.filter((action) => action.autoFixEligible).length,
  };
}

export async function buildActionableWarningsReport(
  args: ActionableWarningsRequest,
): Promise<ActionableWarningsReport> {
  const cwd = path.resolve(args.cwd);
  const collection: WarningCollection = {
    request: args,
    cwd,
    records: [...args.dispatchWarnings],
    lspService: getLSPService(),
  };

  logActionableWarningsEvent({
    event: "report_started",
    sessionId: args.sessionId,
    metadata: {
      turnIndex: args.turnIndex,
      filesCount: args.files.length,
      dispatchWarningsCount: args.dispatchWarnings.length,
      deltaOnly: args.deltaOnly !== false,
      includeLspCodeActions: args.includeLspCodeActions,
    },
  });

  if (args.includeLspCodeActions) {
    for (const file of args.files) await collectLspFileWarnings(collection, file);
  }

  const merged = mergeWarnings(collection.records);
  await updateWarningState(cwd, merged);
  const files = warningsByFile(cwd, merged, args.fileSeqByPath);
  const summary = summarizeWarnings(merged, files.length);

  logActionableWarningsEvent({
    event: "report_complete",
    sessionId: args.sessionId,
    metadata: { turnIndex: args.turnIndex, summary },
  });

  return {
    generatedAt: new Date().toISOString(),
    scope: "turn_delta",
    sessionId: args.sessionId,
    turnIndex: args.turnIndex,
    projectSeqStart: args.projectSeqStart,
    projectSeqEnd: args.projectSeqEnd,
    deltaOnly: args.deltaOnly !== false,
    includeLspCodeActions: args.includeLspCodeActions,
    files,
    summary,
  };
}

export function writeActionableWarningsReport(
  cacheManager: CacheManager,
  cwd: string,
  report: ActionableWarningsReport,
): void {
  cacheManager.writeCache("actionable-warnings", report, cwd);
}

export function writeActionableWarningsReportAsync(
  cacheManager: CacheManager,
  cwd: string,
  report: ActionableWarningsReport,
): Promise<void> {
  return cacheManager.writeCacheAsync("actionable-warnings", report, cwd);
}

export interface ActionableWarningsHistoryEntry {
  timestamp: string;
  sessionId: string;
  turnIndex: number;
  projectSeq?: number;
  filePath: string;
  displayPath: string;
  fileSeq?: number;
  line?: number;
  column?: number;
  severity: ActionableWarningRecord["severity"];
  tool: string;
  source?: string;
  rule?: string;
  code?: string;
  message: string;
  fixKind?: string;
  autoFixAvailable?: boolean;
  actionCount: number;
  autoFixEligibleActionCount: number;
  suppressed: boolean;
  suppressionReason?: string;
  origin: ActionableWarningRecord["origin"];
  warningId: string;
}

const ACTIONABLE_HISTORY_FILE = "actionable-warnings.jsonl";

export function getActionableWarningsHistoryPath(cwd: string): string {
  return path.join(getProjectDataDir(cwd), ACTIONABLE_HISTORY_FILE);
}

function actionableHistoryLines(report: ActionableWarningsReport): string | undefined {
  const entries: ActionableWarningsHistoryEntry[] = [];
  for (const file of report.files) {
    for (const warning of file.warnings) {
      entries.push({
        timestamp: report.generatedAt,
        sessionId: report.sessionId,
        turnIndex: report.turnIndex,
        projectSeq: report.projectSeqEnd,
        filePath: warning.filePath,
        displayPath: warning.displayPath,
        fileSeq: file.fileSeq,
        line: warning.line,
        column: warning.column,
        severity: warning.severity,
        tool: warning.tool,
        source: warning.source,
        rule: warning.rule,
        code: warning.code,
        message: warning.message,
        fixKind: warning.fixKind,
        autoFixAvailable: warning.autoFixAvailable,
        actionCount: warning.actions.length,
        autoFixEligibleActionCount: warning.actions.filter((action) => action.autoFixEligible)
          .length,
        suppressed: warning.suppressed,
        suppressionReason: warning.suppressionReason,
        origin: warning.origin,
        warningId: warning.id,
      });
    }
  }
  if (entries.length === 0) return undefined;
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

export function appendActionableWarningsHistory(
  cwd: string,
  report: ActionableWarningsReport,
): void {
  const lines = actionableHistoryLines(report);
  if (lines === undefined) return;
  const historyPath = getActionableWarningsHistoryPath(cwd);
  try {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.appendFileSync(historyPath, lines, "utf8");
  } catch {}
}

export async function appendActionableWarningsHistoryAsync(
  cwd: string,
  report: ActionableWarningsReport,
): Promise<void> {
  const lines = actionableHistoryLines(report);
  if (lines === undefined) return;
  try {
    const historyPath = path.join(await getProjectDataDirAsync(cwd), ACTIONABLE_HISTORY_FILE);
    await fsp.mkdir(path.dirname(historyPath), { recursive: true });
    await fsp.appendFile(historyPath, lines, "utf8");
  } catch {}
}

export interface ActionableWarningsAutofixSummary {
  considered: number;
  applied: number;
  changedFiles: string[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface ActionableWarningsFreshnessResult {
  fresh: boolean;
  reason?: string;
  reportProjectSeqEnd?: number;
  currentProjectSeq: number;
  filePath?: string;
  reportFileSeq?: number;
  currentFileSeq?: number;
}

export function checkActionableWarningsReportFresh(args: {
  report: ActionableWarningsReport;
  currentProjectSeq: number;
  getFileSeq?: (filePath: string) => number;
}): ActionableWarningsFreshnessResult {
  const reportProjectSeqEnd = args.report.projectSeqEnd;
  if (!isFiniteNumber(reportProjectSeqEnd)) {
    return {
      fresh: false,
      reason: "missing_project_seq",
      currentProjectSeq: args.currentProjectSeq,
    };
  }
  if (reportProjectSeqEnd !== args.currentProjectSeq) {
    return {
      fresh: false,
      reason: "project_seq_mismatch",
      reportProjectSeqEnd,
      currentProjectSeq: args.currentProjectSeq,
    };
  }
  if (args.getFileSeq) {
    for (const file of args.report.files) {
      if (!isFiniteNumber(file.fileSeq)) continue;
      const currentFileSeq = args.getFileSeq(file.filePath);
      if (currentFileSeq !== file.fileSeq) {
        return {
          fresh: false,
          reason: "file_seq_mismatch",
          reportProjectSeqEnd,
          currentProjectSeq: args.currentProjectSeq,
          filePath: file.filePath,
          reportFileSeq: file.fileSeq,
          currentFileSeq,
        };
      }
    }
  }
  return {
    fresh: true,
    reportProjectSeqEnd,
    currentProjectSeq: args.currentProjectSeq,
  };
}

type LspService = ReturnType<typeof getLSPService>;

interface AutofixArgs {
  cwd: string;
  report: ActionableWarningsReport;
  maxFixes?: number;
  dbg?: (msg: string) => void;
  mutationContext?: LspMutationContext;
}

interface AutofixRun {
  summary: ActionableWarningsAutofixSummary;
  changedFiles: Set<string>;
  appliedResults: AppliedWorkspaceEdit[];
  failedCount: number;
}

type WarningActionOutcome = { skipReason: string } | { applied: AppliedWorkspaceEdit };

export async function applyConservativeActionableWarningFixes(
  args: AutofixArgs,
): Promise<ActionableWarningsAutofixSummary> {
  const run: AutofixRun = {
    summary: { considered: 0, applied: 0, changedFiles: [], skipped: [] },
    changedFiles: new Set<string>(),
    appliedResults: [],
    failedCount: 0,
  };
  const lspService = getLSPService();
  const maxFixes = Math.max(0, args.maxFixes ?? 5);
  for (const warning of args.report.files.flatMap((file) => file.warnings)) {
    if (run.summary.applied >= maxFixes) break;
    await autofixWarning(run, warning, lspService, args);
  }
  run.summary.changedFiles = [...run.changedFiles];
  recordAutofixBatch(run, args.mutationContext);
  return run.summary;
}

type AutofixTarget = { skipReason: string } | { line: number; character: number };

function autofixTarget(warning: ActionableWarningRecord, lspService: LspService): AutofixTarget {
  if (!warning.line || !warning.column) return { skipReason: "missing_position" };
  if (!lspService.supportsLSP(warning.filePath)) return { skipReason: "no_lsp" };
  return { line: warning.line - 1, character: warning.column - 1 };
}

async function autofixWarning(
  run: AutofixRun,
  warning: ActionableWarningRecord,
  lspService: LspService,
  args: AutofixArgs,
): Promise<void> {
  if (warning.suppressed) return;
  const eligibleActions = warning.actions.filter((action) => action.autoFixEligible);
  if (eligibleActions.length !== 1) {
    if (eligibleActions.length > 1) {
      run.summary.skipped.push({ id: warning.id, reason: "multiple_eligible_actions" });
    }
    return;
  }
  run.summary.considered++;
  const target = autofixTarget(warning, lspService);
  if ("skipReason" in target) {
    run.summary.skipped.push({ id: warning.id, reason: target.skipReason });
    return;
  }
  try {
    const outcome = await applyWarningAction(warning, target, eligibleActions[0]?.title, {
      lspService,
      args,
    });
    if ("skipReason" in outcome) {
      run.summary.skipped.push({ id: warning.id, reason: outcome.skipReason });
      return;
    }
    recordAppliedEdit(run, outcome.applied);
    run.summary.applied++;
  } catch (err) {
    recordAutofixFailure(run, warning, err, args.dbg);
  }
}

async function applyWarningAction(
  warning: ActionableWarningRecord,
  position: { line: number; character: number },
  title: string | undefined,
  { lspService, args }: { lspService: LspService; args: AutofixArgs },
): Promise<WarningActionOutcome> {
  const content = await readCurrentContent(warning.filePath);
  if (content) await lspService.openFile(warning.filePath, content);
  const { line, character } = position;
  const actions = await lspService.codeAction(warning.filePath, line, character, line, character);
  const selected = actions.find((action) => action.title === title);
  if (!selected) return { skipReason: "action_not_found" };
  const safety = actionSafety(selected);
  if (!safety.eligible) return { skipReason: safety.reason ?? "not_safe" };
  if (!isWorkspaceEditEnvelope(selected.edit)) {
    throw new Error("selected quickfix edit is not a workspace edit");
  }
  const applied = await applyWorkspaceEdit(
    selected.edit,
    args.cwd,
    args.mutationContext
      ? { mutationContext: { ...args.mutationContext, emitSummary: false } }
      : undefined,
  );
  return { applied };
}

function recordAppliedEdit(run: AutofixRun, applied: AppliedWorkspaceEdit): void {
  run.appliedResults.push(applied);
  for (const changedFile of applied.files) run.changedFiles.add(changedFile);
}

function recordAutofixFailure(
  run: AutofixRun,
  warning: ActionableWarningRecord,
  cause: unknown,
  dbg: ((msg: string) => void) | undefined,
): void {
  run.failedCount++;
  const partial = partialAppliedWorkspaceEdit(cause);
  if (partial) recordAppliedEdit(run, partial);
  const message = cause instanceof Error ? cause.message : String(cause);
  dbg?.(`actionable_warnings_autofix failed for ${warning.id}: ${message}`);
  run.summary.skipped.push({ id: warning.id, reason: "apply_failed" });
}

function autofixBatchStatus(run: AutofixRun): "failed" | "success" | "skipped" {
  if (run.failedCount > 0) return "failed";
  return run.appliedResults.length > 0 ? "success" : "skipped";
}

function recordAutofixBatch(
  run: AutofixRun,
  mutationContext: LspMutationContext | undefined,
): void {
  if (!mutationContext) return;
  if (run.summary.considered === 0 && run.appliedResults.length === 0) return;
  recordLspMutationBatch(mutationContext, {
    results: run.appliedResults,
    considered: run.summary.considered,
    completed: run.summary.applied,
    failedCount: run.failedCount,
    status: autofixBatchStatus(run),
    bookkeep: false,
  });
}

export function formatActionableWarningsAdvisory(
  report: ActionableWarningsReport,
): string | undefined {
  if (report.summary.unsuppressed === 0) return undefined;
  const files = report.files.filter((file) => file.warnings.some((warning) => !warning.suppressed));
  const fileList = files
    .slice(0, 5)
    .map(
      (file) =>
        `  ${file.displayPath}: ${file.warnings.filter((warning) => !warning.suppressed).length}`,
    )
    .join("\n");
  const more = files.length > 5 ? `\n  ... and ${files.length - 5} more file(s)` : "";
  const safe =
    report.summary.autoFixEligible > 0
      ? ` ${report.summary.autoFixEligible} appear to have conservative preferred quickfixes.`
      : "";
  const byTier = report.summary.byTier;
  const quiet = byTier ? byTier.hint + byTier.info : 0;
  const tierLine =
    quiet > 0
      ? `${quiet} of those are hint/info tier — style opinions, worth fixing only while you are already in that code.`
      : undefined;
  return [
    `🟡 Fixable warnings introduced this turn: ${report.summary.unsuppressed}.${safe}`,
    tierLine,
    `Details written to .choco-pi-lsp/cache/actionable-warnings.json`,
    fileList ? `Files:\n${fileList}${more}` : undefined,
    "If continuing in these files, read that JSON and resolve warnings that are safe and relevant. Do not apply broad refactors unless requested.",
  ]
    .filter(Boolean)
    .join("\n");
}
