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
import { promisify } from "node:util";
import { gunzip, gzip, gzipSync } from "node:zlib";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "./idle-timer-release.ts";
import { readJsonCacheAsync } from "./json-cache-read.ts";
import { logLatency } from "./latency-logger.ts";
import { normalizeMapKey } from "./path-utils.ts";
import type { ProjectLanguageProfile } from "./language-policy.ts";
import { parseProjectSnapshotPayload } from "./project-snapshot-payload.ts";
import { detectProjectConventionsAsync, type ProjectConventions } from "./project-conventions.ts";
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

interface SnapshotFileIdentity {
  mtimeMs: number;
  size: number;
  ino: number;
}

function isSameSnapshotFile(left: SnapshotFileIdentity, right: SnapshotFileIdentity): boolean {
  return left.mtimeMs === right.mtimeMs && left.size === right.size && left.ino === right.ino;
}

function snapshotFileIdentity({ mtimeMs, size, ino }: SnapshotFileIdentity): SnapshotFileIdentity {
  return { mtimeMs, size, ino };
}

interface SnapshotParseCacheEntry extends SnapshotFileIdentity {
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
  priorFile: SnapshotFileIdentity | undefined;
  writtenFile?: SnapshotFileIdentity;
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
    if (hasPendingSnapshotWrite(key, entry)) {
      scheduleAuthoritativeSnapshotEviction(key, entry);
      return;
    }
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
    const victim = [...authoritativeSnapshots.entries()]
      .filter(([key, entry]) => !hasPendingSnapshotWrite(key, entry))
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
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
  _localSnapshotFiles.clear();
}

export function _projectSnapshotParseCacheRetainsWordIndexForTests(): boolean {
  return [...snapshotParseCache.values()].some((entry) => entry.snapshot?.wordIndex !== undefined);
}

interface SnapshotBodyLocation extends SnapshotFileIdentity {
  path: string;
  gz: boolean;
}

async function resolveSnapshotBodyPathAsync(
  paths: ProjectSnapshotPaths,
): Promise<SnapshotBodyLocation | null> {
  try {
    const stat = await fsp.stat(paths.gzPath);
    return { path: paths.gzPath, gz: true, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch {}
  try {
    const stat = await fsp.stat(paths.legacyPath);
    return {
      path: paths.legacyPath,
      gz: false,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
    };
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

const LOCAL_SNAPSHOT_FILES_KEPT = 2;
const _localSnapshotFiles = new Map<string, SnapshotFileIdentity[]>();

function rememberLocalSnapshotFile(key: string, file: SnapshotFileIdentity): void {
  const files = [...(_localSnapshotFiles.get(key) ?? []), snapshotFileIdentity(file)];
  _localSnapshotFiles.set(key, files.slice(-LOCAL_SNAPSHOT_FILES_KEPT));
}

function isKnownSnapshotFile(
  key: string,
  entry: AuthoritativeSnapshotEntry,
  body: SnapshotFileIdentity | null,
): boolean {
  const { writtenFile, priorFile } = entry;
  if (!body) return writtenFile === undefined;
  if (writtenFile) return isSameSnapshotFile(body, writtenFile);
  if (priorFile && isSameSnapshotFile(body, priorFile)) return true;
  return (_localSnapshotFiles.get(key) ?? []).some((file) => isSameSnapshotFile(body, file));
}

function authoritativeSnapshotFor(
  key: string,
  body: SnapshotBodyLocation | null,
): ProjectSnapshot | undefined {
  const authoritative = authoritativeSnapshots.get(key);
  if (!authoritative) return undefined;
  if (isKnownSnapshotFile(key, authoritative, body)) {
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
  if (cached && isSameSnapshotFile(cached, body)) {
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
      ...snapshotFileIdentity(body),
      snapshot: withoutWordIndex(snapshot),
    });
  } else {
    snapshotParseCache.delete(body.path);
  }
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
const _snapshotWrites = new Set<PendingSnapshotBody>();
const _snapshotWriteChains = new Map<string, Promise<void>>();
let _snapshotPromotionSeamForTests: (() => Promise<void>) | undefined;

function hasPendingSnapshotWrite(key: string, entry: AuthoritativeSnapshotEntry): boolean {
  for (const pending of _snapshotWrites) {
    if (pending.key === key && pending.snapshot === entry.snapshot) return true;
  }
  return false;
}

function recordSnapshotPersistFailure(pending: PendingSnapshotBody, error: string): void {
  if (authoritativeEntryFor(pending)) deleteAuthoritativeSnapshot(pending.key);
  logLatency({
    type: "phase",
    phase: "project_snapshot_persist_failed",
    filePath: pending.gzPath,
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

function reconcileAuthoritativeAfterWrite(
  pending: PendingSnapshotBody,
  rawBytes: number,
  stat: fs.Stats | undefined,
): void {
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
        ...snapshotFileIdentity(stat),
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
  if (!stat) return;
  entry.writtenFile = snapshotFileIdentity(stat);
  cacheParsedSnapshot(pending.gzPath, {
    ...entry.writtenFile,
    snapshot: pending.snapshot,
  });
}

function writeSnapshotBodyAtExit(pending: PendingSnapshotBody): void {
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
    reconcileAuthoritativeAfterWrite(pending, rawBytes, statOrUndefined(pending.gzPath));
    logSnapshotPersistSuccess(pending, {
      rawBytes,
      gzBytes: gzipped.byteLength,
      serializeMs,
      writeMs: performance.now() - writeStarted,
    });
  } catch (err) {
    recordSnapshotPersistFailure(pending, err instanceof Error ? err.message : String(err));
  }
}

async function writeSnapshotBody(pending: PendingSnapshotBody): Promise<void> {
  try {
    const serializeStarted = performance.now();
    const json = JSON.stringify(pending.snapshot);
    const serializeMs = performance.now() - serializeStarted;
    const rawBytes = Buffer.byteLength(json);
    const writeStarted = performance.now();
    const gzipped = await gzipAsync(json);
    await fsp.mkdir(path.dirname(pending.gzPath), { recursive: true });
    await writeFileAtomicAsync(pending.stagePath, gzipped, { bestEffort: false });
    await promoteSnapshotStage(pending, rawBytes);
    logSnapshotPersistSuccess(pending, {
      rawBytes,
      gzBytes: gzipped.byteLength,
      serializeMs,
      writeMs: performance.now() - writeStarted,
    });
  } catch (err) {
    recordSnapshotPersistFailure(pending, err instanceof Error ? err.message : String(err));
  }
}

async function promoteSnapshotStage(pending: PendingSnapshotBody, rawBytes: number): Promise<void> {
  const { stagePath, gzPath, legacyPath } = pending;
  try {
    const stat = await statOrUndefinedAsync(stagePath);
    if (stat) rememberLocalSnapshotFile(pending.key, stat);
    await fsp.rename(stagePath, gzPath);
    await fsp.rm(legacyPath, { force: true });
    reconcileAuthoritativeAfterWrite(pending, rawBytes, stat);
  } catch (err) {
    await fsp.rm(stagePath, { force: true }).catch(() => {});
    throw err;
  }
}

function isSupersededSnapshotWrite(pending: PendingSnapshotBody): boolean {
  return _snapshotGenerations.get(pending.key) !== pending.generation;
}

function enqueueSnapshotWrite(pending: PendingSnapshotBody): void {
  _snapshotWrites.add(pending);
  registerSnapshotPersistExitHook();
  const previous = _snapshotWriteChains.get(pending.key) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (_snapshotPromotionSeamForTests) await _snapshotPromotionSeamForTests();
      if (!_snapshotWrites.has(pending) || isSupersededSnapshotWrite(pending)) return;
      await writeSnapshotBody(pending);
    })
    .catch(() => {})
    .finally(() => {
      _snapshotWrites.delete(pending);
      enforceAuthoritativeSnapshotCap();
      if (_snapshotWriteChains.get(pending.key) === next) _snapshotWriteChains.delete(pending.key);
      releaseSnapshotPersistExitHook();
    });
  _snapshotWriteChains.set(pending.key, next);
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
  const writes = [..._snapshotWrites];
  _snapshotWrites.clear();
  for (const pending of writes) {
    if (!isSupersededSnapshotWrite(pending)) writeSnapshotBodyAtExit(pending);
  }
}

function registerSnapshotPersistExitHook(): void {
  if (_snapshotExitHookRegistered) return;
  _snapshotExitHookRegistered = true;
  process.once("exit", flushSnapshotPersistsAtExit);
}

function releaseSnapshotPersistExitHook(): void {
  if (_snapshotWrites.size > 0 || !_snapshotExitHookRegistered) return;
  _snapshotExitHookRegistered = false;
  process.off("exit", flushSnapshotPersistsAtExit);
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
  const authoritativeEntry: AuthoritativeSnapshotEntry = {
    snapshot,
    priorFile: priorBody ? snapshotFileIdentity(priorBody) : undefined,
    lastUsedAt: Date.now(),
  };
  authoritativeSnapshots.set(key, authoritativeEntry);
  scheduleAuthoritativeSnapshotEviction(key, authoritativeEntry);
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

  enqueueSnapshotWrite(pending);
  enforceAuthoritativeSnapshotCap();
}

export async function waitForProjectSnapshotPersistsForTests(): Promise<void> {
  await Promise.all(_snapshotSaveChains.values());
  await Promise.all(_snapshotWriteChains.values());
}

export function setProjectSnapshotPromotionSeamForTests(
  seam: (() => Promise<void>) | undefined,
): void {
  _snapshotPromotionSeamForTests = seam;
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
  return { ...snapshot, generatedAt: new Date().toISOString(), wordIndex };
}

export function updateProjectSnapshotWordIndexAsync(
  cwd: string,
  serialize: () => SerializedWordIndex,
): Promise<void> {
  return runSnapshotSaveExclusive(cwd, async () => {
    const retained = await loadProjectSnapshotInternalAsync(cwd, false);
    await persistSnapshotAsync(
      cwd,
      projectSnapshotWithWordIndex(retained, path.resolve(cwd), serialize()),
    );
  });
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
  isCurrent?: () => boolean;
}

function isCurrentSave(args: SaveRuntimeProjectSnapshotArgs): boolean {
  return !args.isCurrent || args.isCurrent();
}

async function resolveSnapshotConventionsAsync(
  args: SaveRuntimeProjectSnapshotArgs,
  known: ProjectConventions | undefined,
): Promise<ProjectConventions | undefined> {
  if (known) return known;
  try {
    return await detectProjectConventionsAsync(args.cwd);
  } catch (err) {
    if (isCurrentSave(args)) {
      args.dbg?.(`project_snapshot: convention detection failed: ${String(err)}`);
    }
    return undefined;
  }
}

function runtimeSnapshotToSave(
  args: SaveRuntimeProjectSnapshotArgs,
  existing: ProjectSnapshot | null,
  conventions: ProjectConventions | undefined,
): ProjectSnapshot {
  const snapshot = buildProjectSnapshotFromRuntime({
    ...args,
    startupScan: args.startupScan ?? existing?.startupScan,
    languageProfile: args.languageProfile ?? existing?.languageProfile,
    conventions,
  });
  if (existing) carryForwardSnapshotState(snapshot, existing);
  return snapshot;
}

export async function saveRuntimeProjectSnapshotAsync(
  args: SaveRuntimeProjectSnapshotArgs,
): Promise<void> {
  try {
    if (!isFiniteNumber(args.runtime.projectSeq)) return;
    const snapshot = await updateProjectSnapshotAsync(args.cwd, async (existing) => {
      if (!isCurrentSave(args)) return null;
      const conventions = await resolveSnapshotConventionsAsync(
        args,
        args.conventions ?? existing?.conventions,
      );
      if (!isCurrentSave(args)) return null;
      if (!isFiniteNumber(args.runtime.projectSeq)) return null;
      return runtimeSnapshotToSave(args, existing, conventions);
    });
    if (!snapshot) return;
    if (!isCurrentSave(args)) return;
    args.dbg?.(
      `project_snapshot: saved seq=${snapshot.seq} exports=${snapshot.cachedExports.length}`,
    );
  } catch (err) {
    if (!isCurrentSave(args)) return;
    args.dbg?.(`project_snapshot: save failed: ${String(err)}`);
  }
}
