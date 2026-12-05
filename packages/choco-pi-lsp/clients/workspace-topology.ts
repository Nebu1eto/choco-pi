import { type LspDictionaryValue } from "./runtime-guards.ts";
import { idleEvictionTimersSuspended, registerIdleTimerRelease } from "./idle-timer-release.ts";
import type { Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logLatency } from "./latency-logger.ts";
import { isAtOrAboveHomeDir, nameMatchesMarkerGlob, walkUpDirs } from "./path-utils.ts";

const MAX_WALK_DEPTH = 64;

const CHOCO_PI_LSP_CONFIG_BASENAMES = [".choco-pi-lsp.json", "choco-pi-lsp.json"] as const;

export interface DirectoryMarkers {
  dir: string;
  dirMtimeMs: number;
  entryNames: ReadonlySet<string>;
  entryFileNames: ReadonlySet<string>;
  piLensConfigPath: string | undefined;
  tsconfigPath: string | undefined;
  packageJsonPath: string | undefined;
  pnpmWorkspaceYamlPath: string | undefined;
  cargoTomlPath: string | undefined;
  goWorkPath: string | undefined;
  chartYamlPath: string | undefined;
}

interface DirCacheEntry {
  dirMtimeMs: number;
  markers: DirectoryMarkers;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const dirMarkerCache = new Map<string, DirCacheEntry>();

type WalkCacheEntry = {
  dir: string | undefined;
  dirMtimes: Array<{ dir: string; mtimeMs: number }>;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};
const walkCache = new Map<string, WalkCacheEntry>();
const dirMarkerLoads = new Map<string, Promise<DirectoryMarkers>>();
let topologyEpoch = 0;
const TOPOLOGY_MAX_DIR_ENTRIES = 256;
const TOPOLOGY_MAX_WALK_ENTRIES = 512;
const TOPOLOGY_IDLE_EVICT_MS_DEFAULT = 20 * 60_000;

function topologyIdleEvictMs(): number {
  const value = Number.parseInt(
    process.env.CHOCO_PI_LSP_WORKSPACE_TOPOLOGY_IDLE_EVICT_MS ?? "",
    10,
  );
  return Number.isSafeInteger(value) && value > 0 ? value : TOPOLOGY_IDLE_EVICT_MS_DEFAULT;
}

function deleteDirMarker(key: string): void {
  const entry = dirMarkerCache.get(key);
  if (entry?.idleTimer) clearTimeout(entry.idleTimer);
  dirMarkerCache.delete(key);
}

function deleteWalk(key: string): void {
  const entry = walkCache.get(key);
  if (entry?.idleTimer) clearTimeout(entry.idleTimer);
  walkCache.delete(key);
}

function touchDirMarker(key: string, entry: DirCacheEntry): void {
  entry.lastUsedAt = Date.now();
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  if (idleEvictionTimersSuspended()) return;
  const stamp = entry.lastUsedAt;
  entry.idleTimer = setTimeout(() => {
    if (dirMarkerCache.get(key) === entry && entry.lastUsedAt === stamp) deleteDirMarker(key);
  }, topologyIdleEvictMs());
  entry.idleTimer.unref?.();
}

function touchWalk(key: string, entry: WalkCacheEntry): void {
  entry.lastUsedAt = Date.now();
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  if (idleEvictionTimersSuspended()) return;
  const stamp = entry.lastUsedAt;
  entry.idleTimer = setTimeout(() => {
    if (walkCache.get(key) === entry && entry.lastUsedAt === stamp) deleteWalk(key);
  }, topologyIdleEvictMs());
  entry.idleTimer.unref?.();
}

export function resetWorkspaceTopology(): void {
  topologyEpoch += 1;
  dirMarkerLoads.clear();
  for (const key of dirMarkerCache.keys()) deleteDirMarker(key);
  for (const key of walkCache.keys()) deleteWalk(key);
}

registerIdleTimerRelease(() => {
  releaseWorkspaceTopologyIdleTimers();
});

export function releaseWorkspaceTopologyIdleTimers(): void {
  for (const entry of dirMarkerCache.values()) {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  for (const entry of walkCache.values()) {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

async function safeDirMtimeMs(dir: string): Promise<number> {
  try {
    return (await stat(dir)).mtimeMs;
  } catch {
    return -1;
  }
}

async function safeIsFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readDirEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function resolveMarkerPath(
  dir: string,
  present: ReadonlySet<string>,
  basename: string,
): Promise<string | undefined> {
  if (!present.has(basename)) return undefined;
  const candidate = path.join(dir, basename);
  return (await safeIsFile(candidate)) ? candidate : undefined;
}

async function buildDirectoryMarkers(
  dir: string,
  dirMtimeMs: number,
  entries: readonly Dirent[],
): Promise<DirectoryMarkers> {
  const present = new Set(entries.map((e) => e.name));
  const fileNames = new Set(
    entries.filter((entry) => entry.isFile() || entry.isSymbolicLink()).map((entry) => entry.name),
  );
  const [
    lensConfigPath,
    legacyLensConfigPath,
    tsconfigPath,
    packageJsonPath,
    pnpmWorkspaceYamlPath,
    cargoTomlPath,
    goWorkPath,
    chartYamlPath,
  ] = await Promise.all(
    [
      CHOCO_PI_LSP_CONFIG_BASENAMES[0],
      CHOCO_PI_LSP_CONFIG_BASENAMES[1],
      "tsconfig.json",
      "package.json",
      "pnpm-workspace.yaml",
      "Cargo.toml",
      "go.work",
      "Chart.yaml",
    ].map((basename) => resolveMarkerPath(dir, present, basename)),
  );
  return {
    dir,
    dirMtimeMs,
    entryNames: present,
    entryFileNames: fileNames,
    piLensConfigPath: lensConfigPath ?? legacyLensConfigPath,
    tsconfigPath,
    packageJsonPath,
    pnpmWorkspaceYamlPath,
    cargoTomlPath,
    goWorkPath,
    chartYamlPath,
  };
}

function storeDirectoryMarkers(markers: DirectoryMarkers): void {
  const entry: DirCacheEntry = {
    dirMtimeMs: markers.dirMtimeMs,
    markers,
    lastUsedAt: Date.now(),
  };
  dirMarkerCache.set(markers.dir, entry);
  touchDirMarker(markers.dir, entry);
  while (dirMarkerCache.size > TOPOLOGY_MAX_DIR_ENTRIES) {
    const victim = [...dirMarkerCache.entries()].sort(
      ([, a], [, b]) => a.lastUsedAt - b.lastUsedAt,
    )[0];
    if (!victim) break;
    deleteDirMarker(victim[0]);
  }
}

async function readDirectoryMarkers(
  resolvedDir: string,
  dirMtimeMs: number,
  epoch: number,
): Promise<DirectoryMarkers> {
  const entries = await readDirEntries(resolvedDir);
  const markers = await buildDirectoryMarkers(resolvedDir, dirMtimeMs, entries);
  if (epoch === topologyEpoch) storeDirectoryMarkers(markers);
  return markers;
}

function joinDirectoryMarkerLoad(
  resolvedDir: string,
  dirMtimeMs: number,
): Promise<DirectoryMarkers> {
  const loadKey = `${resolvedDir}\0${dirMtimeMs}`;
  const inFlight = dirMarkerLoads.get(loadKey);
  if (inFlight) return inFlight;
  const load = readDirectoryMarkers(resolvedDir, dirMtimeMs, topologyEpoch).finally(() => {
    if (dirMarkerLoads.get(loadKey) === load) dirMarkerLoads.delete(loadKey);
  });
  dirMarkerLoads.set(loadKey, load);
  return load;
}

export async function loadDirectoryMarkers(dir: string): Promise<DirectoryMarkers> {
  const resolvedDir = path.resolve(dir);
  const dirMtimeMs = await safeDirMtimeMs(resolvedDir);
  const cached = dirMarkerCache.get(resolvedDir);
  if (cached?.dirMtimeMs === dirMtimeMs) {
    touchDirMarker(resolvedDir, cached);
    return cached.markers;
  }
  return joinDirectoryMarkerLoad(resolvedDir, dirMtimeMs);
}

function walkCacheKey(startDir: string, markerKey: string): string {
  return `${path.resolve(startDir)}\0${markerKey}`;
}

async function walkStillFresh(
  dirMtimes: ReadonlyArray<{ dir: string; mtimeMs: number }>,
): Promise<boolean> {
  const current = await Promise.all(dirMtimes.map(({ dir }) => safeDirMtimeMs(dir)));
  return dirMtimes.every(({ mtimeMs }, index) => current[index] === mtimeMs);
}

interface NearestMatchWalk {
  startDir: string;
  cacheSuffix: string;
  matches: (markers: DirectoryMarkers) => Promise<boolean>;
  capMetadata: Record<string, LspDictionaryValue>;
  homeDir: string;
}

function storeWalk(
  key: string,
  found: string | undefined,
  dirMtimes: WalkCacheEntry["dirMtimes"],
): void {
  const entry: WalkCacheEntry = { dir: found, dirMtimes, lastUsedAt: Date.now() };
  walkCache.set(key, entry);
  touchWalk(key, entry);
  while (walkCache.size > TOPOLOGY_MAX_WALK_ENTRIES) {
    const victim = [...walkCache.entries()].sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim) break;
    deleteWalk(victim[0]);
  }
}

async function walkToNearestMatch(walk: NearestMatchWalk): Promise<string | undefined> {
  const { startDir, matches, capMetadata, homeDir } = walk;
  const epoch = topologyEpoch;
  const key = walkCacheKey(startDir, walk.cacheSuffix);
  const cached = walkCache.get(key);
  if (cached && (await walkStillFresh(cached.dirMtimes))) {
    if (walkCache.get(key) === cached) touchWalk(key, cached);
    return cached.dir;
  }

  const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
  let found: string | undefined;
  let depth = 0;
  for (const dir of walkUpDirs(startDir)) {
    if (isAtOrAboveHomeDir(dir, homeDir)) break;
    if (depth >= MAX_WALK_DEPTH) {
      logLatency({
        type: "phase",
        filePath: startDir,
        phase: "workspace-topology-walk-cap",
        durationMs: 0,
        metadata: { ...capMetadata, depth, homeDir },
      });
      break;
    }
    const markers = await loadDirectoryMarkers(dir);
    dirMtimes.push({ dir, mtimeMs: markers.dirMtimeMs });
    if (await matches(markers)) {
      found = dir;
      break;
    }
    depth += 1;
  }

  if (epoch === topologyEpoch) storeWalk(key, found, dirMtimes);
  return found;
}

export function findNearestDirWithMarker(
  startDir: string,
  markerKey: keyof Omit<DirectoryMarkers, "dir" | "dirMtimeMs" | "entryNames" | "entryFileNames">,
  homeDir: string = os.homedir(),
): Promise<string | undefined> {
  return walkToNearestMatch({
    startDir,
    cacheSuffix: markerKey,
    matches: (markers) => Promise.resolve(Boolean(markers[markerKey])),
    capMetadata: { markerKey },
    homeDir,
  });
}

function hasBasenameMarker(markers: DirectoryMarkers, basename: string): Promise<boolean> {
  if (basename.includes("/") || basename.includes("\\")) {
    return pathExists(path.join(markers.dir, basename));
  }
  if (basename.includes("*")) {
    return Promise.resolve(
      [...markers.entryFileNames].some((entryName) => nameMatchesMarkerGlob(entryName, basename)),
    );
  }
  return Promise.resolve(markers.entryNames.has(basename));
}

async function hasAnyBasenameMarker(
  markers: DirectoryMarkers,
  basenames: readonly string[],
): Promise<boolean> {
  for (const basename of basenames) {
    if (await hasBasenameMarker(markers, basename)) return true;
  }
  return false;
}

export function findNearestDirWithAnyBasename(
  startDir: string,
  basenames: readonly string[],
  homeDir: string = os.homedir(),
): Promise<string | undefined> {
  if (basenames.length === 0) return Promise.resolve(undefined);
  return walkToNearestMatch({
    startDir,
    cacheSuffix: `any:${basenames.join(String.fromCodePoint(1))}`,
    matches: (markers) => hasAnyBasenameMarker(markers, basenames),
    capMetadata: { basenames },
    homeDir,
  });
}

export function findGoverningTsconfigDir(
  startDir: string,
  homeDir: string = os.homedir(),
): Promise<string | undefined> {
  return findNearestDirWithMarker(startDir, "tsconfigPath", homeDir);
}

export interface WorkspaceManifestMarkers {
  hasPnpmWorkspaceYaml: boolean;
  hasGoWork: boolean;
  hasCargoToml: boolean;
  hasPackageJson: boolean;
}

export async function loadWorkspaceManifestMarkers(dir: string): Promise<WorkspaceManifestMarkers> {
  const markers = await loadDirectoryMarkers(dir);
  return {
    hasPnpmWorkspaceYaml: markers.pnpmWorkspaceYamlPath !== undefined,
    hasGoWork: markers.goWorkPath !== undefined,
    hasCargoToml: markers.cargoTomlPath !== undefined,
    hasPackageJson: markers.packageJsonPath !== undefined,
  };
}
