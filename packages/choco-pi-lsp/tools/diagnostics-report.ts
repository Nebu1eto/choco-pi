import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { ProtocolDictionary } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeNumber, isRuntimeObject, isRuntimeString } from "./runtime-values.ts";

import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { arr, bool, num, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import {
  anchorsForDiagnostic,
  applyDispositionsAsync,
  applyWeakDispositionsAsync,
  getDispositionAsync,
  type DispositionCandidate,
} from "../clients/diagnostic-dispositions.ts";
import { applyInlineSuppressions } from "../clients/dispatch/inline-suppressions.ts";
import { gateFindingsByPathFreshnessAsync } from "../clients/advisory-provenance.ts";
import {
  loadRuleIdLanguageSuffixes,
  normalizeRuleId,
} from "../clients/dispatch/rule-id-normalize.ts";
import { applyRulePolicy, rulePolicyMapFromConfig } from "../clients/dispatch/rule-policy.ts";
import { loadPiLensProjectConfig, loadProjectLensConfig } from "../clients/project-lsp-config.ts";
import { renderDiagnosticsReportResult } from "./diagnostics-report-render.ts";
import { combineAbortSignals } from "../clients/deadline-utils.ts";
import { FS_FAN_OUT_LIMIT, filterBounded, mapBounded } from "../clients/bounded-map.ts";
import { loadProjectIgnoreMatcher } from "../clients/file-utils.ts";
import {
  isAtOrAboveHomeDir,
  normalizeFilePathAsync,
  normalizeFilePathLexical,
} from "../clients/path-utils.ts";
import { getLSPService } from "../clients/lsp/index.ts";
import { diagnosticServerId, primaryServerId } from "../clients/lsp/config.ts";
import type { LSPDiagnostic } from "../clients/lsp/client.ts";
import type { LSPWorkspaceUnconfirmedReason } from "../clients/lsp/index.ts";
import { getFullScanWallClockMs } from "../clients/lsp/workspace-sweep-hold.ts";
import { demoteInferredProjectSweepResults } from "../clients/lsp/inferred-project.ts";
import {
  hashDiagnosticContent,
  type BoundToCurrentDisk,
} from "../clients/lsp/diagnostic-binding.ts";
import type { CacheManager } from "../clients/cache-manager.ts";
import {
  loadProjectDiagnosticsDeltaReportAsync,
  loadProjectDiagnosticsSnapshotAsync,
  PROJECT_DIAGNOSTICS_CACHE_VERSION,
  reconcileProjectDiagnosticsSnapshotAsync,
} from "../clients/project-diagnostics/cache.ts";
import { formatCacheAge, formatNotRunEntry } from "../clients/project-diagnostics/extractors.ts";
import type { FreshProjectDiagnosticsResult } from "../clients/project-diagnostics/fresh-fetch.ts";
import {
  ANALYZER_IDS,
  fetchFreshProjectDiagnostics,
} from "../clients/project-diagnostics/fresh-fetch.ts";
import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { generatedSkipNotice, scanTruncationNotice } from "../clients/lsp-engine.ts";
import { scanProjectDiagnostics } from "../clients/project-diagnostics/scanner.ts";
import type {
  ProjectDiagnostic,
  ProjectDiagnosticsDeltaReport,
  ProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/types.ts";
import {
  getFileDiagnosticSummariesAsync,
  type FileDiagnosticSummary,
  reconcileScanDiagnostics,
  reconcileStaleWidgetDependencyBlockers,
  reconcileStaleWidgetFiles,
  type WidgetDiagnostic,
} from "../clients/widget-state.ts";
import { logLatency } from "../clients/latency-logger.ts";
import { convertLspDiagnostics } from "../clients/dispatch/utils/lsp-diagnostics.ts";
import { retagAuxiliaryDiagnosticsAsync } from "../clients/dispatch/auxiliary-lsp.ts";
import { detectFileRole } from "../clients/file-role.ts";
import { STALE_LINE_MARKER } from "../clients/stale-marker.ts";
import { makeProgressReporter } from "./scan-progress.ts";
import {
  demotePastEofDiagnosticsAsync,
  PAST_EOF_STALE_MARKER,
  resyncDocumentOnPastEof,
} from "../clients/diagnostic-line-freshness.ts";
import {
  isActionableWarningsReport,
  isCodeQualityWarningsReport,
} from "../clients/cache-record-schemas.ts";

const MAX_DIAGNOSTICS_PER_FILE = 50;

const MAX_PATHS_ENTRIES = 200;

const NOT_REQUESTED_REASON =
  "refresh_runners not requested this call (quick mode) — pass refresh_runners=cheap/all/cached to diagnostics_report mode=full to run it";

export type LSPServiceLike = ReturnType<typeof getLSPService> & {
  runWorkspaceDiagnostics?: (
    cwd: string,
    options?: {
      maxFiles?: number;
      signal?: AbortSignal;
      onProgress?: (completed: number, total: number) => void;
      onServerReady?: () => void;
      nextWriteIndex?: () => number;
      files?: string[];
    },
  ) => Promise<WorkspaceLspDiagnosticResult[]>;
};

type WorkspaceLspDiagnosticResult = {
  filePath: string;
  diagnostics: LSPDiagnostic[];
  count?: number;
  error?: string;
  timedOut?: boolean;
  unconfirmedReason?: LSPWorkspaceUnconfirmedReason;
  observedAt?: number;
  contentHash?: string;
  boundToCurrentDisk?: BoundToCurrentDisk;
  writeIndex?: number;
};

const FULL_SCAN_WALL_CLOCK_MS = getFullScanWallClockMs();

const FULL_SCAN_BINDING_YIELD_EVERY = 16;

async function hasStaleDiskBinding(result: WorkspaceLspDiagnosticResult): Promise<boolean> {
  if (result.boundToCurrentDisk === false) return true;
  if (result.boundToCurrentDisk === true || result.contentHash === undefined) return false;
  try {
    const content = await fs.readFile(result.filePath, "utf-8");
    return hashDiagnosticContent(content) !== result.contentHash;
  } catch {
    return false;
  }
}

async function findFullScanBindingMismatches(
  results: readonly WorkspaceLspDiagnosticResult[],
): Promise<WeakSet<WorkspaceLspDiagnosticResult>> {
  const mismatched = new WeakSet<WorkspaceLspDiagnosticResult>();
  let sinceYield = 0;
  for (const result of results) {
    if (await hasStaleDiskBinding(result)) mismatched.add(result);
    sinceYield += 1;
    if (sinceYield >= FULL_SCAN_BINDING_YIELD_EVERY) {
      sinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return mismatched;
}

interface DiagnosticsReportRequest {
  mode: string;
  severity: string;
  refreshRunners: ProtocolDictionary[string];
  maxProjectFiles: number | undefined;
  maxLspFiles: number | undefined;
  includeGenerated: boolean;
}

function positiveIntegerParam(value: RuntimeValue): number | undefined {
  return isRuntimeNumber(value) && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function parseDiagnosticsReportRequest(params: ProtocolDictionary): DiagnosticsReportRequest {
  return {
    mode: isRuntimeString(params.mode) ? params.mode : "delta",
    severity: isRuntimeString(params.severity) ? params.severity : "all",
    refreshRunners: params.refresh_runners,
    maxProjectFiles: positiveIntegerParam(params.max_project_files),
    maxLspFiles: positiveIntegerParam(params.max_lsp_files),
    includeGenerated: params.include_generated === true,
  };
}

function pathsErrorResult(mode: string, cause: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: cause instanceof Error ? cause.message : String(cause),
      },
    ],
    isError: true,
    details: { mode, pathsError: true },
  };
}

async function reportAllMode(request: {
  cwd: string;
  severity: string;
  staleDropped: Awaited<ReturnType<typeof reconcileStaleWidgetFiles>>;
  pathsScope: PathsScope | undefined;
  turnIndex: number | undefined;
}) {
  const { cwd, severity, staleDropped, pathsScope } = request;
  const dependencyGateStart = Date.now();
  const { demoted: dependencyDemoted, truncatedImports } =
    await reconcileStaleWidgetDependencyBlockers(cwd, request.turnIndex);
  logLatency({
    type: "phase",
    toolName: "diagnostics_report",
    filePath: cwd,
    phase: "blocker_freshness_widget_gate",
    durationMs: Date.now() - dependencyGateStart,
    metadata: {
      demoted: dependencyDemoted,
      truncatedImports,
      surface: "mode=all",
    },
  });
  return formatAllMode(
    cwd,
    severity,
    undefined,
    undefined,
    staleDropped,
    pathsScope,
    dependencyDemoted,
  );
}

const DIAGNOSTICS_REPORT_DESCRIPTION =
  "Query choco-pi-lsp's diagnostic state. mode=delta/all are cache-only and instant; " +
  "mode=full is an expensive active project-wide LSP scan merged with cached runner state.\n\n" +
  "IMPORTANT: unlike lsp_diagnostics (LSP only), this tool covers ALL dispatch " +
  "runners: LSP errors, tree-sitter structural rules, ast-grep security rules, " +
  "biome/ruff/eslint lint findings, complexity violations, and more.\n\n" +
  "mode=delta (default): all warnings for the current agent turn — fixable warnings " +
  "(actionable-warnings cache) AND code quality/style/complexity issues " +
  "(code-quality-warnings cache). Same scope as the turn-end advisory, current turn only.\n\n" +
  "mode=all: blocking errors and warnings — with the actual messages (line, rule, " +
  "text), not just counts — for every file the agent has " +
  "EDITED this session (files that went through the dispatch pipeline). " +
  "NOTE: unedited files with pre-existing errors do NOT appear here — this is " +
  "not a full project scan. Use before declaring work done; stale blocking " +
  "errors from earlier turns are visible even if they dropped from turn-end context.\n\n" +
  "mode=full: EXPENSIVE active scan. Runs project-wide LSP diagnostics for " +
  "all supported files (including unedited files), then merges/deduplicates " +
  "that with mode=all cached runner state. Optional refresh_runners=cheap/all/cached " +
  "folds in project-wide runner findings: the in-process scanners (tree-sitter + " +
  "fact-rules + ast-grep) plus a FRESH opengrep run — rather than a " +
  "possibly-stale session_start cache; each analyzer de-dupes against a " +
  "concurrent background run of itself, so this can't double-spawn.";

const DIAGNOSTICS_REPORT_PARAMETERS = hostParams(
  obj({
    mode: opt(
      oneOf(["delta", "all", "full"], {
        description:
          "delta = current turn's fixable warnings (default). " +
          "all = session diagnostics for edited/dispatched files. " +
          "full = expensive active project-wide LSP scan plus cached runner diagnostics.",
      }),
    ),
    refresh_runners: opt(
      union([bool(), oneOf(["cached", "cheap", "all", "none"])], {
        description:
          "mode=full only: false/none = LSP + widget state only. cached/cheap/all trigger a FRESH run (#585) of the project analyzers (opengrep) instead of reading a possibly-stale session_start cache; safe to relaunch since each analyzer de-dupes concurrent runs against the same project root. cheap/all additionally refresh the in-process runners (tree-sitter + fact-rules + ast-grep) first.",
      }),
    ),
    max_project_files: opt(
      num({
        description:
          "mode=full refresh_runners=cheap/all only: cap project files scanned by the cheap project runners (tree-sitter + fact-rules + ast-grep). Does NOT bound the LSP sweep — use max_lsp_files for that.",
      }),
    ),
    max_lsp_files: opt(
      num({
        description:
          "mode=full only: cap the number of files routed through the language server for the project-wide LSP sweep. On large projects (e.g. a Next.js app with thousands of source files) the uncapped sweep can take many minutes; set this to bound it. Default is generous (env CHOCO_PI_LSP_LSP_WORKSPACE_MAX_FILES, else 5000).",
      }),
    ),
    include_generated: opt(
      bool({
        description:
          "mode=full refresh_runners=cheap/all only (no effect with refresh_runners=cached/none, since no project scan runs to apply it to): scan WITHOUT the generated/artifact NAME-heuristic filter (lockfiles, gen.ts-style names, generated/ dirs, …). Default false. Use when a scan's 'excluded by generated-name heuristics' notice suggests a real file was skipped.",
      }),
    ),
    severity: opt(
      oneOf(["error", "warning", "all"], {
        description: "Filter by severity (default: all).",
      }),
    ),
    paths: opt(
      arr(str(), {
        maxItems: MAX_PATHS_ENTRIES,
        description:
          `Restrict any mode to an explicit file/directory list (max ${MAX_PATHS_ENTRIES} entries; ` +
          "more errors instead of silently truncating). Entries may be relative " +
          "(resolved against cwd) or absolute, and a directory entry matches all " +
          'files under it (e.g. "src/"). mode=delta/all are a pure post-filter ' +
          "of cached/session state — they can only show findings for files choco-pi-lsp " +
          "has already dispatched, so an unseen file shows nothing (use mode=full " +
          "for an active scan). mode=full actively scans exactly these paths (LSP " +
          "sweep + cheap in-process runners); the project snapshot is still a post-filtered " +
          "cache reads, never relaunched. Explicitly-listed files are NOT filtered " +
          "through the project ignore matcher (matching lsp_diagnostics' paths " +
          "semantics) — naming a file is assumed to mean it regardless of " +
          ".gitignore/.choco-pi-lsp.json; a directory entry's expansion still honors " +
          "ignore (and when the list mixes directories and files, mode=full scans " +
          "via the ignore-filtered walk, so an ignore-excluded file entry is only " +
          "guaranteed an active scan in a files-only list). Nonexistent entries " +
          "are skipped (mode=full notes them; useful for git-staged-file wrappers " +
          "where a deleted-but-staged path can appear).",
      }),
    ),
  }),
);

type RuntimeCoordinator = import("../clients/runtime-coordinator.ts").RuntimeCoordinator;

interface FullModeReportRequest {
  cwd: string;
  request: DiagnosticsReportRequest;
  abortSignal: AbortSignal | undefined;
  onUpdate: RuntimeValue;
  repaintLspStatus: (() => void) | undefined;
  pathsScope: PathsScope | undefined;
  getLspService: () => LSPServiceLike;
  cacheManager: CacheManager;
  nextWriteIndex: (() => number) | undefined;
  getRuntime: (() => RuntimeCoordinator | undefined) | undefined;
}

function reportFullMode(input: FullModeReportRequest) {
  const { request } = input;
  const ceiling = AbortSignal.timeout(FULL_SCAN_WALL_CLOCK_MS);
  const fullSignal = combineAbortSignals(input.abortSignal, ceiling);
  const onProgress = makeProgressReporter(input.onUpdate);
  return formatFullMode(input.cwd, request.severity, input.getLspService(), input.cacheManager, {
    refreshRunners: request.refreshRunners,
    maxProjectFiles: request.maxProjectFiles,
    maxLspFiles: request.maxLspFiles,
    includeGenerated: request.includeGenerated,
    signal: fullSignal,
    wallClockMs: FULL_SCAN_WALL_CLOCK_MS,
    onProgress,
    onServerReady: input.repaintLspStatus,
    pathsScope: input.pathsScope,
    nextWriteIndex: input.nextWriteIndex,
    runtime: input.getRuntime?.(),
  });
}

export function createLensDiagnosticsTool(
  cacheManager: CacheManager,
  getCwd: () => string,
  getLspService: () => LSPServiceLike = getLSPService,
  flushPending: () => Promise<void> = async () => {},
  nextWriteIndex?: () => number,
  captureLspStatusRepaint?: (ctx: RuntimeValue) => (() => void) | undefined,
  getRuntime?: () => RuntimeCoordinator | undefined,
) {
  return {
    name: "diagnostics_report" as const,
    label: "Project diagnostics",
    description: DIAGNOSTICS_REPORT_DESCRIPTION,
    promptSnippet: "Review cached or project-wide diagnostics.",
    renderResult: renderDiagnosticsReportResult,
    parameters: DIAGNOSTICS_REPORT_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: ProtocolDictionary,
      signal: AbortSignal | undefined,
      onUpdate: RuntimeValue,
      ctx: { cwd?: string; signal?: AbortSignal },
    ) {
      const repaintLspStatus = captureLspStatusRepaint?.(ctx);
      const request = parseDiagnosticsReportRequest(params);
      const cwd = ctx.cwd ?? getCwd();

      let pathsScope: PathsScope | undefined;
      try {
        pathsScope = await resolvePathsScope(cwd, params.paths);
      } catch (cause) {
        return pathsErrorResult(request.mode, cause);
      }

      const abortSignal = combineAbortSignals(signal, ctx.signal);

      await flushPending();
      const staleDropped = await reconcileStaleWidgetFiles();
      await loadProjectLensConfig(cwd);
      await loadRuleIdLanguageSuffixes();

      if (request.mode === "all") {
        return reportAllMode({
          cwd,
          severity: request.severity,
          staleDropped,
          pathsScope,
          turnIndex: getRuntime?.()?.turnIndex,
        });
      }
      if (request.mode === "full") {
        return reportFullMode({
          cwd,
          request,
          abortSignal,
          onUpdate,
          repaintLspStatus,
          pathsScope,
          getLspService,
          cacheManager,
          nextWriteIndex,
          getRuntime,
        });
      }
      return formatDeltaMode(cacheManager, cwd, request.severity, pathsScope);
    },
  };
}

function formatProjectDeltaDiagnostic(diagnostic: ProjectDiagnostic, stale: boolean): string {
  const marker = diagnostic.semantic === "blocking" || diagnostic.severity === "error" ? "🔴" : "ℹ";
  const rule = diagnostic.rule ?? diagnostic.code ?? diagnostic.runner;
  const where = stale ? STALE_LINE_MARKER : `L${diagnostic.line ?? "?"}`;
  return `  ${marker} ${where}  ${rule}  ${diagnostic.message}`;
}

async function appendProjectDiagnosticsDeltaLines(
  lines: string[],
  cwd: string,
  report: ProjectDiagnosticsDeltaReport | undefined,
  severity: string,
  includeFile: (filePath: string) => boolean,
): Promise<number> {
  const scoped = (report?.diagnostics ?? []).filter(
    (diagnostic) =>
      includeFile(diagnostic.filePath) &&
      matchesSeverity(projectDiagnosticToWidget(diagnostic), severity),
  );
  const gated = await gateFindingsByPathFreshnessAsync({
    store: "lens-diagnostics-delta-project",
    findings: scoped,
    cwd,
    scannedAt: report?.generatedAt,
    citedPath: (d) => d.filePath,
    onMissing: "drop",
  });
  const staleSet = new Set(gated.stale);
  const diagnostics = [...gated.live, ...gated.stale];
  const byFile = new Map<string, ProjectDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const filePath = path.resolve(diagnostic.filePath);
    const bucket = byFile.get(filePath) ?? [];
    bucket.push(diagnostic);
    byFile.set(filePath, bucket);
  }
  for (const [filePath, fileDiagnostics] of byFile) {
    const rel = path.relative(cwd, filePath);
    if (!lines.includes(rel)) lines.push(rel);
    for (const diagnostic of fileDiagnostics) {
      lines.push(formatProjectDeltaDiagnostic(diagnostic, staleSet.has(diagnostic)));
    }
  }
  return diagnostics.length;
}

async function filterDeltaReportDispositions(
  report: ProjectDiagnosticsDeltaReport | undefined,
  cwd: string,
  policyMap: ReturnType<typeof rulePolicyMapFromConfig>,
): Promise<ProjectDiagnosticsDeltaReport | undefined> {
  if (!report?.diagnostics.length) return report;
  const kept = await filterBounded(
    report.diagnostics,
    FS_FAN_OUT_LIMIT,
    async (d) =>
      (await applyWeakDispositionsAsync([projectDiagnosticToWidget(d)], cwd, d.filePath)).length ===
      1,
  );
  const policyKept = applyRulePolicy(kept, policyMap);
  if (policyKept.length === report.diagnostics.length) return report;
  return { ...report, diagnostics: policyKept };
}

function loadProjectRulePolicyMap(cwd: string) {
  return rulePolicyMapFromConfig(loadPiLensProjectConfig(cwd).rules);
}

async function applyDeltaFreshnessGate<W extends DispositionCandidate>(
  files: Array<{ filePath: string; warnings: W[] }>,
  cwd: string,
  generatedAt: string | undefined,
): Promise<Array<{ filePath: string; warnings: Array<W & { stale?: boolean }> }>> {
  if (!generatedAt) return files;
  const flat: Array<{ filePath: string; warning: W }> = [];
  for (const file of files) {
    for (const warning of file.warnings) flat.push({ filePath: file.filePath, warning });
  }
  if (flat.length === 0) return files;
  const gated = await gateFindingsByPathFreshnessAsync({
    store: "lens-diagnostics-delta",
    findings: flat,
    cwd,
    scannedAt: generatedAt,
    citedPath: (f) => f.filePath,
    onMissing: "drop",
  });
  const byFile = new Map<string, Array<W & { stale?: boolean }>>();
  for (const f of gated.live) {
    const arr = byFile.get(f.filePath) ?? [];
    arr.push(f.warning);
    byFile.set(f.filePath, arr);
  }
  for (const f of gated.stale) {
    const arr = byFile.get(f.filePath) ?? [];
    arr.push({ ...f.warning, stale: true, line: undefined });
    byFile.set(f.filePath, arr);
  }
  return files
    .map((file) => ({
      filePath: file.filePath,
      warnings: byFile.get(file.filePath) ?? [],
    }))
    .filter((file) => file.warnings.length > 0);
}

interface DeltaWarningLine {
  stale?: boolean;
  line?: number;
  rule?: string;
  code?: string;
  tool: string;
  message: string;
}

interface DeltaWarningFile {
  filePath: string;
  warnings: DeltaWarningLine[];
}

function pluralSuffix(count: number): string {
  return count === 1 ? "" : "s";
}

function appendDeltaWarningLines(
  lines: string[],
  files: DeltaWarningFile[],
  format: { cwd: string; marker: string; fileHeader: "always" | "once" },
): void {
  for (const file of files) {
    const rel = path.relative(format.cwd, file.filePath);
    if (format.fileHeader === "always" || !lines.includes(rel)) lines.push(rel);
    for (const w of file.warnings) {
      const where = w.stale ? STALE_LINE_MARKER : `L${w.line ?? "?"}`;
      lines.push(`  ${format.marker} ${where}  ${w.rule ?? w.code ?? w.tool}  ${w.message}`);
    }
  }
}

function countDeltaWarnings(files: DeltaWarningFile[]): number {
  return files.reduce((count, file) => count + file.warnings.length, 0);
}

async function emptyDeltaResult(
  cwd: string,
  severity: string,
  scope: {
    includeFile: (filePath: string) => boolean;
    policyMap: ReturnType<typeof loadProjectRulePolicyMap>;
    pathsScope: PathsScope | undefined;
    summaries: FileDiagnosticSummary[];
  },
): Promise<DiagnosticsToolResult> {
  let text = `No ${severity === "all" ? "" : severity + " "}issues in the current turn delta.`;
  const scoped = scope.summaries.filter((f) => scope.includeFile(f.filePath));
  const withPolicies = await mapBounded(scoped, FS_FAN_OUT_LIMIT, async (f) => ({
    ...f,
    diagnostics: applyRulePolicy(
      await applyWeakDispositionsAsync(f.diagnostics, cwd, f.filePath),
      scope.policyMap,
    ),
  }));
  const carried = withPolicies.filter((f) => f.diagnostics.length > 0);
  const carriedIssues = carried.reduce((n, f) => n + f.diagnostics.length, 0);
  if (carried.length > 0) {
    text += ` ${carriedIssues} finding${pluralSuffix(carriedIssues)} across ${carried.length} file${pluralSuffix(carried.length)} carried over from earlier this session — use mode=all to see them.`;
  }
  text += pathsScopeCacheOnlyNote(scope.pathsScope);
  return {
    content: [{ type: "text" as const, text }],
    details: { mode: "delta", warnings: 0, carriedOverFiles: carried.length },
  };
}

async function visibleDeltaWarningFiles<W extends DispositionCandidate>(
  files: Array<{ filePath: string; warnings?: W[] }> | undefined,
  cwd: string,
  includeFile: (filePath: string) => boolean,
  policyMap: ReturnType<typeof loadProjectRulePolicyMap>,
): Promise<Array<{ filePath: string; warnings: W[] }>> {
  const visible = (files ?? []).filter((file) => includeFile(file.filePath));
  const filtered = await mapBounded(visible, FS_FAN_OUT_LIMIT, async (file) => ({
    filePath: file.filePath,
    warnings: applyRulePolicy(
      await applyWeakDispositionsAsync(file.warnings ?? [], cwd, file.filePath),
      policyMap,
    ),
  }));
  return filtered.filter((file) => file.warnings.length > 0);
}

async function formatDeltaMode(
  cacheManager: CacheManager,
  cwd: string,
  severity: string,
  pathsScope?: PathsScope,
): Promise<DiagnosticsToolResult> {
  const actionable = (
    await cacheManager.readCacheAsync("actionable-warnings", cwd, isActionableWarningsReport)
  )?.data;
  const quality = (
    await cacheManager.readCacheAsync("code-quality-warnings", cwd, isCodeQualityWarningsReport)
  )?.data;
  const policyMap = loadProjectRulePolicyMap(cwd);
  const projectDelta = await filterDeltaReportDispositions(
    await loadProjectDiagnosticsDeltaReportAsync(cwd),
    cwd,
    policyMap,
  );
  const summaries = await getFileDiagnosticSummariesAsync();
  const ignoreFile = await loadCurrentIgnoreFilter(
    cwd,
    collectFilePaths([actionable?.files, quality?.files, projectDelta?.diagnostics, summaries]),
  );
  const includeFile = (filePath: string) =>
    ignoreFile(filePath) && (!pathsScope || pathsScope.includeFile(filePath));
  const actionableFiles = await applyDeltaFreshnessGate(
    await visibleDeltaWarningFiles(actionable?.files, cwd, includeFile, policyMap),
    cwd,
    actionable?.generatedAt,
  );
  const qualityFiles = await applyDeltaFreshnessGate(
    await visibleDeltaWarningFiles(quality?.files, cwd, includeFile, policyMap),
    cwd,
    quality?.generatedAt,
  );

  const lines: string[] = [];
  if (severity !== "error") {
    appendDeltaWarningLines(lines, actionableFiles, { cwd, marker: "⚠", fileHeader: "always" });
    appendDeltaWarningLines(lines, qualityFiles, { cwd, marker: "ℹ", fileHeader: "once" });
  }
  const projectDeltaCount = await appendProjectDiagnosticsDeltaLines(
    lines,
    cwd,
    projectDelta,
    severity,
    includeFile,
  );
  if (lines.length === 0) {
    return emptyDeltaResult(cwd, severity, { includeFile, policyMap, pathsScope, summaries });
  }

  const aw = countDeltaWarnings(actionableFiles);
  const cq = countDeltaWarnings(qualityFiles);
  const summary = `\nSummary (turn delta): ${aw} actionable warning${pluralSuffix(aw)} · ${cq} quality issue${pluralSuffix(cq)} · ${projectDeltaCount} project diagnostic${pluralSuffix(projectDeltaCount)}`;
  return {
    content: [{ type: "text" as const, text: lines.join("\n") + summary }],
    details: {
      mode: "delta",
      actionableWarnings: aw,
      qualityIssues: cq,
      projectDiagnostics: projectDeltaCount,
    },
  };
}

function collectFilePaths(
  groups: ReadonlyArray<ReadonlyArray<{ filePath: string }> | undefined>,
): string[] {
  const filePaths: string[] = [];
  for (const group of groups) {
    for (const entry of group ?? []) filePaths.push(entry.filePath);
  }
  return filePaths;
}

async function loadCurrentIgnoreFilter(
  cwd: string,
  filePaths: readonly string[],
): Promise<(filePath: string) => boolean> {
  try {
    const matcher = await loadProjectIgnoreMatcher(cwd);
    await matcher.loadPathChains(filePaths.map((filePath) => path.resolve(filePath)));
    return (filePath: string) => !matcher.isIgnored(path.resolve(filePath), false);
  } catch {
    return () => true;
  }
}

interface DiagnosticsToolResult {
  content: [{ type: "text"; text: string }];
  details: object;
}

interface PathsScope {
  includeFile: (filePath: string) => boolean;
  missing: string[];
  existingEntries: string[];
  hasDirectoryEntries: boolean;
}

async function statOrUndefined(entry: string): Promise<Stats | undefined> {
  try {
    return await fs.stat(entry);
  } catch {
    return undefined;
  }
}

async function resolvePathsScope(
  cwd: string,
  rawPaths: RuntimeValue,
): Promise<PathsScope | undefined> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) return undefined;
  if (rawPaths.length > MAX_PATHS_ENTRIES) {
    throw new Error(
      `paths has ${rawPaths.length} entries, over the ${MAX_PATHS_ENTRIES} cap. ` +
        "Narrow the list or omit paths to scan without a restriction.",
    );
  }
  const candidates: readonly unknown[] = rawPaths;
  const entries = candidates
    .filter((entry): entry is string => isRuntimeString(entry) && entry.trim().length > 0)
    .map((entry) => path.resolve(path.isAbsolute(entry) ? entry : path.resolve(cwd, entry)));

  const missing: string[] = [];
  const fileEntries: string[] = [];
  const existingEntries: string[] = [];
  const dirEntries: string[] = [];
  const stats = await mapBounded(entries, FS_FAN_OUT_LIMIT, statOrUndefined);
  for (const [index, entry] of entries.entries()) {
    const stat = stats[index];
    if (!stat) {
      missing.push(entry);
      fileEntries.push(entry);
      continue;
    }
    if (stat.isDirectory()) {
      dirEntries.push(entry);
    } else {
      fileEntries.push(entry);
      existingEntries.push(entry);
    }
  }

  const fileKeys = new Set(await mapBounded(fileEntries, FS_FAN_OUT_LIMIT, pathsScopeKey));
  const dirPrefixes = await mapBounded(dirEntries, FS_FAN_OUT_LIMIT, pathsScopeKey);

  const includeFile = (filePath: string): boolean => {
    const key = normalizeFilePathLexical(path.resolve(filePath));
    if (fileKeys.has(key)) return true;
    return dirPrefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}/`));
  };

  return {
    includeFile,
    missing,
    existingEntries,
    hasDirectoryEntries: dirEntries.length > 0,
  };
}

async function pathsScopeKey(entry: string): Promise<string> {
  return normalizeFilePathLexical(await normalizeFilePathAsync(entry));
}

function pathsScopeCacheOnlyNote(scope: PathsScope | undefined): string {
  if (!scope) return "";
  return (
    "\n\nNote: paths restricts this to cached findings for files choco-pi-lsp has " +
    "already dispatched this session — mode=delta/all can't see files it " +
    "hasn't touched. Use mode=full to actively scan exactly these paths."
  );
}

function pathsScopeMissingNote(scope: PathsScope | undefined): string {
  if (!scope || scope.missing.length === 0) return "";
  const shown = scope.missing.slice(0, 10).map((p) => path.basename(p));
  const more =
    scope.missing.length > shown.length ? ` (+${scope.missing.length - shown.length} more)` : "";
  return `\n\n⚠ Skipped ${scope.missing.length} path(s) not found on disk: ${shown.join(", ")}${more}`;
}

function filterProjectDiagnosticsSnapshot(
  snapshot: ProjectDiagnosticsSnapshot | undefined,
  includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsSnapshot | undefined {
  if (!snapshot) return undefined;
  return {
    ...snapshot,
    diagnostics: snapshot.diagnostics.filter((d) => includeFile(d.filePath)),
  };
}

function filterProjectDiagnosticsDeltaReport(
  report: ProjectDiagnosticsDeltaReport | undefined,
  includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsDeltaReport | undefined {
  if (!report) return undefined;
  return {
    ...report,
    diagnostics: report.diagnostics.filter((d) => includeFile(d.filePath)),
  };
}

function applyProjectRulePolicy<T extends { diagnostics: ProjectDiagnostic[] }>(
  value: T | undefined,
  policyMap: ReturnType<typeof rulePolicyMapFromConfig>,
): T | undefined {
  if (!value) return undefined;
  return { ...value, diagnostics: applyRulePolicy(value.diagnostics, policyMap) };
}

function isErrorLike(d: WidgetDiagnostic): boolean {
  if (d.stale) return false;
  return d.semantic === "blocking" || d.severity === "error";
}

function matchesSeverity(d: WidgetDiagnostic, severity: string): boolean {
  if (severity === "error") return isErrorLike(d);
  if (severity === "warning") return !isErrorLike(d);
  return true;
}

function severityRank(d: WidgetDiagnostic): number {
  if (d.semantic === "blocking") return 0;
  if (d.severity === "error") return 1;
  if (d.severity === "warning") return 2;
  return 3;
}

function bySeverityThenLine(a: WidgetDiagnostic, b: WidgetDiagnostic): number {
  return severityRank(a) - severityRank(b) || (a.line ?? 0) - (b.line ?? 0);
}

function lspSeverityName(severity: LSPDiagnostic["severity"]): string {
  if (severity === 1) return "error";
  if (severity === 2) return "warning";
  if (severity === 3) return "info";
  return "hint";
}

function lspRuleId(diagnostic: LSPDiagnostic): string {
  const code = diagnostic.code === undefined ? undefined : String(diagnostic.code);
  if (diagnostic.source && code) return `${diagnostic.source}:${code}`;
  return diagnostic.source ?? code ?? "lsp";
}

function lspDiagnosticToWidget(diagnostic: LSPDiagnostic): WidgetDiagnostic {
  const severity = lspSeverityName(diagnostic.severity);
  const rule = lspRuleId(diagnostic);
  return {
    severity,
    semantic: diagnostic.severity === 1 ? "blocking" : "warning",
    message: diagnostic.message,
    line: diagnostic.range.start.line + 1,
    col: diagnostic.range.start.character + 1,
    rule,
    tool: "lsp",
  };
}

function projectDiagnosticToWidget(diagnostic: ProjectDiagnostic): WidgetDiagnostic {
  return {
    severity: diagnostic.severity,
    semantic: diagnostic.semantic,
    message: diagnostic.message,
    line: diagnostic.line,
    col: diagnostic.column,
    rule: diagnostic.rule ?? diagnostic.code,
    tool: diagnostic.runner || diagnostic.tool,
  };
}

function diagnosticDedupKey(filePath: string, diagnostic: WidgetDiagnostic): string {
  const ruleId = normalizeRuleId(diagnostic.rule ?? diagnostic.tool ?? "");
  return [path.resolve(filePath), diagnostic.line ?? "?", ruleId].join(":");
}

function summarizeDiagnostics(
  filePath: string,
  diagnostics: WidgetDiagnostic[],
  hasFinalSnapshot: boolean,
): FileDiagnosticSummary {
  let blocking = 0;
  let errors = 0;
  let warnings = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.stale) continue;
    if (diagnostic.semantic === "blocking") blocking++;
    if (diagnostic.severity === "error") errors++;
    else if (
      diagnostic.severity === "warning" ||
      diagnostic.severity === "hint" ||
      diagnostic.severity === "info"
    )
      warnings++;
  }
  return {
    filePath,
    blocking,
    errors,
    warnings,
    hasFinalSnapshot,
    diagnostics,
  };
}

interface UnconfirmedReasonText {
  budget: string;
  inconclusive: string;
  coverage_gap: string;
  service_destroyed: string;
  error: string;
  binding_mismatch: string;
}

const UNCONFIRMED_REASON_SENTENCE: UnconfirmedReasonText = {
  budget: "check didn't complete within budget",
  inconclusive: "check was inconclusive (notify-write or diagnostics wait timed out)",
  coverage_gap: "an auxiliary scanner coverage gap",
  service_destroyed: "the LSP service was reset mid-sweep",
  error: "check errored",
  binding_mismatch: "the file changed on disk since this result was computed",
};

const UNCONFIRMED_REASON_COUNT_LABEL: UnconfirmedReasonText = {
  budget: "timed out",
  inconclusive: "inconclusive",
  coverage_gap: "coverage gap",
  service_destroyed: "service reset mid-sweep",
  error: "errored",
  binding_mismatch: "stale binding",
};

function classifyUnconfirmedReason(
  result: WorkspaceLspDiagnosticResult,
  mismatched: WeakSet<WorkspaceLspDiagnosticResult>,
): LSPWorkspaceUnconfirmedReason {
  if (mismatched.has(result)) return "binding_mismatch";
  return result.unconfirmedReason ?? (result.error ? "error" : "budget");
}

function tallyUnconfirmedReasons(
  results: readonly WorkspaceLspDiagnosticResult[],
  mismatched: WeakSet<WorkspaceLspDiagnosticResult>,
): Map<LSPWorkspaceUnconfirmedReason, number> {
  const tally = new Map<LSPWorkspaceUnconfirmedReason, number>();
  for (const result of results) {
    const reason = classifyUnconfirmedReason(result, mismatched);
    tally.set(reason, (tally.get(reason) ?? 0) + 1);
  }
  return tally;
}

function formatUnconfirmedReasonClause(tally: Map<LSPWorkspaceUnconfirmedReason, number>): string {
  const entries = [...tally.entries()].filter(([, count]) => count > 0);
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    return UNCONFIRMED_REASON_SENTENCE[entries[0][0]];
  }
  return entries
    .map(([reason, count]) => `${count} ${UNCONFIRMED_REASON_COUNT_LABEL[reason]}`)
    .join(", ");
}

function tallyLspByPrimaryServer(
  confirmed: WorkspaceLspDiagnosticResult[],
  unconfirmed: WorkspaceLspDiagnosticResult[],
): Map<string, { confirmed: number; total: number }> {
  const byServer = new Map<string, { confirmed: number; total: number }>();
  const bump = (filePath: string, wasConfirmed: boolean) => {
    const id = primaryServerId(filePath) ?? "unknown";
    const entry = byServer.get(id) ?? { confirmed: 0, total: 0 };
    entry.total += 1;
    if (wasConfirmed) entry.confirmed += 1;
    byServer.set(id, entry);
  };
  for (const result of confirmed) bump(result.filePath, true);
  for (const result of unconfirmed) bump(result.filePath, false);
  return byServer;
}

function formatLspServerBreakdown(
  byServer: Map<string, { confirmed: number; total: number }>,
): string {
  return [...byServer.entries()]
    .sort((a, b) => {
      const rateA = a[1].confirmed / a[1].total;
      const rateB = b[1].confirmed / b[1].total;
      return rateA - rateB;
    })
    .map(([id, { confirmed, total }]) => `${id}: ${confirmed}/${total}`)
    .join(", ");
}

function tallyLspPrimaryVsAuxiliary(results: WorkspaceLspDiagnosticResult[]) {
  let primary = 0;
  let auxiliary = 0;
  for (const result of results) {
    const primaryId = primaryServerId(result.filePath);
    for (const diagnostic of result.diagnostics ?? []) {
      if (diagnosticServerId(diagnostic) === primaryId) primary += 1;
      else auxiliary += 1;
    }
  }
  return { primary, auxiliary };
}

function mergeDiagnosticsWithWidgetSummaries(
  widgetSummaries: FileDiagnosticSummary[],
  lspResults: WorkspaceLspDiagnosticResult[],
  projectSnapshot?: ProjectDiagnosticsSnapshot,
  projectDelta?: ProjectDiagnosticsDeltaReport,
): FileDiagnosticSummary[] {
  const byFile = new Map<string, FileDiagnosticSummary>();
  const seen = new Set<string>();

  for (const summary of widgetSummaries) {
    const filePath = path.resolve(summary.filePath);
    const diagnostics = (summary.diagnostics ?? []).map((d) => ({ ...d }));
    byFile.set(filePath, { ...summary, filePath, diagnostics });
    for (const diagnostic of diagnostics) {
      seen.add(diagnosticDedupKey(filePath, diagnostic));
    }
  }

  const addDiagnostic = (filePath: string, widgetDiagnostic: WidgetDiagnostic) => {
    const existing = byFile.get(filePath);
    const diagnostics = existing ? [...existing.diagnostics] : [];
    const key = diagnosticDedupKey(filePath, widgetDiagnostic);
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(widgetDiagnostic);
    byFile.set(
      filePath,
      summarizeDiagnostics(filePath, diagnostics, existing?.hasFinalSnapshot ?? true),
    );
  };

  for (const result of lspResults) {
    const filePath = path.resolve(result.filePath);
    for (const diagnostic of result.diagnostics ?? []) {
      addDiagnostic(filePath, lspDiagnosticToWidget(diagnostic));
    }
  }

  for (const diagnostic of projectSnapshot?.diagnostics ?? []) {
    addDiagnostic(path.resolve(diagnostic.filePath), projectDiagnosticToWidget(diagnostic));
  }
  for (const diagnostic of projectDelta?.diagnostics ?? []) {
    addDiagnostic(path.resolve(diagnostic.filePath), projectDiagnosticToWidget(diagnostic));
  }

  return [...byFile.values()];
}

async function markFlaggedDiagnostics(
  cwd: string,
  filePath: string,
  diagnostics: WidgetDiagnostic[],
  content: string,
): Promise<void> {
  const entries = await mapBounded(diagnostics, FS_FAN_OUT_LIMIT, (d) =>
    getDispositionAsync(cwd, anchorsForDiagnostic(cwd, filePath, d, content).weak),
  );
  for (const [index, d] of diagnostics.entries()) {
    if (entries[index]?.disposition === "flagged") d.flagged = true;
  }
}

async function applyInlineSuppressionsToSummaries(
  summaries: FileDiagnosticSummary[],
  cwd: string,
  policyMap: ReturnType<typeof rulePolicyMapFromConfig>,
): Promise<FileDiagnosticSummary[]> {
  return mapBounded(summaries, FS_FAN_OUT_LIMIT, async (summary) => {
    if (!summary.diagnostics.length) return summary;
    let content: string;
    try {
      content = await fs.readFile(summary.filePath, "utf8");
    } catch {
      const policyKept = applyRulePolicy(summary.diagnostics, policyMap);
      return policyKept.length === summary.diagnostics.length
        ? summary
        : summarizeDiagnostics(summary.filePath, policyKept, summary.hasFinalSnapshot);
    }
    const inlineKept = applyInlineSuppressions(summary.diagnostics, content);
    const kept = await applyDispositionsAsync(inlineKept, cwd, summary.filePath, content);
    const policyKept = applyRulePolicy(kept, policyMap);
    await markFlaggedDiagnostics(cwd, summary.filePath, policyKept, content);
    if (policyKept.length === summary.diagnostics.length) return summary;
    return summarizeDiagnostics(summary.filePath, policyKept, summary.hasFinalSnapshot);
  });
}

function shouldUseCachedProjectDiagnostics(value: RuntimeValue): boolean {
  return value === "cached";
}

function shouldRefreshProjectDiagnostics(value: RuntimeValue): boolean {
  return value === "cheap" || value === "all";
}

function shouldIncludeProjectRunners(value: RuntimeValue): boolean {
  return shouldRefreshProjectDiagnostics(value) || value === "cached";
}

function foldExtraDiagnosticsIntoSnapshot(
  snapshot: ProjectDiagnosticsSnapshot | undefined,
  extra: ProjectDiagnostic[],
  runners: string[],
  cwd: string,
): ProjectDiagnosticsSnapshot | undefined {
  if (extra.length === 0) return snapshot;
  if (snapshot) {
    const merged = new Set([...snapshot.runners, ...runners]);
    return {
      ...snapshot,
      diagnostics: [...snapshot.diagnostics, ...extra],
      runners: [...merged],
    };
  }
  return {
    version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
    cwd,
    tier: "all",
    scannedAt: new Date().toISOString(),
    diagnostics: extra,
    filesScanned: 0,
    runners,
  };
}

async function getProjectDiagnosticsSnapshotForFullMode(
  cwd: string,
  options: {
    refreshRunners?: RuntimeValue;
    maxProjectFiles?: number;
    signal?: AbortSignal;
    files?: string[];
    includeGenerated?: boolean;
  },
): Promise<ProjectDiagnosticsSnapshot | undefined> {
  if (shouldRefreshProjectDiagnostics(options.refreshRunners)) {
    return scanProjectDiagnostics({
      cwd,
      tier: "cheap",
      maxFiles: options.maxProjectFiles,
      signal: options.signal,
      files: options.files,
      includeGenerated: options.includeGenerated,
    });
  }
  if (shouldUseCachedProjectDiagnostics(options.refreshRunners)) {
    const cached = await loadProjectDiagnosticsSnapshotAsync(cwd);
    return cached ? (await reconcileProjectDiagnosticsSnapshotAsync(cached)).snapshot : undefined;
  }
  return undefined;
}

interface FullModeOptions {
  refreshRunners?: RuntimeValue;
  maxProjectFiles?: number;
  maxLspFiles?: number;
  signal?: AbortSignal;
  wallClockMs?: number;
  onProgress?: (completed: number, total: number) => void;
  onServerReady?: () => void;
  pathsScope?: PathsScope;
  nextWriteIndex?: () => number;
  runtime?: RuntimeCoordinator;
  includeGenerated?: boolean;
}

interface FullModeRun {
  cwd: string;
  lspService: LSPServiceLike;
  cacheManager: CacheManager;
  options: FullModeOptions;
  explicitFiles: string[] | undefined;
  projectRunnersRequested: boolean;
}

interface FullScanInputs {
  rawLspResults: WorkspaceLspDiagnosticResult[];
  rawProjectSnapshot: ProjectDiagnosticsSnapshot | undefined;
  extracted: FreshProjectDiagnosticsResult;
  aborted: boolean;
}

interface LspSweepPartition {
  confirmed: WorkspaceLspDiagnosticResult[];
  unconfirmed: WorkspaceLspDiagnosticResult[];
  mismatched: WeakSet<WorkspaceLspDiagnosticResult>;
}

interface FullModeFindings {
  projectSnapshot: ProjectDiagnosticsSnapshot | undefined;
  projectDelta: ProjectDiagnosticsDeltaReport | undefined;
  summaries: FileDiagnosticSummary[];
}

interface FullModeObservations {
  lspServerBreakdown: Map<string, { confirmed: number; total: number }>;
  lspPrimaryVsAuxiliary: { primary: number; auxiliary: number };
  walkUnsafeRoot: boolean;
  abortedIds: Set<string>;
}

async function loadRunIncludeFile(
  run: FullModeRun,
  filePaths: readonly string[],
): Promise<(filePath: string) => boolean> {
  const { pathsScope } = run.options;
  const ignoreFile = await loadCurrentIgnoreFilter(run.cwd, filePaths);
  return (filePath) => ignoreFile(filePath) && (!pathsScope || pathsScope.includeFile(filePath));
}

function createFullModeRun(
  cwd: string,
  lspService: LSPServiceLike,
  cacheManager: CacheManager,
  options: FullModeOptions,
): FullModeRun {
  const { pathsScope } = options;
  return {
    cwd,
    lspService,
    cacheManager,
    options,
    explicitFiles:
      pathsScope && !pathsScope.hasDirectoryEntries ? pathsScope.existingEntries : undefined,
    projectRunnersRequested: shouldIncludeProjectRunners(options.refreshRunners),
  };
}

function notRequestedAnalyzerResult(): FreshProjectDiagnosticsResult {
  return {
    diagnostics: [],
    runners: [],
    cold: [...ANALYZER_IDS],
    coldReasons: Object.fromEntries(ANALYZER_IDS.map((id) => [id, NOT_REQUESTED_REASON])),
    failed: [],
    timings: {},
  };
}

function fetchFullModeAnalyzers(run: FullModeRun): Promise<FreshProjectDiagnosticsResult> {
  if (!run.projectRunnersRequested) {
    return Promise.resolve<FreshProjectDiagnosticsResult>(notRequestedAnalyzerResult());
  }
  return loadBootstrapClients().then((clients) =>
    fetchFreshProjectDiagnostics(run.cacheManager, run.cwd, clients, run.options.signal, {
      runtime: run.options.runtime,
    }),
  );
}

async function collectFullScanInputs(
  run: FullModeRun,
  runWorkspaceDiagnostics: NonNullable<LSPServiceLike["runWorkspaceDiagnostics"]>,
): Promise<FullScanInputs> {
  const { options } = run;
  const analyzersPromise = fetchFullModeAnalyzers(run);
  const [rawLspResults, rawProjectSnapshot, extracted] = await Promise.all([
    runWorkspaceDiagnostics.call(run.lspService, run.cwd, {
      maxFiles: options.maxLspFiles,
      signal: options.signal,
      onProgress: options.onProgress,
      onServerReady: options.onServerReady,
      nextWriteIndex: options.nextWriteIndex,
      files: run.explicitFiles,
    }),
    getProjectDiagnosticsSnapshotForFullMode(run.cwd, {
      ...options,
      files: run.explicitFiles,
    }),
    analyzersPromise,
  ]);
  return {
    rawLspResults,
    rawProjectSnapshot,
    extracted,
    aborted: options.signal?.aborted ?? false,
  };
}

async function partitionLspSweep(
  run: FullModeRun,
  rawLspResults: WorkspaceLspDiagnosticResult[],
): Promise<LspSweepPartition> {
  const includeFile = await loadRunIncludeFile(run, collectFilePaths([rawLspResults]));
  const lspResults = await demoteInferredProjectSweepResults(
    rawLspResults.filter((result) => includeFile(result.filePath)),
    run.cwd,
    run.lspService,
    run.options.signal,
  );
  const mismatched = await findFullScanBindingMismatches(lspResults);
  const isConfirmed = (result: WorkspaceLspDiagnosticResult) =>
    !result.timedOut && !result.error && !mismatched.has(result);
  return {
    confirmed: lspResults.filter(isConfirmed),
    unconfirmed: lspResults.filter((result) => !isConfirmed(result)),
    mismatched,
  };
}

async function recordConfirmedLspDiagnostics(
  run: FullModeRun,
  confirmed: WorkspaceLspDiagnosticResult[],
): Promise<void> {
  for (const result of confirmed) {
    try {
      const diagnostics = convertLspDiagnostics(result.diagnostics, result.filePath, {
        scanOrigin: "lens_diagnostics_full",
      });
      const retagged = await retagAuxiliaryDiagnosticsAsync(diagnostics, result.diagnostics, "", {
        cwd: run.cwd,
        fileRole: detectFileRole(result.filePath),
      });
      reconcileScanDiagnostics(
        result.filePath,
        retagged,
        true,
        result.writeIndex ?? run.options.nextWriteIndex?.(),
        result.observedAt,
      );
    } catch {}
  }
}

async function mergeFullModeFindings(
  run: FullModeRun,
  inputs: FullScanInputs,
  confirmed: WorkspaceLspDiagnosticResult[],
): Promise<FullModeFindings> {
  const { cwd } = run;
  const policyMap = loadProjectRulePolicyMap(cwd);
  const deltaReport = await loadProjectDiagnosticsDeltaReportAsync(cwd);
  const widgetSummaries = await getFileDiagnosticSummariesAsync();
  const includeFile = await loadRunIncludeFile(
    run,
    collectFilePaths([
      inputs.rawProjectSnapshot?.diagnostics,
      inputs.extracted.diagnostics,
      deltaReport?.diagnostics,
      widgetSummaries,
    ]),
  );
  const scannedSnapshot = filterProjectDiagnosticsSnapshot(inputs.rawProjectSnapshot, includeFile);
  const projectSnapshot = applyProjectRulePolicy(
    foldExtraDiagnosticsIntoSnapshot(
      scannedSnapshot,
      inputs.extracted.diagnostics.filter((d) => includeFile(d.filePath)),
      inputs.extracted.runners,
      cwd,
    ),
    policyMap,
  );
  const projectDelta = applyProjectRulePolicy(
    filterProjectDiagnosticsDeltaReport(deltaReport, includeFile),
    policyMap,
  );
  const summaries = await applyInlineSuppressionsToSummaries(
    mergeDiagnosticsWithWidgetSummaries(
      widgetSummaries.filter((summary) => includeFile(summary.filePath)),
      confirmed,
      projectSnapshot,
      projectDelta,
    ),
    cwd,
    policyMap,
  );
  return { projectSnapshot, projectDelta, summaries };
}

function fullModeDetailOverrides(inputs: FullScanInputs, findings: FullModeFindings) {
  const { projectSnapshot, projectDelta } = findings;
  return {
    mode: "full",
    lspFilesChecked: inputs.rawLspResults.length,
    partial: inputs.aborted,
    projectDiagnostics:
      projectSnapshot === undefined
        ? undefined
        : {
            tier: projectSnapshot.tier,
            filesScanned: projectSnapshot.filesScanned,
            diagnostics: projectSnapshot.diagnostics.length,
            runners: projectSnapshot.runners,
          },
    projectDiagnosticsDelta:
      projectDelta === undefined
        ? undefined
        : {
            diagnostics: projectDelta.diagnostics.length,
            sources: projectDelta.sources,
            turnIndex: projectDelta.turnIndex,
          },
  };
}

function unconfirmedLspNote(
  partition: LspSweepPartition,
  breakdown: FullModeObservations["lspServerBreakdown"],
): string {
  const { confirmed, unconfirmed, mismatched } = partition;
  if (unconfirmed.length === 0) return "";
  const reasons = formatUnconfirmedReasonClause(tallyUnconfirmedReasons(unconfirmed, mismatched));
  const serverBreakdownClause =
    breakdown.size > 1 ? ` — by server: ${formatLspServerBreakdown(breakdown)}.` : "";
  const files = unconfirmed
    .slice(0, 20)
    .map((result) => result.filePath)
    .join(", ");
  const more = unconfirmed.length > 20 ? ", …" : "";
  return (
    `\n\n⚠ LSP sweep: ${confirmed.length} file(s) confirmed via LSP, ` +
    `${unconfirmed.length} unconfirmed (${reasons})${serverBreakdownClause} — NOT the same as 0 diagnostics for: ${files}${more}. These files' LSP contribution is excluded from this result; re-run mode=full to retry them (they may still show findings above from cached/project-runner state).`
  );
}

function lspPrimaryVsAuxiliaryNote(tally: FullModeObservations["lspPrimaryVsAuxiliary"]): string {
  if (tally.primary + tally.auxiliary === 0) return "";
  return (
    `\n\nLSP sweep findings: ${tally.primary} primary (language server), ` +
    `${tally.auxiliary} auxiliary (ast-grep/opengrep/zizmor/typos/marksman/...).`
  );
}

function coldAnalyzersNote(
  extracted: FreshProjectDiagnosticsResult,
  projectRunnersRequested: boolean,
  abortedIds: Set<string>,
): string {
  if (extracted.unsafeRoot) {
    return `\n\nheavyweight analyzers skipped: the working directory resolves at or above the home directory, so a fresh project scan would walk every unrelated tree under it. Re-run from inside a project directory. Absence of their findings is NOT a clean verdict.`;
  }
  const genuinelyColdIds = extracted.cold.filter((id) => !abortedIds.has(id));
  if (genuinelyColdIds.length === 0) return "";
  if (!projectRunnersRequested) {
    return `\n\nnot run this call (quick mode): ${genuinelyColdIds.join(", ")}. ${NOT_REQUESTED_REASON}. Absence of their findings is NOT a clean verdict.`;
  }
  const entries = genuinelyColdIds
    .map((id) => formatNotRunEntry(id, extracted.coldReasons))
    .join(", ");
  return `\n\ncold (not applicable / unavailable this run): ${entries}. These analyzers have not contributed to this result — absence of their findings is NOT a clean verdict.`;
}

function testRunnerEditScopedNote(extracted: FreshProjectDiagnosticsResult): string {
  if (!extracted.runners.includes("test-runner")) return "";
  return `\n\ntest-runner coverage is edit-scoped, NOT a full-project run: its findings only reflect the test file(s) touched by the most recent edit's turn_end fire, not a fresh whole-project test suite run (mode=full never re-runs the suite — see fresh-fetch.ts). Absence of test-runner findings elsewhere in the project is NOT a clean verdict, and presence here does not mean "just checked" — it may be from several turns ago.`;
}

function failedAnalyzersNote(failedAnalyzers: { id: string; summary: string }[]): string {
  if (failedAnalyzers.length === 0) return "";
  const entries = failedAnalyzers.map(({ id, summary }) => `${id} — ${summary}`).join(", ");
  return `\n\nfailed (ran, but no trustworthy result): ${entries}. These analyzers were not cached and will be retried; absence of their findings is NOT a clean verdict.`;
}

function dispositionSuppressedNote(extracted: FreshProjectDiagnosticsResult): string {
  const suppressed = extracted.dispositionSuppressed ?? 0;
  if (!(suppressed > 0)) return "";
  const byLane = Object.entries(extracted.dispositionSuppressedByLane ?? {})
    .map(([id, count]) => `${id} ${count}`)
    .join(", ");
  return `\n\nsuppressed by disposition: ${extracted.dispositionSuppressed} finding(s) dropped from this result because they're marked false-positive or won't-fix (${byLane}). Not a clean verdict for those locations — they were found, then intentionally hidden.`;
}

function walkUnsafeRootNote(walkUnsafeRoot: boolean): string {
  if (!walkUnsafeRoot) return "";
  return `\n\nproject file walk skipped: the working directory resolves at or above the home directory, so the cheap project scan and the LSP workspace sweep would each enumerate every unrelated tree under it. Re-run from inside a project directory. Absence of their findings is NOT a clean verdict.`;
}

function projectSnapshotNotices(projectSnapshot: ProjectDiagnosticsSnapshot | undefined): string {
  if (!projectSnapshot) return "";
  const notices = [scanTruncationNotice(projectSnapshot), generatedSkipNotice(projectSnapshot)];
  return notices.map((notice) => (notice ? `\n\n${notice}` : "")).join("");
}

function abortedAnalyzersNote(abortedIds: Set<string>): string {
  if (abortedIds.size === 0) return "";
  return `\n\nstopped mid-scan (still running in the background, not reflected in this result): ${[...abortedIds].join(", ")}. Not a clean verdict for these — re-run mode=full to pick up their result once it's cached.`;
}

function analyzerFreshnessNotes(extracted: FreshProjectDiagnosticsResult): string {
  const cachedAgeMs = extracted.cachedAgeMs ?? {};
  const timingEntries = Object.entries(extracted.timings ?? {}).filter(
    ([id]) => !(id in cachedAgeMs),
  );
  const freshNote =
    timingEntries.length > 0
      ? `\n\nfetched fresh this call: ${timingEntries.map(([id, ms]) => `${id} (${Math.round(ms)}ms)`).join(", ")}.`
      : "";
  const cachedAgeEntries = Object.entries(cachedAgeMs);
  const cachedAgeNote =
    cachedAgeEntries.length > 0
      ? `\n\nserved from cache this call (not re-run): ${cachedAgeEntries.map(([id, ms]) => `${id} (${formatCacheAge(ms)} old)`).join(", ")}.`
      : "";
  return freshNote + cachedAgeNote;
}

function cheapScanStatusNote(
  run: FullModeRun,
  rawProjectSnapshot: ProjectDiagnosticsSnapshot | undefined,
): string {
  const label = "\n\ncheap project scan (tree-sitter/fact-rules/ast-grep)";
  if (!run.projectRunnersRequested) {
    return `${label}: not run this call (${NOT_REQUESTED_REASON}).`;
  }
  if (run.options.refreshRunners !== "cached") return "";
  const scannedAtMs = rawProjectSnapshot?.scannedAt
    ? Date.parse(rawProjectSnapshot.scannedAt)
    : undefined;
  if (scannedAtMs !== undefined && Number.isFinite(scannedAtMs)) {
    return `${label}: served from cache, ${formatCacheAge(Date.now() - scannedAtMs)} old — not re-run this call.`;
  }
  return `${label}: not run (no cached scan; refresh with refresh_runners=cheap/all to populate).`;
}

function fullModeNotes(
  run: FullModeRun,
  inputs: FullScanInputs,
  partition: LspSweepPartition,
  findings: FullModeFindings,
  observations: FullModeObservations,
): string {
  const { extracted } = inputs;
  return [
    unconfirmedLspNote(partition, observations.lspServerBreakdown),
    lspPrimaryVsAuxiliaryNote(observations.lspPrimaryVsAuxiliary),
    coldAnalyzersNote(extracted, run.projectRunnersRequested, observations.abortedIds),
    testRunnerEditScopedNote(extracted),
    failedAnalyzersNote(extracted.failed ?? []),
    dispositionSuppressedNote(extracted),
    walkUnsafeRootNote(observations.walkUnsafeRoot),
    projectSnapshotNotices(findings.projectSnapshot),
    abortedAnalyzersNote(observations.abortedIds),
    analyzerFreshnessNotes(extracted),
    cheapScanStatusNote(run, inputs.rawProjectSnapshot),
    pathsScopeMissingNote(run.options.pathsScope),
  ].join("");
}

function fullModeAnalyzerDetails(
  extracted: FreshProjectDiagnosticsResult,
  partition: LspSweepPartition,
  projectSnapshot: ProjectDiagnosticsSnapshot | undefined,
  observations: FullModeObservations,
) {
  return {
    coldRunners: extracted.cold,
    coldReasons: extracted.coldReasons ?? {},
    failedAnalyzers: extracted.failed ?? [],
    analyzerTimingsMs: extracted.timings,
    dispositionSuppressed: extracted.dispositionSuppressed ?? 0,
    dispositionSuppressedByLane: extracted.dispositionSuppressedByLane ?? {},
    analyzersCachedAgeMs: extracted.cachedAgeMs ?? {},
    analyzersAborted: extracted.aborted ?? false,
    analyzersAbortedIds: extracted.abortedIds ?? [],
    analyzersUnsafeRoot: extracted.unsafeRoot ?? false,
    projectWalkUnsafeRoot: observations.walkUnsafeRoot,
    lspFilesConfirmed: partition.confirmed.length,
    lspFilesUnconfirmed: partition.unconfirmed.length,
    unconfirmedLspFiles: partition.unconfirmed.map((result) => result.filePath),
    lspServerBreakdown: Object.fromEntries(observations.lspServerBreakdown),
    lspPrimaryDiagnosticsCount: observations.lspPrimaryVsAuxiliary.primary,
    lspAuxiliaryDiagnosticsCount: observations.lspPrimaryVsAuxiliary.auxiliary,
    projectScanTruncated: projectSnapshot?.scanTruncated ?? false,
    ...includePropertiesWhen(projectSnapshot?.generatedFileSkips, () => ({
      projectGeneratedFileSkips: projectSnapshot?.generatedFileSkips ?? 0,
    })),
    ...includePropertiesWhen(projectSnapshot?.generatedNameOnlySkips, () => ({
      projectGeneratedNameOnlySkips: projectSnapshot?.generatedNameOnlySkips ?? 0,
    })),
    ...includePropertiesWhen(projectSnapshot?.generatedDirSkips, () => ({
      projectGeneratedDirSkips: projectSnapshot?.generatedDirSkips ?? 0,
    })),
  };
}

function interruptedScanNote(signal: AbortSignal | undefined, wallClockMs: number | undefined) {
  const abortReason: unknown = signal?.reason;
  const timedOut =
    isRuntimeObject(abortReason) &&
    abortReason !== null &&
    "name" in abortReason &&
    abortReason.name === "TimeoutError";
  const note = timedOut
    ? `\n\n⚠ Scan exceeded its ${Math.round((wallClockMs ?? 0) / 1000)}s time budget and was stopped — results are partial. ` +
      "Narrow it with max_lsp_files, or raise CHOCO_PI_LSP_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS."
    : "\n\n⚠ Scan cancelled before completion — results are partial. " +
      "Re-run with a smaller max_lsp_files to finish within budget.";
  return { note, timedOut };
}

async function formatFullMode(
  cwd: string,
  severity: string,
  lspService: LSPServiceLike,
  cacheManager: CacheManager,
  options: FullModeOptions = {},
): Promise<{ content: [{ type: "text"; text: string }]; details: object }> {
  const runWorkspaceDiagnostics = lspService.runWorkspaceDiagnostics;
  if (!runWorkspaceDiagnostics) {
    return {
      content: [
        {
          type: "text" as const,
          text: "LSP service does not support project-wide workspace diagnostics.",
        },
      ],
      details: { mode: "full", filesChecked: 0, lspUnavailable: true },
    };
  }
  const run = createFullModeRun(cwd, lspService, cacheManager, options);
  const inputs = await collectFullScanInputs(run, runWorkspaceDiagnostics);
  const partition = await partitionLspSweep(run, inputs.rawLspResults);
  await recordConfirmedLspDiagnostics(run, partition.confirmed);
  const findings = await mergeFullModeFindings(run, inputs, partition.confirmed);
  const result = await formatAllMode(
    cwd,
    severity,
    findings.summaries,
    fullModeDetailOverrides(inputs, findings),
  );
  const observations: FullModeObservations = {
    lspServerBreakdown: tallyLspByPrimaryServer(partition.confirmed, partition.unconfirmed),
    lspPrimaryVsAuxiliary: tallyLspPrimaryVsAuxiliary(partition.confirmed),
    walkUnsafeRoot: run.explicitFiles === undefined && isAtOrAboveHomeDir(cwd),
    abortedIds: new Set(inputs.extracted.abortedIds ?? []),
  };
  const notes = fullModeNotes(run, inputs, partition, findings, observations);
  const details = {
    ...result.details,
    ...fullModeAnalyzerDetails(inputs.extracted, partition, findings.projectSnapshot, observations),
  };
  if (!inputs.aborted) {
    return { content: [{ type: "text" as const, text: result.content[0].text + notes }], details };
  }
  const interrupted = interruptedScanNote(options.signal, options.wallClockMs);
  return {
    content: [{ type: "text" as const, text: result.content[0].text + interrupted.note + notes }],
    details: { ...details, timedOut: interrupted.timedOut },
  };
}

function staleOmissionNote(staleDropped: number, dependencyDemoted: number): string {
  const omitted =
    staleDropped > 0
      ? ` (${staleDropped} changed file${staleDropped === 1 ? "" : "s"} omitted as stale — use mode=full to rescan)`
      : "";
  const demoted =
    dependencyDemoted > 0
      ? ` (${dependencyDemoted} blocking finding${dependencyDemoted === 1 ? "" : "s"} demoted to [stale] — an imported file changed since; re-run to confirm)`
      : "";
  return omitted + demoted;
}

function applyWeakSummaryPolicies(
  summaries: FileDiagnosticSummary[],
  cwd: string,
  policyMap: ReturnType<typeof loadProjectRulePolicyMap>,
): Promise<FileDiagnosticSummary[]> {
  return mapBounded(summaries, FS_FAN_OUT_LIMIT, async (s) => {
    const kept = await applyWeakDispositionsAsync(s.diagnostics ?? [], cwd, s.filePath);
    const policyKept = applyRulePolicy(kept, policyMap);
    if (policyKept.length === kept.length && kept.length === (s.diagnostics?.length ?? 0)) {
      return s;
    }
    return summarizeDiagnostics(s.filePath, policyKept, s.hasFinalSnapshot);
  });
}

function demotePastEofSummaries(
  summaries: FileDiagnosticSummary[],
  cwd: string,
): Promise<FileDiagnosticSummary[]> {
  return mapBounded(summaries, FS_FAN_OUT_LIMIT, async (s) => {
    const { diagnostics, demotedCount } = await demotePastEofDiagnosticsAsync({
      store: "diagnostics_report",
      cwd,
      filePath: s.filePath,
      diagnostics: s.diagnostics ?? [],
      resync: resyncDocumentOnPastEof,
    });
    if (demotedCount === 0) return s;
    return summarizeDiagnostics(s.filePath, diagnostics, s.hasFinalSnapshot);
  });
}

async function visibleSessionSummaries(
  cwd: string,
  summaries: FileDiagnosticSummary[],
  isFullMode: boolean,
  pathsScope: PathsScope | undefined,
): Promise<FileDiagnosticSummary[]> {
  const ignoreFile = await loadCurrentIgnoreFilter(cwd, collectFilePaths([summaries]));
  const includeFile = (filePath: string) =>
    ignoreFile(filePath) && (!pathsScope || pathsScope.includeFile(filePath));
  const policyMap = loadProjectRulePolicyMap(cwd);
  const dispositioned = isFullMode
    ? summaries
    : await applyWeakSummaryPolicies(summaries, cwd, policyMap);
  const demoted = await demotePastEofSummaries(dispositioned, cwd);
  return demoted.filter((s) => includeFile(s.filePath));
}

function hasIssuesAtSeverity(s: FileDiagnosticSummary, severity: string): boolean {
  if (severity === "error") return s.blocking > 0 || s.errors > 0;
  if (severity === "warning") return s.warnings > 0;
  return (
    s.blocking > 0 || s.errors > 0 || s.warnings > 0 || (s.diagnostics ?? []).some((d) => d.stale)
  );
}

function noIssuesText(visibleCount: number, severity: string): string {
  if (visibleCount === 0) return "No files diagnosed yet this session.";
  const scope = severity === "all" ? "" : severity + " ";
  return `No ${scope}issues across ${visibleCount} file${visibleCount === 1 ? "" : "s"} diagnosed this session. ✓`;
}

function fileIssueHeader(s: FileDiagnosticSummary, cwd: string): string {
  const parts: string[] = [];
  if (s.blocking > 0) parts.push(`🔴 ${s.blocking} blocking`);
  if (s.errors > 0 && s.blocking === 0) parts.push(`${s.errors}E`);
  if (s.warnings > 0) parts.push(`${s.warnings}W`);
  if (!s.hasFinalSnapshot) parts.push(`(pending)`);
  const staleCount = (s.diagnostics ?? []).filter((d) => d.stale).length;
  if (staleCount > 0) {
    parts.push(`${staleCount} stale — re-run to confirm`);
  }
  return `${path.relative(cwd, s.filePath)}  ${parts.join("  ")}`;
}

function blockingMarker(d: WidgetDiagnostic): string {
  if (d.stale || !isErrorLike(d)) return "";
  return d.semantic === "blocking" ? "🔴 " : "";
}

function sessionDiagnosticLine(d: WidgetDiagnostic): string {
  const label = d.rule ?? d.tool;
  const tag = label ? ` [${label}]` : "";
  const flaggedTag = d.flagged ? " 📌 flagged-to-fix" : "";
  const msg = d.message.replace(/\s+/g, " ").trim();
  const pastEof = d.stale && (d.staleReason ?? "past-eof") === "past-eof";
  const loc = pastEof ? PAST_EOF_STALE_MARKER : `L${d.line ?? "?"}`;
  const staleTag = d.stale && !pastEof ? ` ${STALE_LINE_MARKER}` : "";
  return `  ${blockingMarker(d)}${loc}: ${msg}${tag}${flaggedTag}${staleTag}`;
}

function appendFileIssueLines(
  lines: string[],
  s: FileDiagnosticSummary,
  severity: string,
  cwd: string,
): void {
  lines.push(fileIssueHeader(s, cwd));
  const matching = (s.diagnostics ?? [])
    .filter((d) => matchesSeverity(d, severity))
    .sort(bySeverityThenLine);
  const shown = matching.slice(0, MAX_DIAGNOSTICS_PER_FILE);
  for (const d of shown) lines.push(sessionDiagnosticLine(d));
  if (matching.length > shown.length) {
    lines.push(
      `  … ${matching.length - shown.length} more in this file (showing ${shown.length} of ${matching.length})`,
    );
  }
}

interface IssueTotals {
  totalBlocking: number;
  totalErrors: number;
  totalWarnings: number;
}

function sumIssueTotals(summaries: FileDiagnosticSummary[]): IssueTotals {
  return summaries.reduce(
    (totals, s) => ({
      totalBlocking: totals.totalBlocking + s.blocking,
      totalErrors: totals.totalErrors + s.errors,
      totalWarnings: totals.totalWarnings + s.warnings,
    }),
    { totalBlocking: 0, totalErrors: 0, totalWarnings: 0 },
  );
}

function pluralCount(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function issueTotalsSummary(visibleCount: number, totals: IssueTotals): string {
  return [
    `\nSummary (${visibleCount} files diagnosed this session):`,
    totals.totalBlocking > 0 ? `  🔴 ${pluralCount(totals.totalBlocking, "blocking error")}` : null,
    totals.totalErrors > 0 ? `  ${pluralCount(totals.totalErrors, "error")}` : null,
    totals.totalWarnings > 0 ? `  ${pluralCount(totals.totalWarnings, "warning")}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

async function formatAllMode(
  cwd: string,
  severity: string,
  summaries?: FileDiagnosticSummary[],
  detailOverrides: ProtocolDictionary = { mode: "all" },
  staleDropped = 0,
  pathsScope?: PathsScope,
  dependencyDemoted = 0,
): Promise<DiagnosticsToolResult> {
  const staleNote = staleOmissionNote(staleDropped, dependencyDemoted);
  const isFullMode = detailOverrides.mode === "full";
  const visibleSummaries = await visibleSessionSummaries(
    cwd,
    summaries ?? (await getFileDiagnosticSummariesAsync()),
    isFullMode,
    pathsScope,
  );
  const withIssues = visibleSummaries.filter((s) => hasIssuesAtSeverity(s, severity));

  if (withIssues.length === 0) {
    const pathsNote = isFullMode ? "" : pathsScopeCacheOnlyNote(pathsScope);
    return {
      content: [
        {
          type: "text" as const,
          text: noIssuesText(visibleSummaries.length, severity) + staleNote + pathsNote,
        },
      ],
      details: {
        ...detailOverrides,
        filesChecked: visibleSummaries.length,
        staleDropped,
      },
    };
  }

  const sorted = withIssues.sort(
    (a, b) => b.blocking - a.blocking || b.errors - a.errors || b.warnings - a.warnings,
  );
  const lines: string[] = [];
  for (const s of sorted) appendFileIssueLines(lines, s, severity, cwd);
  const totals = sumIssueTotals(sorted);
  const summary = issueTotalsSummary(visibleSummaries.length, totals);

  return {
    content: [{ type: "text" as const, text: lines.join("\n") + summary + staleNote }],
    details: {
      ...detailOverrides,
      filesWithIssues: withIssues.length,
      ...totals,
      staleDropped,
    },
  };
}
