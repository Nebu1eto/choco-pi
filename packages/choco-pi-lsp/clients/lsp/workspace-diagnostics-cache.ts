import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import {
  arr,
  lit,
  map,
  obj,
  opt,
  str,
  unknown,
  compile,
  type Static,
} from "@earendil-works/pi-schema";
import { finiteNum } from "./schema-guards.ts";
import { LspDiagnosticSchema } from "./client/schemas.ts";
import type { RuntimeGuard } from "../../tools/runtime-values.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "../file-utils.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "../atomic-write.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { readJsonCache, readJsonCacheAsync } from "../json-cache-read.ts";
import { createGenerationMap } from "../generation-guard.ts";
import { normalizeMapKey } from "../path-utils.ts";
import type { LspBoundaryValue } from "../runtime-guards.ts";
import {
  loadReverseDependencyIndexFromSnapshot,
  loadReverseDependencyIndexFromSnapshotAsync,
  type ReverseDependencyIndex,
} from "../reverse-deps.ts";
import { MTIME_DRIFT_TOLERANCE_MS } from "../blocker-freshness.ts";
import type { LSPDiagnostic } from "./client.ts";
import { createDiskBindingCache, type DiagnosticBinding } from "./diagnostic-binding.ts";

export const WORKSPACE_DIAGNOSTICS_CACHE_VERSION = 2;
const CACHE_FILE = "lsp-workspace-diagnostics.json";

export interface WorkspaceDiagnosticsCacheEntry {
  diagnostics: LSPDiagnostic[];
  count: number;
  mtimeMs: number;
  scannedAt: number;
  scopeKey: string;
  contentHash?: string;
}

export interface WorkspaceDiagnosticsCache {
  version: number;
  entries: Record<string, WorkspaceDiagnosticsCacheEntry>;
}

const WorkspaceDiagnosticsCacheSchema = obj(
  {
    version: lit(WORKSPACE_DIAGNOSTICS_CACHE_VERSION),
    entries: map(unknown()),
  },
  { open: true },
);
const isWorkspaceDiagnosticsCache = compile(WorkspaceDiagnosticsCacheSchema).check;

const isWorkspaceDiagnosticsCacheEntry: RuntimeGuard<WorkspaceDiagnosticsCacheEntry> = compile(
  obj(
    {
      diagnostics: arr(LspDiagnosticSchema),
      count: finiteNum(),
      mtimeMs: finiteNum(),
      scannedAt: finiteNum(),
      scopeKey: str(),
      contentHash: opt(str()),
    },
    { open: true },
  ),
).check;

function validCacheEntries(entries: Static<typeof WorkspaceDiagnosticsCacheSchema>["entries"]) {
  const valid: Record<string, WorkspaceDiagnosticsCacheEntry> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (isWorkspaceDiagnosticsCacheEntry(entry)) valid[key] = entry;
  }
  return valid;
}

function cachePath(cwd: string): string {
  return path.join(getProjectDataDir(cwd), "cache", CACHE_FILE);
}

async function cachePathAsync(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), "cache", CACHE_FILE);
}

const MAX_REGISTERED_CWDS = 64;
const _registeredCwds = new Set<string>();

export function clearAllWorkspaceDiagnosticsCaches(): void {
  for (const cwd of _registeredCwds) {
    clearWorkspaceDiagnosticsCache(cwd);
  }
}

export async function clearAllWorkspaceDiagnosticsCachesAsync(): Promise<void> {
  await Promise.all([..._registeredCwds].map((cwd) => clearWorkspaceDiagnosticsCacheAsync(cwd)));
}

const _cacheEpochs = createGenerationMap("workspace-diagnostics-cache", {
  normalizeKey: normalizeMapKey,
});

export function loadWorkspaceDiagnosticsCache(cwd: string): WorkspaceDiagnosticsCache | undefined {
  return readJsonCache<WorkspaceDiagnosticsCache>(cachePath(cwd), parseWorkspaceDiagnosticsCache);
}

export async function loadWorkspaceDiagnosticsCacheAsync(
  cwd: string,
): Promise<WorkspaceDiagnosticsCache | undefined> {
  return readJsonCacheAsync<WorkspaceDiagnosticsCache>(
    await cachePathAsync(cwd),
    parseWorkspaceDiagnosticsCache,
  );
}

function parseWorkspaceDiagnosticsCache(
  parsed: LspBoundaryValue,
): WorkspaceDiagnosticsCache | undefined {
  if (!isWorkspaceDiagnosticsCache(parsed)) return undefined;
  return { ...parsed, entries: validCacheEntries(parsed.entries) };
}

export function saveWorkspaceDiagnosticsCache(cwd: string, cache: WorkspaceDiagnosticsCache): void {
  const filePath = cachePath(cwd);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(cache, null, 2), {
    bestEffort: false,
  });
}

const _cacheWriteChains = new Map<string, Promise<void>>();

function runCacheWriteExclusive(root: string, write: () => Promise<void>): Promise<void> {
  const key = normalizeMapKey(root);
  const run = (_cacheWriteChains.get(key) ?? Promise.resolve()).then(write);
  const settled = run
    .catch(() => {})
    .finally(() => {
      if (_cacheWriteChains.get(key) === settled) _cacheWriteChains.delete(key);
    });
  _cacheWriteChains.set(key, settled);
  return run;
}

async function writeWorkspaceDiagnosticsCacheFile(
  cwd: string,
  cache: WorkspaceDiagnosticsCache,
): Promise<void> {
  const filePath = await cachePathAsync(cwd);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomicAsync(filePath, JSON.stringify(cache, null, 2), { bestEffort: false });
}

export function saveWorkspaceDiagnosticsCacheAsync(
  cwd: string,
  cache: WorkspaceDiagnosticsCache,
): Promise<void> {
  return runCacheWriteExclusive(path.resolve(cwd), () =>
    writeWorkspaceDiagnosticsCacheFile(cwd, cache),
  );
}

export function clearWorkspaceDiagnosticsCache(cwd: string): void {
  const root = path.resolve(cwd);
  _cacheEpochs.bump(root);
  try {
    saveWorkspaceDiagnosticsCache(root, {
      version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
      entries: {},
    });
  } catch {}
}

export async function clearWorkspaceDiagnosticsCacheAsync(cwd: string): Promise<void> {
  const root = path.resolve(cwd);
  _cacheEpochs.bump(root);
  try {
    await saveWorkspaceDiagnosticsCacheAsync(root, {
      version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
      entries: {},
    });
  } catch {}
}

export function isEntryFresh(
  filePath: string,
  entry: WorkspaceDiagnosticsCacheEntry,
  getImports: (filePath: string) => string[] | undefined,
): boolean {
  let ownMtime: number;
  try {
    ownMtime = fs.statSync(filePath).mtimeMs;
  } catch {
    return false;
  }
  if (ownMtime !== entry.mtimeMs) return false;

  const imports = getImports(filePath);
  if (imports === undefined) return true;
  for (const dep of imports) {
    try {
      if (fs.statSync(dep).mtimeMs > entry.scannedAt + MTIME_DRIFT_TOLERANCE_MS) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function cacheKeyFor(filePath: string): string {
  return normalizeMapKey(filePath);
}

async function mtimeOrUndefined(filePath: string): Promise<number | undefined> {
  try {
    return (await fsp.stat(filePath)).mtimeMs;
  } catch {
    return undefined;
  }
}

export async function isEntryFreshAsync(
  filePath: string,
  entry: WorkspaceDiagnosticsCacheEntry,
  getImports: (filePath: string) => string[] | undefined,
): Promise<boolean> {
  if ((await mtimeOrUndefined(filePath)) !== entry.mtimeMs) return false;
  const imports = getImports(filePath);
  if (imports === undefined) return true;
  const depMtimes = await mapBounded(imports, FS_FAN_OUT_LIMIT, mtimeOrUndefined);
  return depMtimes.every(
    (mtime) => mtime !== undefined && mtime <= entry.scannedAt + MTIME_DRIFT_TOLERANCE_MS,
  );
}

export function buildScopeKey(
  clientScope: "all" | "primary",
  excludeServerIds?: readonly string[],
): string {
  const excluded = excludeServerIds ? [...excludeServerIds].sort((a, b) => a.localeCompare(b)) : [];
  return `${clientScope}|${excluded.join(",")}`;
}

export interface WorkspaceDiagnosticsCacheLookup {
  diagnostics: LSPDiagnostic[];
  count: number;
  binding: DiagnosticBinding;
  scannedAt: number;
}

export interface WorkspaceDiagnosticsCacheContext {
  lookup(filePath: string, scopeKey: string): WorkspaceDiagnosticsCacheLookup | undefined;
  record(
    filePath: string,
    scopeKey: string,
    diagnostics: LSPDiagnostic[],
    mtimeMs: number,
    contentHash?: string,
  ): void;
  persist(): void;
}

export function createWorkspaceDiagnosticsCacheContext(
  cwd: string,
): WorkspaceDiagnosticsCacheContext {
  const root = path.resolve(cwd);
  if (_registeredCwds.size < MAX_REGISTERED_CWDS || _registeredCwds.has(root)) {
    _registeredCwds.add(root);
  }
  const epoch = _cacheEpochs.capture(root);
  const existing = loadWorkspaceDiagnosticsCache(root);
  const entries = { ...existing?.entries };
  const reverseDepsIndex = loadReverseDependencyIndexFromSnapshot({
    cwd: root,
  });
  const getImports = importsResolver(reverseDepsIndex);
  const diskBindingCache = createDiskBindingCache();
  let dirty = false;

  return {
    lookup(filePath, scopeKey) {
      if (!epoch.isCurrent()) return undefined;
      const entry = entries[cacheKeyFor(filePath)];
      if (!entry || entry.scopeKey !== scopeKey) return undefined;
      if (!isEntryFresh(filePath, entry, getImports)) return undefined;
      return {
        diagnostics: entry.diagnostics,
        count: entry.count,
        binding: {
          contentHash: entry.contentHash,
          boundToCurrentDisk: diskBindingCache.boundToCurrentDisk(filePath, {
            contentHash: entry.contentHash,
          }),
        },
        scannedAt: entry.scannedAt,
      };
    },
    record(filePath, scopeKey, diagnostics, mtimeMs, contentHash) {
      entries[cacheKeyFor(filePath)] = {
        diagnostics,
        count: diagnostics.length,
        mtimeMs,
        scannedAt: Date.now(),
        scopeKey,
        ...(contentHash !== undefined && { contentHash }),
      };
      dirty = true;
    },
    persist() {
      if (!dirty) return;
      const published = epoch.guardedWrite(root, () => {
        try {
          saveWorkspaceDiagnosticsCache(root, {
            version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
            entries,
          });
          return true;
        } catch {
          return false;
        }
      });
      if (published !== false) dirty = false;
    },
  };
}

export interface WorkspaceDiagnosticsCacheContextAsync {
  lookup(filePath: string, scopeKey: string): Promise<WorkspaceDiagnosticsCacheLookup | undefined>;
  record(
    filePath: string,
    scopeKey: string,
    diagnostics: LSPDiagnostic[],
    mtimeMs: number,
    contentHash?: string,
  ): void;
  persist(): Promise<void>;
}

function importsResolver(
  reverseDepsIndex: ReverseDependencyIndex | null,
): (filePath: string) => string[] | undefined {
  return (filePath) => {
    if (!reverseDepsIndex) return undefined;
    return reverseDepsIndex.imports[cacheKeyFor(filePath)] ?? [];
  };
}

export async function createWorkspaceDiagnosticsCacheContextAsync(
  cwd: string,
): Promise<WorkspaceDiagnosticsCacheContextAsync> {
  const root = path.resolve(cwd);
  if (_registeredCwds.size < MAX_REGISTERED_CWDS || _registeredCwds.has(root)) {
    _registeredCwds.add(root);
  }
  const epoch = _cacheEpochs.capture(root);
  const [existing, reverseDepsIndex] = await Promise.all([
    loadWorkspaceDiagnosticsCacheAsync(root),
    loadReverseDependencyIndexFromSnapshotAsync({ cwd: root }),
  ]);
  const entries = { ...existing?.entries };
  const getImports = importsResolver(reverseDepsIndex);
  const diskBindingCache = createDiskBindingCache();
  let recordedVersion = 0;
  let persistedVersion = 0;

  return {
    async lookup(filePath, scopeKey) {
      if (!epoch.isCurrent()) return undefined;
      const entry = entries[cacheKeyFor(filePath)];
      if (!entry || entry.scopeKey !== scopeKey) return undefined;
      if (!(await isEntryFreshAsync(filePath, entry, getImports))) return undefined;
      if (!epoch.isCurrent()) return undefined;
      const boundToCurrentDisk = await diskBindingCache.boundToCurrentDiskAsync(filePath, {
        contentHash: entry.contentHash,
      });
      if (!epoch.isCurrent()) return undefined;
      return {
        diagnostics: entry.diagnostics,
        count: entry.count,
        binding: { contentHash: entry.contentHash, boundToCurrentDisk },
        scannedAt: entry.scannedAt,
      };
    },
    record(filePath, scopeKey, diagnostics, mtimeMs, contentHash) {
      entries[cacheKeyFor(filePath)] = {
        diagnostics,
        count: diagnostics.length,
        mtimeMs,
        scannedAt: Date.now(),
        scopeKey,
        ...(contentHash !== undefined && { contentHash }),
      };
      recordedVersion += 1;
    },
    async persist() {
      const version = recordedVersion;
      if (version === persistedVersion) return;
      const snapshot = { version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION, entries: { ...entries } };
      let published = false;
      await runCacheWriteExclusive(root, async () => {
        published =
          (await epoch.guardedWrite(root, async () => {
            try {
              await writeWorkspaceDiagnosticsCacheFile(root, snapshot);
              return true;
            } catch {
              return false;
            }
          })) !== false;
      });
      if (published) persistedVersion = Math.max(persistedVersion, version);
    },
  };
}
