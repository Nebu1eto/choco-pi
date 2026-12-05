import { arr, bool, lit, obj, opt, str, union, compile } from "@earendil-works/pi-schema";
import { getDiagnosticLogger, type LogContext } from "../diagnostic-logger.ts";
import type { FileKind } from "../file-kinds.ts";
import { detectFileKind } from "../file-kinds.ts";
import { getLspCapableKinds, getPrimaryDispatchGroup } from "../language-policy.ts";
import { formatSlopScoreSummary, type SlopScoreSummary } from "../session-summary.ts";
import {
  clearCoverageNoticeState,
  clearLatencyReports,
  createDispatchContext,
  type DispatchFileInputs,
  type DispatchContextOptions,
  type DispatchLatencyReport,
  dispatchForFile,
  loadDispatchProjectConfig,
  formatLatencyReport,
  getLatencyReports,
  loadDispatchFileInputs,
  type RunnerLatency,
  RunnerRegistry,
  type RunnerResultSink,
} from "./dispatcher.ts";
import { FactStore } from "./fact-store.ts";
import { TOOL_PLANS } from "./plan.ts";
import type {
  DispatchContext,
  DispatchResult,
  ModifiedRange,
  PiAgentAPI,
  RunnerGroup,
  RunnerResult,
} from "./types.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export type { DispatchLatencyReport, RunnerLatency };
export { clearLatencyReports, formatLatencyReport, getLatencyReports };

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  CASCADE_NEIGHBOUR_BUDGET,
  type CascadeBudgetZone,
  deriveCascadeNeighbourBudget,
} from "../cascade-budget.ts";
import { formatCascadeNeighborDiagnosticsAsync } from "../cascade-format.ts";
import { logCascade } from "../cascade-logger.ts";
import type { CascadeResult, CascadeRun, CascadeSkipReason } from "../cascade-types.ts";
import { getDiagnosticTracker } from "../diagnostic-tracker.ts";
import {
  classifyCascadeWaitTier,
  isTierAwareCascadeEnabled,
  recordOutstandingCascadeTouch,
} from "../lsp/cascade-tier.ts";
import {
  type BoundToCurrentDisk,
  type TouchFileResult,
  bindingStateLabel,
  touchCoverageGap,
} from "../lsp/diagnostic-binding.ts";
import { getServersForFileWithConfig } from "../lsp/config.ts";
import { getLSPService } from "../lsp/index.ts";
import {
  isExternalOrVendorFile,
  normalizeFilePathAsync,
  normalizeFilePathLexical,
} from "../path-utils.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { findIgnoredProjectFiles } from "../file-utils.ts";
import {
  resetAstGrepNapiLoadState,
  resetAstGrepUnsupportedLanguageLog,
} from "./runners/ast-grep-napi.ts";
import { resetTreeSitterClientLoadState } from "../tree-sitter-shared.ts";
import { isTestRoleCollateral } from "../collateral-test-role.ts";
import {
  clearReviewGraphWorkspaceCache,
  getGraphBuildInfoForGraph,
  getGraphImportChanges,
  graphBuildInfoIsTrustworthy,
} from "../review-graph/builder.ts";
import {
  buildReverseDependencyIndexFromGraph,
  getAffectedFilesFromIndex,
  patchReverseDependencyIndex,
  writeReverseDependencyIndexToSnapshotAsync,
  type ReverseDependencyIndex,
} from "../reverse-deps.ts";
import {
  buildOrUpdateGraph,
  computeImpactCascade,
  computeTransitiveImpact,
  formatImpactCascade,
} from "../review-graph/service.ts";
import { clearModuleGraphCache } from "../review-graph/workspace-modules.ts";
import { releaseWorkspaceTopologyIdleTimers } from "../workspace-topology.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "../idle-timer-release.ts";
import { RUNTIME_CONFIG } from "../runtime-config.ts";
import { findCompiledClassesDirAsync, hasJavaBuildDescriptorAsync } from "../tool-policy.ts";
import {
  removeWordIndexDocument,
  updateWordIndexDocument,
  WORD_INDEX_MAX_BYTES,
  type WordIndex,
} from "../word-index.ts";
import { reconcileCascadeNeighborLspErrors } from "../widget-state.ts";
import { findAuxiliaryProfileForSource } from "./auxiliary-lsp.ts";
import { registerProvider, runProviders } from "./fact-runner.ts";
import { commentFactProvider } from "./facts/comment-facts.ts";
import { fileContentProvider } from "./facts/file-content.ts";
import { functionFactProvider } from "./facts/function-facts.ts";
import { importFactProvider } from "./facts/import-facts.ts";
import { tryCatchFactProvider } from "./facts/try-catch-facts.ts";
import { filterExistingPaths } from "./path-probes.ts";
import { resolveRunnerPathAsync, toRunnerDisplayPathAsync } from "./runner-context.ts";
import { pathExists } from "../path-exists.ts";
import { registerDefaultRunners } from "./runners/index.ts";
import { convertLspDiagnostics } from "./utils/lsp-diagnostics.ts";

registerProvider(fileContentProvider);
registerProvider(tryCatchFactProvider);
registerProvider(functionFactProvider);
registerProvider(commentFactProvider);
registerProvider(importFactProvider);

import { registerRule } from "./fact-rule-runner.ts";
import { asyncNoiseRule } from "./rules/async-noise.ts";
import { asyncUnnecessaryWrapperRule } from "./rules/async-unnecessary-wrapper.ts";
import { corsWildcardRule } from "./rules/cors-wildcard.ts";
import { errorObscuringRule } from "./rules/error-obscuring.ts";
import { errorSwallowingRule } from "./rules/error-swallowing.ts";
import { highComplexityRule } from "./rules/high-complexity.ts";
import { highFanOutRule } from "./rules/high-fan-out.ts";
import { highImportCouplingRule } from "./rules/high-import-coupling.ts";
import { missingErrorPropagationRule } from "./rules/missing-error-propagation.ts";
import { commentedCredentialsRule } from "./rules/no-commented-credentials.ts";
import { passThroughWrappersRule } from "./rules/pass-through-wrappers.ts";
import { placeholderCommentsRule } from "./rules/placeholder-comments.ts";
import { unsafeBoundaryRule } from "./rules/unsafe-boundary.ts";
import { loadPiLensProjectConfig, type PiLensProjectConfig } from "../project-lsp-config.ts";

registerRule(errorObscuringRule);
registerRule(errorSwallowingRule);
registerRule(asyncNoiseRule);
registerRule(passThroughWrappersRule);
registerRule(placeholderCommentsRule);
registerRule(highComplexityRule);
registerRule(unsafeBoundaryRule);
registerRule(asyncUnnecessaryWrapperRule);
registerRule(missingErrorPropagationRule);
registerRule(highFanOutRule);
registerRule(highImportCouplingRule);
registerRule(corsWildcardRule);
registerRule(commentedCredentialsRule);

export function applyProjectLensConfig(cwd: string): PiLensProjectConfig {
  return loadPiLensProjectConfig(cwd);
}

const sessionFacts = new FactStore();
let dispatchSessionEpoch = 0;

function captureDispatchOwner(): () => boolean {
  const epoch = dispatchSessionEpoch;
  return () => epoch === dispatchSessionEpoch;
}

function emptyDispatchResult(): DispatchResult {
  return {
    diagnostics: [],
    blockers: [],
    warnings: [],
    baselineWarningCount: 0,
    fixed: [],
    resolvedCount: 0,
    output: "",
    blockerOutput: "",
    hasBlockers: false,
  };
}

interface SessionDispatchRequest {
  filePath: string;
  cwd: string;
  pi: PiAgentAPI;
  options: Omit<DispatchContextOptions, keyof DispatchFileInputs> & { projectRoot?: string };
}

async function loadSessionDispatchContext(
  request: SessionDispatchRequest,
  isCurrent: () => boolean,
): Promise<DispatchContext | undefined> {
  const { filePath, cwd, pi, options } = request;
  const { projectRoot, ...contextOptions } = options;
  await loadDispatchProjectConfig(filePath, cwd, projectRoot);
  if (!isCurrent()) return undefined;
  const inputs = await loadDispatchFileInputs(filePath, cwd, projectRoot);
  if (!isCurrent()) return undefined;
  return createDispatchContext(pi, sessionFacts, { ...contextOptions, ...inputs });
}
const cascadeDiagnosticBaselines = new Map<string, import("./types.ts").Diagnostic[]>();
const sessionRunnerRegistry = new RunnerRegistry();
registerDefaultRunners(sessionRunnerRegistry);
const LSP_CAPABLE_KINDS = new Set<FileKind>(getLspCapableKinds());
const FACT_RULE_IDS = new Set([
  "error-obscuring",
  "error-swallowing",
  "async-noise",
  "pass-through-wrappers",
  "placeholder-comments",
  "high-complexity",
  "unsafe-boundary",
  "async-unnecessary-wrapper",
  "missing-error-propagation",
  "high-fan-out",
  "commented-out-code",
  "duplicate-string-literal",
  "function-in-loop",
  "cors-wildcard",
  "dynamic-regexp",
  "max-switch-cases",
  "no-commented-credentials",
  "no-boolean-params",
  "high-import-coupling",
  "no-complex-conditionals",
]);
const sessionSlopRuleCounts = new Map<string, number>();
let sessionSlopDiagnosticCount = 0;
let sessionWrittenLineCount = 0;

const astGrepWarnDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const AST_GREP_WARN_DEBOUNCE_MS = 2000;

function scheduleAstGrepWarningScan(
  filePath: string,
  cwd: string,
  pi: PiAgentAPI,
  logContext: LogContext,
): void {
  const existing = astGrepWarnDebounceTimers.get(filePath);
  if (existing) clearTimeout(existing);
  const isCurrent = captureDispatchOwner();

  const runScan = async (): Promise<void> => {
    astGrepWarnDebounceTimers.delete(filePath);
    try {
      const ctx = await loadSessionDispatchContext(
        { filePath, cwd, pi, options: { blockingOnly: false } },
        isCurrent,
      );
      if (ctx?.kind !== "jsts") return;

      const group: RunnerGroup = {
        mode: "all",
        runnerIds: ["ast-grep"],
        filterKinds: ["jsts"],
      };
      const result = await dispatchForFile(ctx, [group], sessionRunnerRegistry);
      if (!isCurrent() || result.diagnostics.length === 0) return;

      const logger = getDiagnosticLogger();
      for (const d of result.diagnostics) {
        logger.logCaught(d, logContext, false);
      }
    } catch {}
  };
  const timer = setTimeout(() => {
    void runScan();
  }, AST_GREP_WARN_DEBOUNCE_MS);

  astGrepWarnDebounceTimers.set(filePath, timer);
}

function resetSessionSlopScore(): void {
  sessionSlopRuleCounts.clear();
  sessionSlopDiagnosticCount = 0;
  sessionWrittenLineCount = 0;
}

function detectFactRuleId(diagnostic: {
  id?: string;
  rule?: string;
  tool?: string;
}): string | undefined {
  if (diagnostic.rule && FACT_RULE_IDS.has(diagnostic.rule)) {
    return diagnostic.rule;
  }
  if (diagnostic.tool && FACT_RULE_IDS.has(diagnostic.tool)) {
    return diagnostic.tool;
  }
  if (diagnostic.id) {
    const prefix = diagnostic.id.split(":", 1)[0];
    if (FACT_RULE_IDS.has(prefix)) {
      return prefix;
    }
  }
  return undefined;
}

function trackSessionSlopStats(
  ctx: Awaited<ReturnType<typeof createDispatchContext>>,
  diagnostics: DispatchResult["diagnostics"],
): void {
  const lineCount = ctx.facts.getFileFact(ctx.filePath, "file.lineCount");
  if (lineCount !== undefined && Number.isFinite(lineCount) && lineCount > 0) {
    sessionWrittenLineCount += lineCount;
  }

  for (const diagnostic of diagnostics) {
    const ruleId = detectFactRuleId(diagnostic);
    if (!ruleId) continue;
    sessionSlopDiagnosticCount += 1;
    sessionSlopRuleCounts.set(ruleId, (sessionSlopRuleCounts.get(ruleId) ?? 0) + 1);
  }
}

export function getDispatchSlopScoreSummary(): SlopScoreSummary | undefined {
  if (sessionSlopDiagnosticCount === 0 || sessionWrittenLineCount <= 0) {
    return undefined;
  }

  const totalKlocWritten = sessionWrittenLineCount / 1000;
  const ruleCounts = [...sessionSlopRuleCounts.entries()]
    .map(([ruleId, count]) => ({ ruleId, count }))
    .sort((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId));

  return {
    totalRuleDiagnostics: sessionSlopDiagnosticCount,
    totalKlocWritten,
    scorePerKloc: sessionSlopDiagnosticCount / totalKlocWritten,
    ruleCounts,
  };
}

export function getDispatchSlopScoreLine(): string {
  const summary = getDispatchSlopScoreSummary();
  if (!summary) return "";
  return formatSlopScoreSummary(summary);
}

const SPOTBUGS_SUPPORTED_KINDS = new Set<FileKind>(["java", "kotlin"]);

async function withSpotbugsGroup(
  kind: FileKind,
  groups: RunnerGroup[],
  ctx: Awaited<ReturnType<typeof createDispatchContext>>,
): Promise<RunnerGroup[]> {
  if (!SPOTBUGS_SUPPORTED_KINDS.has(kind)) return groups;
  if (!ctx.pi.getFlag("lens-spotbugs")) return groups;
  if (
    !(await hasJavaBuildDescriptorAsync(ctx.cwd)) ||
    !(await findCompiledClassesDirAsync(ctx.cwd))
  ) {
    return groups;
  }
  if (groups.some((group) => group.runnerIds.includes("spotbugs"))) return groups;
  return [
    ...groups,
    {
      mode: "all",
      runnerIds: ["spotbugs"],
      filterKinds: [kind],
      semantic: "warning",
    },
  ];
}

function withPrimaryPolicyGroup(
  kind: FileKind,
  groups: RunnerGroup[],
  pi: PiAgentAPI,
): RunnerGroup[] {
  const lspEnabled = !pi.getFlag("no-lsp");
  const normalizedGroups = lspEnabled
    ? groups
    : groups
        .map((group) => {
          const runnerIds = group.runnerIds.filter((id) => id !== "lsp");
          if (runnerIds.length === 0) return null;
          return {
            ...group,
            runnerIds,
          };
        })
        .filter((group): group is RunnerGroup => group !== null);

  const primary = getPrimaryDispatchGroup(kind, lspEnabled);
  if (!primary) return normalizedGroups;

  const alreadyHasPrimary = normalizedGroups.some((group) => {
    if (group.mode !== primary.mode) return false;
    if (group.runnerIds.length !== primary.runnerIds.length) return false;
    return group.runnerIds.every((id, index) => primary.runnerIds[index] === id);
  });
  if (alreadyHasPrimary) return normalizedGroups;

  return [primary, ...normalizedGroups];
}

export function getDispatchGroupsForKind(kind: FileKind, pi: PiAgentAPI): RunnerGroup[] {
  const plan = TOOL_PLANS[kind];
  if (!plan) {
    const lspEnabled = !pi.getFlag("no-lsp");
    const policyGroup = getPrimaryDispatchGroup(kind, lspEnabled);
    if (policyGroup) return [policyGroup];
    if (lspEnabled && LSP_CAPABLE_KINDS.has(kind)) {
      return [{ mode: "all", runnerIds: ["lsp"], filterKinds: [kind] }];
    }
    return [];
  }
  return withPrimaryPolicyGroup(kind, plan.groups, pi);
}

export function resetDispatchBaselines(cwd?: string): void {
  dispatchSessionEpoch += 1;
  if (cwd) applyProjectLensConfig(cwd);
  resetAstGrepUnsupportedLanguageLog();
  resetAstGrepNapiLoadState();
  resetTreeSitterClientLoadState();
  sessionFacts.clearAll();
  resetSessionSlopScore();
  clearCoverageNoticeState();
  clearReviewGraphWorkspaceCache();
  clearReverseDepsIndexCache();
  clearModuleGraphCache();
  neighborTouchCache.clear();
  recentlyCleanNeighborCache.clear();
  primaryFilesThisTurn.clear();
  cascadeDiagnosticBaselines.clear();
  cascadeSessionStats = {
    runs: 0,
    diagnosticsSurfaced: 0,
    coldSnapshotTouches: 0,
  };
  for (const timer of astGrepWarnDebounceTimers.values()) clearTimeout(timer);
  astGrepWarnDebounceTimers.clear();
}

let cascadeSessionStats = {
  runs: 0,
  diagnosticsSurfaced: 0,
  coldSnapshotTouches: 0,
};

export function getCascadeSessionStats() {
  return { ...cascadeSessionStats };
}

type NeighborCacheEntry = {
  turnSeq: number;
  writeSeq: number;
  diagnostics: import("./types.ts").Diagnostic[];
};
const neighborTouchCache = new Map<string, NeighborCacheEntry>();

type RecentlyCleanNeighborEntry = { turnSeq: number; checkedAt: number };
const recentlyCleanNeighborCache = new Map<string, RecentlyCleanNeighborEntry>();

export function getDispatchCascadeCacheStats() {
  return {
    neighborTouchCacheSize: neighborTouchCache.size,
    recentlyCleanNeighborCacheSize: recentlyCleanNeighborCache.size,
  };
}
const RECENTLY_CLEAN_TTL_TURNS = 5;

let cascadeTurnScope = 0;
const primaryFilesThisTurn = new Set<string>();

function ensureCascadeTurnScope(turnSeq: number): void {
  if (turnSeq === cascadeTurnScope) return;
  cascadeTurnScope = turnSeq;
  primaryFilesThisTurn.clear();
  neighborTouchCache.clear();
  for (const [key, entry] of recentlyCleanNeighborCache) {
    if (turnSeq - entry.turnSeq > RECENTLY_CLEAN_TTL_TURNS) {
      recentlyCleanNeighborCache.delete(key);
    }
  }
}

const CASCADE_TTL_MS = 240_000;
const MAX_PER_FILE = RUNTIME_CONFIG.pipeline.cascadeMaxDiagnosticsPerFile;
const MAX_FILES = RUNTIME_CONFIG.pipeline.cascadeMaxFiles;

function cascadeReconcilableLspErrors(
  rawDiags: readonly import("../lsp/client.ts").LSPDiagnostic[],
  neighborPath: string,
): ReturnType<typeof convertLspDiagnostics> {
  return convertLspDiagnostics(
    rawDiags
      .filter((d) => d.severity === 1 && !findAuxiliaryProfileForSource(d.source))
      .slice(0, MAX_PER_FILE),
    neighborPath,
  );
}

const TouchMetadataSchema = obj(
  {
    binding: opt(
      obj(
        {
          boundToCurrentDisk: opt(union([bool(), lit("unknown")])),
        },
        { open: true },
      ),
    ),
    inconclusive: opt(bool()),
    inconclusiveServerIds: opt(arr(str())),
    inconclusiveReason: opt(str()),
  },
  { open: true },
);
const isTouchMetadata = compile(TouchMetadataSchema).check;

interface InconclusiveAttribution {
  inconclusiveServerIds?: string[];
  inconclusiveReason?: string;
}

function readBoundToCurrentDisk(rawDiags: RuntimeValue): BoundToCurrentDisk | undefined {
  return isTouchMetadata(rawDiags) ? rawDiags.binding?.boundToCurrentDisk : undefined;
}

function readInconclusive(rawDiags: RuntimeValue): boolean {
  return isTouchMetadata(rawDiags) && rawDiags.inconclusive === true;
}

function readInconclusiveAttribution(rawDiags: RuntimeValue): InconclusiveAttribution {
  const attribution: InconclusiveAttribution = {};
  if (!isTouchMetadata(rawDiags)) return attribution;
  if (rawDiags.inconclusiveServerIds?.length) {
    attribution.inconclusiveServerIds = [...rawDiags.inconclusiveServerIds];
  }
  if (rawDiags.inconclusiveReason) {
    attribution.inconclusiveReason = rawDiags.inconclusiveReason;
  }
  return attribution;
}

function isConfirmedTouch(rawDiags: TouchFileResult): boolean {
  return (
    !readInconclusive(rawDiags) &&
    touchCoverageGap(rawDiags).length === 0 &&
    readBoundToCurrentDisk(rawDiags) !== false
  );
}

type ReverseDepsCacheEntry = {
  index: ReverseDependencyIndex;
  savedToSnapshot: boolean;
  generation: number | undefined;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};
const reverseDepsIndexCache = new Map<string, ReverseDepsCacheEntry>();
const REVERSE_DEPS_MAX_WARM_ROOTS = 8;
const REVERSE_DEPS_IDLE_EVICT_MS_DEFAULT = 20 * 60_000;

function reverseDepsIdleEvictMs(): number {
  const value = Number.parseInt(process.env.CHOCO_PI_LSP_REVERSE_DEPS_IDLE_EVICT_MS ?? "", 10);
  return Number.isSafeInteger(value) && value > 0 ? value : REVERSE_DEPS_IDLE_EVICT_MS_DEFAULT;
}

registerIdleTimerRelease(() => {
  for (const entry of reverseDepsIndexCache.values()) {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
});

function deleteReverseDepsEntry(key: string): void {
  const entry = reverseDepsIndexCache.get(key);
  if (entry?.idleTimer !== undefined) clearTimeout(entry.idleTimer);
  if (entry) entry.idleTimer = undefined;
  reverseDepsIndexCache.delete(key);
}

function touchReverseDepsEntry(
  key: string,
  entry: ReverseDepsCacheEntry,
  armIdleTimer = true,
): void {
  entry.lastUsedAt = Date.now();
  if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  if (!armIdleTimer || idleEvictionTimersSuspended()) return;
  const stamp = entry.lastUsedAt;
  entry.idleTimer = setTimeout(() => {
    if (reverseDepsIndexCache.get(key) !== entry || entry.lastUsedAt !== stamp) return;
    deleteReverseDepsEntry(key);
  }, reverseDepsIdleEvictMs());
  entry.idleTimer.unref?.();
}

function setReverseDepsEntry(
  key: string,
  entry: Omit<ReverseDepsCacheEntry, "lastUsedAt" | "idleTimer">,
  armIdleTimer = true,
): void {
  const resident: ReverseDepsCacheEntry = { ...entry, lastUsedAt: Date.now() };
  reverseDepsIndexCache.set(key, resident);
  touchReverseDepsEntry(key, resident, armIdleTimer);
  while (reverseDepsIndexCache.size > REVERSE_DEPS_MAX_WARM_ROOTS) {
    const victim = [...reverseDepsIndexCache.entries()].sort(
      ([, a], [, b]) => a.lastUsedAt - b.lastUsedAt,
    )[0];
    if (!victim) break;
    deleteReverseDepsEntry(victim[0]);
  }
}

function reverseDepsReuseEnabled(): boolean {
  const raw = process.env.CHOCO_PI_LSP_REVERSE_DEPS_REUSE;
  return raw !== "0" && raw !== "false";
}

export function clearReverseDepsIndexCache(): void {
  for (const key of reverseDepsIndexCache.keys()) deleteReverseDepsEntry(key);
}

export function _getReverseDepsIndexCacheKeysForTests(): string[] {
  return [...reverseDepsIndexCache.entries()]
    .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
    .map(([key]) => key);
}

export function _seedReverseDepsIndexCacheForTests(
  key: string,
  index: ReverseDependencyIndex,
  generation?: number,
): void {
  setReverseDepsEntry(key, { index, savedToSnapshot: false, generation });
}

const CASCADE_TRANSITIVE_DEPTH = Math.max(
  1,
  Number.parseInt(process.env.CHOCO_PI_LSP_CASCADE_TRANSITIVE_DEPTH ?? "2", 10) || 2,
);
export const CASCADE_GRAPH_KINDS = new Set(["jsts", "python", "go", "rust", "ruby", "cxx"]);

async function ignoredCascadeNeighbors(
  filePaths: readonly string[],
  cwd: string,
): Promise<ReadonlySet<string>> {
  try {
    return await findIgnoredProjectFiles(filePaths, cwd);
  } catch {
    return new Set();
  }
}

function updateWordIndexForCascade(args: {
  wordIndex?: WordIndex | null;
  filePath: string;
  content?: string;
  onUpdated?: (index: WordIndex) => void;
  dbg?: (msg: string) => void;
}): void {
  const { wordIndex, filePath, content, onUpdated, dbg } = args;
  if (!wordIndex?.forward) return;
  if (content === undefined) return;

  const byteLength = Buffer.byteLength(content, "utf-8");
  if (byteLength > WORD_INDEX_MAX_BYTES) {
    removeWordIndexDocument(wordIndex, filePath);
    dbg?.(`word-index per-edit: dropped ${filePath} (over size cap)`);
  } else {
    updateWordIndexDocument(wordIndex, { path: filePath, content });
    dbg?.(`word-index per-edit: updated ${filePath}`);
  }
  onUpdated?.(wordIndex);
}

type CascadeImpact = Awaited<ReturnType<typeof computeImpactCascade>>;
type ReviewGraph = Awaited<ReturnType<typeof buildOrUpdateGraph>>;
type GraphBuildInfo = ReturnType<typeof getGraphBuildInfoForGraph>;
type CascadeLspService = ReturnType<typeof getLSPService>;
type CascadeSnapshots = Awaited<ReturnType<CascadeLspService["getAllDiagnostics"]>>;
type CascadeSnapshotEntry = NonNullable<ReturnType<CascadeSnapshots["get"]>>;
type CascadeNeighbor = CascadeResult["neighbors"][number];
type ImportChange = NonNullable<ReturnType<typeof getGraphImportChanges>>["changes"][number];

interface CascadeOptions {
  hasBlockers?: boolean;
  dbg?: (msg: string) => void;
  turnSeq?: number;
  writeSeq?: number;
  seqState?: {
    projectSeq: () => number;
    getFilesChangedSince: (seq: number) => string[];
  };
  turnEndCascadeSettleStart?: () => number | undefined;
  fileContent?: string;
  wordIndex?: WordIndex | null;
  onWordIndexUpdated?: (index: WordIndex) => void;
}

interface CascadeTarget {
  filePath: string;
  cwd: string;
  normalizedFile: string;
  normalizedFileKey: string;
  dbg?: (msg: string) => void;
}

interface CascadeBudgetDecision {
  neighbourBudget: number;
  remainingMs: number;
  zone: CascadeBudgetZone;
  deliveryWindowMs: number;
}

interface NeighborSelection {
  impact: CascadeImpact;
  sortedNeighbors: string[];
  importerSet: Set<string>;
  callerSet: Set<string>;
  referenceCount: number;
  candidateCount: number;
  eligibleCount: number;
  filterDroppedCount: number;
  budgetTruncated: number;
  transitiveTruncated: boolean;
  budget: CascadeBudgetDecision;
}

function skippedCascade(filePath: string, skipReason: CascadeSkipReason): CascadeRun {
  return { filePath, result: undefined, neighborCount: 0, diagnosticCount: 0, skipReason };
}

function importChangesAltered(changes: ImportChange[] | undefined): boolean | undefined {
  return changes?.some(
    (change) =>
      change.existedBefore !== change.existsAfter ||
      change.priorTargets.length !== change.newTargets.length ||
      change.priorTargets.some((target, index) => target !== change.newTargets[index]),
  );
}

async function storeReverseDeps(
  target: CascadeTarget,
  workspaceKey: string,
  index: ReverseDependencyIndex,
  generation: ReviewGraph["buildGeneration"],
): Promise<boolean> {
  const savedToSnapshot = await writeReverseDependencyIndexToSnapshotAsync({
    cwd: target.cwd,
    index,
    dbg: target.dbg,
  });
  setReverseDepsEntry(workspaceKey, { index, savedToSnapshot, generation }, false);
  return savedToSnapshot;
}

function importEdgeCount(index: ReverseDependencyIndex): number {
  return Object.values(index.imports).reduce((total, imports) => total + imports.length, 0);
}

function generationUnchanged(cached: ReverseDepsCacheEntry, graph: ReviewGraph): boolean {
  return graph.buildGeneration !== undefined && cached.generation === graph.buildGeneration;
}

async function resolveReverseDeps(
  target: CascadeTarget,
  graph: ReviewGraph,
  graphStart: number,
): Promise<ReverseDependencyIndex> {
  const { filePath } = target;
  const workspaceKey = normalizeFilePathLexical(target.cwd);
  const cachedReverseDeps = reverseDepsIndexCache.get(workspaceKey);
  if (cachedReverseDeps) touchReverseDepsEntry(workspaceKey, cachedReverseDeps, false);

  const importDelta = getGraphImportChanges(graph);
  const deltaContiguous =
    importDelta?.fromGeneration !== undefined &&
    cachedReverseDeps !== undefined &&
    cachedReverseDeps.generation === importDelta.fromGeneration;
  const importChanges = deltaContiguous ? importDelta.changes : undefined;
  const importsChanged = importChangesAltered(importChanges);
  const canReuse =
    reverseDepsReuseEnabled() &&
    cachedReverseDeps !== undefined &&
    (generationUnchanged(cachedReverseDeps, graph) ||
      (importChanges !== undefined && !importsChanged));

  if (canReuse && cachedReverseDeps) {
    const index = cachedReverseDeps.index;
    cachedReverseDeps.generation = graph.buildGeneration;
    logCascade({
      phase: "reverse_deps_cache",
      filePath,
      durationMs: Date.now() - graphStart,
      metadata: {
        action: "reused_unchanged",
        savedToSnapshot: cachedReverseDeps.savedToSnapshot,
        importsFileCount: Object.keys(index.imports).length,
        importedByFileCount: Object.keys(index.importedBy).length,
      },
    });
    return index;
  }

  if (cachedReverseDeps && importChanges && importsChanged) {
    const index = patchReverseDependencyIndex(cachedReverseDeps.index, importChanges);
    const savedToSnapshot = await storeReverseDeps(
      target,
      workspaceKey,
      index,
      graph.buildGeneration,
    );
    logCascade({
      phase: "reverse_deps_cache",
      filePath,
      durationMs: Date.now() - graphStart,
      metadata: {
        action: "patched_import_changes",
        changedFileCount: importChanges.length,
        savedToSnapshot,
      },
    });
    return index;
  }

  const index = buildReverseDependencyIndexFromGraph({ cwd: target.cwd, graph });
  const savedToSnapshot = await storeReverseDeps(
    target,
    workspaceKey,
    index,
    graph.buildGeneration,
  );
  logCascade({
    phase: "reverse_deps_cache",
    filePath,
    durationMs: Date.now() - graphStart,
    metadata: {
      action: "refresh_from_review_graph",
      savedToSnapshot,
      importsFileCount: Object.keys(index.imports).length,
      importedByFileCount: Object.keys(index.importedBy).length,
      importEdgeCount: importEdgeCount(index),
    },
  });
  return index;
}

function logGraphBuild(
  target: CascadeTarget,
  graph: ReviewGraph,
  graphMs: number,
  graphBuildInfo: GraphBuildInfo,
): void {
  const graphFileCount = new Set(
    [...graph.nodes.values()].flatMap((n) => (n.filePath ? [n.filePath] : [])),
  ).size;
  logCascade({
    phase: "graph_build",
    filePath: target.filePath,
    graphBuiltMs: graphMs,
    graphReused: graphBuildInfo.reused,
    graphNodeCount: graph.nodes.size,
    graphFileCount,
    graphChangedSymbolCount: (graph.changedSymbolsByFile.get(target.normalizedFileKey) ?? [])
      .length,
    metadata: {
      graphBuildMode: graphBuildInfo.mode,
      skipReason: graphBuildInfo.skipReason,
      sourceFileCount: graphBuildInfo.sourceFileCount,
      maxFileCount: graphBuildInfo.maxFileCount,
      seqFastpathFallback: graphBuildInfo.seqFastpathFallback,
    },
  });
}

function skippedGraphDetail(info: GraphBuildInfo): string {
  if (info.skipReason === "too_many_files") {
    return info.sourceFileCountTruncated
      ? `review graph disabled — more than ${info.maxFileCount ?? "?"} files (cap ${info.maxFileCount ?? "?"})`
      : `review graph disabled — ${info.sourceFileCount ?? "?"} files over the ${info.maxFileCount ?? "?"} cap`;
  }
  if (info.skipReason === "unsafe_root") {
    return "review graph skipped — workspace root is at/above home dir";
  }
  return `review graph unavailable (${info.skipReason ?? "skipped"})`;
}

function graphDegradedDetail(
  info: GraphBuildInfo,
  trustworthy: boolean,
  coverage: ReviewGraph["persistCoverage"],
): string {
  if (!trustworthy) {
    return "review graph coverage unknown — build state unavailable for this graph";
  }
  if (info.mode === "skipped") return skippedGraphDetail(info);
  return coverage?.sourceFilesTruncated
    ? "review graph partial — source walk stopped at its visited-entry budget"
    : "review graph partial — persisted graph coverage is incomplete";
}

function markGraphDegraded(
  impact: CascadeImpact,
  graph: ReviewGraph,
  info: GraphBuildInfo,
  trustworthy: boolean,
): void {
  const degraded =
    info.mode === "skipped" || graph.persistCoverage?.partial === true || !trustworthy;
  if (!degraded || impact.indeterminate) return;
  impact.indeterminate = {
    reason: "graph_degraded",
    detail: graphDegradedDetail(info, trustworthy, graph.persistCoverage),
    sourceFileCount: info.sourceFileCount,
    maxFileCount: info.maxFileCount,
  };
}

function mergeReverseDepNeighbors(
  target: CascadeTarget,
  impact: CascadeImpact,
  reverseDepsIndex: ReverseDependencyIndex,
): void {
  const reverseDepNeighbors = getAffectedFilesFromIndex(
    reverseDepsIndex,
    target.normalizedFile,
    1,
    MAX_FILES * 2,
  );
  logCascade({
    phase: "reverse_deps_cache",
    filePath: target.filePath,
    metadata: {
      action: "merge_neighbors",
      depth: 1,
      neighborCount: reverseDepNeighbors.length,
      neighbors: reverseDepNeighbors.slice(0, 10),
    },
  });
  if (reverseDepNeighbors.length === 0) return;
  impact.directImporters = [...new Set([...impact.directImporters, ...reverseDepNeighbors])];
  impact.neighborFiles = [...new Set([...impact.neighborFiles, ...reverseDepNeighbors])];
  logCascade({
    phase: "neighbor_snapshot",
    filePath: target.filePath,
    neighborFile: "[reverse-deps-cache]",
    diagnosticCount: reverseDepNeighbors.length,
    autoPropagate: false,
    metadata: { reverseDepsCache: true },
  });
}

interface SymbolPosition {
  line: number;
  column: number;
}

function changedSymbolPosition(
  graph: ReviewGraph,
  symbolNodeIds: string[],
  symbolName: string,
): SymbolPosition | undefined {
  const symbolNodeId = symbolNodeIds.find((id) => graph.nodes.get(id)?.symbolName === symbolName);
  if (!symbolNodeId) return undefined;
  const node = graph.nodes.get(symbolNodeId);
  const line = Number(node?.metadata?.line ?? 0);
  const column = Number(node?.metadata?.column ?? 0);
  if (line <= 0) return undefined;
  return { line, column };
}

function referencePath(uri: string): string | undefined {
  try {
    return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
  } catch {
    return undefined;
  }
}

async function addSymbolReferenceFiles(
  target: CascadeTarget,
  lspService: CascadeLspService,
  position: SymbolPosition,
  refFiles: Set<string>,
): Promise<void> {
  let refsTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const refs = await Promise.race([
      lspService.references(target.normalizedFile, position.line - 1, position.column - 1, false),
      new Promise<never>((_, reject) => {
        refsTimer = setTimeout(() => {
          reject(new Error("timeout"));
        }, 750);
      }),
    ]);
    const referencedPaths = refs
      .map((ref) => referencePath(ref.uri))
      .filter((resolved) => resolved !== undefined)
      .filter((resolved) => normalizeFilePathLexical(resolved) !== target.normalizedFileKey);
    const existing = await filterExistingPaths(referencedPaths);
    for (const canonical of await mapBounded(existing, FS_FAN_OUT_LIMIT, normalizeFilePathAsync)) {
      refFiles.add(canonical);
    }
  } catch {
  } finally {
    if (refsTimer !== undefined) clearTimeout(refsTimer);
  }
}

async function mergeLspReferenceNeighbors(
  target: CascadeTarget,
  impact: CascadeImpact,
  graph: ReviewGraph,
): Promise<void> {
  if (impact.changedSymbols.length === 0) return;
  const lspService = getLSPService();
  const symbolNodeIds = graph.symbolNodesByFile.get(target.normalizedFileKey) ?? [];
  const refFiles = new Set<string>();
  const refsStart = Date.now();
  for (const symbolName of impact.changedSymbols.slice(0, 3)) {
    const position = changedSymbolPosition(graph, symbolNodeIds, symbolName);
    if (!position) continue;
    await addSymbolReferenceFiles(target, lspService, position, refFiles);
    if (Date.now() - refsStart > 1200) break;
  }
  if (refFiles.size === 0) return;
  impact.neighborFiles = [...new Set([...impact.neighborFiles, ...refFiles])];
  logCascade({
    phase: "neighbor_snapshot",
    filePath: target.filePath,
    neighborFile: "[lsp-references]",
    diagnosticCount: refFiles.size,
    durationMs: Date.now() - refsStart,
    autoPropagate: false,
    metadata: { lspReferences: true },
  });
}

function cascadeElapsedMs(
  turnEndCascadeSettleStart: CascadeOptions["turnEndCascadeSettleStart"],
  cascadeStart: number,
): number {
  if (!turnEndCascadeSettleStart) return Date.now() - cascadeStart;
  const settleStart = turnEndCascadeSettleStart();
  if (settleStart === undefined || !Number.isFinite(settleStart)) return 0;
  return Math.max(0, Date.now() - settleStart);
}

function decideCascadeBudget(
  turnEndCascadeSettleStart: CascadeOptions["turnEndCascadeSettleStart"],
  cascadeStart: number,
): CascadeBudgetDecision {
  const decision = deriveCascadeNeighbourBudget({
    elapsedMs: cascadeElapsedMs(turnEndCascadeSettleStart, cascadeStart),
  });
  return {
    neighbourBudget: decision.budget,
    remainingMs: decision.remainingMs,
    zone: decision.zone,
    deliveryWindowMs: decision.deliveryWindowMs,
  };
}

function mergeTransitiveNeighbors(
  target: CascadeTarget,
  impact: CascadeImpact,
  graph: ReviewGraph,
  neighbourBudget: number,
): boolean {
  if (CASCADE_TRANSITIVE_DEPTH <= 1) return false;
  const transitive = computeTransitiveImpact(graph, target.normalizedFile, {
    maxDepth: CASCADE_TRANSITIVE_DEPTH,
    maxHits: neighbourBudget,
  });
  const added = [
    ...new Set(
      transitive.hits
        .map((hit) => hit.file)
        .filter((file) => file && normalizeFilePathLexical(file) !== target.normalizedFileKey),
    ),
  ].filter((file) => !impact.neighborFiles.includes(file));
  if (added.length > 0) {
    impact.neighborFiles = [...impact.neighborFiles, ...added];
    logCascade({
      phase: "neighbor_snapshot",
      filePath: target.filePath,
      neighborFile: "[transitive-impact]",
      diagnosticCount: added.length,
      autoPropagate: false,
      metadata: {
        transitive: true,
        maxDepth: CASCADE_TRANSITIVE_DEPTH,
        maxDepthReached: transitive.maxDepthReached,
        truncated: transitive.truncated,
      },
    });
  }
  return transitive.truncated;
}

function dropTestCollateral(impact: CascadeImpact): void {
  impact.directImporters = impact.directImporters.filter((f) => !isTestRoleCollateral(f));
  impact.directCallers = impact.directCallers.filter((f) => !isTestRoleCollateral(f));
  impact.neighborFiles = impact.neighborFiles.filter((f) => !isTestRoleCollateral(f));
}

async function eligibleCascadeNeighbors(
  impact: CascadeImpact,
  cwd: string,
  importerSet: Set<string>,
  callerSet: Set<string>,
): Promise<string[]> {
  const rank = (p: string): number => {
    if (importerSet.has(p)) return 0;
    return callerSet.has(p) ? 1 : 2;
  };
  const candidates = (await filterExistingPaths(impact.neighborFiles)).filter(
    (n) => !isExternalOrVendorFile(n, cwd),
  );
  const ignored = await ignoredCascadeNeighbors(candidates, cwd);
  return candidates
    .filter((n) => !ignored.has(n))
    .filter((n) => !primaryFilesThisTurn.has(normalizeFilePathLexical(n)))
    .sort((a, b) => rank(a) - rank(b));
}

function markBudgetTruncation(selection: NeighborSelection): void {
  const { impact, budgetTruncated, transitiveTruncated } = selection;
  if (budgetTruncated === 0 && !transitiveTruncated) return;
  const budget = {
    candidateCount: selection.candidateCount,
    eligibleCount: selection.eligibleCount,
    selectedCount: selection.sortedNeighbors.length,
    truncatedCount: budgetTruncated,
    ...(transitiveTruncated && { transitiveTruncated: true }),
  };
  const detailParts = [
    ...(budgetTruncated > 0
      ? [
          `cascade neighbor budget checked ${budget.selectedCount} of ${budget.eligibleCount} eligible dependents ` +
            `(${budget.truncatedCount} omitted)`,
        ]
      : []),
    ...(transitiveTruncated
      ? ["transitive expansion was capped before all eligible dependents were enumerated"]
      : []),
  ];
  const detail = detailParts.join("; ");
  impact.indeterminate = impact.indeterminate
    ? {
        ...impact.indeterminate,
        detail: impact.indeterminate.detail ? `${impact.indeterminate.detail}; ${detail}` : detail,
        budget,
      }
    : { reason: "budget_truncated", detail, budget };
}

async function selectCascadeNeighbors(
  impact: CascadeImpact,
  cwd: string,
  budget: CascadeBudgetDecision,
  transitiveTruncated: boolean,
): Promise<NeighborSelection> {
  const candidateCount = impact.neighborFiles.length;
  dropTestCollateral(impact);
  const importerSet = new Set(impact.directImporters);
  const callerSet = new Set(impact.directCallers);
  const importerOrCallerSet = new Set([...impact.directImporters, ...impact.directCallers]);
  const referenceCount = impact.neighborFiles.filter((n) => !importerOrCallerSet.has(n)).length;
  const eligibleNeighbors = await eligibleCascadeNeighbors(impact, cwd, importerSet, callerSet);
  const selection: NeighborSelection = {
    impact,
    sortedNeighbors: eligibleNeighbors.slice(0, budget.neighbourBudget),
    importerSet,
    callerSet,
    referenceCount,
    candidateCount,
    eligibleCount: eligibleNeighbors.length,
    filterDroppedCount: Math.max(0, candidateCount - eligibleNeighbors.length),
    budgetTruncated: Math.max(0, eligibleNeighbors.length - budget.neighbourBudget),
    transitiveTruncated,
    budget,
  };
  markBudgetTruncation(selection);
  return selection;
}

async function computeNeighborSelection(
  target: CascadeTarget,
  options: CascadeOptions,
  cascadeStart: number,
): Promise<NeighborSelection> {
  const graphStart = Date.now();
  const graph = await buildOrUpdateGraph(
    target.cwd,
    [target.normalizedFile],
    sessionFacts,
    options.seqState,
  );
  const graphMs = Date.now() - graphStart;
  const graphBuildInfo = getGraphBuildInfoForGraph(graph);
  const graphBuildInfoTrustworthy = graphBuildInfoIsTrustworthy(graph);
  const reverseDepsIndex = await resolveReverseDeps(target, graph, graphStart);
  logGraphBuild(target, graph, graphMs, graphBuildInfo);

  const impact = await computeImpactCascade(graph, target.normalizedFile, target.cwd);
  markGraphDegraded(impact, graph, graphBuildInfo, graphBuildInfoTrustworthy);
  mergeReverseDepNeighbors(target, impact, reverseDepsIndex);
  await mergeLspReferenceNeighbors(target, impact, graph);

  const budget = decideCascadeBudget(options.turnEndCascadeSettleStart, cascadeStart);
  const transitiveTruncated = mergeTransitiveNeighbors(
    target,
    impact,
    graph,
    budget.neighbourBudget,
  );
  return selectCascadeNeighbors(impact, target.cwd, budget, transitiveTruncated);
}

function logNeighborsComputed(target: CascadeTarget, selection: NeighborSelection): void {
  const { impact } = selection;
  logCascade({
    phase: "neighbors_computed",
    filePath: target.filePath,
    neighborCount: selection.sortedNeighbors.length,
    totalNeighborCount: impact.neighborFiles.length,
    importerCount: impact.directImporters.length,
    callerCount: impact.directCallers.length,
    referenceCount: Math.max(0, selection.referenceCount),
    riskFlags: impact.riskFlags,
    metadata: {
      neighbors: selection.sortedNeighbors.slice(0, 10),
      candidateNeighborCount: selection.candidateCount,
      eligibleNeighborCount: selection.eligibleCount,
      filterDroppedCount: selection.filterDroppedCount,
      budgetTrimmedCount: selection.budgetTruncated,
    },
  });
}

interface CascadeOutcomeCounters {
  collectLaterSkipped: number;
  recentlyCleanHits: number;
  cacheHits: number;
  deferredTouches: number;
  coldTouches: number;
  passiveSnapshotHits: number;
  noLspConfigured: number;
  touchFailures: number;
}

interface CascadeNeighborScan {
  target: CascadeTarget;
  turnSeq: number;
  writeSeq: number | undefined;
  lspService: CascadeLspService;
  allDiags: CascadeSnapshots;
  importerSet: Set<string>;
  callerSet: Set<string>;
  neighbors: CascadeNeighbor[];
  producedLspData: boolean;
  coldSnapshotPaths: string[];
  fallbackBindingRejected: boolean;
  noLspCandidatePaths: Set<string>;
  counters: CascadeOutcomeCounters;
}

function createNeighborScan(
  target: CascadeTarget,
  options: CascadeOptions,
  selection: NeighborSelection,
  lspService: CascadeLspService,
  allDiags: CascadeSnapshots,
): CascadeNeighborScan {
  return {
    target,
    turnSeq: options.turnSeq ?? 0,
    writeSeq: options.writeSeq,
    lspService,
    allDiags,
    importerSet: selection.importerSet,
    callerSet: selection.callerSet,
    neighbors: [],
    producedLspData: false,
    coldSnapshotPaths: [],
    fallbackBindingRejected: false,
    noLspCandidatePaths: new Set<string>(),
    counters: {
      collectLaterSkipped: 0,
      recentlyCleanHits: 0,
      cacheHits: 0,
      deferredTouches: 0,
      coldTouches: 0,
      passiveSnapshotHits: 0,
      noLspConfigured: 0,
      touchFailures: 0,
    },
  };
}

function snapshotErrors(
  entry: CascadeSnapshotEntry,
  neighborPath: string,
): CascadeNeighbor["diagnostics"] {
  return convertLspDiagnostics(
    entry.diags.filter((d) => d.severity === 1).slice(0, MAX_PER_FILE),
    neighborPath,
  );
}

interface SnapshotFreshness {
  ttlFresh: boolean;
  boundToDisk: BoundToCurrentDisk | undefined;
}

function snapshotFreshness(entry: CascadeSnapshotEntry | undefined): SnapshotFreshness {
  if (entry == null || Date.now() - entry.ts >= CASCADE_TTL_MS) {
    return { ttlFresh: false, boundToDisk: undefined };
  }
  return { ttlFresh: true, boundToDisk: readBoundToCurrentDisk(entry) };
}

function scanNeighborReason(
  scan: CascadeNeighborScan,
  neighborPath: string,
): CascadeNeighbor["reason"] {
  return neighborReason(scan.importerSet, scan.callerSet, neighborPath);
}

function readSnapshotNeighbor(scan: CascadeNeighborScan, neighborPath: string): void {
  const { filePath } = scan.target;
  const neighborStart = Date.now();
  const entry = scan.allDiags.get(normalizeFilePathLexical(neighborPath));
  const snapshotAgeSec = entry ? Math.round((Date.now() - entry.ts) / 1000) : undefined;
  const { ttlFresh, boundToDisk } = snapshotFreshness(entry);
  const bindingRejected = boundToDisk === false;

  if (!entry || !ttlFresh || bindingRejected) {
    logCascade({
      phase: "neighbor_snapshot",
      filePath,
      neighborFile: neighborPath,
      diagnosticCount: 0,
      durationMs: Date.now() - neighborStart,
      autoPropagate: true,
      snapshotMissing: entry == null,
      snapshotAgeSec,
      coldSnapshot: true,
      ...(bindingRejected && {
        metadata: { bindingState: bindingStateLabel(boundToDisk) },
      }),
    });
    scan.coldSnapshotPaths.push(neighborPath);
    return;
  }

  const diags = snapshotErrors(entry, neighborPath);
  scan.producedLspData = true;
  scan.counters.passiveSnapshotHits++;
  const durationMs = Date.now() - neighborStart;
  logCascade({
    phase: "neighbor_snapshot",
    filePath,
    neighborFile: neighborPath,
    diagnosticCount: diags.length,
    durationMs,
    autoPropagate: true,
    snapshotMissing: false,
    snapshotAgeSec,
  });
  reconcileCascadeNeighborLspErrors(
    neighborPath,
    cascadeReconcilableLspErrors(entry.diags, neighborPath),
    scan.writeSeq,
    entry.ts,
  );
  scan.neighbors.push({
    filePath: neighborPath,
    reason: scanNeighborReason(scan, neighborPath),
    diagnostics: diags,
    lspTouched: false,
    durationMs,
  });
}

function recentlyCleanNeighbor(
  scan: CascadeNeighborScan,
  neighborPath: string,
  cacheKey: string,
  neighborStart: number,
): CascadeNeighbor | undefined {
  const passiveEntry = scan.allDiags.get(cacheKey);
  const hasFreshPassiveErrors =
    passiveEntry != null &&
    Date.now() - passiveEntry.ts < CASCADE_TTL_MS &&
    passiveEntry.diags.some((d) => d.severity === 1);
  const recentlyClean = recentlyCleanNeighborCache.get(cacheKey);
  if (!recentlyClean || hasFreshPassiveErrors) return undefined;
  if (scan.turnSeq - recentlyClean.turnSeq > RECENTLY_CLEAN_TTL_TURNS) return undefined;

  scan.producedLspData = true;
  scan.counters.recentlyCleanHits++;
  const durationMs = Date.now() - neighborStart;
  logCascade({
    phase: "neighbor_snapshot",
    filePath: scan.target.filePath,
    neighborFile: neighborPath,
    diagnosticCount: 0,
    durationMs,
    autoPropagate: false,
    snapshotMissing: false,
    metadata: { recentlyClean: true, cleanTurnSeq: recentlyClean.turnSeq },
  });
  return {
    filePath: neighborPath,
    reason: scanNeighborReason(scan, neighborPath),
    diagnostics: [],
    lspTouched: false,
    durationMs,
  };
}

function cachedTouchNeighbor(
  scan: CascadeNeighborScan,
  neighborPath: string,
  cacheKey: string,
  neighborStart: number,
): CascadeNeighbor | undefined {
  const { writeSeq } = scan;
  const cached = writeSeq != null ? neighborTouchCache.get(cacheKey) : undefined;
  if (!cached || cached.turnSeq !== scan.turnSeq || cached.writeSeq !== writeSeq) {
    return undefined;
  }

  scan.producedLspData = true;
  scan.counters.cacheHits++;
  const durationMs = Date.now() - neighborStart;
  logCascade({
    phase: "neighbor_snapshot",
    filePath: scan.target.filePath,
    neighborFile: neighborPath,
    diagnosticCount: cached.diagnostics.length,
    durationMs,
    autoPropagate: false,
    snapshotMissing: false,
    metadata: { cachedWriteSeq: writeSeq },
  });
  return {
    filePath: neighborPath,
    reason: scanNeighborReason(scan, neighborPath),
    diagnostics: cached.diagnostics,
    lspTouched: false,
    durationMs,
  };
}

interface NeighborTouch {
  neighborPath: string;
  cacheKey: string;
  content: string;
  neighborStart: number;
  configuredServerCount: number;
  isColdSnapshot: boolean;
}

async function deferTierAwareTouch(
  scan: CascadeNeighborScan,
  touch: NeighborTouch,
): Promise<boolean> {
  const { lspService } = scan;
  const { neighborPath } = touch;
  try {
    const snapshots = (await lspService.getCapabilitySnapshots?.(neighborPath)) ?? [];
    const tier = classifyCascadeWaitTier(lspService, neighborPath, snapshots);
    if (tier !== "tier3-silent" && tier !== "collect-later") return false;
    const spawnedForTouch = await lspService.getClientForFile(neighborPath);
    if (!spawnedForTouch) return false;
    const touchedAt = Date.now();
    await lspService.touchFile(neighborPath, touch.content, {
      diagnostics: "none",
      collectDiagnostics: false,
      silent: true,
      source: "cascade",
      clientScope: "primary",
    });
    recordOutstandingCascadeTouch({
      filePath: neighborPath,
      serverId: spawnedForTouch.client.serverId,
      touchedAt,
    });
    const durationMs = Date.now() - touch.neighborStart;
    if (tier === "collect-later") scan.counters.collectLaterSkipped++;
    scan.counters.deferredTouches++;
    logCascade({
      phase: "cascade_tier3_skip",
      filePath: scan.target.filePath,
      neighborFile: neighborPath,
      durationMs,
      lspServerCount: touch.configuredServerCount,
      coldSnapshot: touch.isColdSnapshot,
      metadata: { serverId: spawnedForTouch.client.serverId, waitTier: tier },
    });
    return true;
  } catch (tierErr) {
    scan.target.dbg?.(
      `cascade tier-aware skip attempt failed for ${neighborPath}, falling back to full wait: ${String(tierErr)}`,
    );
    return false;
  }
}

function rememberTouchedNeighbor(
  scan: CascadeNeighborScan,
  cacheKey: string,
  diags: CascadeNeighbor["diagnostics"],
  confirmed: boolean,
): void {
  const { turnSeq, writeSeq } = scan;
  if (writeSeq != null && confirmed) {
    neighborTouchCache.set(cacheKey, { turnSeq, writeSeq, diagnostics: diags });
  }
  if (diags.length > 0) {
    recentlyCleanNeighborCache.delete(cacheKey);
    return;
  }
  if (confirmed) recentlyCleanNeighborCache.set(cacheKey, { turnSeq, checkedAt: Date.now() });
}

function touchedNeighborResult(
  scan: CascadeNeighborScan,
  touch: NeighborTouch,
  rawDiags: TouchFileResult,
): CascadeNeighbor {
  const { neighborPath } = touch;
  const confirmed = isConfirmedTouch(rawDiags);
  const bindingRejected = readBoundToCurrentDisk(rawDiags) === false;
  const inconclusive = readInconclusive(rawDiags);
  const unconfirmedServerIds = touchCoverageGap(rawDiags);
  const diags = convertLspDiagnostics(
    rawDiags.diags.filter((d) => d.severity === 1).slice(0, MAX_PER_FILE),
    neighborPath,
  );
  const durationMs = Date.now() - touch.neighborStart;

  rememberTouchedNeighbor(scan, touch.cacheKey, diags, confirmed);
  scan.producedLspData = true;

  logCascade({
    phase: "neighbor_touch",
    filePath: scan.target.filePath,
    neighborFile: neighborPath,
    diagnosticCount: diags.length,
    durationMs,
    lspTouched: true,
    lspServerCount: touch.configuredServerCount,
    coldSnapshot: touch.isColdSnapshot,
    metadata: {
      inconclusive,
      ...(inconclusive && readInconclusiveAttribution(rawDiags)),
      ...(bindingRejected && { bindingState: bindingStateLabel(false) }),
      ...(unconfirmedServerIds.length > 0 && {
        unconfirmedServerIds: [...unconfirmedServerIds],
      }),
    },
  });

  if (confirmed) {
    reconcileCascadeNeighborLspErrors(
      neighborPath,
      cascadeReconcilableLspErrors(rawDiags.diags, neighborPath),
      scan.writeSeq,
    );
  }

  return {
    filePath: neighborPath,
    reason: scanNeighborReason(scan, neighborPath),
    diagnostics: diags,
    lspTouched: true as const,
    ...(inconclusive && { inconclusive: true as const }),
    ...(unconfirmedServerIds.length > 0 && {
      unconfirmedServerIds: [...unconfirmedServerIds],
    }),
    durationMs,
  } satisfies CascadeNeighbor;
}

async function coldTouchNeighbor(
  scan: CascadeNeighborScan,
  touch: NeighborTouch,
): Promise<CascadeNeighbor | undefined> {
  scan.counters.coldTouches++;
  const rawDiags = await scan.lspService.touchFile(touch.neighborPath, touch.content, {
    diagnostics: "document",
    collectDiagnostics: true,
    maxClientWaitMs: touch.isColdSnapshot ? 1000 : 2000,
    silent: true,
    source: "cascade",
    clientScope: "primary",
  });
  if (!rawDiags) return undefined;
  return touchedNeighborResult(scan, touch, rawDiags);
}

function noteNoLspConfigured(
  scan: CascadeNeighborScan,
  neighborPath: string,
  cacheKey: string,
): void {
  scan.counters.noLspConfigured++;
  scan.noLspCandidatePaths.add(cacheKey);
  logCascade({
    phase: "neighbor_fallback",
    filePath: scan.target.filePath,
    neighborFile: neighborPath,
    fallbackUsed: false,
    error: "no_lsp_server_configured",
  });
}

async function touchNeighbor(
  scan: CascadeNeighborScan,
  neighborPath: string,
): Promise<CascadeNeighbor | undefined> {
  const isColdSnapshot = scan.coldSnapshotPaths.includes(neighborPath);
  const neighborStart = Date.now();
  const cacheKey = normalizeFilePathLexical(neighborPath);

  const reused =
    recentlyCleanNeighbor(scan, neighborPath, cacheKey, neighborStart) ??
    cachedTouchNeighbor(scan, neighborPath, cacheKey, neighborStart);
  if (reused) return reused;

  const configuredServerCount = getServersForFileWithConfig(neighborPath).length;
  if (configuredServerCount === 0) {
    noteNoLspConfigured(scan, neighborPath, cacheKey);
    return undefined;
  }

  const content = await nodeFs.promises.readFile(neighborPath, "utf8");
  const touch: NeighborTouch = {
    neighborPath,
    cacheKey,
    content,
    neighborStart,
    configuredServerCount,
    isColdSnapshot,
  };
  if (isTierAwareCascadeEnabled() && (await deferTierAwareTouch(scan, touch))) return undefined;
  return coldTouchNeighbor(scan, touch);
}

function fallbackNeighbor(scan: CascadeNeighborScan, neighborPath: string, reason: string): void {
  scan.counters.touchFailures++;
  scan.target.dbg?.(`cascade neighbor touch error for ${neighborPath}: ${reason}`);
  const entry = scan.allDiags.get(normalizeFilePathLexical(neighborPath));
  const { ttlFresh, boundToDisk } = snapshotFreshness(entry);
  const bindingRejected = boundToDisk === false;
  if (bindingRejected) scan.fallbackBindingRejected = true;
  logCascade({
    phase: "neighbor_fallback",
    filePath: scan.target.filePath,
    neighborFile: neighborPath,
    fallbackUsed: true,
    error: reason,
    ...(bindingRejected && {
      metadata: { bindingState: bindingStateLabel(boundToDisk) },
    }),
  });
  scan.neighbors.push({
    filePath: neighborPath,
    reason: "fallback",
    diagnostics: entry && ttlFresh && !bindingRejected ? snapshotErrors(entry, neighborPath) : [],
    lspTouched: false,
  });
}

async function collectNeighborDiagnostics(
  scan: CascadeNeighborScan,
  sortedNeighbors: string[],
): Promise<void> {
  if (sortedNeighbors.length === 0) return;
  const snapshotPaths = sortedNeighbors.filter(shouldReadCascadeFromSnapshot);
  const activePaths = sortedNeighbors.filter((n) => !shouldReadCascadeFromSnapshot(n));

  for (const neighborPath of snapshotPaths) readSnapshotNeighbor(scan, neighborPath);

  const allTouchPaths = [...activePaths, ...scan.coldSnapshotPaths];
  const touchResults = await Promise.allSettled(
    allTouchPaths.map((neighborPath) => touchNeighbor(scan, neighborPath)),
  );
  touchResults.forEach((result, index) => {
    if (result.status === "rejected") {
      fallbackNeighbor(scan, allTouchPaths[index], String(result.reason));
      return;
    }
    if (result.value) scan.neighbors.push(result.value);
  });
}

async function appendCascadeFallbacks(scan: CascadeNeighborScan): Promise<void> {
  const { target } = scan;
  if (scan.producedLspData && scan.noLspCandidatePaths.size === 0) return;
  const allowedPaths = scan.producedLspData ? scan.noLspCandidatePaths : undefined;
  const bindingRejected = await appendFallbackNeighbors(
    scan.neighbors,
    scan.allDiags,
    target.normalizedFileKey,
    target.cwd,
    target.filePath,
    allowedPaths,
  );
  if (bindingRejected) scan.fallbackBindingRejected = true;
  if (scan.producedLspData) return;
  if (scan.neighbors.some((n) => n.reason === "fallback")) {
    logCascade({
      phase: "neighbor_fallback",
      filePath: target.filePath,
      fallbackUsed: true,
      neighborCount: scan.neighbors.length,
    });
  }
}

function logCascadeResult(
  scan: CascadeNeighborScan,
  selection: NeighborSelection,
  visibleNeighbors: CascadeNeighbor[],
  formatted: string,
): void {
  const { counters, target } = scan;
  const { budget, impact } = selection;
  const filesWithErrors = visibleNeighbors.filter((n) => n.diagnostics.length > 0).length;
  const selectedOutcomeCount =
    counters.passiveSnapshotHits +
    counters.cacheHits +
    counters.recentlyCleanHits +
    counters.deferredTouches +
    counters.coldTouches +
    counters.noLspConfigured;
  const noRescueWindow = budget.zone === "no-rescue-window";
  logCascade({
    phase: "cascade_result",
    filePath: target.filePath,
    neighborCount: visibleNeighbors.length,
    diagnosticCount: visibleNeighbors.reduce((sum, n) => sum + n.diagnostics.length, 0),
    metadata: {
      filesWithErrors,
      hasOutput: formatted.length > 0,
      indeterminateReason: impact.indeterminate?.reason,
      candidateNeighborCount: selection.candidateCount,
      eligibleNeighborCount: selection.eligibleCount,
      filterDroppedCount: selection.filterDroppedCount,
      selectedNeighborCount: selection.sortedNeighbors.length,
      selectedOutcomeCount,
      selectedOutcomeGap: Math.max(0, selection.sortedNeighbors.length - selectedOutcomeCount),
      passiveSnapshotHits: counters.passiveSnapshotHits,
      noLspConfigured: counters.noLspConfigured,
      touchFailures: counters.touchFailures,
      collectLaterSkipped: counters.collectLaterSkipped,
      noNeighbors: visibleNeighbors.length === 0,
      noErrors: visibleNeighbors.length > 0 && filesWithErrors === 0,
      cacheHits: counters.cacheHits,
      recentlyCleanHits: counters.recentlyCleanHits,
      deferredTouches: counters.deferredTouches,
      coldTouches: counters.coldTouches,
      neighborBudget: budget.neighbourBudget,
      neighborBudgetCeiling: CASCADE_NEIGHBOUR_BUDGET,
      budgetRemainingMs: budget.remainingMs,
      budgetZone: budget.zone,
      budgetDeliveryWindowMs: budget.deliveryWindowMs,
      budgetTruncated: selection.budgetTruncated,
      transitiveTruncated: selection.transitiveTruncated,
      budgetTrimmedCount: selection.budgetTruncated,
      budgetDerivationDisabled: noRescueWindow,
      budgetDerivationDisabledReason: noRescueWindow ? "no-rescue-window" : undefined,
      neighbors: visibleNeighbors.slice(0, 10).map((n) => ({
        file: n.filePath.replace(/\\/g, "/").split("/").slice(-2).join("/"),
        diagnostics: n.diagnostics.length,
      })),
    },
  });
}

async function finishCascade(
  scan: CascadeNeighborScan,
  selection: NeighborSelection,
): Promise<CascadeRun> {
  const { filePath, cwd } = scan.target;
  const { impact } = selection;
  const visibleNeighbors = applyCascadeDeltaBaselines(scan.neighbors);
  const formatted = await formatCascadeResult(
    cwd,
    impact,
    visibleNeighbors,
    impact.neighborFiles.length,
  );

  if (!formatted && scan.fallbackBindingRejected && !impact.indeterminate) {
    impact.indeterminate = {
      reason: "lsp_binding_rejected",
      detail:
        "cascade fallback diagnostics were withheld — stale snapshot content did not match current disk (binding rejected)",
    };
  }

  logCascadeResult(scan, selection, visibleNeighbors, formatted);

  const diagnosticCount = visibleNeighbors.reduce((sum, n) => sum + n.diagnostics.length, 0);
  cascadeSessionStats.runs += 1;
  cascadeSessionStats.diagnosticsSurfaced += diagnosticCount;
  cascadeSessionStats.coldSnapshotTouches += scan.coldSnapshotPaths.length;

  const neighborCount = visibleNeighbors.length;
  if (!formatted && impact.indeterminate) {
    return {
      filePath,
      result: undefined,
      neighborCount,
      diagnosticCount,
      skipReason: "indeterminate",
      indeterminate: impact.indeterminate,
      selectedNeighborPaths: selection.sortedNeighbors.slice(),
    };
  }
  if (!formatted) {
    const skipReason: CascadeSkipReason = neighborCount === 0 ? "no_neighbors" : "clean";
    return { filePath, result: undefined, neighborCount, diagnosticCount, skipReason };
  }

  getDiagnosticTracker().trackShown(visibleNeighbors.flatMap((n) => n.diagnostics));
  return {
    filePath,
    result: { filePath, impact, neighbors: visibleNeighbors, formatted },
    neighborCount,
    diagnosticCount,
    ...(impact.indeterminate && { indeterminate: impact.indeterminate }),
  };
}

function releaseCascadeIdleTimers(): void {
  for (const entry of reverseDepsIndexCache.values()) {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  for (const timer of astGrepWarnDebounceTimers.values()) clearTimeout(timer);
  astGrepWarnDebounceTimers.clear();
  releaseWorkspaceTopologyIdleTimers();
}

async function cascadeTargetFor(
  filePath: string,
  cwd: string,
  dbg: CascadeOptions["dbg"],
): Promise<CascadeTarget> {
  const normalizedFile = await resolveRunnerPathAsync(cwd, filePath);
  return {
    filePath,
    cwd,
    normalizedFile,
    normalizedFileKey: normalizeFilePathLexical(normalizedFile),
    dbg,
  };
}

async function runCascade(
  filePath: string,
  cwd: string,
  options: CascadeOptions,
  cascadeStart: number,
): Promise<CascadeRun> {
  const target = await cascadeTargetFor(filePath, cwd, options.dbg);
  ensureCascadeTurnScope(options.turnSeq ?? 0);

  if (options.hasBlockers) {
    logCascade({ phase: "cascade_skip", filePath, reason: "primary_has_blockers" });
    return skippedCascade(filePath, "blockers");
  }

  const fileKind = detectFileKind(filePath);
  if (!fileKind) {
    logCascade({ phase: "cascade_skip", filePath, reason: "non_code_file" });
    return skippedCascade(filePath, "non_code");
  }

  primaryFilesThisTurn.add(target.normalizedFileKey);
  updateWordIndexForCascade({
    wordIndex: options.wordIndex,
    filePath: nodePath.resolve(filePath),
    content: options.fileContent,
    onUpdated: options.onWordIndexUpdated,
    dbg: options.dbg,
  });

  if (!CASCADE_GRAPH_KINDS.has(fileKind)) {
    logCascade({
      phase: "cascade_skip",
      filePath,
      reason: "unsupported_graph_kind",
      metadata: { fileKind },
    });
    return skippedCascade(filePath, "non_code");
  }

  const selection = await computeNeighborSelection(target, options, cascadeStart);
  logNeighborsComputed(target, selection);

  const lspService = getLSPService();
  const allDiags = await lspService.getAllDiagnostics();
  const scan = createNeighborScan(target, options, selection, lspService, allDiags);
  await collectNeighborDiagnostics(scan, selection.sortedNeighbors);
  await appendCascadeFallbacks(scan);
  return finishCascade(scan, selection);
}

export async function computeCascadeForFile(
  filePath: string,
  cwd: string,
  options: CascadeOptions = {},
): Promise<CascadeRun> {
  const cascadeStart = Date.now();
  try {
    return await runCascade(filePath, cwd, options, cascadeStart);
  } finally {
    releaseCascadeIdleTimers();
  }
}

function diagnosticDeltaKey(diagnostic: import("./types.ts").Diagnostic): string {
  return [
    diagnostic.id,
    diagnostic.rule ?? "",
    diagnostic.line ?? 0,
    diagnostic.column ?? 0,
    diagnostic.message,
  ].join(":");
}

function applyCascadeDeltaBaselines(
  neighbors: CascadeResult["neighbors"],
): CascadeResult["neighbors"] {
  return neighbors.map((neighbor) => {
    const baselineKey: `session.baseline.${string}` = `session.baseline.cascade.${normalizeFilePathLexical(neighbor.filePath)}`;
    const previous =
      cascadeDiagnosticBaselines.get(baselineKey) ?? sessionFacts.getSessionFact(baselineKey);
    cascadeDiagnosticBaselines.set(baselineKey, [...neighbor.diagnostics]);
    sessionFacts.setSessionFact(baselineKey, [...neighbor.diagnostics]);
    if (!previous) return neighbor;
    const before = new Set(previous.map(diagnosticDeltaKey));
    return {
      ...neighbor,
      diagnostics: neighbor.diagnostics.filter(
        (diagnostic) => !before.has(diagnosticDeltaKey(diagnostic)),
      ),
    };
  });
}

function fallbackIgnoreCandidates(
  allDiags: ReadonlyMap<string, unknown>,
  normalizedFileKey: string,
  cwd: string,
  allowedPaths: ReadonlySet<string> | undefined,
): string[] {
  const candidates: string[] = [];
  for (const diagPath of allDiags.keys()) {
    const diagKey = normalizeFilePathLexical(diagPath);
    if (diagKey === normalizedFileKey) continue;
    if (allowedPaths && !allowedPaths.has(diagKey)) continue;
    if (primaryFilesThisTurn.has(diagKey)) continue;
    if (isExternalOrVendorFile(diagPath, cwd)) continue;
    candidates.push(diagPath);
  }
  return candidates;
}

async function appendFallbackNeighbors(
  neighbors: CascadeResult["neighbors"],
  allDiags: Map<string, { diags: import("../lsp/client.ts").LSPDiagnostic[]; ts: number }>,
  normalizedFileKey: string,
  cwd: string,
  filePath: string,
  allowedPaths?: ReadonlySet<string>,
): Promise<boolean> {
  const now = Date.now();
  const seen = new Set(neighbors.map((n) => normalizeFilePathLexical(n.filePath)));
  const ignored = await ignoredCascadeNeighbors(
    fallbackIgnoreCandidates(allDiags, normalizedFileKey, cwd, allowedPaths),
    cwd,
  );
  let bindingRejected = false;
  for (const [diagPath, entry] of allDiags) {
    const { diags, ts } = entry;
    const diagKey = normalizeFilePathLexical(diagPath);
    if (diagKey === normalizedFileKey || seen.has(diagKey)) continue;
    if (allowedPaths && !allowedPaths.has(diagKey)) continue;
    if (primaryFilesThisTurn.has(diagKey)) continue;
    if (isExternalOrVendorFile(diagPath, cwd)) continue;
    if (ignored.has(diagPath)) continue;
    if (isTestRoleCollateral(diagPath)) continue;
    if (!(await pathExists(diagPath))) continue;
    if (now - ts > CASCADE_TTL_MS) continue;
    const boundToDisk = readBoundToCurrentDisk(entry);
    if (boundToDisk === false) {
      bindingRejected = true;
      logCascade({
        phase: "neighbor_fallback",
        filePath,
        neighborFile: diagPath,
        fallbackUsed: false,
        metadata: { bindingState: bindingStateLabel(false) },
      });
      continue;
    }
    const errors = convertLspDiagnostics(
      diags.filter((d) => d.severity === 1).slice(0, MAX_PER_FILE),
      diagPath,
    );
    if (errors.length === 0) continue;
    neighbors.push({
      filePath: diagPath,
      reason: "fallback",
      diagnostics: errors,
      lspTouched: false,
    });
    seen.add(diagKey);
    if (neighbors.length >= MAX_FILES) break;
  }
  return bindingRejected;
}

function shouldReadCascadeFromSnapshot(filePath: string): boolean {
  return getServersForFileWithConfig(filePath).some(
    (server) => server.autoPropagateDiagnostics === true,
  );
}

function neighborReason(
  importerSet: Set<string>,
  callerSet: Set<string>,
  neighborPath: string,
): CascadeResult["neighbors"][number]["reason"] {
  if (importerSet.has(neighborPath)) return "imports";
  if (callerSet.has(neighborPath)) return "calls";
  return "references";
}

async function formatCascadeResult(
  cwd: string,
  impact: CascadeImpact,
  neighbors: CascadeResult["neighbors"],
  totalNeighbors: number,
): Promise<string> {
  const diagnosticsBlock = await formatCascadeNeighborDiagnosticsAsync(cwd, neighbors, {
    noun: "neighbor",
    includeReason: true,
  });
  if (!diagnosticsBlock) return "";

  const impactHeader = formatImpactCascade(impact, RUNTIME_CONFIG.pipeline.cascadeMaxFiles);
  let out = impactHeader ? `${impactHeader}\n${diagnosticsBlock}` : diagnosticsBlock;

  const truncated = totalNeighbors - neighbors.length;
  if (truncated > 0) {
    const truncatedPaths = impact.neighborFiles.slice(neighbors.length, neighbors.length + 3);
    const truncatedNames = (
      await Promise.all(truncatedPaths.map((p) => toRunnerDisplayPathAsync(cwd, p)))
    ).join(", ");
    const moreLabel = truncatedNames
      ? `${truncated} more dependent file(s): ${truncatedNames}`
      : `${truncated} more dependent file(s)`;
    out += `\n... and ${moreLabel}`;
  }

  return out;
}

export async function dispatchLint(
  filePath: string,
  cwd: string,
  pi: PiAgentAPI,
  modifiedRanges?: ModifiedRange[],
  projectRoot?: string,
): Promise<string> {
  const isCurrent = captureDispatchOwner();
  const ctx = await loadSessionDispatchContext(
    { filePath, cwd, pi, options: { blockingOnly: true, modifiedRanges, projectRoot } },
    isCurrent,
  );
  if (!ctx) return "";
  sessionFacts.clearFileFactsFor(ctx.filePath);

  const kind = ctx.kind;
  if (!kind) return "";

  const groups = await withSpotbugsGroup(kind, getDispatchGroupsForKind(kind, pi), ctx);
  if (!isCurrent() || groups.length === 0) return "";

  await runProviders(ctx);
  if (!isCurrent()) return "";
  const result = await dispatchForFile(ctx, groups, sessionRunnerRegistry);
  if (!isCurrent()) return "";
  trackSessionSlopStats(ctx, result.diagnostics);
  return result.output;
}

export async function dispatchLintWithResult(
  filePath: string,
  cwd: string,
  pi: PiAgentAPI,
  modifiedRanges?: ModifiedRange[],
  logContext?: LogContext,
  options?: {
    blockingOnly?: boolean;
    projectRoot?: string;
    writeIndex?: number;
    telemetryModel?: string;
    telemetryProvider?: string;
  },
): Promise<DispatchResult> {
  const isCurrent = captureDispatchOwner();
  const ctx = await loadSessionDispatchContext(
    {
      filePath,
      cwd,
      pi,
      options: { ...options, blockingOnly: options?.blockingOnly ?? true, modifiedRanges },
    },
    isCurrent,
  );
  if (!ctx) return emptyDispatchResult();
  sessionFacts.clearFileFactsFor(ctx.filePath);

  const kind = ctx.kind;
  if (!kind) return emptyDispatchResult();

  const groups = await withSpotbugsGroup(kind, getDispatchGroupsForKind(kind, pi), ctx);
  if (!isCurrent() || groups.length === 0) return emptyDispatchResult();

  await runProviders(ctx);
  if (!isCurrent()) return emptyDispatchResult();
  const result = await dispatchForFile(ctx, groups, sessionRunnerRegistry);
  if (!isCurrent()) return emptyDispatchResult();
  trackSessionSlopStats(ctx, result.diagnostics);

  if (kind === "jsts" && logContext) {
    scheduleAstGrepWarningScan(filePath, cwd, pi, logContext);
  }

  return result;
}

export interface RunnerOutcome {
  runnerId: string;
  result: RunnerResult;
}

export async function dispatchLintDetailed(
  filePath: string,
  cwd: string,
  pi: PiAgentAPI,
  options?: {
    blockingOnly?: boolean;
    modifiedRanges?: ModifiedRange[];
    projectRoot?: string;
  },
): Promise<{ result: DispatchResult; runners: RunnerOutcome[] }> {
  const isCurrent = captureDispatchOwner();
  const empty = { result: emptyDispatchResult(), runners: [] };
  const ctx = await loadSessionDispatchContext(
    { filePath, cwd, pi, options: { ...options, blockingOnly: options?.blockingOnly ?? false } },
    isCurrent,
  );
  if (!ctx) return empty;
  sessionFacts.clearFileFactsFor(ctx.filePath);

  const kind = ctx.kind;
  if (!kind) return empty;

  const groups = await withSpotbugsGroup(kind, getDispatchGroupsForKind(kind, pi), ctx);
  if (!isCurrent() || groups.length === 0) return empty;

  const runners: RunnerOutcome[] = [];
  const sink: RunnerResultSink = (runnerId, result) => {
    runners.push({ runnerId, result });
  };

  await runProviders(ctx);
  if (!isCurrent()) return empty;
  const result = await dispatchForFile(ctx, groups, sessionRunnerRegistry, sink);
  if (!isCurrent()) return empty;
  trackSessionSlopStats(ctx, result.diagnostics);

  return { result, runners };
}

export function shouldDispatch(filePath: string): boolean {
  const kind = detectFileKind(filePath);
  return kind !== undefined;
}

export function getAvailableRunners(filePath: string): Promise<string[]> {
  return new Promise((resolve) => {
    resolve(listAvailableRunners(filePath));
  });
}

function listAvailableRunners(filePath: string): string[] {
  const kind = detectFileKind(filePath);
  if (!kind) return [];

  const normalizedPath = filePath.replace(/\\/g, "/");
  const pathForFilter = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
  const runners = sessionRunnerRegistry.getForKind(kind, pathForFilter);
  return runners.map((r) => r.id);
}
