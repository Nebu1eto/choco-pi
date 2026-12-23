import * as path from "node:path";
import type { Diagnostic } from "../dispatch/types.ts";
import { PathKeyedMap } from "../path-keyed-map.ts";
import { normalizeFilePath } from "../path-utils.ts";
import { loadProjectSnapshotAsync } from "../project-snapshot.ts";
import { deserializeWordIndex, type WordIndex } from "../word-index-codec.ts";
import { logWordIndex } from "../word-index-logger.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "../idle-timer-release.ts";
const DEFAULT_WORD_INDEX_IDLE_EVICT_MS = 20 * 60_000;
const DEFAULT_WORD_INDEX_MAX_WARM_ROOTS = 8;

interface WarmWordIndexEntry {
  index: WordIndex;
  refreshing: Promise<void> | undefined;
  queuedRefresh: Promise<void> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  leases: number;
  lastUsedAt: number;
  generation: number;
}

const warmWordIndexes = new PathKeyedMap<WarmWordIndexEntry>(normalizeFilePath);
const warmWordIndexLoads = new PathKeyedMap<Promise<WordIndex | undefined>>(normalizeFilePath);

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

function installWarmWordIndex(key: string, index: WordIndex): WarmWordIndexEntry {
  const entry: WarmWordIndexEntry = {
    index,
    refreshing: undefined,
    queuedRefresh: undefined,
    timer: undefined,
    leases: 0,
    lastUsedAt: Date.now(),
    generation: 0,
  };
  warmWordIndexes.set(key, entry);
  return entry;
}

async function refreshWarmWordIndex(key: string, entry: WarmWordIndexEntry): Promise<void> {
  const { buildWordIndexAsync, collectWordIndexDocs, refreshWordIndexIncrementally } =
    await import("../word-index.ts");
  const outcome = await refreshWordIndexIncrementally(entry.index, key);
  if (outcome.mode === "incremental") return;
  const docs = await collectWordIndexDocs(key, undefined, outcome.preflightFiles);
  entry.index = await buildWordIndexAsync(docs);
}

function startRefresh(key: string, entry: WarmWordIndexEntry): Promise<void> {
  const refreshing = refreshWarmWordIndex(key, entry).finally(() => {
    entry.refreshing = undefined;
  });
  entry.refreshing = refreshing;
  return refreshing;
}

function refreshStartingAfterNow(key: string, entry: WarmWordIndexEntry): Promise<void> {
  if (entry.queuedRefresh) return entry.queuedRefresh;
  if (!entry.refreshing) return startRefresh(key, entry);
  const queued = entry.refreshing
    .catch(() => undefined)
    .then(() => {
      entry.queuedRefresh = undefined;
      return startRefresh(key, entry);
    });
  entry.queuedRefresh = queued;
  return queued;
}

async function leaseCurrentWordIndex(
  key: string,
  entry: WarmWordIndexEntry,
): Promise<WarmWordIndexLease> {
  const held = leaseWarmWordIndex(key, entry);
  try {
    await refreshStartingAfterNow(key, entry);
  } catch (cause) {
    held.release();
    throw cause;
  }
  return {
    index: entry.index,
    release: () => {
      held.release();
    },
  };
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
  if (existing) return leaseCurrentWordIndex(key, existing);
  const index = await loadWarmWordIndex(key);
  const loadedMeanwhile = warmWordIndexes.get(key);
  if (loadedMeanwhile) return leaseCurrentWordIndex(key, loadedMeanwhile);
  if (index === undefined) return { index, release: () => {} };
  return leaseCurrentWordIndex(key, installWarmWordIndex(key, index));
}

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
