import * as nodeFs from "node:fs";
import path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { applyAuxiliarySuppressions } from "../dispatch/auxiliary-lsp.ts";
import { detectFileRole } from "../file-role.ts";
import { logLatency } from "../latency-logger.ts";
import { withDeadline } from "../deadline-utils.ts";
import { acquireWorkspaceSweepHold } from "./workspace-sweep-hold.ts";
import { normalizeFilePath } from "../path-utils.ts";
import { touchCoverageGap, type TouchFileResult } from "./diagnostic-binding.ts";
import { getLanguageId } from "./language.ts";
import {
  buildScopeKey,
  createWorkspaceDiagnosticsCacheContextAsync,
  type WorkspaceDiagnosticsCacheContextAsync,
} from "./workspace-diagnostics-cache.ts";
import { isWarmAttached, tryWarmAttachedDiagnostics } from "../warm-attach.ts";
import { checkDestroyed } from "./service-client-capacity.ts";
import { demonstratedReadyKeyFor } from "./service-clients.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import { auxNotifyBacklogAtCeiling, noteAuxNotifyIssued } from "./service-notify-pacing.ts";
import {
  getMaxWorkspaceDiagnosticFiles,
  WORKSPACE_DIAGNOSTICS_CONCURRENCY,
  WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
  WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE,
  workspacePullBudgetMs,
} from "./service-tunables.ts";
import type {
  LSPWorkspaceDiagnosticResult,
  LSPWorkspaceUnconfirmedReason,
  SpawnedServer,
  SweepIndexGate,
} from "./service-types.ts";
import {
  collectWorkspaceDiagnosticFiles,
  createSweepIndexGate,
  groupFilesByPrimaryServer,
  runPerServerGroups,
} from "./service-workspace-files.ts";

export interface WorkspaceSweepOptions {
  maxFiles?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  onServerReady?: () => void;
  nextWriteIndex?: () => number;
  files?: string[];
}

type SweepGroup = ReturnType<typeof groupFilesByPrimaryServer>[number];
type SweepWarmup = Awaited<ReturnType<LSPServiceInternals["service"]["ensureWarmForSweep"]>>;

interface WorkspaceSweep {
  readonly core: LSPServiceInternals;
  readonly root: string;
  readonly options: WorkspaceSweepOptions;
  readonly signal: AbortSignal | undefined;
  readonly files: readonly string[];
  readonly perFileMs: number;
  readonly startedAt: number;
  readonly writeIndexByPath: Map<string, number | undefined>;
  readonly scannedMtimeByFile: Map<string, number>;
  readonly contentCache: Map<string, string>;
  readonly sweepIndexGate: SweepIndexGate;
  readonly workspacePullEnabled: boolean;
  readonly results: LSPWorkspaceDiagnosticResult[];
  completed: number;
  timedOutFiles: number;
  lastHeartbeat: number;
}

interface PreOpenDocument {
  filePath: string;
  content: string;
  languageId: string;
}

interface CachePartition {
  cachedResults: LSPWorkspaceDiagnosticResult[];
  filesToTouch: string[];
}

type UnconfirmedCountsByReason = Partial<Record<LSPWorkspaceUnconfirmedReason, number>>;

interface SweepSummary {
  cacheHits: number;
  serverGroups: number;
  concurrency: number;
  maxFiles: number;
}

const WORKSPACE_SWEEP_SCOPE_KEY = buildScopeKey("all", [...WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS]);
const SWEEP_HEARTBEAT_INTERVAL_MS = 10_000;

export async function runWorkspaceDiagnostics(
  core: LSPServiceInternals,
  cwd: string,
  options: WorkspaceSweepOptions = {},
): Promise<LSPWorkspaceDiagnosticResult[]> {
  const releaseSweepHold = acquireWorkspaceSweepHold();
  try {
    return await runWorkspaceDiagnosticsSwept(core, cwd, options);
  } finally {
    releaseSweepHold();
  }
}

export async function runWorkspaceDiagnosticsSwept(
  core: LSPServiceInternals,
  cwd: string,
  options: WorkspaceSweepOptions = {},
): Promise<LSPWorkspaceDiagnosticResult[]> {
  const startedAt = Date.now();
  const root = path.resolve(cwd);
  const maxFiles = resolveMaxFiles(options.maxFiles);
  const files = options.files
    ? options.files.slice(0, maxFiles)
    : await collectWorkspaceDiagnosticFiles(root, maxFiles, options.signal);
  const perFileMs = workspacePerFileMs();
  const lastHeartbeat = Date.now();
  const cache = await createWorkspaceDiagnosticsCacheContextAsync(root);
  const writeIndexByPath = new Map<string, number | undefined>();
  const { cachedResults, filesToTouch } = await partitionCachedFiles(
    files,
    cache,
    writeIndexByPath,
    options,
  );
  if (cachedResults.length > 0) {
    options.onProgress?.(cachedResults.length, files.length);
  }
  const sweep: WorkspaceSweep = {
    core,
    root,
    options,
    signal: options.signal,
    files,
    perFileMs,
    startedAt,
    writeIndexByPath,
    scannedMtimeByFile: new Map(),
    contentCache: new Map(),
    sweepIndexGate: createSweepIndexGate(),
    workspacePullEnabled: process.env.CHOCO_PI_LSP_LSP_WORKSPACE_PULL === "1",
    results: [],
    completed: cachedResults.length,
    timedOutFiles: 0,
    lastHeartbeat,
  };
  const groups = groupFilesByPrimaryServer(filesToTouch);
  logSweepStart(sweep, {
    filesToTouch: filesToTouch.length,
    cacheHits: cachedResults.length,
    maxFiles,
    serverGroups: groups.length,
  });

  const groupWorkers = Math.min(WORKSPACE_DIAGNOSTICS_CONCURRENCY, groups.length);
  await runPerServerGroups(groups, groupWorkers, (group) => sweepGroup(sweep, group), sweep.signal);

  logSweepSummary(sweep, {
    cacheHits: cachedResults.length,
    serverGroups: groups.length,
    concurrency: groupWorkers,
    maxFiles,
  });
  await recordSweptResults(sweep, cache);
  return [...cachedResults, ...sweep.results].filter(Boolean);
}

function resolveMaxFiles(requested: number | undefined): number {
  if (requested !== undefined && Number.isFinite(requested) && requested > 0) {
    return Math.floor(requested);
  }
  return getMaxWorkspaceDiagnosticFiles();
}

function workspacePerFileMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_LSP_WORKSPACE_PER_FILE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
}

function writeIndexFor(sweep: WorkspaceSweep, filePath: string): number | undefined {
  return sweep.writeIndexByPath.get(normalizeFilePath(filePath));
}

async function partitionCachedFiles(
  files: readonly string[],
  cache: WorkspaceDiagnosticsCacheContextAsync,
  writeIndexByPath: Map<string, number | undefined>,
  options: WorkspaceSweepOptions,
): Promise<CachePartition> {
  const partition: CachePartition = { cachedResults: [], filesToTouch: [] };
  const { cachedResults, filesToTouch } = partition;
  for (const filePath of files) {
    writeIndexByPath.set(normalizeFilePath(filePath), options.nextWriteIndex?.());
  }
  const lookups = await mapBounded(files, FS_FAN_OUT_LIMIT, (filePath) =>
    cache.lookup(filePath, WORKSPACE_SWEEP_SCOPE_KEY),
  );
  for (const [index, filePath] of files.entries()) {
    const cached = lookups[index];
    if (!cached || cached.binding.boundToCurrentDisk === false) {
      filesToTouch.push(filePath);
      continue;
    }
    cachedResults.push({
      filePath,
      diagnostics: cached.diagnostics,
      count: cached.count,
      observedAt: cached.scannedAt,
      contentHash: cached.binding.contentHash,
      boundToCurrentDisk: cached.binding.boundToCurrentDisk,
      writeIndex: writeIndexByPath.get(normalizeFilePath(filePath)),
    });
  }
  return partition;
}

function logSweepStart(
  sweep: WorkspaceSweep,
  plan: { filesToTouch: number; cacheHits: number; maxFiles: number; serverGroups: number },
): void {
  logLatency({
    type: "phase",
    phase: "lsp_workspace_diagnostics_start",
    filePath: sweep.root,
    durationMs: 0,
    metadata: {
      fileCount: sweep.files.length,
      cacheHits: plan.cacheHits,
      filesToTouch: plan.filesToTouch,
      maxFiles: plan.maxFiles,
      perFileMs: sweep.perFileMs,
      serverGroups: plan.serverGroups,
    },
  });
}

async function sweepGroup(sweep: WorkspaceSweep, group: SweepGroup): Promise<void> {
  if (sweep.signal?.aborted) return;
  if (checkDestroyed(sweep.core)) {
    markServiceDestroyed(sweep, group.files);
    return;
  }
  if (canPullWorkspaceDiagnostics(sweep, group)) {
    const pulled = await tryWorkspacePull(sweep.core, group.files, sweep.perFileMs);
    if (pulled) {
      await recordPulledGroup(sweep, group, pulled);
      return;
    }
  }
  if (!(await warmGroupForSweep(sweep, group))) return;
  await touchGroupInChunks(sweep, group.files);
}

function canPullWorkspaceDiagnostics(sweep: WorkspaceSweep, group: SweepGroup): boolean {
  return !isWarmAttached() && sweep.workspacePullEnabled && !group.multiServer;
}

async function readMtimeMs(filePath: string): Promise<number | undefined> {
  try {
    return (await nodeFs.promises.stat(filePath)).mtimeMs;
  } catch {
    return undefined;
  }
}

function recordScannedMtime(
  sweep: WorkspaceSweep,
  filePath: string,
  mtimeMs: number | undefined,
): void {
  if (mtimeMs !== undefined) sweep.scannedMtimeByFile.set(filePath, mtimeMs);
}

async function recordPulledGroup(
  sweep: WorkspaceSweep,
  group: SweepGroup,
  pulled: LSPWorkspaceDiagnosticResult[],
): Promise<void> {
  const mtimes = await mapBounded(pulled, FS_FAN_OUT_LIMIT, (result) =>
    readMtimeMs(result.filePath),
  );
  for (const [index, result] of pulled.entries()) {
    sweep.results.push({ ...result, writeIndex: writeIndexFor(sweep, result.filePath) });
    recordScannedMtime(sweep, result.filePath, mtimes[index]);
  }
  sweep.completed += group.files.length;
  sweep.options.onProgress?.(sweep.completed, sweep.files.length);
}

async function warmGroupForSweep(sweep: WorkspaceSweep, group: SweepGroup): Promise<boolean> {
  const first = group.files[0];
  if (!first || isWarmAttached()) return true;
  const warmup = await sweep.core.service.ensureWarmForSweep(first, { signal: sweep.signal });
  if (sweep.signal?.aborted) return false;
  if (warmup.failedServerIds.length > 0) {
    skipGroupAfterFailedWarmup(sweep, group, first, warmup);
    return false;
  }
  if (warmup.performedWarmup) sweep.options.onServerReady?.();
  return true;
}

function skipGroupAfterFailedWarmup(
  sweep: WorkspaceSweep,
  group: SweepGroup,
  first: string,
  warmup: SweepWarmup,
): void {
  logLatency({
    type: "phase",
    phase: "lsp_sweep_group_skipped_warmup",
    filePath: first,
    durationMs: 0,
    metadata: {
      failedServerIds: warmup.failedServerIds,
      skippedFromCache: warmup.skippedFromCache ?? false,
      skippedFiles: group.files.length,
    },
  });
  for (const filePath of group.files) {
    sweep.results.push({
      filePath,
      diagnostics: [],
      count: 0,
      timedOut: true,
      unconfirmedReason: "inconclusive",
      skippedWarmupFailure: true,
    });
    sweep.timedOutFiles += 1;
    sweep.completed += 1;
  }
  sweep.options.onProgress?.(sweep.completed, sweep.files.length);
}

function markServiceDestroyed(sweep: WorkspaceSweep, remainingFiles: readonly string[]): void {
  for (const filePath of remainingFiles) {
    sweep.results.push({
      filePath,
      diagnostics: [],
      count: 0,
      timedOut: true,
      unconfirmedReason: "service_destroyed",
      writeIndex: writeIndexFor(sweep, filePath),
    });
    sweep.timedOutFiles += 1;
    sweep.completed += 1;
  }
  sweep.options.onProgress?.(sweep.completed, sweep.files.length);
}

async function touchGroupInChunks(sweep: WorkspaceSweep, groupFiles: string[]): Promise<void> {
  for (
    let chunkStart = 0;
    chunkStart < groupFiles.length;
    chunkStart += WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE
  ) {
    if (sweep.signal?.aborted) return;
    if (checkDestroyed(sweep.core)) {
      markServiceDestroyed(sweep, groupFiles.slice(chunkStart));
      return;
    }
    const chunk = groupFiles.slice(chunkStart, chunkStart + WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE);
    await preOpenFiles(sweep, chunk);
    if (!(await touchChunk(sweep, groupFiles, chunk))) return;
  }
}

async function touchChunk(
  sweep: WorkspaceSweep,
  groupFiles: string[],
  chunk: readonly string[],
): Promise<boolean> {
  for (const filePath of chunk) {
    if (sweep.signal?.aborted) return false;
    if (checkDestroyed(sweep.core)) {
      markServiceDestroyed(sweep, groupFiles.slice(groupFiles.indexOf(filePath)));
      return false;
    }
    await sweepFile(sweep, filePath);
  }
  return true;
}

async function preOpenFiles(sweep: WorkspaceSweep, files: readonly string[]): Promise<void> {
  if (isWarmAttached()) return;
  for (const filePath of files) {
    if (sweep.signal?.aborted) return;
    let content: string;
    try {
      content = await nodeFs.promises.readFile(filePath, "utf-8");
    } catch {
      continue;
    }
    sweep.contentCache.set(filePath, content);
    const document: PreOpenDocument = {
      filePath,
      content,
      languageId: getLanguageId(filePath) ?? "plaintext",
    };
    const preOpenAttempt = withDeadline(openInSweepClients(sweep, document), {
      ms: sweep.perFileMs,
      onTimeout: "undefined",
    });
    await (sweep.signal
      ? Promise.race([preOpenAttempt, untilAborted(sweep.signal)])
      : preOpenAttempt);
  }
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      {
        once: true,
      },
    );
  });
}

async function openInSweepClients(sweep: WorkspaceSweep, document: PreOpenDocument): Promise<void> {
  const { clients } = await sweep.core.service.getClientsForFile(
    document.filePath,
    WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
  );
  for (const entry of clients) {
    await openInSweepClient(sweep, entry, document);
  }
}

async function openInSweepClient(
  sweep: WorkspaceSweep,
  entry: SpawnedServer,
  { filePath, content, languageId }: PreOpenDocument,
): Promise<void> {
  const auxKey =
    entry.info.role === "auxiliary"
      ? await demonstratedReadyKeyFor(sweep.core, entry.info, filePath)
      : undefined;
  if (auxKey && auxNotifyBacklogAtCeiling(sweep.core, auxKey, entry)) return;
  try {
    await entry.client.notify.open(filePath, content, languageId);
    if (auxKey) noteAuxNotifyIssued(sweep.core, auxKey, entry.client);
  } catch {}
}

async function sweepFile(sweep: WorkspaceSweep, filePath: string): Promise<void> {
  try {
    const [content, mtimeMs] = await Promise.all([
      sweep.contentCache.get(filePath) ?? nodeFs.promises.readFile(filePath, "utf-8"),
      readMtimeMs(filePath),
    ]);
    recordScannedMtime(sweep, filePath, mtimeMs);
    const touchResult = await collectFileDiagnostics(sweep, filePath, content);
    const unconfirmedReason = unconfirmedReasonFor(touchResult);
    if (unconfirmedReason !== undefined) sweep.timedOutFiles += 1;
    sweep.results.push(
      touchedFileResult(sweep, { filePath, content }, touchResult, unconfirmedReason),
    );
  } catch (err) {
    sweep.results.push({
      filePath,
      diagnostics: [],
      count: 0,
      error: err instanceof Error ? err.message : String(err),
      timedOut: true,
      unconfirmedReason: "error",
      writeIndex: writeIndexFor(sweep, filePath),
    });
  }
  sweep.completed += 1;
  sweep.options.onProgress?.(sweep.completed, sweep.files.length);
  logHeartbeatIfDue(sweep);
}

async function collectFileDiagnostics(
  sweep: WorkspaceSweep,
  filePath: string,
  content: string,
): Promise<TouchFileResult | undefined> {
  const attached = isWarmAttached()
    ? await tryWarmAttachedDiagnostics(filePath, content, sweep.perFileMs, "sweep")
    : undefined;
  if (attached && !attached.available) {
    await sweep.core.service.ensureWarmForSweep(filePath, { signal: sweep.signal });
  }
  if (attached?.available) {
    return {
      diags: attached.response.diagnostics,
      ...(attached.response.unconfirmedServerIds !== undefined && {
        unconfirmedServerIds: attached.response.unconfirmedServerIds,
      }),
    };
  }
  return withDeadline(
    sweep.core.service.touchFile(filePath, content, {
      diagnostics: "document",
      collectDiagnostics: true,
      clientScope: "all",
      source: "lens_diagnostics_full",
      excludeServerIds: WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
      sweepIndexGate: sweep.sweepIndexGate,
    }),
    { ms: sweep.perFileMs, onTimeout: "undefined" },
  );
}

function unconfirmedReasonFor(
  touchResult: TouchFileResult | undefined,
): LSPWorkspaceUnconfirmedReason | undefined {
  if (touchResult === undefined) return "budget";
  if (touchResult.inconclusive === true) return "inconclusive";
  if (touchCoverageGap(touchResult).length > 0) return "coverage_gap";
  return undefined;
}

function touchedFileResult(
  sweep: WorkspaceSweep,
  { filePath, content }: { filePath: string; content: string },
  touchResult: TouchFileResult | undefined,
  unconfirmedReason: LSPWorkspaceUnconfirmedReason | undefined,
): LSPWorkspaceDiagnosticResult {
  const diagnostics = touchResult?.diags;
  const filteredDiagnostics = diagnostics
    ? applyAuxiliarySuppressions(diagnostics, content, {
        fileRole: detectFileRole(filePath, content),
      })
    : diagnostics;
  return {
    filePath,
    diagnostics: filteredDiagnostics ?? [],
    count: filteredDiagnostics?.length ?? 0,
    timedOut: unconfirmedReason !== undefined,
    unconfirmedReason,
    contentHash: touchResult?.binding?.contentHash,
    boundToCurrentDisk: touchResult?.binding?.boundToCurrentDisk,
    writeIndex: writeIndexFor(sweep, filePath),
  };
}

function logHeartbeatIfDue(sweep: WorkspaceSweep): void {
  if (Date.now() - sweep.lastHeartbeat < SWEEP_HEARTBEAT_INTERVAL_MS) return;
  sweep.lastHeartbeat = Date.now();
  logLatency({
    type: "phase",
    phase: "lsp_workspace_diagnostics_progress",
    filePath: sweep.root,
    durationMs: Date.now() - sweep.startedAt,
    metadata: {
      completed: sweep.completed,
      total: sweep.files.length,
      timedOutFiles: sweep.timedOutFiles,
      aborted: sweep.signal?.aborted ?? false,
    },
  });
}

function logSweepSummary(sweep: WorkspaceSweep, summary: SweepSummary): void {
  const { results } = sweep;
  const unconfirmedByReason: UnconfirmedCountsByReason = {};
  for (const result of results) {
    if (!result.timedOut) continue;
    const reason = result.unconfirmedReason ?? "budget";
    unconfirmedByReason[reason] = (unconfirmedByReason[reason] ?? 0) + 1;
  }
  logLatency({
    type: "phase",
    phase: "lsp_workspace_diagnostics",
    filePath: sweep.root,
    durationMs: Date.now() - sweep.startedAt,
    metadata: {
      filesChecked: sweep.files.length,
      cacheHits: summary.cacheHits,
      diagnosticCount: results.reduce((sum, result) => sum + (result?.count ?? 0), 0),
      serverGroups: summary.serverGroups,
      concurrency: summary.concurrency,
      maxFiles: summary.maxFiles,
      timedOutFiles: sweep.timedOutFiles,
      unconfirmedByReason,
      aborted: sweep.signal?.aborted ?? false,
    },
  });
}

async function recordSweptResults(
  sweep: WorkspaceSweep,
  cache: WorkspaceDiagnosticsCacheContextAsync,
): Promise<void> {
  for (const result of sweep.results) {
    const scannedAt = sweep.scannedMtimeByFile.get(result.filePath);
    if (result.error || result.timedOut || scannedAt === undefined) continue;
    cache.record(
      result.filePath,
      WORKSPACE_SWEEP_SCOPE_KEY,
      result.diagnostics,
      scannedAt,
      result.contentHash,
    );
  }
  await cache.persist();
}

export async function tryWorkspacePull(
  core: LSPServiceInternals,
  groupFiles: string[],
  perFileMs: number,
): Promise<LSPWorkspaceDiagnosticResult[] | undefined> {
  try {
    const first = groupFiles[0];
    if (!first) return undefined;
    const spawned = await core.service.getClientForFile(first, perFileMs);
    if (!spawned) return undefined;
    if (!spawned.client.getWorkspaceDiagnosticsSupport().workspaceDiagnostics) {
      return undefined;
    }
    const report = await spawned.client.requestWorkspaceDiagnostics(
      Math.max(perFileMs, workspacePullBudgetMs()),
    );
    if (!report) return undefined;
    const byPath = new Map<
      string,
      {
        diagnostics: import("./client.ts").LSPDiagnostic[];
        contentHash?: string;
      }
    >();
    for (const entry of report) {
      byPath.set(normalizeFilePath(entry.filePath), entry);
    }
    return groupFiles.map((filePath) => {
      const entry = byPath.get(normalizeFilePath(filePath));
      const diagnostics = entry?.diagnostics ?? [];
      return {
        filePath,
        diagnostics,
        count: diagnostics.length,
        timedOut: false,
        contentHash: entry?.contentHash,
      };
    });
  } catch {
    return undefined;
  }
}
