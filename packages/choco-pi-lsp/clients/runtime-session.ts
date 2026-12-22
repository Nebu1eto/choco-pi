import { assignOptionalProperties } from "./optional-properties.ts";
import { isFunction, isString } from "./runtime-guards.ts";
import { manifestRecordField, parsePackageManifest } from "./package-manifest.ts";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import type { AstGrepClient } from "./ast-grep-client.ts";
import type { BiomeClient } from "./biome-client.ts";
import { callClient, type ClientSlot } from "./bootstrap.ts";
import { resetBoundedTelemetry } from "./bounded-telemetry.ts";
import { type CacheManager, sweepAbandonedTurnStates } from "./cache-manager.ts";
import { createDeadline, yieldIfOverBudget } from "./cooperative-budget.ts";
import { resetDegradationLedger } from "./degradation-ledger.ts";
import { getDiagnosticTracker } from "./diagnostic-tracker.ts";
import { resetPsScriptAnalyzerAvailability } from "./dispatch/runners/psscriptanalyzer.ts";
import { resetInstallRetryLatches } from "./dispatch/runners/utils/availability-policy.ts";
import { resetLazyInstallAttempts } from "./dispatch/runners/utils/lazy-installer.ts";
import { resetDispatchAvailabilityState } from "./dispatch/runners/utils/runner-helpers.ts";
import type { FileKind } from "./file-kinds.ts";
import { clearAllSessions as clearFileTimeSessions } from "./file-time.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { getGlobalPiLensDir } from "./global-dir.ts";
import type { GoClient } from "./go-client.ts";
import { sweepAtomicWriteStages } from "./instance-reaper.ts";
import { canRunStartupHeavyScans, type ProjectLanguageProfile } from "./language-policy.ts";
import { detectProjectLanguageProfile, getDefaultStartupTools } from "./language-profile.ts";
import { registerIdleTimerRelease } from "./idle-timer-release.ts";
import { logLatency } from "./latency-logger.ts";
import { runLogCleanupAsync } from "./log-cleanup.ts";
import type { LSPShutdownOptions } from "./lsp/client.ts";
import { initLSPConfig, loadLSPConfig } from "./lsp/config.ts";
import { loadLspService } from "./lsp-lazy.ts";
import type { MetricsClient } from "./metrics-client.ts";
import type { OpengrepClient } from "./opengrep-client.ts";
import { resetManagedToolRefreshSession } from "./installer/managed-tool-refresh-session.ts";
import { _resetPackageManagerCache } from "./package-manager.ts";
import { isAtOrAboveHomeDir } from "./path-utils.ts";
import { pathExists } from "./path-exists.ts";
import { isPrintMode } from "./print-mode.ts";
import {
  type ProjectSequenceBase,
  type ProjectSequenceIndex,
  readLatestProjectSequenceAsync,
} from "./project-changes.ts";
import {
  getProjectSnapshotPathsAsync,
  hydrateRuntimeFromProjectSnapshot,
  isProjectSnapshotFresh,
  isProjectSnapshotMetaStale,
  loadProjectSnapshotAsync,
  PROJECT_SNAPSHOT_VERSION,
  type ProjectSnapshot,
  readProjectSnapshotMetaAsync,
  saveRuntimeProjectSnapshotAsync,
} from "./project-snapshot.ts";
import { clearTsconfigPathsCache } from "./review-graph/tsconfig-paths.ts";
import type { RuffClient } from "./ruff-client.ts";
import { scanProjectRulesAsync } from "./rules-scanner.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import type { RustClient } from "./rust-client.ts";
import { resetSafeSpawnWindowsCommandCache } from "./safe-spawn.ts";
import { runLanguageServerPrewarm, shouldPrewarmLanguageServers } from "./session-warmup-config.ts";
import { getSlowFsVerdictAsync, slowFsDegradationNotice } from "./slow-fs.ts";
import {
  countRecentSmellsAsync,
  formatSmellsSessionStartLine,
  resetSmellsSessionState,
} from "./smells-rollup.ts";
import {
  findNearestProjectRoot,
  getStartupScanMaxEntries,
  isStartupScanVerdictFresh,
  resolveStartupScanContextAsync,
  type StartupScanContext,
} from "./startup-scan.ts";
import {
  getSubagentIdentity,
  isSubagentSession,
  subagentLightModeNotice,
} from "./subagent-mode.ts";
import type { TestRunnerClient } from "./test-runner-client.ts";
import type { TodoScanner } from "./todo-scanner.ts";
import { isWarmAttached } from "./warm-attach.ts";
import { setSessionLanguages } from "./widget-state.ts";
import { logWordIndex } from "./word-index-logger.ts";
import { resetWorkspaceTopology } from "./workspace-topology.ts";
import { resetZizmorTokenAvailability } from "./zizmor-config.ts";
import { isOpengrepResult } from "./cache-record-schemas.ts";

type LoadSnapshotBodyUnlessStaleResultContract = {
  snapshot: ProjectSnapshot | null;
  skippedStale: boolean;
};

interface SessionStartDeps {
  ctxCwd?: string;
  sessionStartFiredAt?: number;
  sessionReason?: string;
  handlerEnteredAt?: number;
  bootstrapClientsStartedAt?: number;
  bootstrapClientsDurationMs?: number;
  getFlag: (name: string) => boolean | string | undefined;
  notify: (msg: string, level: "info" | "warning" | "error") => void;
  dbg: (msg: string) => void;
  log: (msg: string) => void;
  startupModeOverride?: StartupMode;
  automaticWorkEnabled?: boolean;
  runtime: RuntimeCoordinator;
  metricsClient: ClientSlot<MetricsClient>;
  cacheManager: CacheManager;
  todoScanner: ClientSlot<TodoScanner>;
  astGrepClient: AstGrepClient;
  biomeClient: ClientSlot<BiomeClient>;
  ruffClient: ClientSlot<RuffClient>;
  opengrepClient: ClientSlot<OpengrepClient>;
  testRunnerClient: ClientSlot<TestRunnerClient>;
  goClient: ClientSlot<GoClient>;
  rustClient: ClientSlot<RustClient>;
  ensureTool: (name: string) => Promise<string | null | undefined>;
  cleanStaleTsBuildInfo: (cwd: string) => Promise<string[]>;
  resetDispatchBaselines: (cwd?: string) => void;
  resetLSPService: (options?: LSPShutdownOptions) => void;
}

type StartupMode = "full" | "minimal" | "quick";

async function resolveSnapshotRoot(cwd: string): Promise<string> {
  const resolvedCwd = path.resolve(cwd);
  const nearest = await findNearestProjectRoot(resolvedCwd);
  if (!nearest || isAtOrAboveHomeDir(nearest)) {
    return resolvedCwd;
  }
  return nearest;
}

async function snapshotSequenceBase(root: string): Promise<ProjectSequenceBase | undefined> {
  const meta = await readProjectSnapshotMetaAsync(root);
  if (!meta || meta.version !== PROJECT_SNAPSHOT_VERSION) return undefined;
  const index = meta.sequenceIndex;
  if (!index) return undefined;
  return {
    projectSeq: index.projectSeq,
    fileSeqByPath: index.fileSeqByPath,
    sinceSeq: meta.seq,
  };
}

async function loadSnapshotBodyUnlessStale(args: {
  root: string;
  currentProjectSeq: number;
  dbg: (msg: string) => void;
}): Promise<LoadSnapshotBodyUnlessStaleResultContract> {
  const meta = await readProjectSnapshotMetaAsync(args.root);
  if (meta && isProjectSnapshotMetaStale(meta, args.currentProjectSeq)) {
    args.dbg(
      `project_snapshot: meta gate stale (metaSeq=${meta.seq} metaVersion=${meta.version} current=${args.currentProjectSeq}) — skipping body parse`,
    );

    return { snapshot: null, skippedStale: true };
  }

  return {
    snapshot: await loadProjectSnapshotAsync(args.root),
    skippedStale: false,
  };
}

function describeSnapshotMiss(snapshot: ProjectSnapshot | null, currentProjectSeq: number): string {
  if (!snapshot) return "missing";
  if (snapshot.seq !== currentProjectSeq) {
    return `stale(seq=${snapshot.seq}, current=${currentProjectSeq})`;
  }
  return "incompatible";
}

function logProjectSnapshotProbe(args: {
  dbg: (msg: string) => void;
  root: string;
  snapshotPath: string;
  currentProjectSeq: number;
  snapshot: ProjectSnapshot | null;
}): void {
  args.dbg(
    `project_snapshot: probe root=${args.root} path=${args.snapshotPath} currentSeq=${args.currentProjectSeq}`,
  );
  if (isProjectSnapshotFresh(args.snapshot, args.currentProjectSeq)) {
    args.dbg(
      `project_snapshot: loaded seq=${args.snapshot.seq} exports=${args.snapshot.cachedExports.length} files=${Object.keys(args.snapshot.files ?? {}).length} reverseDeps=${Object.keys(args.snapshot.reverseDeps ?? {}).length} startupScan=${Boolean(args.snapshot.startupScan)} languageProfile=${Boolean(args.snapshot.languageProfile)}`,
    );
  } else {
    args.dbg(
      `project_snapshot: miss reason=${describeSnapshotMiss(args.snapshot, args.currentProjectSeq)}`,
    );
  }
}

function resolveStartupMode(): StartupMode {
  const envMode = (process.env.CHOCO_PI_LSP_STARTUP_MODE ?? "").trim().toLowerCase();
  if (envMode === "full" || envMode === "minimal" || envMode === "quick") {
    return envMode;
  }

  if (isPrintMode()) {
    return "quick";
  }

  return "full";
}

function sequenceReadBudgetMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_SEQUENCE_READ_BUDGET_MS ?? 250);
  return Number.isFinite(raw) && raw > 0 ? raw : 250;
}

const UNKNOWN_PROJECT_SEQ = -1;

async function readSequenceWithBudget(args: {
  snapshotRoot: string;
  base?: ProjectSequenceBase;
  cwd: string;
  runtime: RuntimeCoordinator;
  sessionGeneration: number;
  dbg: (msg: string) => void;
}): Promise<{ latestSeq: ProjectSequenceIndex; timedOut: boolean }> {
  const { snapshotRoot, base, cwd, runtime, sessionGeneration, dbg } = args;
  const readPromise = readLatestProjectSequenceAsync(snapshotRoot, base);

  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timeoutHandle = setTimeout(() => {
      resolve({ timedOut: true });
    }, sequenceReadBudgetMs());
    timeoutHandle.unref();
  });

  const raced = await Promise.race([
    readPromise.then((latestSeq) => ({ timedOut: false as const, latestSeq })),
    timeoutPromise,
  ]);
  if (timeoutHandle) clearTimeout(timeoutHandle);

  if (!raced.timedOut) {
    return { latestSeq: raced.latestSeq, timedOut: false };
  }

  dbg(
    `session_start: sequence read exceeded ${sequenceReadBudgetMs()}ms budget — falling back to cold-start sequence`,
  );

  if (!isPrintMode()) {
    readPromise
      .then((latestSeq) => {
        if (!runtime.isCurrentSession(sessionGeneration)) return;
        if (runtime.projectSeq > 0) {
          dbg(
            "session_start: deferred sequence read completed, but the session already advanced (in-window edit) — skipping reseed to avoid clobbering it",
          );
          return;
        }
        const reseedStartedAt = Date.now();
        runtime.seedProjectSequence?.(latestSeq.projectSeq, latestSeq.fileSeqByPath);
        logLatency({
          type: "phase",
          phase: "session_start_sequence_read_deferred_reseed",
          filePath: cwd,
          startedAt: new Date(reseedStartedAt).toISOString(),
          durationMs: Date.now() - reseedStartedAt,
          metadata: { entries: latestSeq.fileSeqByPath.size, deferred: true },
        });
        dbg(
          `session_start: deferred sequence read completed — reseeded projectSeq=${latestSeq.projectSeq} fileSeqEntries=${latestSeq.fileSeqByPath.size}`,
        );
      })
      .catch((cause: unknown) => {
        dbg(`session_start: deferred sequence read failed: ${String(cause)}`);
      });
  }

  return {
    latestSeq: { projectSeq: 0, fileSeqByPath: new Map<string, number>() },
    timedOut: true,
  };
}

type WarmLspService = ReturnType<Awaited<ReturnType<typeof loadLspService>>["getLSPService"]>;

type WarmFileOutcome = "loaded" | "error" | "stale";

async function warmOneFile(
  cwd: string,
  relPath: string,
  lspService: WarmLspService,
  isCurrent: () => boolean,
  dbg: (msg: string) => void,
): Promise<WarmFileOutcome> {
  const filePath = path.isAbsolute(relPath) ? relPath : path.resolve(cwd, relPath);
  const exists = await pathExists(filePath);
  if (!isCurrent()) return "stale";
  if (!exists) {
    dbg(`session_start lsp-warm: not found: ${relPath}`);
    return "error";
  }
  try {
    const content = await nodeFs.promises.readFile(filePath, "utf-8");
    if (!isCurrent()) return "stale";
    await lspService.touchFile(filePath, content, {
      diagnostics: "none",
      source: "startup-warm",
      clientScope: "primary",
      maxClientWaitMs: 2000,
    });
    return "loaded";
  } catch (err) {
    dbg(`session_start lsp-warm: error ${relPath}: ${String(err)}`);
    return "error";
  }
}

async function igniteWarmFiles(
  cwd: string,
  warmFiles: string[],
  runtime: RuntimeCoordinator,
  sessionGeneration: number,
  dbg: (msg: string) => void,
): Promise<void> {
  try {
    dbg(`session_start lsp-warm: ${warmFiles.length} warm file(s) configured`);

    await initLSPConfig(cwd);
    if (!runtime.isCurrentSession(sessionGeneration)) return;

    const lspService = (await loadLspService()).getLSPService();
    const total = warmFiles.length;
    let loaded = 0;
    let errors = 0;

    const isCurrent = (): boolean => runtime.isCurrentSession(sessionGeneration);
    for (const relPath of warmFiles) {
      if (!isCurrent()) return;
      const outcome = await warmOneFile(cwd, relPath, lspService, isCurrent, dbg);
      if (outcome === "stale") return;
      if (outcome === "loaded") loaded++;
      else errors++;
    }

    dbg(`session_start lsp-warm: ${loaded}/${total} opened (${errors} err)`);
  } catch (err) {
    dbg(`session_start lsp-warm: config/init error: ${String(err)}`);
  }
}

async function igniteDominantLanguageWarm(
  cwd: string,
  runtime: RuntimeCoordinator,
  sessionGeneration: number,
  dbg: (msg: string) => void,
): Promise<void> {
  try {
    await initLSPConfig(cwd);
    if (!runtime.isCurrentSession(sessionGeneration)) return;

    const lspService = (await loadLspService()).getLSPService();
    const { collectSourceFilesAsync } = await import("./source-filter.ts");
    const { CODE_KINDS, detectFileKind } = await import("./file-kinds.ts");
    const files = await collectSourceFilesAsync(cwd, {
      inspectGeneratedHeaders: false,
    });
    if (!runtime.isCurrentSession(sessionGeneration)) return;

    const counts = new Map<FileKind, number>();
    for (const f of files) {
      const kind = detectFileKind(f);
      if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    if (counts.size === 0) {
      dbg("session_start lsp-warm: no detected languages to auto-warm");
      return;
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);

    const warmOrder = [
      ...ranked.filter(([kind]) => CODE_KINDS.has(kind)),
      ...ranked.filter(([kind]) => !CODE_KINDS.has(kind)),
    ];

    for (const [kind] of warmOrder) {
      const sample = files.find((f) => detectFileKind(f) === kind && lspService.supportsLSP(f));
      if (!sample) continue;
      const content = await nodeFs.promises.readFile(sample, "utf-8");
      if (!runtime.isCurrentSession(sessionGeneration)) return;
      await lspService.touchFile(sample, content, {
        diagnostics: "none",
        source: "startup-warm-dominant",
        clientScope: "primary",
        maxClientWaitMs: 2000,
      });
      dbg(`session_start lsp-warm: dominant=${kind} via ${path.basename(sample)}`);
      return;
    }
    dbg("session_start lsp-warm: no dominant-language LSP file found to warm");
  } catch (err) {
    dbg(`session_start lsp-warm: dominant warm error: ${String(err)}`);
  }
}

function firePreinstallDefaults(
  ensureTool: SessionStartDeps["ensureTool"],
  dbg: SessionStartDeps["dbg"],
  startupDefaults: string[],
): void {
  for (const tool of startupDefaults) {
    const startedAt = Date.now();
    dbg(`session_start preinstall ${tool}: start`);
    ensureTool(tool)
      .then((toolPath) => {
        if (toolPath) {
          dbg(`session_start: ${tool} ready at ${toolPath}`);
          dbg(`session_start preinstall ${tool}: success (${Date.now() - startedAt}ms)`);
        } else {
          dbg(`session_start: ${tool} installation unavailable`);
          dbg(`session_start preinstall ${tool}: unavailable (${Date.now() - startedAt}ms)`);
        }
      })
      .catch((cause: unknown) => {
        dbg(`session_start: ${tool} pre-install error: ${String(cause)}`);
        dbg(`session_start preinstall ${tool}: error (${Date.now() - startedAt}ms)`);
      });
  }
}

const MANAGED_TOOL_REFRESH_DELAY_MS = 30_000;

let managedToolRefreshTimer: ReturnType<typeof setTimeout> | undefined;
registerIdleTimerRelease(() => {
  if (managedToolRefreshTimer !== undefined) clearTimeout(managedToolRefreshTimer);
  managedToolRefreshTimer = undefined;
});

function scheduleManagedToolRefresh(dbg: SessionStartDeps["dbg"]): void {
  if (managedToolRefreshTimer !== undefined) clearTimeout(managedToolRefreshTimer);
  const delayMs = Number(
    process.env.CHOCO_PI_LSP_TOOL_REFRESH_DELAY_MS ?? MANAGED_TOOL_REFRESH_DELAY_MS,
  );
  const timer = setTimeout(
    () => {
      if (managedToolRefreshTimer === timer) managedToolRefreshTimer = undefined;
      void (async () => {
        try {
          const refresh = await import("./installer/managed-tool-refresh.ts");
          const outcome = await refresh.runManagedToolRefresh();
          if (outcome.skipped) {
            dbg(`session_start tool-refresh: skipped (${outcome.skipped})`);
            return;
          }
          for (const result of outcome.refreshed) {
            dbg(
              `session_start tool-refresh: ${result.toolId} ${result.ok ? "ok" : "failed"}` +
                (result.changed
                  ? ` ${result.previousVersion ?? "unknown"} → ${result.currentVersion}`
                  : " (unchanged)"),
            );
          }
        } catch (err) {
          dbg(`session_start tool-refresh: error ${String(err)}`);
        }
      })();
    },
    Number.isFinite(delayMs) ? delayMs : MANAGED_TOOL_REFRESH_DELAY_MS,
  );
  timer.unref?.();
  managedToolRefreshTimer = timer;
}

async function probePrettierInstall(
  ensureTool: SessionStartDeps["ensureTool"],
  dbg: SessionStartDeps["dbg"],
  analysisRoot: string,
): Promise<void> {
  const pkgPath = path.join(analysisRoot, "package.json");
  try {
    const pkg = parsePackageManifest(await nodeFs.promises.readFile(pkgPath, "utf-8"));
    const usesPrettier =
      !!manifestRecordField(pkg, "devDependencies")?.prettier ||
      !!manifestRecordField(pkg, "dependencies")?.prettier ||
      pkg?.prettier !== undefined;
    if (usesPrettier) {
      dbg("session_start: project uses prettier, ensuring install...");
      ensureTool("prettier")
        .then((p) => {
          if (p) dbg(`session_start: prettier ready at ${p}`);
          else dbg("session_start: prettier install failed silently");
        })
        .catch((cause: unknown) => {
          dbg(`session_start: prettier install error: ${String(cause)}`);
        });
    }
  } catch {}
}

type TodoScannerLike = {
  scanDirectory: (root: string) => Promise<{ items: unknown[] }>;
  scanFile?: (filePath: string) => Promise<unknown[]>;
};

async function scanOneTodoFile(
  scanner: TodoScannerLike,
  filePath: string,
  items: unknown[],
): Promise<void> {
  if (!isFunction(scanner.scanFile)) return;
  try {
    const result = await scanner.scanFile(filePath);
    if (!Array.isArray(result)) return;
    for (const item of result) items.push(item);
  } catch {}
}

export async function scanTodoDirectory(
  scanner: ClientSlot<TodoScannerLike>,
  root: string,
): Promise<unknown[]> {
  const result = await callClient(scanner, (todo) => todo.scanDirectory(root));
  return result?.items ?? [];
}

async function collectTodoBaselineItems(
  scanner: ClientSlot<TodoScannerLike>,
  analysisRoot: string,
  stillCurrent: () => boolean,
): Promise<unknown[]> {
  const items: unknown[] = [];
  try {
    const { getSourceFilesAsync } = await import("./scan-utils.ts");
    const files = await getSourceFilesAsync(analysisRoot, true);
    if (!stillCurrent()) return items;
    const deadline = createDeadline(8);
    for (const file of files) {
      if (!stillCurrent()) return items;
      await callClient(scanner, (todo) => scanOneTodoFile(todo, file, items));
      if (!stillCurrent()) return items;
      await yieldIfOverBudget(deadline);
    }
  } catch {
    const fallbackItems = await scanTodoDirectory(scanner, analysisRoot);
    if (!stillCurrent()) return items;
    for (const item of fallbackItems) items.push(item);
  }
  return items;
}

interface WordIndexWarmupResult {
  mode: "full" | "incremental";
  refreshed: number;
  dropped: number;
  skipped?: number;
  reused: number;
}

interface SessionOwner {
  readonly cwd: string;
  readonly sessionGeneration: number;
}

interface ScheduledWarmup {
  readonly runtime: RuntimeCoordinator;
  readonly sessionGeneration: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

declare global {
  var __piLensFirstSessionDone: boolean | undefined;
  var __piLensScheduledWarmup: ScheduledWarmup | undefined;
}

interface LoadedSessionSnapshot {
  snapshotRoot: string;
  freshSnapshot: ProjectSnapshot | null;
}

interface SessionSequence {
  freshnessSeq: number;
  timedOut: boolean;
}

interface StartupTiming {
  sessionStartMs: number;
  startupMode: StartupMode;
}

interface ProjectScope {
  sessionGeneration: number;
  analysisRoot: string;
  snapshotRoot: string;
  startupScan: StartupScanContext;
  languageProfile: LanguageProfile;
  slowFilesystem: boolean;
}

interface AnalysisRoots {
  scanRoot: string;
  analysisRoot: string;
  useScanRootForSignals: boolean;
}

interface LightModes {
  subagentSession: boolean;
  warmAttached: boolean;
}

interface CallGraphIdentity {
  reviewGraphVersion: string;
  reviewGraphSignature: string;
}

type StartupScanScope = Pick<
  ProjectScope,
  "sessionGeneration" | "analysisRoot" | "snapshotRoot" | "slowFilesystem"
>;

interface StartupScanTasks extends StartupScanScope {
  readonly deps: SessionStartDeps;
}

interface FullSessionContext extends SessionOwner {
  deps: SessionStartDeps;
  startupMode: StartupMode;
  allowBootstrapTasks: boolean;
  sessionStartMs: number;
  phase: (name: string) => void;
}

function isSessionOwner(deps: SessionStartDeps, owner: SessionOwner): boolean {
  return deps.runtime.isCurrentSession(owner.sessionGeneration);
}

function isCurrentScanTask(tasks: StartupScanTasks): boolean {
  return tasks.deps.runtime.isCurrentSession(tasks.sessionGeneration);
}

interface WordIndexRefreshArgs {
  runtime: RuntimeCoordinator;
  sessionGeneration: number;
  analysisRoot: string;
  snapshotRoot: string;
  dbg: (msg: string) => void;
}

interface WordIndexTimings {
  startMs: number;
  effectiveSeq: number;
  snapshotLoadMs: number;
}

type LanguageProfile = ProjectLanguageProfile;
type WordIndexModule = typeof import("./word-index.ts");
type WordIndexPreflightFiles = import("./word-index.ts").WordIndexPreflightFiles;
type WordIndex = import("./word-index-codec.ts").WordIndex;
type IncrementalRefresh = Awaited<ReturnType<WordIndexModule["refreshWordIndexIncrementally"]>>;
type IncrementalRefreshDone = Exclude<IncrementalRefresh, { mode: "full-required" }>;

type IncrementalOutcome =
  | { kind: "refreshed"; result: WordIndexWarmupResult }
  | { kind: "rebuild"; preflightFiles?: WordIndexPreflightFiles }
  | { kind: "superseded" };

const STARTUP_TASK_DEFER_MS: ReadonlyMap<string, number> = new Map([
  ["call-graph", 5000],
  ["codebase-model", 5200],
  ["ast-grep exports", 5400],
  ["project index", 5400],
]);

function noConfiguredWarmFiles(): string[] {
  return [];
}

async function rebuildWordIndex(
  args: WordIndexRefreshArgs,
  preflightFiles: WordIndexPreflightFiles | undefined,
  timings: WordIndexTimings,
): Promise<WordIndexWarmupResult | undefined> {
  const { runtime, sessionGeneration, analysisRoot, snapshotRoot, dbg } = args;
  const isCurrent = () => runtime.isCurrentSession(sessionGeneration);
  const { buildWordIndexAsync, collectWordIndexDocs } = await import("./word-index.ts");
  const docs = await collectWordIndexDocs(analysisRoot, isCurrent, preflightFiles);
  if (!isCurrent()) return undefined;
  let rebuiltIndex: WordIndex;
  try {
    rebuiltIndex = await buildWordIndexAsync(docs, isCurrent);
  } catch (err) {
    if (!isCurrent()) {
      dbg("session_start word-index: rebuild superseded");
      return undefined;
    }
    throw err;
  }
  if (!isCurrent()) return undefined;
  runtime.wordIndex = rebuiltIndex;
  await saveRuntimeProjectSnapshotAsync({ cwd: snapshotRoot, runtime, dbg, isCurrent });
  if (!isCurrent()) return undefined;
  dbg(
    `session_start word-index: rebuilt (absent/stale, seq=${timings.effectiveSeq}) ` +
      `${rebuiltIndex.docCount} files, ${rebuiltIndex.postings.size} tokens (${Date.now() - timings.startMs}ms)`,
  );
  logWordIndex({
    phase: "full_rebuild",
    cwd: snapshotRoot,
    trigger: "session_start",
    durationMs: Date.now() - timings.startMs,
    indexedFileCount: rebuiltIndex.docCount,
    tokens: rebuiltIndex.postings.size,
    truncated: rebuiltIndex.truncated,
    skipped: docs.skipped,
  });
  return {
    mode: "full",
    refreshed: rebuiltIndex.docCount,
    dropped: 0,
    skipped: docs.skipped,
    reused: 0,
  };
}

async function adoptRefreshedWordIndex(
  args: WordIndexRefreshArgs,
  snapshot: ProjectSnapshot,
  index: WordIndex,
  result: IncrementalRefreshDone,
  timings: WordIndexTimings & { deserializeMs: number; serializedTruncated: boolean | undefined },
): Promise<WordIndexWarmupResult | undefined> {
  const { runtime, sessionGeneration, snapshotRoot, dbg } = args;
  const isCurrent = () => runtime.isCurrentSession(sessionGeneration);
  const { startMs, effectiveSeq, snapshotLoadMs, deserializeMs } = timings;
  runtime.wordIndex = index;
  let snapshotSaveSyncMs = 0;
  if (
    !isProjectSnapshotFresh(snapshot, effectiveSeq) ||
    result.refreshed > 0 ||
    result.dropped > 0 ||
    timings.serializedTruncated !== index.truncated
  ) {
    const serializeSaveEnqueueStartMs = Date.now();
    await saveRuntimeProjectSnapshotAsync({ cwd: snapshotRoot, runtime, dbg, isCurrent });
    if (!isCurrent()) return undefined;
    snapshotSaveSyncMs = Date.now() - serializeSaveEnqueueStartMs;
  }
  const phases =
    `snapshot-load=${snapshotLoadMs}ms, deserialize=${deserializeMs}ms, ` +
    `source-walk=${result.timings.sourceWalkMs}ms, stat-walk=${result.timings.statWalkMs}ms, ` +
    `refresh-reads=${result.timings.refreshReadsMs}ms, ` +
    `snapshot-save-sync=${snapshotSaveSyncMs}ms`;
  dbg(
    `session_start word-index: incremental (seq=${effectiveSeq}, refreshed=${result.refreshed}, dropped=${result.dropped}, skipped=${result.skipped}, reused=${result.reused}, ${Date.now() - startMs}ms, phases: ${phases})`,
  );
  logWordIndex({
    phase: "incremental_refresh",
    cwd: snapshotRoot,
    trigger: "session_start",
    durationMs: Date.now() - startMs,
    indexedFileCount: index.docCount,
    tokens: index.postings.size,
    truncated: index.truncated,
    phaseDurationsMs: { snapshotLoadMs, deserializeMs, ...result.timings, snapshotSaveSyncMs },
    refreshed: result.refreshed,
    dropped: result.dropped,
    skipped: result.skipped,
    reused: result.reused,
  });
  return result;
}

function logIncrementalFallback(
  args: WordIndexRefreshArgs,
  reason: string,
  phaseDurationsMs: Record<string, number>,
): void {
  logWordIndex({
    phase: "incremental_fallback",
    cwd: args.snapshotRoot,
    trigger: "session_start",
    reason,
    phaseDurationsMs,
  });
}

async function refreshSnapshotWordIndex(
  args: WordIndexRefreshArgs,
  snapshot: ProjectSnapshot,
  serialized: NonNullable<ProjectSnapshot["wordIndex"]>,
  timings: WordIndexTimings,
): Promise<IncrementalOutcome> {
  const { runtime, sessionGeneration, analysisRoot, dbg } = args;
  const isCurrent = () => runtime.isCurrentSession(sessionGeneration);
  const [{ deserializeWordIndex }, { refreshWordIndexIncrementally }] = await Promise.all([
    import("./word-index-codec.ts"),
    import("./word-index.ts"),
  ]);
  const deserializeStartMs = Date.now();
  const index = deserializeWordIndex(serialized);
  const deserializeMs = Date.now() - deserializeStartMs;
  if (!index) return { kind: "rebuild" };
  const { snapshotLoadMs } = timings;
  try {
    const result = await refreshWordIndexIncrementally(index, analysisRoot, isCurrent);
    if (!isCurrent()) return { kind: "superseded" };
    if (result.mode === "full-required") {
      dbg(
        `session_start word-index: incremental preflight selected full rebuild (${result.reason})`,
      );
      logIncrementalFallback(args, result.reason, {
        snapshotLoadMs,
        deserializeMs,
        ...result.timings,
      });
      return { kind: "rebuild", preflightFiles: result.preflightFiles };
    }
    const serializedTruncated = serialized.truncated;
    const adoptTimings = { ...timings, deserializeMs, serializedTruncated };
    const adopted = await adoptRefreshedWordIndex(args, snapshot, index, result, adoptTimings);
    return adopted ? { kind: "refreshed", result: adopted } : { kind: "superseded" };
  } catch (err) {
    if (!isCurrent()) {
      dbg("session_start word-index: incremental refresh superseded");
      return { kind: "superseded" };
    }
    dbg(
      `session_start word-index: incremental refresh failed; falling back to full rebuild (${String(err)})`,
    );
    const reason = err instanceof Error ? err.message : String(err);
    logIncrementalFallback(args, reason, { snapshotLoadMs, deserializeMs });
    return { kind: "rebuild" };
  }
}

async function buildOrRefreshWordIndex(
  args: WordIndexRefreshArgs,
): Promise<WordIndexWarmupResult | undefined> {
  const { runtime, sessionGeneration, snapshotRoot } = args;
  if (!runtime.isCurrentSession(sessionGeneration)) return undefined;
  const startMs = Date.now();
  const base = await snapshotSequenceBase(snapshotRoot);
  const latestSeq = await readLatestProjectSequenceAsync(snapshotRoot, base);
  if (!runtime.isCurrentSession(sessionGeneration)) return undefined;
  const effectiveSeq = runtime.projectSeq ?? latestSeq.projectSeq;
  const snapshotLoadStartMs = Date.now();
  const snapshot = await loadProjectSnapshotAsync(snapshotRoot);
  if (!runtime.isCurrentSession(sessionGeneration)) return undefined;
  const timings = { startMs, effectiveSeq, snapshotLoadMs: Date.now() - snapshotLoadStartMs };
  const serialized = snapshot?.wordIndex;
  const incremental: IncrementalOutcome =
    snapshot && serialized
      ? await refreshSnapshotWordIndex(args, snapshot, serialized, timings)
      : { kind: "rebuild" };
  if (incremental.kind === "refreshed") return incremental.result;
  if (incremental.kind === "superseded") return undefined;
  return rebuildWordIndex(args, incremental.preflightFiles, timings);
}

function fireStartupTask<Result>(
  tasks: StartupScanTasks,
  name: string,
  task: () => Promise<Result>,
  queuedAt: number,
  resolve: (result: Result | undefined) => void,
): void {
  const { runtime, dbg } = tasks.deps;
  const startedAt = Date.now();
  let result: Result | undefined;
  dbg(`session_start task ${name}: start queuedMs=${startedAt - queuedAt}`);
  void task()
    .then((value) => {
      result = value;
      dbg(
        `session_start task ${name}: success runMs=${Date.now() - startedAt} queuedMs=${startedAt - queuedAt}`,
      );
    })
    .catch((cause: unknown) => {
      dbg(`session_start: ${name} background scan failed: ${String(cause)}`);
      dbg(
        `session_start task ${name}: failed runMs=${Date.now() - startedAt} queuedMs=${startedAt - queuedAt}`,
      );
    })
    .finally(() => {
      runtime.clearStartupScanInFlight(name, tasks.sessionGeneration);
      dbg(`session_start task ${name}: end`);
      resolve(result);
    });
}

function runStartupTask<Result>(
  tasks: StartupScanTasks,
  name: string,
  task: () => Promise<Result>,
): Promise<Result | undefined> {
  const queuedAt = Date.now();
  tasks.deps.dbg(`session_start task ${name}: scheduled`);
  tasks.deps.runtime.markStartupScanInFlight(name, tasks.sessionGeneration);
  return new Promise<Result | undefined>((resolve) => {
    const fire = (): void => {
      fireStartupTask(tasks, name, task, queuedAt, resolve);
    };
    const delay = STARTUP_TASK_DEFER_MS.get(name) ?? 0;
    if (delay > 0) {
      setTimeout(fire, delay).unref?.();
    } else {
      setImmediate(fire);
    }
  });
}

async function scanTodoBaseline(tasks: StartupScanTasks): Promise<void> {
  const { analysisRoot } = tasks;
  if (!isCurrentScanTask(tasks)) return;
  const items = await collectTodoBaselineItems(tasks.deps.todoScanner, analysisRoot, () =>
    isCurrentScanTask(tasks),
  );
  if (!isCurrentScanTask(tasks)) return;
  tasks.deps.dbg(`session_start TODO scan: ${items.length} items (baseline stored)`);
  await tasks.deps.cacheManager.writeCacheAsync("todo-baseline", { items }, analysisRoot);
}

async function scanOpengrep(tasks: StartupScanTasks): Promise<void> {
  const { analysisRoot } = tasks;
  const { opengrepClient, cacheManager, dbg } = tasks.deps;
  const isCurrent = () => isCurrentScanTask(tasks);
  const available = await callClient(opengrepClient, (opengrep) => opengrep.ensureAvailable());
  if (opengrepClient.kind === "degraded" || !available) {
    if (!isCurrent()) return;
    dbg("session_start opengrep: not available (install failed?)");
    return;
  }
  if (!isCurrent()) return;
  const cached = await cacheManager.readCacheAsync("opengrep", analysisRoot, isOpengrepResult);
  if (!isCurrent()) return;
  if (cached) {
    dbg(`session_start opengrep: cache hit (${cached.data.findings.length} findings)`);
    return;
  }
  const startMs = Date.now();
  const result = await opengrepClient.client.scan(analysisRoot);
  if (!isCurrent()) return;
  if (result.success) {
    await cacheManager.writeCacheAsync("opengrep", result, analysisRoot, {
      scanDurationMs: Date.now() - startMs,
    });
    if (!isCurrent()) return;
  }
  dbg(`session_start opengrep: ${result.findings.length} findings (${Date.now() - startMs}ms)`);
}

function scheduleOpengrepScan(tasks: StartupScanTasks): void {
  const isSubagent = isSubagentSession();
  const skipHeavyweightScans = tasks.slowFilesystem || isSubagent;
  if (!skipHeavyweightScans) {
    void runStartupTask(tasks, "opengrep", () => scanOpengrep(tasks));
    return;
  }
  const reason = isSubagent ? "subagent" : "slow-fs";
  tasks.deps.dbg(`session_start: skipping heavyweight background scans (opengrep) (${reason})`);
  const notice = isSubagent ? subagentLightModeNotice() : slowFsDegradationNotice();
  tasks.deps.notify(`⏭️ Skipped background code-quality scans (opengrep): ${notice}`, "info");
}

async function buildStartupCallGraph(
  tasks: StartupScanTasks,
): Promise<CallGraphIdentity | undefined> {
  const { analysisRoot, snapshotRoot } = tasks;
  const { runtime, dbg } = tasks.deps;
  const { FactStore } = await import("./dispatch/fact-store.ts");
  const { buildOrUpdateGraph, extractSymbolsAndRefsFromGraph, getReviewGraphCacheIdentity } =
    await import("./review-graph/builder.ts");
  const { buildCallGraph, saveCallGraphAsync, loadCallGraphAsync } =
    await import("./call-graph.ts");
  if (!isCurrentScanTask(tasks)) return undefined;
  const startMs = Date.now();
  const graph = await buildOrUpdateGraph(analysisRoot, [], new FactStore());
  if (!isCurrentScanTask(tasks)) return undefined;
  const identity = getReviewGraphCacheIdentity(analysisRoot, graph);
  if (!identity) {
    dbg("session_start call-graph: canonical review-graph identity unavailable");
    return undefined;
  }
  const callGraphIdentity: CallGraphIdentity = {
    reviewGraphVersion: identity.version,
    reviewGraphSignature: identity.signature,
  };
  const cached = await loadCallGraphAsync(snapshotRoot, { ...callGraphIdentity });
  if (!isCurrentScanTask(tasks)) return undefined;
  if (cached) {
    runtime.callGraph = cached.graph;
    dbg(
      `session_start call-graph: loaded from cache (${cached.graph.edges.length} edges, ${cached.graph.callers.size} callee entries, ${Date.now() - startMs}ms)`,
    );
    return callGraphIdentity;
  }
  const { allSymbols, allRefs, coverage } = extractSymbolsAndRefsFromGraph(graph);
  const callGraph = buildCallGraph(allSymbols, allRefs, coverage);
  runtime.callGraph = callGraph;
  await saveCallGraphAsync(snapshotRoot, callGraph, { ...callGraphIdentity });
  if (!isCurrentScanTask(tasks)) return undefined;
  dbg(
    `session_start call-graph: built ${callGraph.edges.length} edges, ${callGraph.callers.size} callee entries (${Date.now() - startMs}ms)`,
  );
  return callGraphIdentity;
}

async function buildStartupCodebaseModel(
  tasks: StartupScanTasks,
  callGraphTask: Promise<CallGraphIdentity | undefined>,
): Promise<void> {
  const { analysisRoot, snapshotRoot } = tasks;
  const { runtime, dbg } = tasks.deps;
  const callGraphIdentity = await callGraphTask;
  if (!callGraphIdentity || !isCurrentScanTask(tasks) || !runtime.callGraph) return;
  const { buildCodebaseModel, saveCodebaseModelAsync, DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET } =
    await import("./codebase-model.ts");
  if (!isCurrentScanTask(tasks) || !runtime.callGraph) return;
  const model = await buildCodebaseModel(
    runtime.callGraph,
    analysisRoot,
    DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET,
    callGraphIdentity,
  );
  if (!isCurrentScanTask(tasks)) return;
  await saveCodebaseModelAsync(snapshotRoot, model);
  if (!isCurrentScanTask(tasks)) return;
  const top3 = model.entries
    .slice(0, 3)
    .map((e) => e.name)
    .join(", ");
  dbg(
    `session_start codebase-model: ${model.entries.length} entries, ` +
      `${model.totalTokens} tokens, top symbols: ${top3 || "(none)"}`,
  );
}

async function scanStartupExports(tasks: StartupScanTasks): Promise<void> {
  const { analysisRoot, snapshotRoot } = tasks;
  const { astGrepClient, runtime, dbg } = tasks.deps;
  if (!(await astGrepClient.ensureAvailable())) return;
  if (!isCurrentScanTask(tasks)) return;
  const exports = await astGrepClient.scanExports(analysisRoot, "typescript");
  if (!isCurrentScanTask(tasks)) return;
  dbg(`session_start exports scan: ${exports.size} functions found`);
  for (const [name, file] of exports) runtime.cachedExports.set(name, file);
  await saveRuntimeProjectSnapshotAsync({
    cwd: snapshotRoot,
    runtime,
    dbg,
    isCurrent: () => isCurrentScanTask(tasks),
  });
}

async function refreshStartupWordIndex(tasks: StartupScanTasks): Promise<void> {
  await buildOrRefreshWordIndex({
    runtime: tasks.deps.runtime,
    sessionGeneration: tasks.sessionGeneration,
    analysisRoot: tasks.analysisRoot,
    snapshotRoot: tasks.snapshotRoot,
    dbg: tasks.deps.dbg,
  });
}

function scheduleStartupScans(
  deps: SessionStartDeps,
  scope: StartupScanScope & Pick<ProjectScope, "languageProfile">,
): void {
  const { dbg } = deps;
  const tasks: StartupScanTasks = {
    deps,
    sessionGeneration: scope.sessionGeneration,
    analysisRoot: scope.analysisRoot,
    snapshotRoot: scope.snapshotRoot,
    slowFilesystem: scope.slowFilesystem,
  };
  const canRunJsTsHeavyScans = canRunStartupHeavyScans(scope.languageProfile, "jsts");
  const scanNames = canRunJsTsHeavyScans ? ["todo", "ast-grep exports", "project index"] : ["todo"];
  dbg(`session_start: launching background scans (${scanNames.join(", ")})`);

  void runStartupTask(tasks, "todo", () => scanTodoBaseline(tasks));
  if (!canRunJsTsHeavyScans) {
    dbg("session_start: skipping JS/TS startup scans (requires JS/TS language + project config)");
    return;
  }
  scheduleOpengrepScan(tasks);
  const callGraphTask = runStartupTask(tasks, "call-graph", () => buildStartupCallGraph(tasks));
  void runStartupTask(tasks, "codebase-model", () =>
    buildStartupCodebaseModel(tasks, callGraphTask),
  );
  void runStartupTask(tasks, "ast-grep-exports", () => scanStartupExports(tasks));
  void runStartupTask(tasks, "word-index", () => refreshStartupWordIndex(tasks));
}

function scheduleDeferredToolProbes(
  deps: SessionStartDeps,
  languageProfile: LanguageProfile,
  startupDefaults: string[],
  _startupScansWillRun: boolean,
  dbg: SessionStartDeps["dbg"],
): void {
  const { biomeClient, ruffClient } = deps;
  const defaultTools = new Set(startupDefaults);
  const probes: Array<[name: string, run: () => Promise<boolean> | undefined]> = [];

  if (languageProfile.present.jsts && !defaultTools.has("biome")) {
    probes.push(["biome", () => callClient(biomeClient, (biome) => biome.ensureAvailable())]);
  }
  if (languageProfile.present.python && !defaultTools.has("ruff")) {
    probes.push(["ruff", () => callClient(ruffClient, (ruff) => ruff.ensureAvailable())]);
  }

  if (probes.length === 0) {
    dbg("session_start tools: no deferred availability probes needed");
    return;
  }

  void (async () => {
    const warmStart = Date.now();
    const results = await Promise.all(
      probes.map(async ([name, run]) => {
        try {
          return [name, await run()] as const;
        } catch (err) {
          dbg(`session_start: ${name} availability check failed: ${String(err)}`);
          return [name, false] as const;
        }
      }),
    );
    const summary = results.map(([name, ready]) => `${name}=${ready}`).join(" ");
    dbg(`session_start tools (deferred probes complete, ${Date.now() - warmStart}ms): ${summary}`);
  })();
}

export const SESSION_START_GUIDANCE: string[] = [
  "📌 choco-pi-lsp active — automated checks run on every edit/write; blocking errors (including pre-existing) show inline and must be fixed.\n" +
    "Key tools (see each tool's own description for args):\n" +
    "• diagnostics_report — session-wide diagnostic state; mode=all resurfaces stale blocking errors that dropped from turn context.\n" +
    "• symbol_search → module_report → read_symbol/read_enclosing — ranked identifier search, then navigable outline/callback handles + exact body reads; cheaper than reading a whole file before editing.\n" +
    "• lsp_diagnostics — probe LSP for errors in a file/folder/workspace.\n" +
    "• Situational (activate via lsp_activate_tools): lsp_navigation, ast_grep_search, ast_grep_replace, ast_grep_dump.",
];

function logPrehandlerPhases(deps: SessionStartDeps, handlerEnteredAt: number): void {
  const cwdForTelemetry = deps.ctxCwd ?? process.cwd();
  if (
    deps.bootstrapClientsStartedAt !== undefined &&
    deps.bootstrapClientsDurationMs !== undefined
  ) {
    logLatency({
      type: "phase",
      filePath: cwdForTelemetry,
      phase: "bootstrap_clients_load",
      startedAt: new Date(deps.bootstrapClientsStartedAt).toISOString(),
      durationMs: deps.bootstrapClientsDurationMs,
      metadata: {
        parent: "session_start_prehandler",
        reason: deps.sessionReason,
      },
    });
  }
  if (deps.sessionStartFiredAt === undefined) return;
  logLatency({
    type: "phase",
    filePath: cwdForTelemetry,
    phase: "session_start_prehandler",
    startedAt: new Date(deps.sessionStartFiredAt).toISOString(),
    durationMs: (deps.handlerEnteredAt ?? handlerEnteredAt) - deps.sessionStartFiredAt,
    metadata: { reason: deps.sessionReason },
  });
}

function coldStartQuickEnabled(): boolean {
  return process.env.CHOCO_PI_LSP_COLD_START_QUICK !== "0";
}

function resolveSessionStartupMode(deps: SessionStartDeps): StartupMode {
  const configuredMode = resolveStartupMode();
  const isFirstSessionOfProcess = !globalThis.__piLensFirstSessionDone;
  globalThis.__piLensFirstSessionDone = true;
  if (
    isFirstSessionOfProcess &&
    coldStartQuickEnabled() &&
    !process.env.CHOCO_PI_LSP_STARTUP_MODE
  ) {
    return deps.startupModeOverride ?? "quick";
  }
  return configuredMode;
}

function scheduleColdStartWarmup(
  deps: SessionStartDeps,
  startupMode: StartupMode,
  owner: SessionOwner,
): void {
  if (startupMode !== "quick" || isPrintMode() || !coldStartQuickEnabled()) return;
  const scheduled = globalThis.__piLensScheduledWarmup;
  if (scheduled?.runtime.isCurrentSession(scheduled.sessionGeneration)) return;
  if (scheduled) clearTimeout(scheduled.timer);
  const warmupDelayMs = Number(process.env.CHOCO_PI_LSP_WARMUP_DELAY_MS ?? 2000);
  const timer = setTimeout(() => {
    if (!isSessionOwner(deps, owner)) return;
    void runGuardedWarmup(deps, owner);
  }, warmupDelayMs);
  timer.unref?.();
  globalThis.__piLensScheduledWarmup = {
    runtime: deps.runtime,
    sessionGeneration: owner.sessionGeneration,
    timer,
  };
}

async function runGuardedWarmup(deps: SessionStartDeps, owner: SessionOwner): Promise<void> {
  const warmupStartedAt = Date.now();
  try {
    await runBackgroundWarmup(deps, owner, warmupStartedAt);
  } catch (err) {
    deps.dbg(`warmup: error ${String(err)}`);
  } finally {
    logWarmupPhase("warmup_total", owner.cwd, warmupStartedAt);
  }
}

async function runBackgroundWarmup(
  deps: SessionStartDeps,
  owner: SessionOwner,
  warmupStartedAt: number,
): Promise<void> {
  const warmupDbg = deps.dbg;
  const warmupCwd = owner.cwd;
  warmupDbg("warmup: starting background warmup");
  const scanContextStartedAt = Date.now();
  const startupScanModule = await import("./startup-scan.ts");
  const languageProfileModule = await import("./language-profile.ts");
  if (!isSessionOwner(deps, owner)) return;
  const warmupSnapshotRoot = await resolveSnapshotRoot(warmupCwd);
  if (!isSessionOwner(deps, owner)) return;
  const scan = await resolveWarmupScanContext(deps, owner, {
    startupScanModule,
    warmupSnapshotRoot,
    warmupStartedAt,
    scanContextStartedAt,
  });
  if (!scan) return;
  const lspConfig = await loadLSPConfig(warmupCwd).catch(() => ({
    warmFiles: noConfiguredWarmFiles(),
  }));
  if (!isSessionOwner(deps, owner)) return;
  const warmFiles = lspConfig.warmFiles ?? [];
  if (!scan.canWarmCaches) {
    await warmConfiguredFilesOnly(deps, owner, scan, warmFiles);
    return;
  }
  const languageRoot = scan.projectRoot ?? warmupCwd;
  await warmupLanguageProfile(languageProfileModule, languageRoot, warmupCwd, warmupDbg);
  if (!isSessionOwner(deps, owner)) return;
  const wordIndexStartedAt = Date.now();
  const wordIndexResult = await buildOrRefreshWordIndex({
    runtime: deps.runtime,
    sessionGeneration: owner.sessionGeneration,
    analysisRoot: languageRoot,
    snapshotRoot: warmupSnapshotRoot,
    dbg: warmupDbg,
  });
  if (!isSessionOwner(deps, owner)) return;
  warmupDbg(`warmup: word-index done in ${Date.now() - wordIndexStartedAt}ms`);
  logLatency({
    type: "phase",
    phase: "warmup_word_index",
    filePath: warmupCwd,
    startedAt: new Date(wordIndexStartedAt).toISOString(),
    durationMs: Date.now() - wordIndexStartedAt,
    metadata: wordIndexResult ? { ...wordIndexResult } : undefined,
  });
  await warmupLanguageServers(deps, owner, languageRoot, warmFiles);
  warmupDbg(`warmup: total ${Date.now() - warmupStartedAt}ms`);
}

async function warmConfiguredFilesOnly(
  deps: SessionStartDeps,
  owner: SessionOwner,
  scan: StartupScanContext,
  warmFiles: string[],
): Promise<void> {
  deps.dbg(`warmup: skipping language-profile (canWarm=false, reason=${scan.reason ?? "unknown"})`);
  if (warmFiles.length > 0 && canPrewarmLanguageServers(deps)) {
    await igniteWarmFiles(owner.cwd, warmFiles, deps.runtime, owner.sessionGeneration, deps.dbg);
  }
}

function canPrewarmLanguageServers(deps: SessionStartDeps): boolean {
  return !deps.getFlag("no-lsp") && !isSubagentSession() && !isWarmAttached();
}

async function warmupLanguageServers(
  deps: SessionStartDeps,
  owner: SessionOwner,
  languageRoot: string,
  warmFiles: string[],
): Promise<void> {
  const warmupDbg = deps.dbg;
  const warmupCwd = owner.cwd;
  const lspPrewarmStartedAt = Date.now();
  const skipReason = lspPrewarmSkipReason(deps);
  if (skipReason) {
    warmupDbg(`warmup: skipping LSP pre-warm (${skipReason})`);
    return;
  }
  const prewarmResult = await runLanguageServerPrewarm({
    warmFiles,
    automaticWarmupEnabled: shouldPrewarmLanguageServers(deps.getFlag),
    warmConfiguredFiles: (configuredFiles) =>
      igniteWarmFiles(warmupCwd, configuredFiles, deps.runtime, owner.sessionGeneration, warmupDbg),
    warmDominantLanguage: () =>
      igniteDominantLanguageWarm(languageRoot, deps.runtime, owner.sessionGeneration, warmupDbg),
  });
  if (!isSessionOwner(deps, owner)) return;
  if (prewarmResult === "disabled") {
    warmupDbg("warmup: skipping LSP pre-warm (warmup disabled)");
  }
  logWarmupPhase("warmup_lsp_prewarm", warmupCwd, lspPrewarmStartedAt);
  warmupDbg(`warmup: lsp-prewarm done in ${Date.now() - lspPrewarmStartedAt}ms`);
}

function lspPrewarmSkipReason(deps: SessionStartDeps): string | undefined {
  if (deps.getFlag("no-lsp")) return "no-lsp";
  if (isSubagentSession()) return "subagent session";
  if (isWarmAttached()) return "attached to incumbent";
  return undefined;
}

async function warmupLanguageProfile(
  languageProfileModule: typeof import("./language-profile.ts"),
  languageRoot: string,
  warmupCwd: string,
  dbg: (msg: string) => void,
): Promise<void> {
  const languageProfileStartedAt = Date.now();
  await languageProfileModule.detectProjectLanguageProfileAsync(languageRoot);
  dbg(`warmup: language-profile done in ${Date.now() - languageProfileStartedAt}ms`);
  logLatency({
    type: "phase",
    phase: "warmup_language_profile",
    filePath: warmupCwd,
    startedAt: new Date(languageProfileStartedAt).toISOString(),
    durationMs: Date.now() - languageProfileStartedAt,
  });
}

interface WarmupScanRequest {
  startupScanModule: typeof import("./startup-scan.ts");
  warmupSnapshotRoot: string;
  warmupStartedAt: number;
  scanContextStartedAt: number;
}

async function resolveWarmupScanContext(
  deps: SessionStartDeps,
  owner: SessionOwner,
  request: WarmupScanRequest,
): Promise<StartupScanContext | undefined> {
  const warmupDbg = deps.dbg;
  const warmupCwd = owner.cwd;
  const { startupScanModule, warmupSnapshotRoot, warmupStartedAt, scanContextStartedAt } = request;
  const cachedVerdict = (await loadProjectSnapshotAsync(warmupSnapshotRoot))?.startupScan;
  if (!isSessionOwner(deps, owner)) return undefined;
  if (cachedVerdict && startupScanModule.isStartupScanVerdictFresh(cachedVerdict)) {
    const scan = { ...cachedVerdict, cwd: path.resolve(warmupCwd) };
    const reason = scan.reason ? `, reason=${scan.reason}` : "";
    warmupDbg(`warmup: scan-context reused from cache (canWarm=${scan.canWarmCaches}${reason})`);
    logWarmupScanContext(warmupCwd, scanContextStartedAt);
    return scan;
  }
  const scan = await startupScanModule.resolveStartupScanContextAsync(warmupCwd);
  if (!isSessionOwner(deps, owner)) return undefined;
  logLatency({
    type: "phase",
    phase: "session_start_scan_context_compute",
    filePath: warmupCwd,
    startedAt: new Date(scanContextStartedAt).toISOString(),
    durationMs: Date.now() - scanContextStartedAt,
    metadata: { mode: "quick-background" },
  });
  warmupDbg(
    `warmup: scan-context done in ${Date.now() - warmupStartedAt}ms (canWarm=${scan.canWarmCaches})`,
  );
  await saveRuntimeProjectSnapshotAsync({
    cwd: warmupSnapshotRoot,
    runtime: deps.runtime,
    startupScan: scan,
    dbg: warmupDbg,
    isCurrent: () => isSessionOwner(deps, owner),
  });
  if (!isSessionOwner(deps, owner)) return undefined;
  logWarmupScanContext(warmupCwd, scanContextStartedAt);
  return scan;
}

function logWarmupScanContext(warmupCwd: string, scanContextStartedAt: number): void {
  logLatency({
    type: "phase",
    phase: "warmup_scan_context",
    filePath: warmupCwd,
    startedAt: new Date(scanContextStartedAt).toISOString(),
    durationMs: Date.now() - scanContextStartedAt,
  });
}

function logWarmupPhase(phase: string, warmupCwd: string, startedAt: number): void {
  logLatency({
    type: "phase",
    phase,
    filePath: warmupCwd,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
  });
}

function createPhaseTimer(dbg: SessionStartDeps["dbg"]): (name: string) => void {
  let phaseStartedAt = Date.now();
  return (name) => {
    dbg(`session_start phase ${name}: ${Date.now() - phaseStartedAt}ms`);
    phaseStartedAt = Date.now();
  };
}

function resetSessionState(
  deps: SessionStartDeps,
  timing: { sessionStartMs: number; handlerEnteredAt: number; startupMode: StartupMode },
): void {
  const { runtime, ctxCwd } = deps;
  callClient(deps.metricsClient, (metrics) => {
    metrics.reset();
  });
  getDiagnosticTracker().reset();
  clearFileTimeSessions();
  runtime.complexityBaselines.clear();
  deps.resetDispatchBaselines(ctxCwd);
  resetWorkspaceTopology();
  clearTsconfigPathsCache();
  resetSafeSpawnWindowsCommandCache();
  resetDispatchAvailabilityState();
  resetZizmorTokenAvailability();
  resetPsScriptAnalyzerAvailability();
  resetInstallRetryLatches();
  resetLazyInstallAttempts();
  _resetPackageManagerCache();
  resetManagedToolRefreshSession();
  resetSmellsSessionState();
  runtime.resetForSession(timing.sessionStartMs);
  logLatency({
    type: "phase",
    phase: "session_start_runtime_reset",
    filePath: ctxCwd ?? process.cwd(),
    startedAt: new Date(timing.handlerEnteredAt).toISOString(),
    durationMs: Date.now() - timing.handlerEnteredAt,
    metadata: { mode: timing.startupMode, reason: deps.sessionReason },
  });
}

function scheduleDeferredLogCleanup(
  deps: SessionStartDeps,
  startupMode: StartupMode,
  owner: SessionOwner,
): void {
  setImmediate(() => {
    void runDeferredLogCleanup(deps, startupMode, owner);
  });
}

async function runDeferredLogCleanup(
  deps: SessionStartDeps,
  startupMode: StartupMode,
  owner: SessionOwner,
): Promise<void> {
  const logCleanupStartedAt = Date.now();
  try {
    const logCleanup = await runLogCleanupAsync(deps.dbg);
    if (!isSessionOwner(deps, owner)) return;
    logLatency({
      type: "phase",
      phase: "session_start_log_cleanup",
      filePath: owner.cwd,
      startedAt: new Date(logCleanupStartedAt).toISOString(),
      durationMs: Date.now() - logCleanupStartedAt,
      metadata: {
        mode: startupMode,
        reason: deps.sessionReason,
        deferred: true,
      },
    });
    if (logCleanup.cleaned > 0 || logCleanup.rotated > 0) {
      deps.notify(`🧹 ${logCleanup.report}`, "info");
    }
  } catch (err) {
    if (!isSessionOwner(deps, owner)) return;
    deps.dbg(`session_start: deferred log cleanup failed: ${String(err)}`);
  }
}

function resetLspForSession(deps: SessionStartDeps): void {
  if (deps.getFlag("no-lsp")) return;
  deps.resetLSPService({ fast: true, reason: "session_start" });
  deps.dbg("session_start: LSP service reset");
  deps.dbg(
    "session_start: phase0 workspace diagnostics observation enabled (capability probe only)",
  );
}

async function sweepStaleAtomicWriteStages(cwd: string): Promise<void> {
  const projectDataDir = await getProjectDataDirAsync(cwd);
  const globalDir = getGlobalPiLensDir();
  await sweepAtomicWriteStages([
    projectDataDir,
    path.join(projectDataDir, "cache"),
    path.join(projectDataDir, "sessions"),
    path.join(projectDataDir, "turn-state"),
    globalDir,
    path.join(globalDir, "bin"),
    path.join(globalDir, "tools"),
  ]);
}

async function readSessionSequence(
  deps: SessionStartDeps,
  owner: SessionOwner,
  snapshotRoot: string,
  sequenceReadStartedAt: number,
): Promise<SessionSequence | undefined> {
  const { runtime, dbg } = deps;
  const { cwd, sessionGeneration } = owner;
  const base = await snapshotSequenceBase(snapshotRoot);
  if (!isSessionOwner(deps, owner)) return undefined;
  const { latestSeq, timedOut } = await readSequenceWithBudget({
    snapshotRoot,
    base,
    cwd,
    runtime,
    sessionGeneration,
    dbg,
  });
  if (!isSessionOwner(deps, owner)) return undefined;
  logLatency({
    type: "phase",
    phase: "session_start_sequence_read",
    filePath: cwd,
    startedAt: new Date(sequenceReadStartedAt).toISOString(),
    durationMs: Date.now() - sequenceReadStartedAt,
    metadata: { entries: latestSeq.fileSeqByPath.size, timedOut },
  });
  runtime.seedProjectSequence?.(latestSeq.projectSeq, latestSeq.fileSeqByPath);
  const effectiveSeq = runtime.projectSeq ?? latestSeq.projectSeq;
  dbg(
    `session_start sequence: projectSeq=${effectiveSeq} fileSeqEntries=${latestSeq.fileSeqByPath.size}`,
  );
  return { freshnessSeq: timedOut ? UNKNOWN_PROJECT_SEQ : effectiveSeq, timedOut };
}

async function snapshotFileBytes(snapshotPath: string): Promise<number> {
  try {
    return (await nodeFs.promises.stat(snapshotPath)).size;
  } catch {
    return 0;
  }
}

async function loadFreshSnapshot(
  deps: SessionStartDeps,
  cwd: string,
  snapshotRoot: string,
  sequence: SessionSequence,
): Promise<ProjectSnapshot | null> {
  const { dbg } = deps;
  const { freshnessSeq } = sequence;
  const snapshotLoadStartedAt = Date.now();
  const snapshotPath = (await getProjectSnapshotPathsAsync(snapshotRoot)).gzPath;
  const snapshotBytes = await snapshotFileBytes(snapshotPath);
  const snapshotGate = await loadSnapshotBodyUnlessStale({
    root: snapshotRoot,
    currentProjectSeq: freshnessSeq,
    dbg,
  });
  const snapshot = snapshotGate.snapshot;
  const freshSnapshot = isProjectSnapshotFresh(snapshot, freshnessSeq) ? snapshot : null;
  logLatency({
    type: "phase",
    phase: "session_start_snapshot_load",
    filePath: cwd,
    startedAt: new Date(snapshotLoadStartedAt).toISOString(),
    durationMs: Date.now() - snapshotLoadStartedAt,
    metadata: assignOptionalProperties(
      assignOptionalProperties(
        { bytes: snapshotBytes, fresh: freshSnapshot !== null, seq: snapshot?.seq ?? null },
        snapshotGate.skippedStale,
        () => ({ skippedStale: true }),
      ),
      sequence.timedOut,
      () => ({ sequenceUnknown: true }),
    ),
  });
  logProjectSnapshotProbe({
    dbg,
    root: snapshotRoot,
    snapshotPath,
    currentProjectSeq: freshnessSeq,
    snapshot,
  });
  return freshSnapshot;
}

async function loadSessionSnapshot(
  deps: SessionStartDeps,
  owner: SessionOwner,
): Promise<LoadedSessionSnapshot | undefined> {
  const startedAt = Date.now();
  const snapshotRoot = await resolveSnapshotRoot(owner.cwd);
  if (!isSessionOwner(deps, owner)) return undefined;
  const sequence = await readSessionSequence(deps, owner, snapshotRoot, startedAt);
  if (!sequence || !isSessionOwner(deps, owner)) return undefined;
  const freshSnapshot = await loadFreshSnapshot(deps, owner.cwd, snapshotRoot, sequence);
  if (!isSessionOwner(deps, owner)) return undefined;
  if (freshSnapshot) hydrateRuntimeFromProjectSnapshot(deps.runtime, freshSnapshot);
  return { snapshotRoot, freshSnapshot };
}

async function logSessionStartTotal(
  deps: SessionStartDeps,
  owner: SessionOwner,
  timing: StartupTiming & { suffix: string },
): Promise<void> {
  const totalDurationMs = Date.now() - timing.sessionStartMs;
  deps.dbg(`session_start total: ${totalDurationMs}ms (${timing.suffix})`);
  logLatency({
    type: "phase",
    phase: "session_start_total",
    filePath: owner.cwd,
    startedAt: new Date(timing.sessionStartMs).toISOString(),
    durationMs: totalDurationMs,
    metadata: { mode: timing.startupMode, reason: deps.sessionReason },
  });
  await emitSmellsSessionStartLine(deps, owner, timing.sessionStartMs);
}

async function startPassiveSession(deps: SessionStartDeps, owner: SessionOwner): Promise<void> {
  deps.dbg("session_start: choco-pi-lsp disabled - skipping all automatic work");
  resetLspForSession(deps);
  deps.runtime.projectRoot = owner.cwd;
  const startedAt = Date.now();
  const snapshotRoot = await resolveSnapshotRoot(owner.cwd);
  if (!isSessionOwner(deps, owner)) return;
  await readSessionSequence(deps, owner, snapshotRoot, startedAt);
}

async function startQuickSession(
  deps: SessionStartDeps,
  owner: SessionOwner,
  timing: StartupTiming,
): Promise<void> {
  const { runtime, dbg } = deps;
  runtime.projectRoot = owner.cwd;
  const loaded = await loadSessionSnapshot(deps, owner);
  if (!loaded || !isSessionOwner(deps, owner)) return;
  const quickTools = deps.getFlag("no-lsp") ? [] : ["LSP Service"];
  deps.log(`Active tools: ${quickTools.join(", ")}`);
  dbg(`session_start tools: ${quickTools.join(", ") || "deferred (quick mode)"}`);
  dbg(
    "session_start: quick mode active - skipping slow tool probes, language profiling, preinstall, scans, and error debt baseline",
  );
  await logSessionStartTotal(deps, owner, { ...timing, suffix: "interactive path" });
}

async function cleanStaleBuildInfo(session: FullSessionContext): Promise<void> {
  const { deps, allowBootstrapTasks } = session;
  if (!allowBootstrapTasks || deps.getFlag("no-lsp")) return;
  const cleaned = await deps.cleanStaleTsBuildInfo(session.cwd);
  if (cleaned.length === 0 || !isSessionOwner(deps, session)) return;
  deps.notify(
    `🧹 Deleted stale TypeScript build cache (${cleaned.map((f) => path.basename(f)).join(", ")}) — phantom errors suppressed.`,
    "warning",
  );
  deps.dbg(`session_start: cleaned stale tsbuildinfo: ${cleaned.join(", ")}`);
}

async function resolveSessionStartupScan(
  session: FullSessionContext,
  freshSnapshot: ProjectSnapshot | null,
): Promise<StartupScanContext | undefined> {
  const { cwd, startupMode } = session;
  const cachedStartupScan =
    freshSnapshot?.startupScan && isStartupScanVerdictFresh(freshSnapshot.startupScan)
      ? freshSnapshot.startupScan
      : undefined;
  let startupScan: StartupScanContext;
  if (cachedStartupScan) {
    startupScan = { ...cachedStartupScan, cwd: path.resolve(cwd) };
  } else {
    const scanContextStartedAt = Date.now();
    startupScan = await resolveStartupScanContextAsync(cwd, { loadTrackedIndex: false });
    logLatency({
      type: "phase",
      phase: "session_start_scan_context_compute",
      filePath: cwd,
      startedAt: new Date(scanContextStartedAt).toISOString(),
      durationMs: Date.now() - scanContextStartedAt,
      metadata: { mode: startupMode },
    });
    if (!isSessionOwner(session.deps, session)) return undefined;
  }
  session.phase("scan-context");
  session.deps.dbg(
    `session_start scan-context source=${cachedStartupScan ? "snapshot" : "computed"}`,
  );
  return startupScan;
}

function resolveAnalysisRoots(startupScan: StartupScanContext, cwd: string): AnalysisRoots {
  const scanRoot = startupScan.projectRoot ?? cwd;
  const useScanRootForSignals =
    startupScan.canWarmCaches ||
    startupScan.reason === "too-many-source-files" ||
    startupScan.reason === "too-many-entries";
  return { scanRoot, analysisRoot: useScanRootForSignals ? scanRoot : cwd, useScanRootForSignals };
}

async function resolveSessionLanguageProfile(
  session: FullSessionContext,
  freshSnapshot: ProjectSnapshot | null,
  analysisRoot: string,
  startupScan: StartupScanContext,
): Promise<LanguageProfile | undefined> {
  const languageProfileSource = freshSnapshot?.languageProfile ? "snapshot" : "computed";
  const languageProfile =
    freshSnapshot?.languageProfile ??
    (await detectProjectLanguageProfile(analysisRoot, startupScan.canWarmCaches ? undefined : []));
  if (!isSessionOwner(session.deps, session)) return undefined;
  session.phase("language-profile");
  session.deps.dbg(`session_start language-profile source=${languageProfileSource}`);
  return languageProfile;
}

function logSessionRoots(
  session: FullSessionContext,
  startupScan: StartupScanContext,
  roots: AnalysisRoots,
  languageProfile: LanguageProfile,
): void {
  const { deps, cwd } = session;
  const { dbg } = deps;
  const { scanRoot, analysisRoot } = roots;
  const reason = startupScan.reason ? `, reason=${startupScan.reason}` : "";
  dbg(`session_start cwd: ${cwd}`);
  dbg(`session_start scan root: ${scanRoot} (warmCaches=${startupScan.canWarmCaches}${reason})`);
  dbg(`session_start analysis root: ${analysisRoot}`);
  dbg(`session_start workspace root: ${deps.runtime.projectRoot}`);
  dbg(`session_start language profile: ${languageProfile.detectedKinds.join(", ") || "none"}`);
  dbg(
    `session_start language counts: ${JSON.stringify(languageProfile.counts)} configured=${JSON.stringify(languageProfile.configured)}`,
  );
  dbg(`session_start workspace cwd available: ${isString(deps.ctxCwd) && deps.ctxCwd.length > 0}`);
  if (roots.useScanRootForSignals && analysisRoot !== cwd) {
    dbg(`session_start: monorepo analysis root override -> ${analysisRoot}`);
  }
}

async function probeSlowFilesystem(
  deps: SessionStartDeps,
  owner: SessionOwner,
  analysisRoot: string,
): Promise<boolean> {
  const slowFsVerdict = await getSlowFsVerdictAsync(analysisRoot);
  if (!isSessionOwner(deps, owner)) return slowFsVerdict.slow;
  logLatency({
    type: "phase",
    phase: "slow_fs_probe",
    filePath: analysisRoot,
    durationMs: 0,
    metadata: {
      slow: slowFsVerdict.slow,
      medianStatMicros: slowFsVerdict.medianStatMicros,
      samples: slowFsVerdict.samples,
    },
  });
  deps.dbg(
    `session_start slow-fs probe: slow=${slowFsVerdict.slow} medianStatMicros=${slowFsVerdict.medianStatMicros.toFixed(1)} samples=${slowFsVerdict.samples}`,
  );
  if (!slowFsVerdict.slow) return false;
  deps.notify(
    `🐢 Slow filesystem detected (median ${slowFsVerdict.medianStatMicros.toFixed(0)}µs/stat) — reduced-scan mode engaged (set CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN=1 to override).`,
    "warning",
  );
  return true;
}

function reportLightModes(deps: SessionStartDeps, analysisRoot: string): LightModes {
  const subagentSession = isSubagentSession();
  const warmAttached = isWarmAttached();
  if (warmAttached) {
    deps.dbg("session_start lsp-warm: skipping pre-warm (attached to incumbent)");
    return { subagentSession, warmAttached };
  }
  if (!subagentSession) return { subagentSession, warmAttached };
  const identity = getSubagentIdentity();
  logLatency({
    type: "phase",
    phase: "subagent_light_mode",
    filePath: analysisRoot,
    durationMs: 0,
    metadata: {
      runId: identity?.runId,
      agentName: identity?.agentName,
      marker: identity?.marker,
    },
  });
  deps.dbg(
    `session_start subagent light mode: engaged (marker=${identity?.marker ?? "unknown"} runId=${identity?.runId ?? "unknown"} agentName=${identity?.agentName ?? "unknown"})`,
  );
  return { subagentSession, warmAttached };
}

function selectStartupDefaults(deps: SessionStartDeps, languageProfile: LanguageProfile): string[] {
  const lensLspEnabled = !deps.getFlag("no-lsp");
  return getDefaultStartupTools(languageProfile).filter(
    (tool) => lensLspEnabled || (tool !== "typescript-language-server" && tool !== "pyright"),
  );
}

function preinstallStartupDefaults(session: FullSessionContext, startupDefaults: string[]): void {
  const { dbg, ensureTool } = session.deps;
  if (!session.allowBootstrapTasks) {
    dbg("session_start: skipping tool preinstall (startup mode)");
    return;
  }
  if (startupDefaults.length === 0) {
    dbg("session_start: no language defaults selected for pre-install");
    return;
  }
  dbg(`session_start: pre-install defaults -> ${startupDefaults.join(", ")}`);
  firePreinstallDefaults(ensureTool, dbg, startupDefaults);
}

function scheduleToolSetup(
  session: FullSessionContext,
  languageProfile: LanguageProfile,
  startupScan: StartupScanContext,
  analysisRoot: string,
): void {
  const { deps, allowBootstrapTasks } = session;
  const { dbg } = deps;
  const startupDefaults = selectStartupDefaults(deps, languageProfile);
  preinstallStartupDefaults(session, startupDefaults);
  const startupScansWillRun = allowBootstrapTasks && startupScan.canWarmCaches;
  const jstsHeavyScansWillRun =
    startupScansWillRun && canRunStartupHeavyScans(languageProfile, "jsts");
  if (!allowBootstrapTasks) {
    dbg("session_start: skipping prettier preinstall probe (startup mode)");
    return;
  }
  scheduleDeferredToolProbes(deps, languageProfile, startupDefaults, jstsHeavyScansWillRun, dbg);
  scheduleManagedToolRefresh(dbg);
  void probePrettierInstall(deps.ensureTool, dbg, analysisRoot);
}

async function detectActiveTools(
  session: FullSessionContext,
  analysisRoot: string,
  tools: readonly string[],
): Promise<string[]> {
  const { deps } = session;
  const activeTools = [...tools];
  const detectedRunner = await callClient(deps.testRunnerClient, (testRunner) =>
    testRunner.detectRunnerAsync(analysisRoot),
  );
  if (!isSessionOwner(deps, session)) return activeTools;
  session.phase("test-runner-detect");
  if (detectedRunner) activeTools.push(`Test runner (${detectedRunner.runner})`);
  const goAvailable = await callClient(deps.goClient, (go) => go.isGoAvailableAsync());
  if (goAvailable) activeTools.push("Go (go vet)");
  const rustAvailable = await callClient(deps.rustClient, (rust) => rust.isAvailableAsync());
  if (rustAvailable) activeTools.push("Rust (cargo)");
  return activeTools;
}

async function recordProjectRules(session: FullSessionContext, scope: ProjectScope): Promise<void> {
  const { deps } = session;
  const { runtime, dbg } = deps;
  const isCurrent = () => isSessionOwner(deps, session);
  const projectRulesScan = await scanProjectRulesAsync(scope.analysisRoot);
  if (!isCurrent()) return;
  runtime.projectRulesScan = projectRulesScan;
  await saveRuntimeProjectSnapshotAsync({
    cwd: scope.snapshotRoot,
    runtime,
    startupScan: scope.startupScan,
    languageProfile: scope.languageProfile,
    dbg,
    isCurrent,
  });
  if (!isCurrent()) return;
  session.phase("project-rules");
  if (!projectRulesScan.hasCustomRules) {
    dbg("session_start: no project rules found");
    return;
  }
  const ruleCount = projectRulesScan.rules.length;
  const sources = [...new Set(projectRulesScan.rules.map((r) => r.source))];
  dbg(`session_start: found ${ruleCount} project rule(s) from ${sources.join(", ")}`);
}

function warnProjectSizeLimits(deps: SessionStartDeps, startupScan: StartupScanContext): void {
  const reason = startupScan.reason ?? "unknown";
  deps.dbg(`session_start: skipping heavy scans (${reason})`);
  deps.dbg(`session_start: skipping TODO scan (${reason})`);
  if (startupScan.reason !== "too-many-source-files" && startupScan.reason !== "too-many-entries") {
    return;
  }
  const overrideHint =
    startupScan.reason === "too-many-entries"
      ? ` (set CHOCO_PI_LSP_STARTUP_SCAN_MAX_ENTRIES=<n> to override the ${getStartupScanMaxEntries()}-entry cap)`
      : "";
  deps.notify(
    `📦 Project-size limits disabled background warm scans (heavy scans, TODO scan, LSP pre-warm)${overrideHint}.`,
    "warning",
  );
}

function scheduleBackgroundScans(session: FullSessionContext, scope: ProjectScope): void {
  const { deps } = session;
  if (!session.allowBootstrapTasks) {
    deps.dbg("session_start: skipping startup background scans (startup mode)");
    return;
  }
  if (!scope.startupScan.canWarmCaches) {
    warnProjectSizeLimits(deps, scope.startupScan);
    return;
  }
  scheduleStartupScans(deps, scope);
}

function scheduleLanguageServerPrewarm(
  session: FullSessionContext,
  lightModes: LightModes,
  scope: ProjectScope,
): void {
  const { deps, cwd } = session;
  if (lightModes.warmAttached) return;
  if (lightModes.subagentSession) {
    deps.dbg("session_start lsp-warm: skipping pre-warm (subagent session)");
    return;
  }
  if (deps.getFlag("no-lsp") || !session.allowBootstrapTasks) return;
  setImmediate(() => {
    if (!isSessionOwner(deps, session)) return;
    void loadLSPConfig(cwd)
      .then((lspConfig) => prewarmLanguageServers(session, lspConfig, scope))
      .catch((cause: unknown) => {
        deps.dbg(`session_start lsp-warm: unhandled error: ${String(cause)}`);
      });
  });
  session.phase("lsp-config");
}

async function prewarmLanguageServers(
  session: FullSessionContext,
  lspConfig: Awaited<ReturnType<typeof loadLSPConfig>>,
  scope: ProjectScope,
): Promise<void> {
  const { deps, cwd } = session;
  const { runtime, getFlag, dbg } = deps;
  const { startupScan, analysisRoot, sessionGeneration } = scope;
  if (!runtime.isCurrentSession(sessionGeneration)) return;
  const warmFiles = lspConfig.warmFiles ?? [];
  dbg(`session_start lsp-config: loaded (${warmFiles.length} warm file(s) configured)`);
  const automaticWarmupEnabled = shouldPrewarmLanguageServers(getFlag);
  if (automaticWarmupEnabled && !startupScan.canWarmCaches && warmFiles.length === 0) {
    dbg(
      `session_start lsp-warm: skipping dominant-language auto-warm (${startupScan.reason ?? "unknown"})`,
    );
    return;
  }
  const prewarmResult = await runLanguageServerPrewarm({
    warmFiles,
    automaticWarmupEnabled,
    warmConfiguredFiles: (configuredFiles) =>
      igniteWarmFiles(cwd, configuredFiles, runtime, sessionGeneration, dbg),
    warmDominantLanguage: () =>
      igniteDominantLanguageWarm(analysisRoot, runtime, sessionGeneration, dbg),
  });
  if (prewarmResult === "disabled") {
    dbg("session_start lsp-warm: skipping pre-warm (warmup disabled)");
  }
}

async function recordSessionTools(
  session: FullSessionContext,
  scope: ProjectScope,
): Promise<boolean> {
  const { deps } = session;
  const activeTools = await detectActiveTools(
    session,
    scope.analysisRoot,
    deps.getFlag("no-lsp") ? [] : ["LSP Service"],
  );
  if (!isSessionOwner(deps, session)) return false;
  deps.log(`Active tools: ${activeTools.join(", ")}`);
  deps.dbg(`session_start tools: ${activeTools.join(", ")}`);
  await recordProjectRules(session, scope);
  if (!isSessionOwner(deps, session)) return false;
  await deps.cacheManager.writeCacheAsync(
    "session-start-guidance",
    { content: SESSION_START_GUIDANCE.join("\n") },
    scope.analysisRoot,
  );
  return isSessionOwner(deps, session);
}

async function startFullSession(session: FullSessionContext): Promise<void> {
  const { deps, cwd, sessionGeneration } = session;
  const { runtime } = deps;
  await cleanStaleBuildInfo(session);
  if (!isSessionOwner(deps, session)) return;
  const loaded = await loadSessionSnapshot(deps, session);
  if (!loaded || !isSessionOwner(deps, session)) return;
  const { snapshotRoot, freshSnapshot } = loaded;
  const startupScan = await resolveSessionStartupScan(session, freshSnapshot);
  if (!startupScan || !isSessionOwner(deps, session)) return;
  const roots = resolveAnalysisRoots(startupScan, cwd);
  const { analysisRoot } = roots;
  runtime.projectRoot = cwd;
  const languageProfile = await resolveSessionLanguageProfile(
    session,
    freshSnapshot,
    analysisRoot,
    startupScan,
  );
  if (!languageProfile || !isSessionOwner(deps, session)) return;
  logSessionRoots(session, startupScan, roots, languageProfile);
  const slowFilesystem = await probeSlowFilesystem(deps, session, analysisRoot);
  if (!isSessionOwner(deps, session)) return;
  const lightModes = reportLightModes(deps, analysisRoot);
  scheduleToolSetup(session, languageProfile, startupScan, analysisRoot);
  const scope: ProjectScope = {
    sessionGeneration,
    analysisRoot,
    snapshotRoot,
    startupScan,
    languageProfile,
    slowFilesystem,
  };
  if (!(await recordSessionTools(session, scope))) return;
  scheduleBackgroundScans(session, scope);
  scheduleLanguageServerPrewarm(session, lightModes, scope);
  setSessionLanguages(languageProfile.detectedKinds);
  await logSessionStartTotal(deps, session, {
    sessionStartMs: session.sessionStartMs,
    startupMode: session.startupMode,
    suffix: "interactive path; background tasks may continue",
  });
}

export async function handleSessionStart(deps: SessionStartDeps): Promise<void> {
  resetDegradationLedger();
  resetBoundedTelemetry();
  const handlerEnteredAt = Date.now();
  const sessionStartMs = deps.sessionStartFiredAt ?? handlerEnteredAt;
  logPrehandlerPhases(deps, handlerEnteredAt);
  const startupMode = resolveSessionStartupMode(deps);
  const phase = createPhaseTimer(deps.dbg);
  resetSessionState(deps, { sessionStartMs, handlerEnteredAt, startupMode });
  const owner: SessionOwner = {
    cwd: deps.ctxCwd ?? process.cwd(),
    sessionGeneration: deps.runtime.sessionGeneration,
  };
  if (deps.automaticWorkEnabled === false) {
    await startPassiveSession(deps, owner);
    return;
  }
  scheduleColdStartWarmup(deps, startupMode, owner);
  scheduleDeferredLogCleanup(deps, startupMode, owner);
  deps.dbg(`session_start startup mode: ${startupMode}`);
  resetLspForSession(deps);

  void sweepStaleAtomicWriteStages(owner.cwd).catch(() => {});
  void sweepAbandonedTurnStates(
    owner.cwd,
    new Set([deps.runtime.turnSessionId, ...deps.runtime.secondarySessionIds]),
  ).catch(() => {});
  if (startupMode === "quick") {
    await startQuickSession(deps, owner, { sessionStartMs, startupMode });
    return;
  }
  await startFullSession({
    deps,
    ...owner,
    startupMode,
    allowBootstrapTasks: startupMode === "full",
    sessionStartMs,
    phase,
  });
}

async function emitSmellsSessionStartLine(
  deps: SessionStartDeps,
  owner: SessionOwner,
  sessionStartMs: number,
): Promise<void> {
  try {
    const counts = await countRecentSmellsAsync(undefined, sessionStartMs);
    if (!isSessionOwner(deps, owner)) return;
    const line = formatSmellsSessionStartLine(counts);
    if (line) deps.dbg(line);
  } catch {}
}
