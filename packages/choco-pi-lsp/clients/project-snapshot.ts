import { isRuntimeArray } from "@choco-pi/shared/runtime-values";
import { assignOptionalProperties } from "./optional-properties.ts";
import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { gunzip, gunzipSync, gzip, gzipSync } from "node:zlib";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "./idle-timer-release.ts";
import { readJsonCache, readJsonCacheAsync } from "./json-cache-read.ts";
import { logLatency } from "./latency-logger.ts";
import { normalizeMapKey } from "./path-utils.ts";
import { pathExists } from "./path-exists.ts";
import type {
  ProjectSnapshotPersistWorkerRequest,
  ProjectSnapshotPersistWorkerResult,
} from "./project-snapshot-persist-worker.ts";
import type { ProjectLanguageProfile } from "./language-policy.ts";
import { parseProjectSnapshotPayload } from "./project-snapshot-payload.ts";
import { detectProjectConventions, type ProjectConventions } from "./project-conventions.ts";
import type { RuleScanResult } from "./rules-scanner.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import type { StartupScanContext } from "./startup-scan.ts";
import {
  deserializeWordIndex,
  serializeWordIndex,
  type SerializedWordIndex,
} from "./word-index.ts";

type ReadSnapshotBodyResultContract = {
  snapshot: ProjectSnapshot | null;
  rawBytes: number;
};

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const PROJECT_SNAPSHOT_VERSION = 2;

export interface ProjectSnapshotFile {
  path: string;
  mtimeMs: number;
  size: number;
  hash?: string;
  language?: string;
  lineCount?: number;
  imports?: string[];
  symbolCount?: number;
  lastSeq: number;
}

export interface ProjectSnapshotSymbol {
  name: string;
  kind: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
}

export interface SnapshotSequenceIndex {
  projectSeq: number;
  fileSeqByPath: Array<[filePath: string, fileSeq: number]>;
}

export interface ProjectSnapshot {
  version: typeof PROJECT_SNAPSHOT_VERSION;
  projectRoot: string;
  generatedAt: string;
  seq: number;
  files: Record<string, ProjectSnapshotFile>;
  symbols: Record<string, ProjectSnapshotSymbol[]>;
  reverseDeps: Record<string, string[]>;
  cachedExports: Array<[name: string, filePath: string]>;
  sequenceIndex?: SnapshotSequenceIndex;
  wordIndex?: SerializedWordIndex;
  projectRulesScan?: RuleScanResult;
  startupScan?: StartupScanContext;
  languageProfile?: ProjectLanguageProfile;
  conventions?: ProjectConventions;
}

function isFileSeqEntry(entry: LspBoundaryValue): entry is [string, number] {
  return isRuntimeArray(entry) && isString(entry[0]) && isFiniteNumber(entry[1]);
}

function isCachedExportEntry(entry: LspBoundaryValue): entry is [string, string] {
  return isRuntimeArray(entry) && isString(entry[0]) && isString(entry[1]);
}

function parseSequenceIndex(value: LspBoundaryValue): SnapshotSequenceIndex | undefined {
  if (!value || !isObjectRecord(value)) return undefined;
  const { projectSeq, fileSeqByPath } = value;
  if (!isFiniteNumber(projectSeq)) return undefined;
  if (!isRuntimeArray(fileSeqByPath)) return undefined;
  return { projectSeq, fileSeqByPath: fileSeqByPath.filter(isFileSeqEntry) };
}

export interface ProjectSnapshotPaths {
  gzPath: string;
  legacyPath: string;
  metaPath: string;
}

function snapshotPathsIn(dataDir: string): ProjectSnapshotPaths {
  const cacheDir = path.join(dataDir, "cache");
  return {
    gzPath: path.join(cacheDir, "project-snapshot.json.gz"),
    legacyPath: path.join(cacheDir, "project-snapshot.json"),
    metaPath: path.join(cacheDir, "project-snapshot.meta.json"),
  };
}

export function getProjectSnapshotPath(cwd: string): string {
  return snapshotPathsIn(getProjectDataDir(cwd)).gzPath;
}

export function getProjectSnapshotLegacyPath(cwd: string): string {
  return snapshotPathsIn(getProjectDataDir(cwd)).legacyPath;
}

export function getProjectSnapshotMetaPath(cwd: string): string {
  return snapshotPathsIn(getProjectDataDir(cwd)).metaPath;
}

export async function getProjectSnapshotPathsAsync(cwd: string): Promise<ProjectSnapshotPaths> {
  return snapshotPathsIn(await getProjectDataDirAsync(cwd));
}

export function isProjectSnapshotFresh(
  snapshot: ProjectSnapshot | null | undefined,
  currentProjectSeq: number,
): snapshot is ProjectSnapshot {
  return (
    !!snapshot &&
    snapshot.version === PROJECT_SNAPSHOT_VERSION &&
    snapshot.seq === currentProjectSeq
  );
}

function parseSnapshot(value: LspBoundaryValue): ProjectSnapshot | null {
  if (!value || !isObjectRecord(value)) return null;
  const { projectRoot, generatedAt, seq, cachedExports } = value;
  if (value.version !== PROJECT_SNAPSHOT_VERSION) return null;
  if (!isString(projectRoot)) return null;
  if (!isString(generatedAt)) return null;
  if (!isFiniteNumber(seq)) return null;
  if (!isRuntimeArray(cachedExports)) return null;
  const payload = parseProjectSnapshotPayload(value);
  return {
    version: PROJECT_SNAPSHOT_VERSION,
    projectRoot,
    generatedAt,
    seq,
    files: payload.files,
    symbols: payload.symbols,
    reverseDeps: payload.reverseDeps,
    cachedExports: cachedExports.filter(isCachedExportEntry),
    sequenceIndex: parseSequenceIndex(value.sequenceIndex),
    wordIndex: payload.wordIndex,
    projectRulesScan: payload.projectRulesScan,
    startupScan: payload.startupScan,
    languageProfile: payload.languageProfile,
    conventions: payload.conventions,
  };
}

export interface ProjectSnapshotMeta {
  timestamp: string;
  version: number;
  seq: number;
  sequenceIndex?: SnapshotSequenceIndex;
}

function parseSnapshotMeta(value: LspBoundaryValue): ProjectSnapshotMeta | null {
  if (!value || !isObjectRecord(value)) return null;
  const { timestamp, version, seq } = value;
  if (!isFiniteNumber(version)) return null;
  if (!isFiniteNumber(seq)) return null;
  return {
    timestamp: isString(timestamp) ? timestamp : "",
    version,
    seq,
    sequenceIndex: parseSequenceIndex(value.sequenceIndex),
  };
}

export function readProjectSnapshotMeta(cwd: string): ProjectSnapshotMeta | null {
  const meta = readJsonCache<ProjectSnapshotMeta>(
    getProjectSnapshotMetaPath(cwd),
    (parsed) => parseSnapshotMeta(parsed) ?? undefined,
  );
  return meta ?? null;
}

export async function readProjectSnapshotMetaAsync(
  cwd: string,
): Promise<ProjectSnapshotMeta | null> {
  const { metaPath } = await getProjectSnapshotPathsAsync(cwd);
  const meta = await readJsonCacheAsync<ProjectSnapshotMeta>(
    metaPath,
    (parsed) => parseSnapshotMeta(parsed) ?? undefined,
  );
  return meta ?? null;
}

export function isProjectSnapshotMetaStale(
  meta: ProjectSnapshotMeta,
  currentProjectSeq: number,
): boolean {
  return meta.version !== PROJECT_SNAPSHOT_VERSION || meta.seq !== currentProjectSeq;
}

interface SnapshotParseCacheEntry {
  mtimeMs: number;
  size: number;
  snapshot: ProjectSnapshot | null;
}
const SNAPSHOT_PARSE_CACHE_MAX = 4;
const SNAPSHOT_PARSE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const snapshotParseCache = new Map<string, SnapshotParseCacheEntry>();

function withoutWordIndex(snapshot: ProjectSnapshot | null): ProjectSnapshot | null {
  if (!snapshot?.wordIndex) return snapshot;
  const { wordIndex: _releasedPostings, ...stripped } = snapshot;
  return stripped;
}

function cacheParsedSnapshot(snapshotPath: string, entry: SnapshotParseCacheEntry): void {
  snapshotParseCache.delete(snapshotPath);
  snapshotParseCache.set(snapshotPath, entry);
  while (snapshotParseCache.size > SNAPSHOT_PARSE_CACHE_MAX) {
    const oldest = snapshotParseCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotParseCache.delete(oldest);
  }
}

interface AuthoritativeSnapshotEntry {
  snapshot: ProjectSnapshot;
  knownMtime: number;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}
const authoritativeSnapshots = new Map<string, AuthoritativeSnapshotEntry>();
const PROJECT_SNAPSHOT_MAX_WARM_ROOTS = 8;
const PROJECT_SNAPSHOT_IDLE_EVICT_MS_DEFAULT = 20 * 60_000;

function projectSnapshotIdleEvictMs(): number {
  const value = Number.parseInt(process.env.CHOCO_PI_LSP_PROJECT_SNAPSHOT_IDLE_EVICT_MS ?? "", 10);
  return Number.isSafeInteger(value) && value > 0 ? value : PROJECT_SNAPSHOT_IDLE_EVICT_MS_DEFAULT;
}

function clearAuthoritativeSnapshotTimer(entry: AuthoritativeSnapshotEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
}

registerIdleTimerRelease(() => {
  for (const entry of authoritativeSnapshots.values()) clearAuthoritativeSnapshotTimer(entry);
});

function deleteAuthoritativeSnapshot(key: string): void {
  const entry = authoritativeSnapshots.get(key);
  if (entry) clearAuthoritativeSnapshotTimer(entry);
  authoritativeSnapshots.delete(key);
}

function scheduleAuthoritativeSnapshotEviction(
  key: string,
  entry: AuthoritativeSnapshotEntry,
): void {
  clearAuthoritativeSnapshotTimer(entry);
  if (idleEvictionTimersSuspended()) return;
  const generation = entry.lastUsedAt;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (authoritativeSnapshots.get(key) !== entry || entry.lastUsedAt !== generation) return;
    deleteAuthoritativeSnapshot(key);
  }, projectSnapshotIdleEvictMs());
  entry.idleTimer.unref?.();
}

function touchAuthoritativeSnapshot(key: string, entry: AuthoritativeSnapshotEntry): void {
  entry.lastUsedAt = Date.now();
  scheduleAuthoritativeSnapshotEviction(key, entry);
}

function enforceAuthoritativeSnapshotCap(): void {
  while (authoritativeSnapshots.size > PROJECT_SNAPSHOT_MAX_WARM_ROOTS) {
    const victim = [...authoritativeSnapshots.entries()].sort(
      ([, a], [, b]) => a.lastUsedAt - b.lastUsedAt,
    )[0];
    if (!victim) return;
    clearAuthoritativeSnapshotTimer(victim[1]);
    deleteAuthoritativeSnapshot(victim[0]);
  }
}

export function _getAuthoritativeSnapshotCacheKeysForTests(): string[] {
  return [...authoritativeSnapshots.entries()]
    .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
    .map(([key]) => key);
}

export function _resetProjectSnapshotParseCacheForTests(): void {
  snapshotParseCache.clear();
  for (const entry of authoritativeSnapshots.values()) clearAuthoritativeSnapshotTimer(entry);
  authoritativeSnapshots.clear();
}

export function _projectSnapshotParseCacheRetainsWordIndexForTests(): boolean {
  return [...snapshotParseCache.values()].some((entry) => entry.snapshot?.wordIndex !== undefined);
}

interface SnapshotBodyLocation {
  path: string;
  gz: boolean;
  mtimeMs: number;
  size: number;
}

function resolveSnapshotBodyPath(paths: ProjectSnapshotPaths): SnapshotBodyLocation | null {
  try {
    const stat = fs.statSync(paths.gzPath);
    return { path: paths.gzPath, gz: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {}
  try {
    const stat = fs.statSync(paths.legacyPath);
    return { path: paths.legacyPath, gz: false, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

async function resolveSnapshotBodyPathAsync(
  paths: ProjectSnapshotPaths,
): Promise<SnapshotBodyLocation | null> {
  try {
    const stat = await fsp.stat(paths.gzPath);
    return { path: paths.gzPath, gz: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {}
  try {
    const stat = await fsp.stat(paths.legacyPath);
    return { path: paths.legacyPath, gz: false, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

let _snapshotBodyReadCountForTests = 0;
export function getSnapshotBodyReadCountForTests(): number {
  return _snapshotBodyReadCountForTests;
}
export function resetSnapshotBodyReadCountForTests(): void {
  _snapshotBodyReadCountForTests = 0;
}

function readSnapshotBody(bodyPath: string, gz: boolean): ReadSnapshotBodyResultContract {
  _snapshotBodyReadCountForTests++;
  if (!gz) {
    const snapshot =
      readJsonCache<ProjectSnapshot>(bodyPath, (parsed) => parseSnapshot(parsed) ?? undefined) ??
      null;
    let rawBytes = 0;
    try {
      rawBytes = fs.statSync(bodyPath).size;
    } catch {}

    return { snapshot, rawBytes };
  }
  try {
    const json = gunzipSync(fs.readFileSync(bodyPath)).toString("utf-8");
    const snapshot = parseSnapshot(JSON.parse(json)) ?? null;

    return { snapshot, rawBytes: Buffer.byteLength(json) };
  } catch (err) {
    return corruptSnapshotBody(bodyPath, err);
  }
}

async function readSnapshotBodyAsync(
  bodyPath: string,
  gz: boolean,
): Promise<ReadSnapshotBodyResultContract> {
  _snapshotBodyReadCountForTests++;
  if (!gz) {
    const snapshot =
      (await readJsonCacheAsync<ProjectSnapshot>(
        bodyPath,
        (parsed) => parseSnapshot(parsed) ?? undefined,
      )) ?? null;
    let rawBytes = 0;
    try {
      rawBytes = (await fsp.stat(bodyPath)).size;
    } catch {}
    return { snapshot, rawBytes };
  }
  try {
    const json = (await gunzipAsync(await fsp.readFile(bodyPath))).toString("utf-8");
    const snapshot = parseSnapshot(JSON.parse(json)) ?? null;
    return { snapshot, rawBytes: Buffer.byteLength(json) };
  } catch (err) {
    return corruptSnapshotBody(bodyPath, err);
  }
}

function corruptSnapshotBody(
  bodyPath: string,
  err: LspBoundaryValue,
): ReadSnapshotBodyResultContract {
  logLatency({
    type: "phase",
    phase: "project_snapshot_body_corrupt",
    filePath: bodyPath,
    durationMs: 0,
    metadata: { error: err instanceof Error ? err.message : String(err) },
  });
  return { snapshot: null, rawBytes: 0 };
}

const _snapshotBodyReadsInFlight = new Map<string, Promise<ReadSnapshotBodyResultContract>>();

function readSnapshotBodyShared(
  body: SnapshotBodyLocation,
): Promise<ReadSnapshotBodyResultContract> {
  const signature = `${body.path}\0${body.mtimeMs}\0${body.size}`;
  const inFlight = _snapshotBodyReadsInFlight.get(signature);
  if (inFlight) return inFlight;
  const read = readSnapshotBodyAsync(body.path, body.gz).finally(() => {
    if (_snapshotBodyReadsInFlight.get(signature) === read) {
      _snapshotBodyReadsInFlight.delete(signature);
    }
  });
  _snapshotBodyReadsInFlight.set(signature, read);
  return read;
}

type CachedSnapshotLookup = { hit: true; snapshot: ProjectSnapshot | null } | { hit: false };

function authoritativeSnapshotFor(
  key: string,
  body: SnapshotBodyLocation | null,
): ProjectSnapshot | undefined {
  const authoritative = authoritativeSnapshots.get(key);
  if (!authoritative) return undefined;
  const diskMtime = body ? body.mtimeMs : Number.NEGATIVE_INFINITY;
  if (diskMtime <= authoritative.knownMtime) {
    touchAuthoritativeSnapshot(key, authoritative);
    return authoritative.snapshot;
  }
  deleteAuthoritativeSnapshot(key);
  return undefined;
}

function lookupCachedSnapshot(
  key: string,
  gzPath: string,
  body: SnapshotBodyLocation | null,
  requireWordIndex: boolean,
): CachedSnapshotLookup {
  const authoritative = authoritativeSnapshotFor(key, body);
  if (authoritative) return { hit: true, snapshot: authoritative };
  if (!body) {
    snapshotParseCache.delete(gzPath);
    return { hit: true, snapshot: null };
  }
  const cached = snapshotParseCache.get(body.path);
  if (cached && cached.mtimeMs === body.mtimeMs && cached.size === body.size) {
    if (!requireWordIndex || !cached.snapshot || cached.snapshot.wordIndex !== undefined) {
      return { hit: true, snapshot: cached.snapshot };
    }
  }
  return { hit: false };
}

function rememberReadSnapshot(
  body: SnapshotBodyLocation,
  { snapshot, rawBytes }: ReadSnapshotBodyResultContract,
): void {
  if (rawBytes > 0 && (rawBytes <= SNAPSHOT_PARSE_CACHE_MAX_BYTES || snapshot?.wordIndex)) {
    cacheParsedSnapshot(body.path, {
      mtimeMs: body.mtimeMs,
      size: body.size,
      snapshot: withoutWordIndex(snapshot),
    });
  } else {
    snapshotParseCache.delete(body.path);
  }
}

function loadProjectSnapshotInternal(
  cwd: string,
  requireWordIndex: boolean,
): ProjectSnapshot | null {
  const key = normalizeMapKey(cwd);
  const paths = snapshotPathsIn(getProjectDataDir(cwd));
  const body = resolveSnapshotBodyPath(paths);
  const lookup = lookupCachedSnapshot(key, paths.gzPath, body, requireWordIndex);
  if (lookup.hit || !body) return lookup.hit ? lookup.snapshot : null;
  const result = readSnapshotBody(body.path, body.gz);
  rememberReadSnapshot(body, result);
  return result.snapshot;
}

async function loadProjectSnapshotInternalAsync(
  cwd: string,
  requireWordIndex: boolean,
): Promise<ProjectSnapshot | null> {
  const key = normalizeMapKey(cwd);
  const paths = await getProjectSnapshotPathsAsync(cwd);
  const body = await resolveSnapshotBodyPathAsync(paths);
  const lookup = lookupCachedSnapshot(key, paths.gzPath, body, requireWordIndex);
  if (lookup.hit || !body) return lookup.hit ? lookup.snapshot : null;
  const result = await readSnapshotBodyShared(body);
  rememberReadSnapshot(body, result);
  return authoritativeSnapshotFor(key, body) ?? result.snapshot;
}

export function loadProjectSnapshot(cwd: string): ProjectSnapshot | null {
  return loadProjectSnapshotInternal(cwd, true);
}

export function loadProjectSnapshotWithoutWordIndex(cwd: string): ProjectSnapshot | null {
  return loadProjectSnapshotInternal(cwd, false);
}

export function loadProjectSnapshotAsync(cwd: string): Promise<ProjectSnapshot | null> {
  return loadProjectSnapshotInternalAsync(cwd, true);
}

export function loadProjectSnapshotWithoutWordIndexAsync(
  cwd: string,
): Promise<ProjectSnapshot | null> {
  return loadProjectSnapshotInternalAsync(cwd, false);
}

interface PendingSnapshotBody {
  key: string;
  cwd: string;
  gzPath: string;
  legacyPath: string;
  stagePath: string;
  snapshot: ProjectSnapshot;
  generation: number;
}
const _snapshotGenerations = new Map<string, number>();
const _snapshotWorkerRequests = new Map<number, PendingSnapshotBody>();
interface QueuedSnapshotWrite {
  pending: PendingSnapshotBody;
}
const _snapshotMainThreadWrites = new Set<QueuedSnapshotWrite>();
const _snapshotWriteChains = new Map<string, Promise<void>>();
let _snapshotPersistWorker: Worker | undefined;
const _retiredSnapshotPersistWorkers = new WeakSet<Worker>();
let _snapshotWorkerRequestId = 0;
let _snapshotWorkerDisabled = false;
let _snapshotGenerationGateEnabledForTests = true;
let _snapshotPromotionSeamForTests: (() => Promise<void>) | undefined;
let _lastSnapshotPersistErrorForTests: string | undefined;

function snapshotWorkerEnabled(): boolean {
  const raw = process.env.CHOCO_PI_LSP_SNAPSHOT_PERSIST_SYNC;
  return !(raw === "1" || raw === "true");
}

function recordSnapshotPersistFailure(cwd: string, error: string): void {
  _lastSnapshotPersistErrorForTests = error;
  deleteAuthoritativeSnapshot(normalizeMapKey(cwd));
  logLatency({
    type: "phase",
    phase: "project_snapshot_persist_failed",
    filePath: getProjectSnapshotPath(cwd),
    durationMs: 0,
    metadata: { error },
  });
}

function logSnapshotPersistSuccess(
  pending: PendingSnapshotBody,
  stats: {
    rawBytes: number;
    gzBytes: number;
    serializeMs: number;
    writeMs: number;
    offloaded: boolean;
  },
): void {
  logLatency({
    type: "phase",
    phase: "project_snapshot_persist",
    filePath: pending.gzPath,
    durationMs: stats.serializeMs + stats.writeMs,
    metadata: { seq: pending.snapshot.seq, ...stats },
  });
}

function authoritativeEntryFor(
  pending: PendingSnapshotBody,
): AuthoritativeSnapshotEntry | undefined {
  const entry = authoritativeSnapshots.get(pending.key);
  return entry && entry.snapshot === pending.snapshot ? entry : undefined;
}

function statOrUndefined(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath);
  } catch {
    return undefined;
  }
}

async function statOrUndefinedAsync(filePath: string): Promise<fs.Stats | undefined> {
  try {
    return await fsp.stat(filePath);
  } catch {
    return undefined;
  }
}

function reconcileAuthoritativeAfterWrite(pending: PendingSnapshotBody, rawBytes: number): void {
  const entry = authoritativeEntryFor(pending);
  if (!entry) return;
  applyAuthoritativeReconcile(pending, entry, rawBytes, statOrUndefined(pending.gzPath));
}

async function reconcileAuthoritativeAfterWriteAsync(
  pending: PendingSnapshotBody,
  rawBytes: number,
): Promise<void> {
  if (!authoritativeEntryFor(pending)) return;
  const stat = await statOrUndefinedAsync(pending.gzPath);
  const entry = authoritativeEntryFor(pending);
  if (!entry) return;
  applyAuthoritativeReconcile(pending, entry, rawBytes, stat);
}

function applyAuthoritativeReconcile(
  pending: PendingSnapshotBody,
  entry: AuthoritativeSnapshotEntry,
  rawBytes: number,
  stat: fs.Stats | undefined,
): void {
  if (pending.snapshot.wordIndex) {
    if (stat) {
      cacheParsedSnapshot(pending.gzPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        snapshot: withoutWordIndex(pending.snapshot),
      });
    }
    deleteAuthoritativeSnapshot(pending.key);
    logLatency({
      type: "phase",
      phase: "project_snapshot_word_index_released",
      filePath: pending.gzPath,
      durationMs: 0,
      metadata: { rawBytes },
    });
    return;
  }
  if (rawBytes > SNAPSHOT_PARSE_CACHE_MAX_BYTES) {
    logLatency({
      type: "phase",
      phase: "project_snapshot_authoritative_dropped_oversized",
      filePath: pending.gzPath,
      durationMs: 0,
      metadata: { rawBytes, maxBytes: SNAPSHOT_PARSE_CACHE_MAX_BYTES },
    });
    deleteAuthoritativeSnapshot(pending.key);
    return;
  }
  if (stat) entry.knownMtime = stat.mtimeMs;
}

function logMainThreadFallback(pending: PendingSnapshotBody, reason: string | undefined): void {
  if (reason) {
    logLatency({
      type: "phase",
      phase: "project_snapshot_worker_fallback",
      filePath: pending.gzPath,
      durationMs: 0,
      metadata: {
        reason,
        seq: pending.snapshot.seq,
        degraded: reason !== "exit_hook",
      },
    });
  }
}

function writeSnapshotBodyOnMainThread(pending: PendingSnapshotBody, reason?: string): void {
  logMainThreadFallback(pending, reason);
  try {
    const serializeStarted = performance.now();
    const json = JSON.stringify(pending.snapshot);
    const serializeMs = performance.now() - serializeStarted;
    const rawBytes = Buffer.byteLength(json);
    const writeStarted = performance.now();
    const gzipped = gzipSync(json);
    fs.mkdirSync(path.dirname(pending.gzPath), { recursive: true });
    writeFileAtomic(pending.gzPath, gzipped, { bestEffort: false });
    fs.rmSync(pending.legacyPath, { force: true });
    reconcileAuthoritativeAfterWrite(pending, rawBytes);
    logSnapshotPersistSuccess(pending, {
      rawBytes,
      gzBytes: gzipped.byteLength,
      serializeMs,
      writeMs: performance.now() - writeStarted,
      offloaded: false,
    });
    if (reason) _lastSnapshotPersistErrorForTests = reason;
  } catch (err) {
    recordSnapshotPersistFailure(pending.cwd, err instanceof Error ? err.message : String(err));
  }
}

async function writeSnapshotBodyOnMainThreadAsync(
  pending: PendingSnapshotBody,
  reason: string | undefined,
): Promise<void> {
  logMainThreadFallback(pending, reason);
  try {
    const serializeStarted = performance.now();
    const json = JSON.stringify(pending.snapshot);
    const serializeMs = performance.now() - serializeStarted;
    const rawBytes = Buffer.byteLength(json);
    const writeStarted = performance.now();
    const gzipped = await gzipAsync(json);
    await fsp.mkdir(path.dirname(pending.gzPath), { recursive: true });
    await writeFileAtomicAsync(pending.gzPath, gzipped, { bestEffort: false });
    await fsp.rm(pending.legacyPath, { force: true });
    await reconcileAuthoritativeAfterWriteAsync(pending, rawBytes);
    logSnapshotPersistSuccess(pending, {
      rawBytes,
      gzBytes: gzipped.byteLength,
      serializeMs,
      writeMs: performance.now() - writeStarted,
      offloaded: false,
    });
    if (reason) _lastSnapshotPersistErrorForTests = reason;
  } catch (err) {
    recordSnapshotPersistFailure(pending.cwd, err instanceof Error ? err.message : String(err));
  }
}

function enqueueSnapshotWrite(pending: PendingSnapshotBody, write: () => Promise<void>): void {
  const queued: QueuedSnapshotWrite = { pending };
  _snapshotMainThreadWrites.add(queued);
  registerSnapshotPersistExitHook();
  const previous = _snapshotWriteChains.get(pending.key) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (!_snapshotMainThreadWrites.has(queued)) return;
      if (_snapshotPromotionSeamForTests) await _snapshotPromotionSeamForTests();
      if (!_snapshotMainThreadWrites.has(queued)) return;
      await write();
    })
    .catch(() => {})
    .finally(() => {
      _snapshotMainThreadWrites.delete(queued);
      if (_snapshotWriteChains.get(pending.key) === next) _snapshotWriteChains.delete(pending.key);
      settleSnapshotPersistQueue();
    });
  _snapshotWriteChains.set(pending.key, next);
}

function dispatchMainThreadWriteThroughSeam(
  pending: PendingSnapshotBody,
  reason: string | undefined,
): void {
  enqueueSnapshotWrite(pending, () => writeSnapshotBodyOnMainThreadAsync(pending, reason));
}

async function promoteWorkerStage(
  pending: PendingSnapshotBody,
  result: ProjectSnapshotPersistWorkerResult & { rawBytes: number },
  stats: { gzBytes: number; serializeMs: number; writeMs: number },
): Promise<void> {
  try {
    await fsp.rename(result.stagePath, pending.gzPath);
    await fsp.rm(pending.legacyPath, { force: true });
    await reconcileAuthoritativeAfterWriteAsync(pending, result.rawBytes);
    logSnapshotPersistSuccess(pending, { rawBytes: result.rawBytes, ...stats, offloaded: true });
  } catch (err) {
    fs.rm(result.stagePath, { force: true }, () => {});
    dispatchMainThreadWriteThroughSeam(pending, err instanceof Error ? err.message : String(err));
  }
}

function handleSnapshotWorkerResult(result: ProjectSnapshotPersistWorkerResult): void {
  const pending = _snapshotWorkerRequests.get(result.id);
  if (!pending) {
    fs.rm(result.stagePath, { force: true }, () => {});
    return;
  }
  _snapshotWorkerRequests.delete(result.id);
  if (
    result.error ||
    result.rawBytes === undefined ||
    result.gzBytes === undefined ||
    result.serializeMs === undefined ||
    result.writeMs === undefined
  ) {
    fs.rm(result.stagePath, { force: true }, () => {});
    dispatchMainThreadWriteThroughSeam(pending, result.error ?? "invalid worker result");
    return;
  }
  if (
    _snapshotGenerationGateEnabledForTests &&
    _snapshotGenerations.get(pending.key) !== result.generation
  ) {
    fs.rm(result.stagePath, { force: true }, () => {});
    return;
  }
  const promoted = { ...result, rawBytes: result.rawBytes };
  const stats = {
    gzBytes: result.gzBytes,
    serializeMs: result.serializeMs,
    writeMs: result.writeMs,
  };
  enqueueSnapshotWrite(pending, () => promoteWorkerStage(pending, promoted, stats));
}

function handleSnapshotWorkerDeath(reason: string): void {
  _snapshotPersistWorker = undefined;
  _snapshotWorkerDisabled = true;
  const requests = [..._snapshotWorkerRequests.values()];
  _snapshotWorkerRequests.clear();
  for (const pending of requests) dispatchMainThreadWriteThroughSeam(pending, reason);
}

type ResolvedWorkerPath = { path: string | undefined };
let _snapshotPersistWorkerPath: ResolvedWorkerPath | undefined;

function snapshotPersistWorkerCandidates(): string[] {
  const candidates: string[] = [];
  for (const relative of [
    "./project-snapshot-persist-worker.js",
    "./clients/project-snapshot-persist-worker.js",
  ]) {
    try {
      candidates.push(fileURLToPath(new URL(relative, import.meta.url)));
    } catch {}
  }
  return candidates;
}

function resolveSnapshotPersistWorkerPath(): string | undefined {
  if (_snapshotPersistWorkerPath) return _snapshotPersistWorkerPath.path;
  const found = snapshotPersistWorkerCandidates().find((candidate) => fs.existsSync(candidate));
  _snapshotPersistWorkerPath = { path: found };
  return found;
}

async function preloadSnapshotPersistWorkerPath(): Promise<void> {
  if (_snapshotPersistWorkerPath || !snapshotWorkerEnabled()) return;
  let found: string | undefined;
  for (const candidate of snapshotPersistWorkerCandidates()) {
    if (await pathExists(candidate)) {
      found = candidate;
      break;
    }
  }
  _snapshotPersistWorkerPath ??= { path: found };
}

function getSnapshotPersistWorker(): Worker | undefined {
  if (_snapshotWorkerDisabled) return undefined;
  if (_snapshotPersistWorker) return _snapshotPersistWorker;
  try {
    const workerPath = resolveSnapshotPersistWorkerPath();
    if (workerPath === undefined) {
      handleSnapshotWorkerDeath("persist worker script not found in any layout");
      return undefined;
    }
    const worker = new Worker(workerPath);
    worker.on("message", (result: ProjectSnapshotPersistWorkerResult) => {
      if (_snapshotPromotionSeamForTests) {
        void _snapshotPromotionSeamForTests().then(() => {
          handleSnapshotWorkerResult(result);
          settleSnapshotPersistQueue();
        });
        return;
      }
      handleSnapshotWorkerResult(result);
      settleSnapshotPersistQueue();
    });
    worker.on("error", (err: Error) => {
      if (_retiredSnapshotPersistWorkers.has(worker)) return;
      handleSnapshotWorkerDeath(err.message);
      settleSnapshotPersistQueue();
    });
    worker.on("exit", (code) => {
      if (_retiredSnapshotPersistWorkers.has(worker)) return;
      if (_snapshotPersistWorker === worker) _snapshotPersistWorker = undefined;
      const stranded = [..._snapshotWorkerRequests.values()];
      if (stranded.length > 0) {
        _snapshotWorkerRequests.clear();
        for (const pending of stranded) {
          dispatchMainThreadWriteThroughSeam(pending, `persist worker exited with code ${code}`);
        }
      }
      if (code !== 0) _snapshotWorkerDisabled = true;
      settleSnapshotPersistQueue();
    });
    worker.unref();
    _snapshotPersistWorker = worker;
    return worker;
  } catch (err) {
    handleSnapshotWorkerDeath(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

const _sweptSnapshotStageDirs = new Set<string>();
function sweepStaleSnapshotStageFiles(cacheDir: string): void {
  if (_sweptSnapshotStageDirs.has(cacheDir)) return;
  _sweptSnapshotStageDirs.add(cacheDir);
  fs.readdir(cacheDir, (err, entries) => {
    if (err) return;
    const ownMarker = `.stage-${process.pid}-`;
    for (const entry of entries) {
      if (!entry.startsWith("project-snapshot.json.gz.stage-")) continue;
      if (entry.includes(ownMarker)) continue;
      fs.rm(path.join(cacheDir, entry), { force: true }, () => {});
    }
  });
}

let _snapshotExitHookRegistered = false;
function flushSnapshotPersistsAtExit(): void {
  _snapshotExitHookRegistered = false;
  const requests = new Set([
    ..._snapshotWorkerRequests.values(),
    ...[..._snapshotMainThreadWrites].map((queued) => queued.pending),
  ]);
  _snapshotWorkerRequests.clear();
  _snapshotMainThreadWrites.clear();
  for (const pending of requests) {
    if (_snapshotGenerations.get(pending.key) !== pending.generation) continue;
    writeSnapshotBodyOnMainThread(pending, "exit_hook");
  }
  void _snapshotPersistWorker?.terminate();
}

function registerSnapshotPersistExitHook(): void {
  if (_snapshotExitHookRegistered) return;
  _snapshotExitHookRegistered = true;
  process.once("exit", flushSnapshotPersistsAtExit);
}

function settleSnapshotPersistQueue(): void {
  if (_snapshotWorkerRequests.size > 0 || _snapshotMainThreadWrites.size > 0) return;
  if (_snapshotExitHookRegistered) {
    _snapshotExitHookRegistered = false;
    process.off("exit", flushSnapshotPersistsAtExit);
  }
  const worker = _snapshotPersistWorker;
  if (!worker) return;
  _snapshotPersistWorker = undefined;
  _retiredSnapshotPersistWorkers.add(worker);
  void worker.terminate();
}

function snapshotMetaJson(snapshot: ProjectSnapshot): string {
  return JSON.stringify(
    assignOptionalProperties(
      { timestamp: snapshot.generatedAt, version: snapshot.version, seq: snapshot.seq },
      snapshot.sequenceIndex,
      () => ({ sequenceIndex: snapshot.sequenceIndex }),
    ),
  );
}

export function saveProjectSnapshot(cwd: string, snapshot: ProjectSnapshot): void {
  const paths = snapshotPathsIn(getProjectDataDir(cwd));
  fs.mkdirSync(path.dirname(paths.gzPath), { recursive: true });
  writeFileAtomic(paths.metaPath, snapshotMetaJson(snapshot), { bestEffort: false });
  commitSnapshotSave(cwd, snapshot, paths, resolveSnapshotBodyPath(paths));
}

const _snapshotSaveChains = new Map<string, Promise<void>>();

function runSnapshotSaveExclusive<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeMapKey(cwd);
  const previous = _snapshotSaveChains.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const settled = run
    .then(() => {})
    .catch(() => {})
    .finally(() => {
      if (_snapshotSaveChains.get(key) === settled) _snapshotSaveChains.delete(key);
    });
  _snapshotSaveChains.set(key, settled);
  return run;
}

async function persistSnapshotAsync(cwd: string, snapshot: ProjectSnapshot): Promise<void> {
  const paths = await getProjectSnapshotPathsAsync(cwd);
  await fsp.mkdir(path.dirname(paths.gzPath), { recursive: true });
  await writeFileAtomicAsync(paths.metaPath, snapshotMetaJson(snapshot), { bestEffort: false });
  const priorBody = await resolveSnapshotBodyPathAsync(paths);
  await preloadSnapshotPersistWorkerPath();
  commitSnapshotSave(cwd, snapshot, paths, priorBody);
}

export function saveProjectSnapshotAsync(cwd: string, snapshot: ProjectSnapshot): Promise<void> {
  return runSnapshotSaveExclusive(cwd, () => persistSnapshotAsync(cwd, snapshot));
}

export function updateProjectSnapshotAsync(
  cwd: string,
  update: (
    existing: ProjectSnapshot | null,
  ) => ProjectSnapshot | null | Promise<ProjectSnapshot | null>,
): Promise<ProjectSnapshot | null> {
  return runSnapshotSaveExclusive(cwd, async () => {
    const next = await update(await loadProjectSnapshotInternalAsync(cwd, true));
    if (next) await persistSnapshotAsync(cwd, next);
    return next;
  });
}

function commitSnapshotSave(
  cwd: string,
  snapshot: ProjectSnapshot,
  paths: ProjectSnapshotPaths,
  priorBody: SnapshotBodyLocation | null,
): void {
  const { gzPath, legacyPath } = paths;
  const cacheDir = path.dirname(gzPath);
  const key = normalizeMapKey(cwd);
  const knownMtime = priorBody ? priorBody.mtimeMs : Number.NEGATIVE_INFINITY;
  const authoritativeEntry: AuthoritativeSnapshotEntry = {
    snapshot,
    knownMtime,
    lastUsedAt: Date.now(),
  };
  authoritativeSnapshots.set(key, authoritativeEntry);
  scheduleAuthoritativeSnapshotEviction(key, authoritativeEntry);
  enforceAuthoritativeSnapshotCap();
  snapshotParseCache.delete(gzPath);

  const generation = (_snapshotGenerations.get(key) ?? 0) + 1;
  _snapshotGenerations.set(key, generation);
  const stagePath = `${gzPath}.stage-${process.pid}-${generation}`;
  const pending: PendingSnapshotBody = {
    key,
    cwd,
    gzPath,
    legacyPath,
    stagePath,
    snapshot,
    generation,
  };
  sweepStaleSnapshotStageFiles(cacheDir);

  if (!snapshotWorkerEnabled()) {
    dispatchMainThreadWriteThroughSeam(pending, undefined);
    return;
  }
  const worker = getSnapshotPersistWorker();
  if (!worker) {
    dispatchMainThreadWriteThroughSeam(pending, "persist worker unavailable");
    return;
  }
  const id = ++_snapshotWorkerRequestId;
  _snapshotWorkerRequests.set(id, pending);
  registerSnapshotPersistExitHook();
  const request: ProjectSnapshotPersistWorkerRequest = {
    id,
    generation,
    stagePath,
    data: snapshot,
    testDelayMs:
      process.env.NODE_ENV === "test"
        ? Number(process.env.CHOCO_PI_LSP_TEST_SNAPSHOT_PERSIST_WORKER_DELAY_MS) || undefined
        : undefined,
  };
  worker.postMessage(request);
}

export async function waitForProjectSnapshotPersistsForTests(): Promise<void> {
  await Promise.all(_snapshotSaveChains.values());
  for (
    let attempts = 0;
    attempts < 200 && (_snapshotWorkerRequests.size > 0 || _snapshotMainThreadWrites.size > 0);
    attempts++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function flushProjectSnapshotPersistsForTests(): void {
  const requests = [..._snapshotWorkerRequests.values()];
  _snapshotWorkerRequests.clear();
  for (const pending of requests) {
    if (_snapshotGenerations.get(pending.key) !== pending.generation) continue;
    dispatchMainThreadWriteThroughSeam(pending, undefined);
  }
  settleSnapshotPersistQueue();
}

export async function terminateProjectSnapshotPersistWorkerForTests(): Promise<void> {
  const worker = _snapshotPersistWorker;
  if (worker) await worker.terminate();
}

export function getProjectSnapshotPersistLifetimeForTests() {
  return {
    workerAlive: _snapshotPersistWorker !== undefined,
    exitHookRegistered: _snapshotExitHookRegistered,
    inFlightRequests: _snapshotWorkerRequests.size,
  };
}

export function flushProjectSnapshotPersistsAtExitForTests(): void {
  if (_snapshotExitHookRegistered) process.off("exit", flushSnapshotPersistsAtExit);
  flushSnapshotPersistsAtExit();
}

export function resetProjectSnapshotPersistWorkerForTests(): void {
  _snapshotWorkerDisabled = false;
  _snapshotGenerationGateEnabledForTests = true;
  _snapshotPromotionSeamForTests = undefined;
  _snapshotWorkerRequests.clear();
  _snapshotMainThreadWrites.clear();
  settleSnapshotPersistQueue();
  _snapshotGenerations.clear();
  _lastSnapshotPersistErrorForTests = undefined;
}

export function setProjectSnapshotGenerationGateForTests(enabled: boolean): void {
  _snapshotGenerationGateEnabledForTests = enabled;
}

export function setProjectSnapshotPromotionSeamForTests(
  seam: (() => Promise<void>) | undefined,
): void {
  _snapshotPromotionSeamForTests = seam;
}

export function getProjectSnapshotPersistErrorForTests(): string | undefined {
  return _lastSnapshotPersistErrorForTests;
}

export function buildProjectSnapshotFromRuntime(args: {
  cwd: string;
  runtime: RuntimeCoordinator;
  startupScan?: StartupScanContext;
  languageProfile?: ProjectLanguageProfile;
  conventions?: ProjectConventions;
}): ProjectSnapshot {
  return {
    version: PROJECT_SNAPSHOT_VERSION,
    projectRoot: normalizeMapKey(path.resolve(args.cwd)),
    generatedAt: new Date().toISOString(),
    seq: args.runtime.projectSeq,
    files: {},
    symbols: {},
    reverseDeps: {},
    cachedExports: [...args.runtime.cachedExports.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    ),
    sequenceIndex: {
      projectSeq: args.runtime.projectSeq,
      fileSeqByPath: args.runtime.getFileSeqEntries(),
    },
    wordIndex: args.runtime.wordIndex ? serializeWordIndex(args.runtime.wordIndex) : undefined,
    projectRulesScan: args.runtime.projectRulesScan,
    startupScan: args.startupScan,
    languageProfile: args.languageProfile,
    conventions: args.conventions,
  };
}

export function projectSnapshotWithWordIndex(
  existing: ProjectSnapshot | null,
  projectRoot: string,
  wordIndex: SerializedWordIndex,
): ProjectSnapshot {
  const snapshot = existing ?? {
    version: PROJECT_SNAPSHOT_VERSION,
    projectRoot,
    generatedAt: new Date().toISOString(),
    seq: 0,
    files: {},
    symbols: {},
    reverseDeps: {},
    cachedExports: [],
  };
  snapshot.generatedAt = new Date().toISOString();
  snapshot.wordIndex = wordIndex;
  return snapshot;
}

export function hydrateRuntimeFromProjectSnapshot(
  runtime: RuntimeCoordinator,
  snapshot: ProjectSnapshot,
): void {
  runtime.cachedExports.clear();
  for (const [name, filePath] of snapshot.cachedExports) {
    runtime.cachedExports.set(name, filePath);
  }
  if (snapshot.projectRulesScan) {
    runtime.projectRulesScan = snapshot.projectRulesScan;
  }
  runtime.wordIndex = deserializeWordIndex(snapshot.wordIndex);
}

function resolveSnapshotConventions(
  cwd: string,
  conventions: ProjectConventions | undefined,
  dbg: ((msg: string) => void) | undefined,
): ProjectConventions | undefined {
  if (conventions) return conventions;
  try {
    return detectProjectConventions(cwd);
  } catch (err) {
    dbg?.(`project_snapshot: convention detection failed: ${String(err)}`);
    return undefined;
  }
}

function carryForwardSnapshotState(snapshot: ProjectSnapshot, existing: ProjectSnapshot): void {
  snapshot.files = existing.files ?? {};
  snapshot.symbols = existing.symbols ?? {};
  snapshot.reverseDeps = existing.reverseDeps ?? {};
  if (!snapshot.wordIndex && existing.wordIndex && existing.seq === snapshot.seq) {
    snapshot.wordIndex = existing.wordIndex;
  }
}

interface SaveRuntimeProjectSnapshotArgs {
  cwd: string;
  runtime: RuntimeCoordinator;
  startupScan?: StartupScanContext;
  languageProfile?: ProjectLanguageProfile;
  conventions?: ProjectConventions;
  dbg?: (msg: string) => void;
}

function runtimeSnapshotToSave(
  args: SaveRuntimeProjectSnapshotArgs,
  existing: ProjectSnapshot | null,
): ProjectSnapshot {
  const conventions = resolveSnapshotConventions(
    args.cwd,
    args.conventions ?? existing?.conventions,
    args.dbg,
  );
  const snapshot = buildProjectSnapshotFromRuntime({
    ...args,
    startupScan: args.startupScan ?? existing?.startupScan,
    languageProfile: args.languageProfile ?? existing?.languageProfile,
    conventions,
  });
  if (existing) carryForwardSnapshotState(snapshot, existing);
  return snapshot;
}

export function saveRuntimeProjectSnapshot(args: SaveRuntimeProjectSnapshotArgs): void {
  try {
    if (!isFiniteNumber(args.runtime.projectSeq)) return;
    const snapshot = runtimeSnapshotToSave(args, loadProjectSnapshot(args.cwd));
    saveProjectSnapshot(args.cwd, snapshot);
    args.dbg?.(
      `project_snapshot: saved seq=${snapshot.seq} exports=${snapshot.cachedExports.length}`,
    );
  } catch (err) {
    args.dbg?.(`project_snapshot: save failed: ${String(err)}`);
  }
}

export async function saveRuntimeProjectSnapshotAsync(
  args: SaveRuntimeProjectSnapshotArgs & { isCurrent?: () => boolean },
): Promise<void> {
  try {
    if (!isFiniteNumber(args.runtime.projectSeq)) return;
    const snapshot = await updateProjectSnapshotAsync(args.cwd, (existing) => {
      if (args.isCurrent && !args.isCurrent()) return null;
      if (!isFiniteNumber(args.runtime.projectSeq)) return null;
      return runtimeSnapshotToSave(args, existing);
    });
    if (!snapshot) return;
    if (args.isCurrent && !args.isCurrent()) return;
    args.dbg?.(
      `project_snapshot: saved seq=${snapshot.seq} exports=${snapshot.cachedExports.length}`,
    );
  } catch (err) {
    if (args.isCurrent && !args.isCurrent()) return;
    args.dbg?.(`project_snapshot: save failed: ${String(err)}`);
  }
}
