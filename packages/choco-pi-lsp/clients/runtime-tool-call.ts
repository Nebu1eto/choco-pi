import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  readObjectProperty,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { callClient, loadBootstrapClients } from "./bootstrap.ts";
import type { CacheManager } from "./cache-manager.ts";
import { recordDegradationOnce } from "./degradation-ledger.ts";
import { detectFileKind } from "./file-kinds.ts";
import { isPathIgnoredByProject } from "./file-utils.ts";
import { evaluateGitGuard, isGitCommitOrPushAttempt } from "./git-guard.ts";
import { normalizeForGuardMatch } from "./host-edit-normalize.ts";
import { retargetReplacementIndentation } from "./indent-retarget.ts";
import { LANGUAGE_POLICY } from "./language-policy.ts";
import type { LSPShutdownOptions } from "./lsp/client.ts";
import { getLSPService } from "./lsp/index.ts";
import {
  findDocumentSymbolAtLine,
  getOpenDocumentSymbols,
  lspSymbolKindName,
  qualifiedLspSymbolName,
} from "./lsp-document-symbols.ts";
import {
  computeTrailingWhitespaceOldTextPatch,
  findUniqueMatchLineRange,
} from "./oldtext-autopatch.ts";
import { applyPartiallyApplicableEdits } from "./partial-edit-apply.ts";
import { pathExists } from "./path-exists.ts";
import {
  type HostPathVariantResolution,
  isExternalOrVendorFile,
  resolveHostToolPath,
  resolveHostToolPathVariantsAsync,
} from "./path-utils.ts";
import { EXPANSION_BUDGET_MS, EXPANSION_LIMIT_LINES, tryExpandRead } from "./read-expansion.ts";
import {
  boundedIndexesForCount,
  createReadGuardEditBatchSummary,
  getReadGuardCorrelationId,
  logReadGuardEvent,
} from "./read-guard-logger.ts";
import {
  countFileLines,
  getTouchedLinesForGuard,
  relocateEditRange,
  tryCorrectIndentationMismatchFromContent,
} from "./read-guard-tool-lines.ts";
import type { ReadRecord } from "./read-guard.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import { agentBehaviorCallbacks, handleToolResult } from "./runtime-tool-result.ts";
import { isToolCallEventType, resolveToolCallCorrelationId } from "./tool-event.ts";
import { getSharedTreeSitterClient } from "./tree-sitter-shared.ts";

const LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS = Math.max(
  0,
  Number.parseInt(
    process.env.CHOCO_PI_LSP_TOOLCALL_NAV_TOUCH_MS ??
      process.env.CHOCO_PI_LSP_LSP_NAV_CLIENT_WAIT_MS ??
      "1500",
    10,
  ) || 1500,
);
const LSP_TOOLCALL_TOUCH_BUDGET_MS = Math.max(
  0,
  Number.parseInt(process.env.CHOCO_PI_LSP_TOOLCALL_TOUCH_MS ?? "750", 10) || 750,
);

function stringInputField(input: LspBoundaryValue, key: string): string | undefined {
  const value = readObjectProperty(input, key);
  return isString(value) ? value : undefined;
}

function getToolCallRawFilePath(toolName: string, event: { input?: unknown }): string | undefined {
  const input = event.input;
  if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
    return stringInputField(input, "path");
  }
  if (toolName === "read") {
    return stringInputField(input, "path") ?? stringInputField(input, "filePath");
  }
  if (toolName === "lsp_navigation") return stringInputField(input, "filePath");
  return undefined;
}

interface EditIndentTarget {
  label: string;
  value: string;
  newText: string | undefined;
  apply: (corrected: string) => void;
  applyNewText: (corrected: string) => void;
}

function editIndentTarget(edit: LspBoundaryValue, label: string): EditIndentTarget | undefined {
  if (!isObjectRecord(edit) || !isString(edit.oldText) || !edit.oldText) return undefined;
  return {
    label,
    value: edit.oldText,
    newText: isString(edit.newText) ? edit.newText : undefined,
    apply: (corrected) => {
      edit.oldText = corrected;
    },
    applyNewText: (corrected) => {
      edit.newText = corrected;
    },
  };
}

function editIndentTargets(input: LspBoundaryValue): EditIndentTarget[] {
  const single = editIndentTarget(input, "oldText");
  if (single) return [single];
  const edits = readObjectProperty(input, "edits");
  if (!Array.isArray(edits)) return [];
  return edits.flatMap((edit, index) => {
    const target = editIndentTarget(edit, `edits[${index}].oldText`);
    return target ? [target] : [];
  });
}

function requestedEditCount(toolName: string, event: LspBoundaryValue): number {
  if (toolName === "write") return 1;
  const edits = readObjectProperty(readObjectProperty(event, "input"), "edits");
  return Array.isArray(edits) ? edits.length : 1;
}

async function resolveToolCallFilePath(
  toolName: string,
  rawFilePath: string | undefined,
  cwd: string | undefined,
  projectRoot: string,
): Promise<HostPathVariantResolution | undefined> {
  if (!rawFilePath) return undefined;
  const baseDir = cwd ?? projectRoot;
  if (toolName === "write") {
    return {
      path: resolveHostToolPath(rawFilePath, baseDir),
      unresolved: false,
      triedVariants: [],
    };
  }
  return resolveHostToolPathVariantsAsync(rawFilePath, baseDir);
}

interface ReadToolInput {
  offset: number | undefined;
  limit: number | undefined;
  applyWindow: (offset: number, limit: number) => void;
}

function getReadToolInput(toolName: string, input: LspBoundaryValue): ReadToolInput | undefined {
  if (toolName !== "read" || !isObjectRecord(input)) return undefined;
  return {
    offset: isFiniteNumber(input.offset) ? input.offset : undefined,
    limit: isFiniteNumber(input.limit) ? input.limit : undefined,
    applyWindow: (offset, limit) => {
      input.offset = offset;
      input.limit = limit;
    },
  };
}

async function getEffectiveReadLimit(
  filePath: string,
  readInput: ReadToolInput | undefined,
): Promise<number | undefined> {
  if (!filePath || !readInput) return undefined;
  const requestedOffset = readInput.offset ?? 1;
  const requestedLimit = readInput.limit;
  return requestedLimit ?? Math.max(1, (await countFileLines(filePath)) - requestedOffset + 1);
}

function isLspCapableFile(filePath: string): boolean {
  const kind = detectFileKind(filePath);
  if (!kind) return false;
  return LANGUAGE_POLICY[kind]?.lspCapable;
}

function shouldSkipLspAutoTouch(filePath: string, projectRoot: string): boolean {
  const normalized = path.resolve(filePath).replace(/\\/g, "/").toLowerCase();
  const base = path.basename(filePath).toLowerCase();

  if (normalized.includes("/.choco-pi-lsp/")) return true;
  if (normalized.includes("/.harness/")) return true;
  if (isExternalOrVendorFile(filePath, projectRoot)) return true;
  if (base === "stdout.jsonl" || base === "stderr.txt" || base === "prompt.txt") {
    return true;
  }
  if (base === "case.json" && normalized.includes("/cases/")) {
    return true;
  }
  return false;
}

function normalizeOldTextForMatch(text: string): string {
  return normalizeForGuardMatch(text);
}

function countTextOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (pos < haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function countOldTextMatches(oldText: string, normalizedContent: string | undefined): number {
  if (normalizedContent === undefined) return 0;
  return countTextOccurrences(normalizedContent, normalizeOldTextForMatch(oldText));
}

function isIndentationOnlyChange(before: string, after: string): boolean {
  const beforeLines = before.replace(/\r\n/g, "\n").split("\n");
  const afterLines = after.replace(/\r\n/g, "\n").split("\n");
  if (beforeLines.length !== afterLines.length) return false;
  return beforeLines.every((line, index) => line.trim() === afterLines[index].trim());
}

function getNewContentFromToolCall(event: LspBoundaryValue): string | undefined {
  const input = readObjectProperty(event, "input");
  if (isToolCallEventType("write", event)) return stringInputField(input, "content");
  if (isToolCallEventType("edit", event)) {
    const edits = readObjectProperty(input, "edits");
    if (!Array.isArray(edits)) return undefined;
    return edits.map((edit) => stringInputField(edit, "newText") ?? "").join("\n");
  }
  return undefined;
}

interface ToolCallEvent {
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  details?: unknown;

  provider?: string;
  model?: string;
  sessionId?: string;
  session?: { id?: string };
}

interface ToolCallCtx {
  cwd?: string;
  ui?: {
    setStatus: (id: string, text: string | undefined) => void;
    theme: {
      fg: (color: "accent" | "success" | "error" | "warning" | "dim", text: string) => string;
    };
  };
}

export interface ToolCallDeps {
  event: ToolCallEvent;
  ctx: ToolCallCtx;
  lensEnabled: boolean;
  getFlag: (name: string) => boolean | string | undefined;
  dbg: (msg: string) => void;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  ensureLSPConfigInitialized: (cwd: string) => Promise<void>;
  updateLspStatus: (
    setStatus: (id: string, text: string | undefined) => void,
    theme: {
      fg: (color: "accent" | "success" | "error" | "warning" | "dim", text: string) => string;
    },
  ) => void;
  resetLSPService: (options?: LSPShutdownOptions) => void;
  getTreeSitterClient?: typeof getSharedTreeSitterClient;
}

interface ToolCallBlock {
  block: true;
  reason?: string;
}

export type ToolCallResult = ToolCallBlock | void;

export type NestedGuardTarget = "read" | "edit" | "write" | "whole-file";

interface EditGuardMode {
  readonly mutableInput: boolean;
  readonly wholeFile: boolean;
}

const NATIVE_EDIT_GUARD: EditGuardMode = { mutableInput: true, wholeFile: false };
const NESTED_EDIT_GUARD: EditGuardMode = { mutableInput: false, wholeFile: false };
const NESTED_WHOLE_FILE_GUARD: EditGuardMode = { mutableInput: false, wholeFile: true };

interface ToolCallRun {
  readonly deps: ToolCallDeps;
  readonly toolName: string;
  readonly filePath: string;
  readonly generation: number;
  readonly correlationId: ReturnType<typeof getReadGuardCorrelationId>;
  readonly requestedEditTotal: number;
  readonly requestedEditIndexes: number[];
}

interface EnclosingSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
}

interface ReadWindow {
  requestedOffset: number;
  requestedLimit: number | undefined;
  effectiveOffset: number;
  effectiveLimit: number | undefined;
  expandedByLsp: boolean;
  enclosingSymbol: EnclosingSymbol | undefined;
}

interface EditTargetSnapshot {
  crlfContent?: string;
  matchNormalizedContent?: string;
}

interface ReadExpansionRequest {
  readInput: ReadToolInput;
  requestedLimit: number;
  client: NonNullable<ReturnType<typeof getSharedTreeSitterClient>>;
}

interface IndentCorrection extends EditIndentTarget {
  corrected: string;
  currentMatchCount: number;
  correctedMatchCount: number;
  indentationOnly: boolean;
}

type ReadExpansion = NonNullable<Awaited<ReturnType<typeof tryExpandRead>>>;
type EditGuardCheck = Awaited<ReturnType<typeof getTouchedLinesForGuard>>;
type PartialApplyOutcome = Awaited<ReturnType<typeof applyPartiallyApplicableEdits>>;
type ReadGuardInstance = RuntimeCoordinator["readGuard"];
type OpenDocumentSymbols = Awaited<ReturnType<typeof getOpenDocumentSymbols>>;
type LocatedSymbol = NonNullable<ReturnType<typeof findDocumentSymbolAtLine>>;
type SymbolAncestor = LocatedSymbol["ancestry"][number];

const AUTO_TOUCH_TOOLS = new Set(["write", "edit", "lsp_navigation"]);

function isCurrentRun(run: ToolCallRun): boolean {
  return run.deps.runtime.isCurrentSession(run.generation);
}

function eventToolName(event: ToolCallEvent | undefined): string {
  return event?.toolName ?? "unknown";
}

function releaseBlockedAttribution(deps: ToolCallDeps): void {
  try {
    const toolCallId = resolveToolCallCorrelationId(deps.event);
    if (toolCallId !== undefined) deps.runtime.takeToolCallAttribution(toolCallId);
  } catch (cleanupError) {
    const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    recordDegradationOnce({
      kind: "tool-call-handler-throw",

      subject: `attribution-cleanup:${eventToolName(deps.event)}`,
      reason,
    });
    try {
      deps.dbg(`tool_call blocked-attribution cleanup threw (block verdict preserved): ${reason}`);
    } catch {}
  }
}

function reportToolCallHandlerThrow(deps: ToolCallDeps, error: LspBoundaryValue): void {
  const toolName = eventToolName(deps.event);
  const reason = error instanceof Error ? error.message : String(error);
  recordDegradationOnce({
    kind: "tool-call-handler-throw",
    subject: toolName,
    reason,
  });
  try {
    deps.dbg(`tool_call handler threw for ${toolName} (degraded, not blocking): ${reason}`);
    if (error instanceof Error && error.stack) {
      deps.dbg(`tool_call handler stack: ${error.stack}`);
    }
  } catch {}
}

export async function handleToolCall(deps: ToolCallDeps): Promise<ToolCallResult> {
  try {
    const result = await handleToolCallImpl(deps);
    if (result?.block) releaseBlockedAttribution(deps);
    return result;
  } catch (error) {
    reportToolCallHandlerThrow(deps, error);
    return undefined;
  }
}

function logToolReadGuardEvent(
  run: ToolCallRun,
  entry: Parameters<typeof logReadGuardEvent>[0],
): void {
  logReadGuardEvent({ ...entry, correlationId: run.correlationId });
}

function logBlockedEditSummary(run: ToolCallRun, source: string): void {
  logToolReadGuardEvent(run, {
    event: "edit_batch_summary",
    filePath: run.filePath,
    metadata: {
      tool: run.toolName,
      source,
      editBatchSummary: createReadGuardEditBatchSummary({
        requestedIndexes: run.requestedEditIndexes,
        requestedTotal: run.requestedEditTotal,
        rejectedReasons: run.requestedEditIndexes.map((index) => ({
          index,
          code: "preflight_blocked" as const,
        })),
        rejectedTotal: run.requestedEditTotal,
        terminalStatus: "blocked",
      }),
    },
  });
}

function gitCommitGuardApplies(deps: ToolCallDeps, toolName: string): boolean {
  return (
    Boolean(deps.getFlag("lens-guard")) && isGitCommitOrPushAttempt(toolName, deps.event.input)
  );
}

async function evaluateGitCommitGuard(deps: ToolCallDeps): Promise<ToolCallBlock | undefined> {
  const { runtime } = deps;
  const guard = await evaluateGitGuard(
    runtime,
    deps.cacheManager,
    deps.ctx.cwd ?? runtime.projectRoot,
  );
  if (!guard.block) return undefined;
  return { block: true, reason: guard.reason };
}

async function resolveTargetPath(
  deps: ToolCallDeps,
  toolName: string,
): Promise<HostPathVariantResolution | undefined> {
  const rawFilePath = getToolCallRawFilePath(toolName, deps.event);
  const resolution = await resolveToolCallFilePath(
    toolName,
    rawFilePath,
    deps.ctx.cwd,
    deps.runtime.projectRoot,
  );
  if (resolution?.variant) {
    deps.dbg(
      `tool_call: path resolved via host ${resolution.variant} variant → ${resolution.path}`,
    );
  }
  return resolution;
}

async function initializeLspConfig(deps: ToolCallDeps, filePath: string | undefined) {
  try {
    const configCwd = filePath
      ? path.dirname(filePath)
      : (deps.ctx.cwd ?? deps.runtime.projectRoot ?? process.cwd());
    await deps.ensureLSPConfigInitialized(configCwd);
  } catch (cfgErr) {
    deps.dbg(`lsp config init failed during tool_call: ${String(cfgErr)}`);
  }
}

function recordUnresolvedPathVariant(
  run: ToolCallRun,
  resolution: HostPathVariantResolution,
): void {
  if (run.toolName === "write" || !resolution.unresolved) return;
  const tried =
    resolution.triedVariants.length > 0
      ? `tried ${resolution.triedVariants.join(", ")}`
      : "no variant differed from the resolved path";
  recordDegradationOnce({
    kind: "path-variant-unresolved",
    subject: run.filePath,
    reason: `${run.toolName}: no file at the resolved path, and none of pi's variants matched (${tried})`,
  });
}

async function admitTarget(
  run: ToolCallRun,
  resolution: HostPathVariantResolution,
  generation: number,
): Promise<boolean> {
  const { deps, toolName, filePath } = run;
  const { runtime } = deps;
  const [targetIgnored, targetExists] = await Promise.all([
    isPathIgnoredByProject(filePath, runtime.projectRoot, false),
    pathExists(filePath),
  ]);
  if (!runtime.isCurrentSession(generation)) return false;
  deps.dbg(`tool_call fired for: ${filePath} (exists: ${targetExists})`);
  const toolCallId = resolveToolCallCorrelationId(deps.event);
  const targetMissing = !targetExists;
  if (toolCallId !== undefined && (toolName === "write" || toolName === "edit")) {
    runtime.recordToolCallAttribution(toolCallId, {
      resolvedPath: filePath,
      skipped: targetIgnored,
      originCwd: deps.ctx.cwd ?? runtime.projectRoot,
    });
  }
  if (targetMissing) {
    recordUnresolvedPathVariant(run, resolution);
    return false;
  }
  if (!targetIgnored) return true;
  deps.dbg(`tool_call: skipping gitignored file ${filePath}`);
  return false;
}

function recordReadWarmOutcome(run: ToolCallRun, clientReady: boolean): void {
  const { runtime } = run.deps;
  const fileName = path.basename(run.filePath);
  if (!clientReady) {
    runtime.clearLspReadWarmState(run.filePath);
    run.deps.dbg(`lsp read warm unavailable: ${fileName} (no LSP client ready)`);
    return;
  }
  runtime.markLspReadWarmCompleted(run.filePath);
  run.deps.dbg(`lsp read warm completed: ${fileName}`);
}

function touchTargetInBackground(run: ToolCallRun): void {
  const { deps, toolName, filePath } = run;
  if (toolName === "read") {
    deps.runtime.markLspReadWarmStarted(filePath);
    deps.dbg(`lsp read warm started: ${path.basename(filePath)}`);
  }
  void touchTargetWithFileContent(run);
}

async function touchTargetWithFileContent(run: ToolCallRun): Promise<void> {
  const { deps, toolName, filePath } = run;
  const { runtime, ctx, updateLspStatus } = deps;
  let fileContent: string;
  try {
    fileContent = await readFile(filePath, "utf-8");
  } catch {
    if (isCurrentRun(run) && toolName === "read") runtime.clearLspReadWarmState(filePath);
    return;
  }
  if (!isCurrentRun(run)) return;
  try {
    const maxClientWaitMs =
      toolName === "lsp_navigation"
        ? LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS
        : LSP_TOOLCALL_TOUCH_BUDGET_MS;
    void getLSPService()
      .touchFile(filePath, fileContent, {
        diagnostics: "none",
        source: `tool_call:${toolName}`,
        clientScope: "primary",
        maxClientWaitMs,
      })
      .then((result) => {
        if (!isCurrentRun(run)) return;
        if (toolName === "read") recordReadWarmOutcome(run, result !== undefined);
        if (ctx.ui) updateLspStatus(ctx.ui.setStatus, ctx.ui.theme);
      })
      .catch((cause: unknown) => {
        if (!isCurrentRun(run)) return;
        if (toolName === "read") runtime.clearLspReadWarmState(filePath);
        deps.dbg(`lsp auto-touch failed for ${filePath}: ${String(cause)}`);
      });
  } catch {
    if (toolName === "read") runtime.clearLspReadWarmState(filePath);
  }
}

function explainSkippedAutoTouch(
  run: ToolCallRun,
  lspCapableFile: boolean,
  lspAutoTouchSkipped: boolean,
): void {
  const fileName = path.basename(run.filePath);
  if (!lspCapableFile) {
    run.deps.dbg(`lsp auto-touch skipped: ${fileName} (file kind not LSP-capable)`);
    return;
  }
  if (lspAutoTouchSkipped) {
    run.deps.dbg(`lsp auto-touch skipped: ${fileName} (internal/support artifact)`);
  }
}

function warmLspForTarget(run: ToolCallRun): void {
  const { deps, toolName, filePath } = run;
  const { runtime } = deps;
  const lspCapableFile = isLspCapableFile(filePath);
  const lspAutoTouchSkipped = shouldSkipLspAutoTouch(filePath, runtime.projectRoot);
  const lspAutoTouchEligible = lspCapableFile && !lspAutoTouchSkipped;
  const shouldWarmReadLsp =
    toolName === "read" && lspAutoTouchEligible && runtime.shouldWarmLspOnRead(filePath);
  const lspEnabled = !deps.getFlag("no-lsp");
  const wantsTouch = AUTO_TOUCH_TOOLS.has(toolName) || shouldWarmReadLsp;
  if (lspEnabled) explainSkippedAutoTouch(run, lspCapableFile, lspAutoTouchSkipped);
  if (toolName === "read" && lspEnabled && !shouldWarmReadLsp) {
    const readSkipReason = lspAutoTouchEligible
      ? "already warming or warmed recently"
      : "file not eligible for LSP warm";
    deps.dbg(`lsp read warm skipped: ${path.basename(filePath)} (${readSkipReason})`);
  }
  if (wantsTouch && lspEnabled && lspAutoTouchEligible) touchTargetInBackground(run);
}

function readExpansionRequest(
  run: ToolCallRun,
  readInput: ReadToolInput | undefined,
  window: ReadWindow,
  isExternalOrVendor: boolean,
): ReadExpansionRequest | undefined {
  const requestedLimit = window.requestedLimit;
  if (run.toolName !== "read" || run.deps.getFlag("no-lsp") || isExternalOrVendor) return undefined;
  if (!readInput || requestedLimit == null || requestedLimit > EXPANSION_LIMIT_LINES) {
    return undefined;
  }
  const client = (run.deps.getTreeSitterClient ?? getSharedTreeSitterClient)();
  return client ? { readInput, requestedLimit, client } : undefined;
}

function symbolLine(entry: SymbolAncestor, edge: "start" | "end"): number {
  return ((entry.range ?? entry.location?.range)?.[edge].line ?? 0) + 1;
}

interface DescribedSymbol {
  symbol: EnclosingSymbol;
  ancestry: ReadExpansion["ancestry"];
  enriched: boolean;
}

function describeEnclosingSymbol(
  expansion: ReadExpansion,
  lspSymbols: OpenDocumentSymbols,
): DescribedSymbol {
  const located = lspSymbols
    ? findDocumentSymbolAtLine(lspSymbols, expansion.enclosingSymbol.startLine)
    : undefined;
  if (!located) {
    return { symbol: expansion.enclosingSymbol, ancestry: expansion.ancestry, enriched: false };
  }
  const symbol = {
    ...expansion.enclosingSymbol,
    name: qualifiedLspSymbolName(located, lspSymbols),
    kind: lspSymbolKindName(located.symbol.kind),
  };
  if (located.ancestry.length === 0) {
    return { symbol, ancestry: expansion.ancestry, enriched: true };
  }
  const ancestry = located.ancestry.map((entry) => ({
    name: entry.name,
    kind: lspSymbolKindName(entry.kind),
    startLine: symbolLine(entry, "start"),
    endLine: symbolLine(entry, "end"),
  }));
  return { symbol, ancestry, enriched: true };
}

async function applyReadExpansion(
  run: ToolCallRun,
  readInput: ReadToolInput,
  window: ReadWindow,
  expansion: ReadExpansion,
  requestedLimit: number,
): Promise<void> {
  const { filePath } = run;
  readInput.applyWindow(expansion.newOffset, expansion.newLimit);
  window.effectiveOffset = expansion.newOffset;
  window.effectiveLimit = expansion.newLimit;
  window.expandedByLsp = true;
  const described = describeEnclosingSymbol(expansion, await getOpenDocumentSymbols(filePath));
  window.enclosingSymbol = described.symbol;
  logToolReadGuardEvent(run, {
    event: "ts_range_expanded",
    sessionId: run.deps.runtime.telemetrySessionId,
    filePath,
    requestedOffset: window.requestedOffset,
    requestedLimit,
    effectiveOffset: expansion.newOffset,
    effectiveLimit: expansion.newLimit,
    symbol: described.symbol.name,
    symbolKind: described.symbol.kind,
    symbolStartLine: expansion.enclosingSymbol.startLine,
    symbolEndLine: expansion.enclosingSymbol.endLine,
    metadata: {
      enriched: described.enriched,
      durationMs: expansion.durationMs,
      budgetMs: EXPANSION_BUDGET_MS,
    },
  });
  const symbolPath = [...(described.ancestry ?? []).map((a) => a.name), described.symbol.name].join(
    " → ",
  );
  run.deps.dbg(
    `ts expanded read: ${path.basename(filePath)} ` +
      `lines ${window.requestedOffset}–${window.requestedOffset + requestedLimit - 1} ` +
      `→ ${symbolPath} ` +
      `(${expansion.newOffset}–${expansion.newOffset + expansion.newLimit - 1})`,
  );
}

async function expandReadToEnclosingSymbol(
  run: ToolCallRun,
  request: ReadExpansionRequest,
  window: ReadWindow,
): Promise<void> {
  const { readInput, requestedLimit, client } = request;
  const totalLines = await countFileLines(run.filePath);
  if (!isCurrentRun(run)) return;
  try {
    const expansion = await tryExpandRead(
      run.filePath,
      window.requestedOffset,
      requestedLimit,
      totalLines,
      client,
    );
    if (expansion) await applyReadExpansion(run, readInput, window, expansion, requestedLimit);
  } catch {}
}

async function recordReadPattern(run: ToolCallRun, window: ReadWindow): Promise<void> {
  const { filePath } = run;
  const { runtime } = run.deps;
  const totalLines = await countFileLines(filePath);
  if (!isCurrentRun(run)) return;
  const deliveredLimit = window.effectiveLimit ?? 1;
  const requestedLimit = window.requestedLimit ?? deliveredLimit;
  logToolReadGuardEvent(run, {
    event: "read_pattern",
    sessionId: runtime.telemetrySessionId,
    filePath,
    requestedOffset: window.requestedOffset,
    requestedLimit,
    effectiveOffset: window.effectiveOffset,
    effectiveLimit: deliveredLimit,
    metadata: {
      totalLines,
      isPartial: window.requestedLimit != null && window.requestedLimit < totalLines,
      fileKind: detectFileKind(filePath) ?? "unknown",
      fractionRead: totalLines > 0 ? Math.round((deliveredLimit / totalLines) * 100) / 100 : 1,
      expandedByTs: window.expandedByLsp,
    },
  });
  await runtime.readGuard.recordReadAsync({
    filePath,
    requestedOffset: window.requestedOffset,
    requestedLimit,
    effectiveOffset: window.effectiveOffset,
    effectiveLimit: deliveredLimit,
    expandedByLsp: window.expandedByLsp,
    enclosingSymbol: window.enclosingSymbol,
    turnIndex: runtime.turnIndex,
    writeIndex: runtime.peekWriteIndex(),
    timestamp: Date.now(),
  });
}

async function finishReadTracking(
  run: ToolCallRun,
  window: ReadWindow,
  isExternalOrVendor: boolean,
): Promise<void> {
  if (run.toolName === "read" && !isExternalOrVendor) await recordReadPattern(run, window);
}

async function trackExpandedRead(
  run: ToolCallRun,
  request: ReadExpansionRequest,
  window: ReadWindow,
  isExternalOrVendor: boolean,
): Promise<void> {
  await expandReadToEnclosingSymbol(run, request, window);
  if (!isCurrentRun(run)) return;
  await finishReadTracking(run, window, isExternalOrVendor);
}

async function trackRead(
  run: ToolCallRun,
  isExternalOrVendor: boolean,
  expandable: boolean,
): Promise<void> {
  if (run.toolName !== "read") return;
  const readInput = getReadToolInput(run.toolName, run.deps.event.input);
  const requestedOffset = readInput?.offset ?? 1;
  const effectiveLimit = await getEffectiveReadLimit(run.filePath, readInput);
  if (!isCurrentRun(run)) return;
  const window: ReadWindow = {
    requestedOffset,
    requestedLimit: readInput?.limit,
    effectiveOffset: requestedOffset,
    effectiveLimit,
    expandedByLsp: false,
    enclosingSymbol: undefined,
  };
  const request = expandable
    ? readExpansionRequest(run, readInput, window, isExternalOrVendor)
    : undefined;
  if (request) {
    await trackExpandedRead(run, request, window, isExternalOrVendor);
    return;
  }
  await finishReadTracking(run, window, isExternalOrVendor);
}

async function captureComplexityBaseline(run: ToolCallRun, isExternalOrVendor: boolean) {
  const { filePath } = run;
  const { runtime } = run.deps;
  const { complexityClient } = await loadBootstrapClients();
  if (isExternalOrVendor) return;
  if (!callClient(complexityClient, (complexity) => complexity.isSupportedFile(filePath))) return;
  if (runtime.complexityBaselines.has(filePath)) return;
  const baseline = await callClient(complexityClient, (complexity) =>
    complexity.analyzeFile(filePath),
  );
  if (!baseline || !isCurrentRun(run)) return;
  runtime.complexityBaselines.set(filePath, baseline);
  const { captureSnapshotAsync } = await import("./metrics-history.ts");
  await captureSnapshotAsync(filePath, {
    maintainabilityIndex: baseline.maintainabilityIndex,
    cognitiveComplexity: baseline.cognitiveComplexity,
    maxNestingDepth: baseline.maxNestingDepth,
    linesOfCode: baseline.linesOfCode,
    maxCyclomatic: baseline.maxCyclomaticComplexity,

    entropy: baseline.codeEntropy,
  });
}

async function readEditTargetSnapshot(filePath: string): Promise<EditTargetSnapshot> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch {
    return {};
  }
  return {
    crlfContent: raw.replace(/\r\n/g, "\n"),
    matchNormalizedContent: normalizeOldTextForMatch(raw),
  };
}

function uniqueMatchRead(
  run: ToolCallRun,
  matchNormalizedContent: string | undefined,
  matchedText: string,
): ReadRecord | undefined {
  const { runtime } = run.deps;
  if (matchNormalizedContent === undefined || !runtime.readGuard) return undefined;
  const range = findUniqueMatchLineRange(matchNormalizedContent, matchedText);
  if (!range) return undefined;
  return {
    filePath: run.filePath,
    requestedOffset: range.startLine,
    requestedLimit: range.endLine - range.startLine + 1,
    effectiveOffset: range.startLine,
    effectiveLimit: range.endLine - range.startLine + 1,
    expandedByLsp: false,
    turnIndex: runtime.turnIndex,
    writeIndex: 0,

    timestamp: Date.now(),
  };
}

function autopatchEscapedOldText(
  run: ToolCallRun,
  entry: EditIndentTarget,
  matchNormalizedContent: string,
): void {
  const { filePath } = run;
  const original = entry.value;
  if (!original.includes("\t") && !original.includes("\n")) return;
  if (countOldTextMatches(original, matchNormalizedContent) !== 0) return;
  const escaped = original.replace(/\t/g, "\\t").replace(/\n/g, "\\n");
  if (escaped === original) return;
  if (countOldTextMatches(escaped, matchNormalizedContent) !== 1) return;
  entry.apply(escaped);
  entry.value = escaped;
  logToolReadGuardEvent(run, {
    event: "oldtext_escape_autopatched",
    sessionId: run.deps.runtime.telemetrySessionId,
    filePath,
    metadata: { tool: "edit", label: entry.label },
  });
}

function autopatchTrailingWhitespace(
  run: ToolCallRun,
  entry: EditIndentTarget,
  crlfContent: string,
  matchNormalizedContent: string | undefined,
): ReadRecord | undefined {
  const patch = computeTrailingWhitespaceOldTextPatch({
    oldText: entry.value,
    newText: entry.newText,
    fileContent: crlfContent,
  });
  if (!patch) return undefined;
  entry.apply(patch.oldText);
  entry.value = patch.oldText;
  const patchedNewText = patch.newText;
  const newTextPatched = patchedNewText !== undefined && patchedNewText !== entry.newText;
  if (newTextPatched) {
    entry.applyNewText(patchedNewText);
    entry.newText = patchedNewText;
  }
  logToolReadGuardEvent(run, {
    event: "oldtext_trailing_ws_autopatched",
    sessionId: run.deps.runtime.telemetrySessionId,
    filePath: run.filePath,
    metadata: {
      tool: "edit",
      label: entry.label,
      removedLineTrailingWhitespace: patch.removedLineTrailingWhitespace,
      removedTrailingEmptyLineCount: patch.removedTrailingEmptyLineCount,
      newTextTrailingEmptyLinesPatched: newTextPatched,
    },
  });
  return uniqueMatchRead(run, matchNormalizedContent, patch.oldText);
}

function indentationCorrections(
  oldTexts: EditIndentTarget[],
  snapshot: EditTargetSnapshot,
): IndentCorrection[] {
  const { crlfContent, matchNormalizedContent } = snapshot;
  if (crlfContent === undefined) return [];
  return oldTexts.flatMap((target) => {
    const corrected = tryCorrectIndentationMismatchFromContent(target.value, crlfContent);
    if (corrected === undefined) return [];
    return [
      {
        label: target.label,
        value: target.value,
        newText: target.newText,
        corrected,
        apply: target.apply,
        applyNewText: target.applyNewText,
        currentMatchCount: countOldTextMatches(target.value, matchNormalizedContent),
        correctedMatchCount: countOldTextMatches(corrected, matchNormalizedContent),
        indentationOnly: isIndentationOnlyChange(target.value, corrected),
      },
    ];
  });
}

function isSafeIndentationCorrection(entry: IndentCorrection): boolean {
  return entry.indentationOnly && entry.currentMatchCount === 0 && entry.correctedMatchCount === 1;
}

function applyIndentationCorrection(
  run: ToolCallRun,
  entry: IndentCorrection,
  matchNormalizedContent: string | undefined,
): ReadRecord | undefined {
  entry.apply(entry.corrected);
  const correctedNewText = entry.newText
    ? retargetReplacementIndentation(entry.newText, entry.value, entry.corrected)
    : undefined;
  if (correctedNewText !== undefined) entry.applyNewText(correctedNewText);
  logToolReadGuardEvent(run, {
    event: "oldtext_indent_autopatched",
    sessionId: run.deps.runtime.telemetrySessionId,
    filePath: run.filePath,
    metadata: {
      tool: "edit",
      label: entry.label,
      correctedMatchCount: entry.correctedMatchCount,
      newTextIndentationPatched: correctedNewText !== undefined,
    },
  });
  return uniqueMatchRead(run, matchNormalizedContent, entry.corrected);
}

async function autopatchEditOldTexts(run: ToolCallRun): Promise<void> {
  const oldTexts = editIndentTargets(readObjectProperty(run.deps.event, "input"));
  const snapshot = await readEditTargetSnapshot(run.filePath);
  if (!isCurrentRun(run)) return;
  const { crlfContent, matchNormalizedContent } = snapshot;
  const matchReads: ReadRecord[] = [];
  if (matchNormalizedContent !== undefined) {
    for (const entry of oldTexts) autopatchEscapedOldText(run, entry, matchNormalizedContent);
  }
  if (crlfContent !== undefined) {
    for (const entry of oldTexts) {
      const read = autopatchTrailingWhitespace(run, entry, crlfContent, matchNormalizedContent);
      if (read) matchReads.push(read);
    }
  }
  for (const entry of indentationCorrections(oldTexts, snapshot)) {
    if (!isSafeIndentationCorrection(entry)) continue;
    const read = applyIndentationCorrection(run, entry, matchNormalizedContent);
    if (read) matchReads.push(read);
  }
  await recordMatchReads(run, matchReads);
}

async function recordMatchReads(run: ToolCallRun, reads: readonly ReadRecord[]): Promise<void> {
  for (const read of reads) {
    const readGuard = run.deps.runtime.readGuard;
    if (!readGuard) return;
    await readGuard.recordReadAsync(read);
    if (!isCurrentRun(run)) return;
  }
}

function pluralEdits(count: number): string {
  return count === 1 ? "edit" : "edits";
}

function textContentOf(item: { type: string; text?: string }): string | undefined {
  return item.type === "text" ? item.text : undefined;
}

async function runPartialApplyPostEdit(run: ToolCallRun): Promise<string | undefined> {
  const { deps, filePath, correlationId } = run;
  const { biomeClient, ruffClient, metricsClient, agentBehaviorClient } =
    await loadBootstrapClients();
  const result = await handleToolResult({
    event: {
      toolName: "write",
      input: { path: filePath },
      details: {
        piLensPartialApply: true,
        readGuardCorrelationId: correlationId,
      },
      content: [],
    },
    getFlag: (name: string) => deps.getFlag(name),
    dbg: deps.dbg,
    runtime: deps.runtime,
    cacheManager: deps.cacheManager,
    biomeClient,
    ruffClient,
    metricsClient,
    resetLSPService: deps.resetLSPService,
    readGuard: deps.runtime.readGuard,
    ...agentBehaviorCallbacks(agentBehaviorClient),
  });
  if (result?.isError) {
    throw new Error("post-edit pipeline rejected synthetic partial apply");
  }
  return result?.content
    ?.map(textContentOf)
    .filter((text): text is string => !!text)
    .join("\n\n");
}

function reportPartialApply(
  run: ToolCallRun,
  partial: PartialApplyOutcome,
  preflightError: string,
): ToolCallBlock {
  logToolReadGuardEvent(run, {
    event: "edit_partial_apply",
    sessionId: run.deps.runtime.telemetrySessionId,
    filePath: run.filePath,
    metadata: {
      appliedCount: partial.appliedCount,
      appliedTotal: partial.appliedTotal,
      appliedIndices: partial.appliedIndices,
      skippedCount: partial.skippedCount ?? 0,
      skippedTotal: partial.skippedTotal ?? 0,
      skippedIndices: partial.skippedIndices ?? "",

      indexesTruncated: partial.indexesTruncated ?? false,
      editBatchSummary: partial.summary,
      routedThroughPostEditPipeline: true,
    },
  });
  let reason = preflightError.replace(
    "🔄 RETRYABLE — Edit target not found",
    `⚠️ PARTIAL APPLY — ${partial.appliedCount} ${pluralEdits(partial.appliedCount)} applied (${partial.appliedIndices})`,
  );
  if (partial.postEditOutput) {
    reason += `\n\nPost-apply analysis:\n${partial.postEditOutput}`;
  }
  return { block: true, reason };
}

async function tryPartialApply(
  run: ToolCallRun,
  check: EditGuardCheck,
  preflightError: string,
): Promise<ToolCallBlock | undefined> {
  const edits = check.partiallyApplicable;
  if (!edits || edits.length === 0) return undefined;
  try {
    const partial = await applyPartiallyApplicableEdits({
      filePath: run.filePath,
      edits,
      summary: check.editBatchSummary,
      correlationId: run.correlationId,
      afterWrite: () => runPartialApplyPostEdit(run),
    });
    if (partial.postEditStatus === "failed") {
      return {
        block: true,
        reason: `${preflightError}\n\nPartial apply pipeline failed after ${partial.appliedCount} ${pluralEdits(partial.appliedCount)} committed.`,
      };
    }
    if (partial.appliedCount > 0) return reportPartialApply(run, partial, preflightError);
  } catch {}
  return undefined;
}

async function blockPreflightFailure(
  run: ToolCallRun,
  check: EditGuardCheck,
  preflightError: string,
  mode: EditGuardMode,
): Promise<ToolCallBlock> {
  const partialBlock = mode.mutableInput
    ? await tryPartialApply(run, check, preflightError)
    : undefined;
  if (partialBlock) return partialBlock;
  if (!check.editBatchSummary) logBlockedEditSummary(run, "preflight");
  return { block: true, reason: preflightError };
}

async function recordRelocatedRead(run: ToolCallRun, to: readonly [number, number]): Promise<void> {
  const { runtime } = run.deps;
  const [toStart, toEnd] = to;
  await runtime.readGuard?.recordReadAsync({
    filePath: run.filePath,
    requestedOffset: toStart,
    requestedLimit: toEnd - toStart + 1,
    effectiveOffset: toStart,
    effectiveLimit: toEnd - toStart + 1,
    expandedByLsp: false,
    turnIndex: runtime.turnIndex,
    writeIndex: 0,
    timestamp: Date.now(),
  });
}

async function applyReadGuardVerdict(
  run: ToolCallRun,
  readGuard: ReadGuardInstance,
  check: EditGuardCheck,
  mode: EditGuardMode,
): Promise<ToolCallBlock | undefined> {
  const verdict =
    readGuard.checkEdit instanceof Function
      ? await readGuard.checkEdit(run.filePath, check.touchedLines, check.editRanges, {
          skipSnapshotCheck: !!check.contentMatchValidated,
          oldTextResolved: !!check.contentMatchValidated,
        })
      : { action: "allow" as const };
  if (!isCurrentRun(run)) return undefined;
  const relocation = verdict.relocation;
  if (
    relocation &&
    mode.mutableInput &&
    relocateEditRange(run.deps.event.input, relocation.from, relocation.to)
  ) {
    await recordRelocatedRead(run, relocation.to);
    if (!isCurrentRun(run)) return undefined;
    logToolReadGuardEvent(run, {
      event: "edit_range_relocated",
      sessionId: run.deps.runtime.telemetrySessionId,
      filePath: run.filePath,
      metadata: { tool: "edit", from: relocation.from, to: relocation.to },
    });
    return undefined;
  }
  if (verdict.action !== "block") return undefined;
  logBlockedEditSummary(run, relocation ? "range_relocated_blocked" : "read_guard_blocked");
  return { block: true, reason: verdict.reason };
}

async function guardEditAgainstReads(
  run: ToolCallRun,
  isExternalOrVendor: boolean,
  mode: EditGuardMode,
): Promise<ToolCallBlock | undefined> {
  const { deps, filePath } = run;
  const readGuard = deps.runtime.readGuard;
  const isExistingFile =
    !(readGuard?.isNewFile instanceof Function) || !(await readGuard.isNewFile(filePath));
  if (!isCurrentRun(run)) return undefined;
  if (!readGuard || !isExistingFile || isExternalOrVendor) return undefined;
  const check: EditGuardCheck = mode.wholeFile
    ? { touchedLines: undefined }
    : await getTouchedLinesForGuard(
        deps.event,
        filePath,
        deps.runtime.telemetrySessionId,
        run.correlationId,
      );
  if (!isCurrentRun(run)) return undefined;
  if (check.preflightError) return blockPreflightFailure(run, check, check.preflightError, mode);
  logToolReadGuardEvent(run, {
    event: "edit_check_started",
    sessionId: deps.runtime.telemetrySessionId,
    filePath,
    metadata: {
      tool: isToolCallEventType("write", deps.event) ? "write" : "edit",
      touchedLines: check.touchedLines ?? null,
      isExistingFile,
    },
  });
  return applyReadGuardVerdict(run, readGuard, check, mode);
}

async function preflightEdit(
  run: ToolCallRun,
  isExternalOrVendor: boolean,
): Promise<ToolCallBlock | undefined> {
  await autopatchEditOldTexts(run);
  if (!isCurrentRun(run)) return undefined;
  if (run.deps.getFlag("no-read-guard")) return undefined;
  return guardEditAgainstReads(run, isExternalOrVendor, NATIVE_EDIT_GUARD);
}

function noteCreatedFile(run: ToolCallRun): void {
  const { runtime } = run.deps;
  if (run.deps.getFlag("no-read-guard")) return;
  runtime.readGuard.noteCreatedFile(run.filePath, runtime.turnIndex, runtime.peekWriteIndex());
}

function mutationKindOf(event: ToolCallEvent): "edit" | "write" | undefined {
  if (isToolCallEventType("edit", event)) return "edit";
  if (isToolCallEventType("write", event)) return "write";
  return undefined;
}

function exportNames(content: string): string[] {
  const exportRe = /export\s+(?:async\s+)?(?:function|class|const|let|type|interface)\s+(\w+)/g;
  return [...content.matchAll(exportRe)].map((match) => match[1]);
}

async function readCurrentFileExports(filePath: string): Promise<Set<string> | undefined> {
  try {
    return new Set(exportNames(await readFile(filePath, "utf-8")));
  } catch {
    return undefined;
  }
}

async function checkDuplicateExports(run: ToolCallRun): Promise<ToolCallBlock | undefined> {
  const { runtime } = run.deps;
  const { filePath } = run;
  if (runtime.cachedExports.size === 0) return undefined;
  const newContent = getNewContentFromToolCall(run.deps.event);
  if (!newContent) return undefined;
  const currentFileExports = await readCurrentFileExports(filePath);
  if (!isCurrentRun(run)) return undefined;
  const dupeWarnings = exportNames(newContent).flatMap((name) => {
    const existingFile = runtime.cachedExports.get(name);
    if (!existingFile || path.resolve(existingFile) === path.resolve(filePath)) return [];
    if (currentFileExports?.has(name)) return [];
    return [`\`${name}\` already exists in ${path.relative(runtime.projectRoot, existingFile)}`];
  });
  if (dupeWarnings.length === 0) return undefined;
  return {
    block: true,
    reason:
      "🔴 STOP - Redefining existing export(s). Import instead:\n" +
      dupeWarnings.map((w) => "  • " + w).join("\n"),
  };
}

async function handleToolCallImpl(deps: ToolCallDeps): Promise<ToolCallBlock | undefined> {
  const { event } = deps;
  const toolName = stringInputField(event, "toolName") ?? "";
  if (!deps.lensEnabled) return undefined;
  const { runtime } = deps;
  const generation = runtime.sessionGeneration;
  if (gitCommitGuardApplies(deps, toolName)) {
    const gitBlock = await evaluateGitCommitGuard(deps);
    if (!runtime.isCurrentSession(generation)) return undefined;
    if (gitBlock) return gitBlock;
  }
  const run = await admitToolCallTarget(deps, toolName, generation);
  if (!run) return undefined;
  return processAdmittedTarget(run, generation);
}

async function admitToolCallTarget(
  deps: ToolCallDeps,
  toolName: string,
  generation: number,
): Promise<ToolCallRun | undefined> {
  const { event, runtime } = deps;
  const requestedEditTotal = requestedEditCount(toolName, event);
  const resolution = await resolveTargetPath(deps, toolName);
  if (!runtime.isCurrentSession(generation)) return undefined;
  if (!deps.getFlag("no-lsp")) {
    await initializeLspConfig(deps, resolution?.path);
    if (!runtime.isCurrentSession(generation)) return undefined;
  }
  if (!resolution?.path) return undefined;
  const run: ToolCallRun = {
    deps,
    toolName,
    filePath: resolution.path,
    generation,
    correlationId: getReadGuardCorrelationId(event),
    requestedEditTotal,
    requestedEditIndexes: boundedIndexesForCount(requestedEditTotal),
  };
  return (await admitTarget(run, resolution, generation)) ? run : undefined;
}

export async function guardNestedToolCall(
  deps: ToolCallDeps,
  target: NestedGuardTarget,
): Promise<ToolCallResult> {
  try {
    return await guardNestedToolCallImpl(deps, target);
  } catch (error) {
    reportToolCallHandlerThrow(deps, error);
    return undefined;
  }
}

async function guardNestedToolCallImpl(
  deps: ToolCallDeps,
  target: NestedGuardTarget,
): Promise<ToolCallBlock | undefined> {
  if (!deps.lensEnabled) return undefined;
  const toolName = stringInputField(deps.event, "toolName") ?? "";
  const run = await admitToolCallTarget(deps, toolName, deps.runtime.sessionGeneration);
  if (!run || !isCurrentRun(run)) return undefined;
  const isExternalOrVendor = isExternalOrVendorFile(run.filePath, deps.runtime.projectRoot);
  if (target === "read") {
    await trackRead(run, isExternalOrVendor, false);
    return undefined;
  }
  if (target === "write") {
    noteCreatedFile(run);
    return undefined;
  }
  if (deps.getFlag("no-read-guard")) return undefined;
  const mode = target === "whole-file" ? NESTED_WHOLE_FILE_GUARD : NESTED_EDIT_GUARD;
  return guardEditAgainstReads(run, isExternalOrVendor, mode);
}

async function processAdmittedTarget(
  run: ToolCallRun,
  generation: number,
): Promise<ToolCallBlock | undefined> {
  const { deps } = run;
  const { event, runtime } = deps;
  const isExternalOrVendor = isExternalOrVendorFile(run.filePath, deps.runtime.projectRoot);
  warmLspForTarget(run);
  await trackRead(run, isExternalOrVendor, true);
  if (!runtime.isCurrentSession(generation)) return undefined;
  await captureComplexityBaseline(run, isExternalOrVendor);
  if (!runtime.isCurrentSession(generation)) return undefined;

  const mutation = mutationKindOf(event);
  if (mutation === "write") noteCreatedFile(run);
  if (mutation === "edit") {
    const editBlock = await preflightEdit(run, isExternalOrVendor);
    if (editBlock) return editBlock;
    if (!runtime.isCurrentSession(generation)) return undefined;
  }
  if (!mutation) return undefined;
  const duplicateExports = await checkDuplicateExports(run);
  if (!runtime.isCurrentSession(generation)) return undefined;
  return duplicateExports;
}
