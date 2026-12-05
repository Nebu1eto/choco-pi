import * as fs from "node:fs";
import * as path from "node:path";
import { CacheManager, MCP_TURN_STATE_OWNER_ID } from "../cache-manager.ts";
import {
  CASCADE_GRAPH_KINDS,
  dispatchLintWithResult,
  getLatencyReports,
} from "../dispatch/integration.ts";
import { FactStore } from "../dispatch/fact-store.ts";
import type { Diagnostic } from "../dispatch/types.ts";
import { detectFileKind } from "../file-kinds.ts";
import { getDiagnosticTracker } from "../diagnostic-tracker.ts";
import { getLSPService } from "../lsp/index.ts";
import { PathKeyedMap } from "../path-keyed-map.ts";
import { normalizeFilePathLexical } from "../path-utils.ts";
import { loadProjectSnapshot, loadProjectSnapshotAsync } from "../project-snapshot.ts";
import { buildOrUpdateGraph } from "../review-graph/service.ts";
import { recordDiagnostics } from "../widget-state.ts";
import {
  deserializeWordIndex,
  removeWordIndexDocument,
  scheduleWordIndexPersist,
  updateWordIndexDocument,
  WORD_INDEX_MAX_BYTES,
  type WordIndex,
} from "../word-index.ts";
import { logWordIndex } from "../word-index-logger.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "../idle-timer-release.ts";
import { createMcpHost } from "./host-shim.ts";
import { loadProjectLensConfig } from "../project-lsp-config.ts";

const warmGraphFacts = new FactStore();

const DEFAULT_WORD_INDEX_IDLE_EVICT_MS = 20 * 60_000;
const DEFAULT_WORD_INDEX_MAX_WARM_ROOTS = 8;

interface WarmWordIndexEntry {
  index: WordIndex | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  leases: number;
  lastUsedAt: number;
  generation: number;
}

const warmWordIndexes = new PathKeyedMap<WarmWordIndexEntry>(normalizeFilePathLexical);
const warmWordIndexLoads = new PathKeyedMap<Promise<WordIndex | undefined>>(
  normalizeFilePathLexical,
);
let warmWordIndexEpoch = 0;

function positiveEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function idleEvictMs(): number {
  return positiveEnv("CHOCO_PI_LSP_WORD_INDEX_IDLE_EVICT_MS", DEFAULT_WORD_INDEX_IDLE_EVICT_MS);
}

function maxWarmRoots(): number {
  return positiveEnv("CHOCO_PI_LSP_WORD_INDEX_MAX_WARM_ROOTS", DEFAULT_WORD_INDEX_MAX_WARM_ROOTS);
}

function clearWarmWordIndexTimer(entry: WarmWordIndexEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
}

registerIdleTimerRelease(() => {
  for (const entry of warmWordIndexes.values()) clearWarmWordIndexTimer(entry);
});

function evictWarmWordIndex(
  key: string,
  entry: WarmWordIndexEntry,
  reason: "idle" | "lru",
): boolean {
  if (entry.leases > 0 || warmWordIndexes.get(key) !== entry) return false;
  clearWarmWordIndexTimer(entry);
  warmWordIndexes.delete(key);
  logWordIndex({
    phase: "warm_cache_evicted",
    cwd: key,
    trigger: "mcp",
    reason,
  });
  return true;
}

function scheduleWarmWordIndexIdleEviction(key: string, entry: WarmWordIndexEntry): void {
  clearWarmWordIndexTimer(entry);
  if (idleEvictionTimersSuspended()) return;
  const generation = ++entry.generation;
  const timer = setTimeout(() => {
    entry.timer = undefined;
    if (warmWordIndexes.get(key) !== entry || entry.generation !== generation) return;
    if (!evictWarmWordIndex(key, entry, "idle")) scheduleWarmWordIndexIdleEviction(key, entry);
  }, idleEvictMs());
  timer.unref?.();
  entry.timer = timer;
}

function enforceWarmWordIndexLruCap(): void {
  while (warmWordIndexes.size > maxWarmRoots()) {
    const victim = [...warmWordIndexes.entries()]
      .filter(([, entry]) => entry.leases === 0)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim || !evictWarmWordIndex(victim[0], victim[1], "lru")) return;
  }
}

export interface WarmWordIndexLease {
  index: WordIndex | undefined;
  release(): void;
}

function warmIndexFromSnapshot(
  wordIndex: Parameters<typeof deserializeWordIndex>[0],
): WordIndex | undefined {
  const index = deserializeWordIndex(wordIndex) ?? undefined;
  return index?.forward ? index : undefined;
}

function installWarmWordIndex(key: string, index: WordIndex | undefined): WarmWordIndexEntry {
  const entry: WarmWordIndexEntry = {
    index,
    timer: undefined,
    leases: 0,
    lastUsedAt: Date.now(),
    generation: 0,
  };
  warmWordIndexes.set(key, entry);
  return entry;
}

function leaseWarmWordIndex(key: string, entry: WarmWordIndexEntry): WarmWordIndexLease {
  entry.leases++;
  entry.lastUsedAt = Date.now();
  scheduleWarmWordIndexIdleEviction(key, entry);
  enforceWarmWordIndexLruCap();
  let released = false;
  return {
    index: entry.index,
    release() {
      if (released) return;
      released = true;
      entry.leases = Math.max(0, entry.leases - 1);
      entry.lastUsedAt = Date.now();
      if (warmWordIndexes.get(key) === entry) {
        scheduleWarmWordIndexIdleEviction(key, entry);
        enforceWarmWordIndexLruCap();
      }
    },
  };
}

export function acquireWarmWordIndex(cwd: string): WarmWordIndexLease {
  const key = path.resolve(cwd);
  const entry =
    warmWordIndexes.get(key) ??
    installWarmWordIndex(key, warmIndexFromSnapshot(loadProjectSnapshot(key)?.wordIndex));
  return leaseWarmWordIndex(key, entry);
}

function loadWarmWordIndex(key: string): Promise<WordIndex | undefined> {
  const inFlight = warmWordIndexLoads.get(key);
  if (inFlight) return inFlight;
  const loading = loadProjectSnapshotAsync(key)
    .then((snapshot) => warmIndexFromSnapshot(snapshot?.wordIndex))
    .finally(() => {
      if (warmWordIndexLoads.get(key) === loading) warmWordIndexLoads.delete(key);
    });
  warmWordIndexLoads.set(key, loading);
  return loading;
}

export async function acquireWarmWordIndexAsync(cwd: string): Promise<WarmWordIndexLease> {
  const key = path.resolve(cwd);
  const existing = warmWordIndexes.get(key);
  if (existing) return leaseWarmWordIndex(key, existing);
  const epoch = warmWordIndexEpoch;
  const index = await loadWarmWordIndex(key);
  if (epoch !== warmWordIndexEpoch) return acquireWarmWordIndexAsync(cwd);
  const entry = warmWordIndexes.get(key) ?? installWarmWordIndex(key, index);
  return leaseWarmWordIndex(key, entry);
}

export function _resetWarmWordIndexCacheForTests(): void {
  for (const entry of warmWordIndexes.values()) clearWarmWordIndexTimer(entry);
  warmWordIndexes.clear();
  warmWordIndexLoads.clear();
  warmWordIndexEpoch += 1;
}

export function _getWarmWordIndexCacheStateForTests() {
  return {
    size: warmWordIndexes.size,
    keys: [...warmWordIndexes.keys()],
    timers: [...warmWordIndexes.values()].flatMap((entry) => (entry.timer ? [entry.timer] : [])),
  };
}

const WARMUP_CLIENT_WAIT_MS = 10_000;
const WARMUP_DIAGNOSTICS_WAIT_MS = 6_000;

export interface McpAnalyzeDiagnostic {
  line?: number;
  column?: number;
  severity: Diagnostic["severity"];
  semantic: Diagnostic["semantic"];
  tool: string;
  rule?: string;
  code?: string;
  message: string;
  fixable?: boolean;
  fixSuggestion?: string;
}

export interface McpRunnerLatency {
  runnerId: string;
  durationMs: number;
  status: string;
  diagnosticCount: number;
}

export interface McpAnalyzeResult {
  filePath: string;
  cwd: string;
  fileKind?: string;
  durationMs: number;
  hasBlockers: boolean;
  counts: {
    diagnostics: number;
    blockers: number;
    warnings: number;
    fixed: number;
  };
  diagnostics: McpAnalyzeDiagnostic[];
  lsp?: {
    ran: boolean;
    status: string;
    diagnosticCount: number;
    durationMs: number;
  };
  latency?: {
    totalDurationMs: number;
    stoppedEarly: boolean;
    runners: McpRunnerLatency[];
  };
}

export interface AnalyzeFileOptions {
  flags?: Record<string, boolean | string | undefined>;
  blockingOnly?: boolean;
  warmLsp?: boolean;
  record?: boolean;
  registerTurnState?: boolean;
  updateGraph?: boolean;
  ownerId?: string;
}

function toMcpDiagnostic(diagnostic: Diagnostic): McpAnalyzeDiagnostic {
  return {
    line: diagnostic.line,
    column: diagnostic.column,
    severity: diagnostic.severity,
    semantic: diagnostic.semantic,
    tool: diagnostic.tool,
    rule: diagnostic.rule,
    code: diagnostic.code,
    message: diagnostic.message,
    fixable: diagnostic.fixable,
    fixSuggestion: diagnostic.fixSuggestion,
  };
}

async function warmLspForFile(
  absPath: string,
  host: Awaited<ReturnType<typeof createMcpHost>>,
): Promise<void> {
  if (host.getFlag("no-lsp")) return;
  const lspService = getLSPService();
  if (!lspService.supportsLSP(absPath)) return;
  let content: string;
  try {
    content = await fs.promises.readFile(absPath, "utf8");
  } catch {
    return;
  }
  try {
    await lspService.touchFile(absPath, content, {
      diagnostics: "document",
      collectDiagnostics: true,
      clientScope: "primary",
      maxClientWaitMs: WARMUP_CLIENT_WAIT_MS,
      maxDiagnosticsWaitMs: WARMUP_DIAGNOSTICS_WAIT_MS,
      source: "mcp-warmup",
    });
  } catch {}
}

type LatencyReport = ReturnType<typeof getLatencyReports>[number];

async function registerAnalyzedRange(
  absPath: string,
  cwd: string,
  ownerId: string | undefined,
): Promise<void> {
  try {
    const lineCount = (await fs.promises.readFile(absPath, "utf8")).split("\n").length;
    await new CacheManager().addModifiedRangeAsync(
      absPath,
      { start: 1, end: lineCount },
      true,
      cwd,
      ownerId ?? MCP_TURN_STATE_OWNER_ID,
      "mcp",
    );
  } catch {}
}

async function refreshWarmWordIndex(cwd: string, absPath: string): Promise<void> {
  const warmLease = await acquireWarmWordIndexAsync(cwd);
  const warmIndex = warmLease.index;
  try {
    if (!warmIndex) return;
    try {
      const content = await fs.promises.readFile(absPath, "utf8");
      if (Buffer.byteLength(content, "utf-8") > WORD_INDEX_MAX_BYTES) {
        removeWordIndexDocument(warmIndex, absPath);
      } else {
        updateWordIndexDocument(warmIndex, { path: absPath, content });
      }
      scheduleWordIndexPersist(cwd, warmIndex);
    } catch {}
  } finally {
    warmLease.release();
  }
}

async function refreshWarmGraphs(cwd: string, absPath: string): Promise<void> {
  const fileKind = detectFileKind(absPath);
  if (fileKind && CASCADE_GRAPH_KINDS.has(fileKind)) {
    try {
      await buildOrUpdateGraph(cwd, [absPath], warmGraphFacts);
    } catch {}
  }
  await refreshWarmWordIndex(cwd, absPath);
}

function latencyReportFor(reportsBefore: number, absPath: string): LatencyReport | undefined {
  const newReports = getLatencyReports().slice(reportsBefore);
  return (
    newReports.find((report) => path.resolve(report.filePath) === absPath) ??
    newReports[newReports.length - 1]
  );
}

function lspRunSummary(latencyReport: LatencyReport | undefined): McpAnalyzeResult["lsp"] {
  const lspRunner = latencyReport?.runners.find((runner) => runner.runnerId === "lsp");
  if (!lspRunner) return undefined;
  return {
    ran: lspRunner.status !== "skipped" && lspRunner.status !== "when_skipped",
    status: lspRunner.status,
    diagnosticCount: lspRunner.diagnosticCount,
    durationMs: lspRunner.durationMs,
  };
}

function latencySummary(latencyReport: LatencyReport | undefined): McpAnalyzeResult["latency"] {
  if (!latencyReport) return undefined;
  return {
    totalDurationMs: latencyReport.totalDurationMs,
    stoppedEarly: latencyReport.stoppedEarly,
    runners: latencyReport.runners.map((runner) => ({
      runnerId: runner.runnerId,
      durationMs: runner.durationMs,
      status: runner.status,
      diagnosticCount: runner.diagnosticCount,
    })),
  };
}

export async function analyzeFile(
  filePath: string,
  cwd: string,
  options: AnalyzeFileOptions = {},
): Promise<McpAnalyzeResult> {
  const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  await Promise.all([loadProjectLensConfig(path.dirname(absPath)), loadProjectLensConfig(cwd)]);
  const host = await createMcpHost({ "no-delta": true, ...options.flags }, cwd);

  if (options.warmLsp !== false) {
    await warmLspForFile(absPath, host);
  }

  const reportsBefore = getLatencyReports().length;
  const start = Date.now();
  const result = await dispatchLintWithResult(absPath, cwd, host, undefined, undefined, {
    blockingOnly: options.blockingOnly ?? false,
  });
  const durationMs = Date.now() - start;

  if (options.record !== false) {
    recordDiagnostics(absPath, result.diagnostics);
    if (result.diagnostics.length > 0) {
      getDiagnosticTracker().trackShown(result.diagnostics);
    }
  }
  if (options.registerTurnState) await registerAnalyzedRange(absPath, cwd, options.ownerId);
  if (options.updateGraph && !result.hasBlockers) await refreshWarmGraphs(cwd, absPath);

  const latencyReport = latencyReportFor(reportsBefore, absPath);
  return {
    filePath: absPath,
    cwd,
    fileKind: latencyReport?.fileKind,
    durationMs,
    hasBlockers: result.hasBlockers,
    counts: {
      diagnostics: result.diagnostics.length,
      blockers: result.blockers.length,
      warnings: result.warnings.length,
      fixed: result.fixed.length,
    },
    lsp: lspRunSummary(latencyReport),
    diagnostics: result.diagnostics.map(toMcpDiagnostic),
    latency: latencySummary(latencyReport),
  };
}
