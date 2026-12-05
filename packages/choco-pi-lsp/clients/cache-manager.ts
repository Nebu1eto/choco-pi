import { finite, hasErrorCode, type LspBoundaryValue } from "./runtime-guards.ts";
import { arr, bool, compile, map, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { createSubsystemLogger } from "./extension-log.ts";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.ts";
import { readJsonCache, readJsonCacheAsync } from "./json-cache-read.ts";
import { pathExists } from "./path-exists.ts";
import type { RuntimeGuard, RuntimeValue } from "../tools/runtime-values.ts";
import { normalizeMapKey } from "./path-utils.ts";

export interface CacheMeta {
  timestamp: string;
  scanDurationMs?: number;
  fileCount?: number;
}

const CacheMetaSchema = obj(
  {
    timestamp: str(),
    scanDurationMs: opt(finite()),
    fileCount: opt(finite()),
  },
  { open: true },
);
const TurnStateSchema = obj(
  {
    files: map(
      obj(
        {
          modifiedRanges: arr(obj({ start: finite(), end: finite() }, { open: true })),
          importsChanged: bool(),
          lastEdit: str(),
        },
        { open: true },
      ),
    ),
    turnCycles: finite(),
    maxCycles: finite(),
    lastUpdated: str(),
    sessionId: opt(str()),
    owner: opt(
      obj(
        { kind: oneOf(["pi", "mcp"]), id: str(), pid: finite(), lastSeen: str() },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const isCacheMeta = compile(CacheMetaSchema).check;
const isTurnState = compile(TurnStateSchema).check;

export interface CacheEntry<T> {
  data: T;
  meta: CacheMeta;
}

export type CacheInspection = "missing" | "fresh" | "stale" | "malformed" | "unreadable";

export interface ModifiedRange {
  start: number;
  end: number;
}

export interface TurnFileState {
  modifiedRanges: ModifiedRange[];
  importsChanged: boolean;
  lastEdit: string;
}

export type TurnStateOwnerKind = "pi" | "mcp";

export interface TurnStateOwner {
  kind: TurnStateOwnerKind;
  id: string;
  pid: number;
  lastSeen: string;
}

export type TurnStateAccess = "owned" | "available" | "foreign-live";

export interface TurnState {
  files: Record<string, TurnFileState>;
  turnCycles: number;
  maxCycles: number;
  lastUpdated: string;
  sessionId?: string;
  owner?: TurnStateOwner;
}

const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_TURN_STATE: TurnState = {
  files: {},
  turnCycles: 0,
  maxCycles: 3,
  lastUpdated: "",
};

export const MCP_TURN_STATE_OWNER_ID = `mcp-${process.pid}`;
const TURN_OWNER_STALE_MS = 30 * 60 * 1000;

function getLensDir(cwd: string): string {
  return getProjectDataDir(cwd);
}

function getCacheDir(cwd: string): string {
  return path.join(getLensDir(cwd), "cache");
}

function getTurnStatePath(cwd: string): string {
  return path.join(getLensDir(cwd), "turn-state.json");
}

interface ScannerCachePaths {
  cacheDir: string;
  cachePath: string;
  metaPath: string;
}

function scannerCachePathsIn(lensDir: string, scanner: string): ScannerCachePaths {
  const cacheDir = path.join(lensDir, "cache");
  return {
    cacheDir,
    cachePath: path.join(cacheDir, `${scanner}.json`),
    metaPath: path.join(cacheDir, `${scanner}.meta.json`),
  };
}

async function scannerCachePathsAsync(cwd: string, scanner: string): Promise<ScannerCachePaths> {
  return scannerCachePathsIn(await getProjectDataDirAsync(cwd), scanner);
}

function freshTurnState(): TurnState {
  return { ...DEFAULT_TURN_STATE, files: {}, lastUpdated: new Date().toISOString() };
}

function parseCacheMeta(parsed: LspBoundaryValue): CacheMeta | undefined {
  return isCacheMeta(parsed) ? parsed : undefined;
}

function parseTurnState(parsed: LspBoundaryValue): TurnState | undefined {
  return isTurnState(parsed) ? parsed : undefined;
}

function inspectMeta(meta: CacheMeta | undefined, maxAgeMs: number): CacheInspection | undefined {
  if (!meta) return "malformed";
  const timestamp = new Date(meta.timestamp).getTime();
  if (!Number.isFinite(timestamp)) return "malformed";
  const age = Date.now() - timestamp;
  if (age < 0 || age > maxAgeMs) return age < 0 ? "malformed" : "stale";
  return undefined;
}

const turnStateChains = new Map<string, Promise<void>>();

function jscpdFilesOf(state: TurnState): string[] {
  return Object.keys(state.files).filter((f) =>
    /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|cs|php|cpp|c|h|hpp|swift|kt)$/.test(f),
  );
}

function madgeFilesOf(state: TurnState): string[] {
  return Object.entries(state.files)
    .filter(([, f]) => f.importsChanged)
    .map(([p]) => p);
}

function runTurnStateExclusive<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeMapKey(path.resolve(cwd));
  const run = (turnStateChains.get(key) ?? Promise.resolve()).then(task);
  const settled = run
    .then(() => {})
    .catch(() => {})
    .finally(() => {
      if (turnStateChains.get(key) === settled) turnStateChains.delete(key);
    });
  turnStateChains.set(key, settled);
  return run;
}

export class CacheManager {
  private readonly log: (msg: string) => void;

  constructor(verbose = false) {
    this.log = verbose ? createSubsystemLogger("cache") : () => {};
  }

  toTurnStateKey(filePath: string, cwd: string): string {
    const cwdNorm = normalizeMapKey(path.resolve(cwd));
    const fileNorm = normalizeMapKey(path.resolve(cwd, filePath));
    const rel = path.relative(cwdNorm, fileNorm).replace(/\\/g, "/");
    if (!rel || rel === ".") return fileNorm;
    if (rel === ".." || rel.startsWith("../")) return fileNorm;
    return rel;
  }

  getTurnFileState(filePath: string, cwd: string): TurnFileState | undefined {
    const state = this.readTurnState(cwd);
    const key = this.toTurnStateKey(filePath, cwd);
    return state.files[key];
  }

  async getTurnFileStateAsync(filePath: string, cwd: string): Promise<TurnFileState | undefined> {
    const state = await this.readTurnStateAsync(cwd);
    return state.files[this.toTurnStateKey(filePath, cwd)];
  }

  readCache<T extends RuntimeValue>(
    scanner: string,
    cwd: string,
    isRecord: RuntimeGuard<T>,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): CacheEntry<T> | null {
    const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
    const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);

    if (!fs.existsSync(cachePath) || !fs.existsSync(metaPath)) {
      this.log(`Cache miss: ${scanner} (files don't exist)`);
      return null;
    }

    try {
      const onReadError = (err: LspBoundaryValue) => {
        this.log(`Cache read error: ${scanner} — ${String(err)}`);
      };

      const meta = readJsonCache<CacheMeta>(
        metaPath,
        (parsed) => (isCacheMeta(parsed) ? parsed : undefined),
        onReadError,
      );
      if (meta === undefined) return null;

      const age = Date.now() - new Date(meta.timestamp).getTime();
      if (age > maxAgeMs) {
        this.log(
          `Cache stale: ${scanner} (age: ${Math.round(age / 1000)}s, max: ${maxAgeMs / 1000}s)`,
        );
        return null;
      }

      const data = readJsonCache<T>(
        cachePath,
        (parsed) => (isRecord(parsed) ? parsed : undefined),
        onReadError,
      );
      if (data === undefined) {
        this.log(`Cache malformed: ${scanner}`);
        return null;
      }

      this.log(`Cache hit: ${scanner} (age: ${Math.round(age / 1000)}s)`);
      return { data, meta };
    } catch (err) {
      this.log(`Cache read error: ${scanner} — ${String(err)}`);
      return null;
    }
  }

  async readCacheAsync<T extends RuntimeValue>(
    scanner: string,
    cwd: string,
    isRecord: RuntimeGuard<T>,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): Promise<CacheEntry<T> | null> {
    const { cachePath, metaPath } = await scannerCachePathsAsync(cwd, scanner);
    const [cacheExists, metaExists] = await Promise.all([
      pathExists(cachePath),
      pathExists(metaPath),
    ]);
    if (!cacheExists || !metaExists) {
      this.log(`Cache miss: ${scanner} (files don't exist)`);
      return null;
    }
    const onReadError = (err: LspBoundaryValue) => {
      this.log(`Cache read error: ${scanner} — ${String(err)}`);
    };
    const meta = await readJsonCacheAsync<CacheMeta>(metaPath, parseCacheMeta, onReadError);
    if (meta === undefined) return null;
    const age = Date.now() - new Date(meta.timestamp).getTime();
    if (age > maxAgeMs) {
      this.log(
        `Cache stale: ${scanner} (age: ${Math.round(age / 1000)}s, max: ${maxAgeMs / 1000}s)`,
      );
      return null;
    }
    const data = await readJsonCacheAsync<T>(
      cachePath,
      (parsed) => (isRecord(parsed) ? parsed : undefined),
      onReadError,
    );
    if (data === undefined) {
      this.log(`Cache malformed: ${scanner}`);
      return null;
    }
    this.log(`Cache hit: ${scanner} (age: ${Math.round(age / 1000)}s)`);
    return { data, meta };
  }

  writeCache(
    scanner: string,
    data: LspBoundaryValue,
    cwd: string,
    extraMeta?: Partial<CacheMeta>,
  ): void {
    const cacheDir = getCacheDir(cwd);
    fs.mkdirSync(cacheDir, { recursive: true });

    const cachePath = path.join(cacheDir, `${scanner}.json`);
    const metaPath = path.join(cacheDir, `${scanner}.meta.json`);

    const meta: CacheMeta = {
      timestamp: new Date().toISOString(),
      ...extraMeta,
    };

    writeFileAtomic(cachePath, JSON.stringify(data, null, 2), {
      bestEffort: false,
    });
    writeFileAtomic(metaPath, JSON.stringify(meta, null, 2), {
      bestEffort: false,
    });
    this.log(`Cache written: ${scanner}`);
  }

  async writeCacheAsync(
    scanner: string,
    data: LspBoundaryValue,
    cwd: string,
    extraMeta?: Partial<CacheMeta>,
  ): Promise<void> {
    const { cacheDir, cachePath, metaPath } = await scannerCachePathsAsync(cwd, scanner);
    await fsp.mkdir(cacheDir, { recursive: true });
    const meta: CacheMeta = {
      timestamp: new Date().toISOString(),
      ...extraMeta,
    };
    await writeFileAtomicAsync(cachePath, JSON.stringify(data, null, 2), { bestEffort: false });
    await writeFileAtomicAsync(metaPath, JSON.stringify(meta, null, 2), { bestEffort: false });
    this.log(`Cache written: ${scanner}`);
  }

  inspectCache(scanner: string, cwd: string, maxAgeMs = DEFAULT_MAX_AGE_MS): CacheInspection {
    const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
    const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
    for (const cachePathname of [cachePath, metaPath]) {
      try {
        fs.statSync(cachePathname);
      } catch (err) {
        if (hasErrorCode(err) && err.code === "ENOENT") return "missing";
        return "unreadable";
      }
    }
    try {
      const meta = readJsonCache<CacheMeta>(metaPath, (parsed) =>
        isCacheMeta(parsed) ? parsed : undefined,
      );
      const verdict = inspectMeta(meta, maxAgeMs);
      if (verdict) return verdict;
      const data = readJsonCache<unknown>(cachePath, (parsed) => parsed);
      return data === undefined ? "malformed" : "fresh";
    } catch {
      return "unreadable";
    }
  }

  async inspectCacheAsync(
    scanner: string,
    cwd: string,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): Promise<CacheInspection> {
    const { cachePath, metaPath } = await scannerCachePathsAsync(cwd, scanner);
    for (const cachePathname of [cachePath, metaPath]) {
      try {
        await fsp.stat(cachePathname);
      } catch (err) {
        if (hasErrorCode(err) && err.code === "ENOENT") return "missing";
        return "unreadable";
      }
    }
    const verdict = inspectMeta(await readJsonCacheAsync(metaPath, parseCacheMeta), maxAgeMs);
    if (verdict) return verdict;
    const data = await readJsonCacheAsync<unknown>(cachePath, (parsed) => parsed);
    return data === undefined ? "malformed" : "fresh";
  }

  isCacheFresh(scanner: string, cwd: string, maxAgeMs = DEFAULT_MAX_AGE_MS): boolean {
    const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
    if (!fs.existsSync(metaPath)) return false;

    try {
      const meta = readJsonCache<CacheMeta>(metaPath, (parsed) =>
        isCacheMeta(parsed) ? parsed : undefined,
      );
      if (meta === undefined) return false;
      const age = Date.now() - new Date(meta.timestamp).getTime();
      return age <= maxAgeMs;
    } catch {
      return false;
    }
  }

  async isCacheFreshAsync(
    scanner: string,
    cwd: string,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): Promise<boolean> {
    const { metaPath } = await scannerCachePathsAsync(cwd, scanner);
    if (!(await pathExists(metaPath))) return false;
    const meta = await readJsonCacheAsync<CacheMeta>(metaPath, parseCacheMeta);
    if (meta === undefined) return false;
    return Date.now() - new Date(meta.timestamp).getTime() <= maxAgeMs;
  }

  clearCache(scanner: string, cwd: string): void {
    const cachePath = path.join(getCacheDir(cwd), `${scanner}.json`);
    const metaPath = path.join(getCacheDir(cwd), `${scanner}.meta.json`);
    for (const p of [cachePath, metaPath]) {
      try {
        fs.unlinkSync(p);
      } catch (err) {
        if (!hasErrorCode(err) || err.code !== "ENOENT") {
          this.log(`Failed to delete ${p}: ${String(err)}`);
        }
      }
    }
  }

  async clearCacheAsync(scanner: string, cwd: string): Promise<void> {
    const { cachePath, metaPath } = await scannerCachePathsAsync(cwd, scanner);
    for (const p of [cachePath, metaPath]) {
      try {
        await fsp.unlink(p);
      } catch (err) {
        if (!hasErrorCode(err) || err.code !== "ENOENT") {
          this.log(`Failed to delete ${p}: ${String(err)}`);
        }
      }
    }
  }

  readTurnState(cwd: string): TurnState {
    const statePath = getTurnStatePath(cwd);
    if (!fs.existsSync(statePath)) return freshTurnState();
    return readJsonCache<TurnState>(statePath, parseTurnState) ?? freshTurnState();
  }

  async readTurnStateAsync(cwd: string): Promise<TurnState> {
    const statePath = path.join(await getProjectDataDirAsync(cwd), "turn-state.json");
    if (!(await pathExists(statePath))) return freshTurnState();
    return (await readJsonCacheAsync<TurnState>(statePath, parseTurnState)) ?? freshTurnState();
  }

  writeTurnState(state: TurnState, cwd: string): void {
    const lensDir = getLensDir(cwd);
    fs.mkdirSync(lensDir, { recursive: true });

    const statePath = getTurnStatePath(cwd);
    state.lastUpdated = new Date().toISOString();
    writeFileAtomic(statePath, JSON.stringify(state, null, 2));
  }

  async writeTurnStateAsync(state: TurnState, cwd: string): Promise<void> {
    const lensDir = await getProjectDataDirAsync(cwd);
    await fsp.mkdir(lensDir, { recursive: true });
    state.lastUpdated = new Date().toISOString();
    await writeFileAtomicAsync(
      path.join(lensDir, "turn-state.json"),
      JSON.stringify(state, null, 2),
    );
  }

  getTurnStateAccess(cwd: string, owner: Pick<TurnStateOwner, "kind" | "id">): TurnStateAccess {
    return this.turnStateAccessOf(this.readTurnState(cwd), owner);
  }

  async getTurnStateAccessAsync(
    cwd: string,
    owner: Pick<TurnStateOwner, "kind" | "id">,
  ): Promise<TurnStateAccess> {
    return this.turnStateAccessOf(await this.readTurnStateAsync(cwd), owner);
  }

  private turnStateAccessOf(
    state: TurnState,
    owner: Pick<TurnStateOwner, "kind" | "id">,
  ): TurnStateAccess {
    if (!state.owner) {
      if (!state.sessionId || state.sessionId === owner.id) return "owned";
      return "available";
    }
    if (state.owner.kind === owner.kind && state.owner.id === owner.id) {
      return "owned";
    }
    return this.isTurnStateOwnerStale(state.owner) ? "available" : "foreign-live";
  }

  private isTurnStateOwnerStale(owner: TurnStateOwner): boolean {
    if (owner.pid > 0 && owner.pid !== process.pid) {
      try {
        process.kill(owner.pid, 0);
        return false;
      } catch {
        return true;
      }
    }
    const lastSeen = Date.parse(owner.lastSeen);
    return !Number.isFinite(lastSeen) || Date.now() - lastSeen > TURN_OWNER_STALE_MS;
  }

  addModifiedRange(
    filePath: string,
    range: ModifiedRange,
    importsChanged: boolean,
    cwd: string,
    sessionId?: string | null,
    ownerKind: TurnStateOwnerKind = "pi",
  ): TurnState {
    const state = this.readTurnState(cwd);
    if (sessionId) {
      const owner = this.currentOwner(sessionId, ownerKind);
      if (this.getTurnStateAccess(cwd, owner) === "foreign-live") return state;
      state.sessionId = sessionId;
      state.owner = owner;
    }
    this.recordModifiedRange(state, this.toTurnStateKey(filePath, cwd), range, importsChanged);
    this.writeTurnState(state, cwd);
    return state;
  }

  addModifiedRangeAsync(
    filePath: string,
    range: ModifiedRange,
    importsChanged: boolean,
    cwd: string,
    sessionId?: string | null,
    ownerKind: TurnStateOwnerKind = "pi",
  ): Promise<TurnState> {
    return runTurnStateExclusive(cwd, async () => {
      const state = await this.readTurnStateAsync(cwd);
      if (sessionId) {
        const owner = this.currentOwner(sessionId, ownerKind);
        if (this.turnStateAccessOf(state, owner) === "foreign-live") return state;
        state.sessionId = sessionId;
        state.owner = owner;
      }
      this.recordModifiedRange(state, this.toTurnStateKey(filePath, cwd), range, importsChanged);
      await this.writeTurnStateAsync(state, cwd);
      return state;
    });
  }

  private currentOwner(sessionId: string, ownerKind: TurnStateOwnerKind): TurnStateOwner {
    return { kind: ownerKind, id: sessionId, pid: process.pid, lastSeen: new Date().toISOString() };
  }

  private recordModifiedRange(
    state: TurnState,
    normalizedPath: string,
    range: ModifiedRange,
    importsChanged: boolean,
  ): void {
    const existing = state.files[normalizedPath];
    if (existing) {
      existing.modifiedRanges = this.mergeRanges([...existing.modifiedRanges, range]);
      existing.importsChanged = existing.importsChanged || importsChanged;
      existing.lastEdit = new Date().toISOString();
    } else {
      state.files[normalizedPath] = {
        modifiedRanges: [range],
        importsChanged,
        lastEdit: new Date().toISOString(),
      };
    }
  }

  clearTurnState(cwd: string, owner: Pick<TurnStateOwner, "kind" | "id">): boolean {
    const currentState = this.readTurnState(cwd);
    const isCurrentOwner = this.getTurnStateAccess(cwd, owner) !== "foreign-live";
    if (!isCurrentOwner && process.pid !== currentState.owner?.pid) return false;
    const state: TurnState = {
      ...DEFAULT_TURN_STATE,
      files: {},
      lastUpdated: new Date().toISOString(),
    };
    this.writeTurnState(state, cwd);
    return true;
  }

  clearTurnStateAsync(cwd: string, owner: Pick<TurnStateOwner, "kind" | "id">): Promise<boolean> {
    return runTurnStateExclusive(cwd, async () => {
      const currentState = await this.readTurnStateAsync(cwd);
      const isCurrentOwner = this.turnStateAccessOf(currentState, owner) !== "foreign-live";
      if (!isCurrentOwner && process.pid !== currentState.owner?.pid) return false;
      await this.writeTurnStateAsync(freshTurnState(), cwd);
      return true;
    });
  }

  incrementTurnCycle(cwd: string, owner: Pick<TurnStateOwner, "kind" | "id">): TurnState {
    const state = this.readTurnState(cwd);
    const isCurrentOwner = this.getTurnStateAccess(cwd, owner) !== "foreign-live";
    if (!isCurrentOwner && process.pid !== state.owner?.pid) return state;
    state.turnCycles++;
    this.writeTurnState(state, cwd);
    return state;
  }

  incrementTurnCycleAsync(
    cwd: string,
    owner: Pick<TurnStateOwner, "kind" | "id">,
  ): Promise<TurnState> {
    return runTurnStateExclusive(cwd, async () => {
      const state = await this.readTurnStateAsync(cwd);
      const isCurrentOwner = this.turnStateAccessOf(state, owner) !== "foreign-live";
      if (!isCurrentOwner && process.pid !== state.owner?.pid) return state;
      state.turnCycles++;
      await this.writeTurnStateAsync(state, cwd);
      return state;
    });
  }

  isMaxCyclesExceeded(cwd: string): boolean {
    const state = this.readTurnState(cwd);
    return state.turnCycles >= state.maxCycles;
  }

  async isMaxCyclesExceededAsync(cwd: string): Promise<boolean> {
    const state = await this.readTurnStateAsync(cwd);
    return state.turnCycles >= state.maxCycles;
  }

  getFilesForJscpd(cwd: string): string[] {
    return jscpdFilesOf(this.readTurnState(cwd));
  }

  async getFilesForJscpdAsync(cwd: string): Promise<string[]> {
    return jscpdFilesOf(await this.readTurnStateAsync(cwd));
  }

  getFilesForMadge(cwd: string): string[] {
    return madgeFilesOf(this.readTurnState(cwd));
  }

  async getFilesForMadgeAsync(cwd: string): Promise<string[]> {
    return madgeFilesOf(await this.readTurnStateAsync(cwd));
  }

  mergeRanges(ranges: ModifiedRange[]): ModifiedRange[] {
    if (ranges.length === 0) return [];

    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    const merged: ModifiedRange[] = [sorted[0]];

    for (const current of sorted.slice(1)) {
      const last = merged[merged.length - 1];
      if (current.start <= last.end + 1) {
        last.end = Math.max(last.end, current.end);
      } else {
        merged.push({ ...current });
      }
    }

    return merged;
  }

  isLineInModifiedRange(line: number, ranges: ModifiedRange[]): boolean {
    return ranges.some((r) => r.start <= line && line <= r.end);
  }
}
