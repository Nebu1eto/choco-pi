import { finite, hasErrorCode, type LspBoundaryValue } from "./runtime-guards.ts";
import { arr, bool, compile, map, obj, opt, str } from "@earendil-works/pi-schema";
import { createSubsystemLogger } from "./extension-log.ts";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { readJsonCacheAsync } from "./json-cache-read.ts";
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
    sessionId: str(),
    pid: finite(),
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

export interface TurnState {
  files: Record<string, TurnFileState>;
  turnCycles: number;
  maxCycles: number;
  lastUpdated: string;
  sessionId: string;
  pid: number;
}

const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const MAX_TURN_CYCLES = 3;
const TURN_STATE_DIRECTORY = "turn-state";
const LEGACY_TURN_STATE_FILE = "turn-state.json";
const ABANDONED_TURN_STATE_MS = 24 * 60 * 60 * 1000;

export const MCP_TURN_SESSION_ID = `mcp-${process.pid}`;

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

function freshTurnState(sessionId: string): TurnState {
  return {
    files: {},
    turnCycles: 0,
    maxCycles: MAX_TURN_CYCLES,
    lastUpdated: new Date().toISOString(),
    sessionId,
    pid: process.pid,
  };
}

async function turnStateDirectory(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), TURN_STATE_DIRECTORY);
}

function turnStateFileName(sessionId: string): string {
  return `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`;
}

async function turnStatePath(cwd: string, sessionId: string): Promise<string> {
  return path.join(await turnStateDirectory(cwd), turnStateFileName(sessionId));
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

function runTurnStateExclusive<T>(
  cwd: string,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = `${normalizeMapKey(path.resolve(cwd))}\0${sessionId}`;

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

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return hasErrorCode(err) && err.code === "EPERM";
  }
}

async function isAbandonedTurnState(
  statePath: string,
  liveSessionIds: ReadonlySet<string>,
): Promise<boolean> {
  const { mtimeMs } = await fsp.stat(statePath);
  if (Date.now() - mtimeMs < ABANDONED_TURN_STATE_MS) return false;
  const state = await readJsonCacheAsync<TurnState>(statePath, parseTurnState);
  if (!state) return true;
  if (state.pid === process.pid) return !liveSessionIds.has(state.sessionId);
  return !isProcessAlive(state.pid);
}

export async function sweepAbandonedTurnStates(
  cwd: string,
  liveSessionIds: ReadonlySet<string>,
): Promise<void> {
  const directory = await turnStateDirectory(cwd);
  await fsp.rm(path.join(path.dirname(directory), LEGACY_TURN_STATE_FILE), { force: true });
  const entries = await fsp.readdir(directory).catch(() => []);
  const statePaths = entries
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => path.join(directory, entry));
  await mapBounded(statePaths, FS_FAN_OUT_LIMIT, async (statePath) => {
    try {
      if (await isAbandonedTurnState(statePath, liveSessionIds)) {
        await fsp.rm(statePath, { force: true });
      }
    } catch {}
  });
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

  async readTurnStateAsync(cwd: string, sessionId: string): Promise<TurnState> {
    const statePath = await turnStatePath(cwd, sessionId);
    if (!(await pathExists(statePath))) return freshTurnState(sessionId);
    return (
      (await readJsonCacheAsync<TurnState>(statePath, parseTurnState)) ?? freshTurnState(sessionId)
    );
  }

  private async writeTurnStateAsync(state: TurnState, cwd: string): Promise<void> {
    const statePath = await turnStatePath(cwd, state.sessionId);
    await fsp.mkdir(path.dirname(statePath), { recursive: true });
    state.lastUpdated = new Date().toISOString();
    state.pid = process.pid;
    await writeFileAtomicAsync(statePath, JSON.stringify(state, null, 2));
  }

  addModifiedRangeAsync(
    filePath: string,
    range: ModifiedRange,
    importsChanged: boolean,
    cwd: string,
    sessionId: string,
  ): Promise<TurnState> {
    return runTurnStateExclusive(cwd, sessionId, async () => {
      const state = await this.readTurnStateAsync(cwd, sessionId);
      this.recordModifiedRange(state, this.toTurnStateKey(filePath, cwd), range, importsChanged);
      await this.writeTurnStateAsync(state, cwd);
      return state;
    });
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

  clearTurnStateAsync(cwd: string, sessionId: string): Promise<void> {
    return runTurnStateExclusive(cwd, sessionId, async () =>
      fsp.rm(await turnStatePath(cwd, sessionId), { force: true }),
    );
  }

  incrementTurnCycleAsync(cwd: string, sessionId: string): Promise<TurnState> {
    return runTurnStateExclusive(cwd, sessionId, async () => {
      const state = await this.readTurnStateAsync(cwd, sessionId);
      state.turnCycles++;
      await this.writeTurnStateAsync(state, cwd);
      return state;
    });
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
