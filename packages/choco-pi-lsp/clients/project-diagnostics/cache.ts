import { isProjectDiagnosticsDeltaReport, isProjectDiagnosticsSnapshot } from "./schemas.ts";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { getProjectDataDir, getProjectDataDirAsync } from "../file-utils.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "../atomic-write.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { readJsonCache, readJsonCacheAsync } from "../json-cache-read.ts";
import { MTIME_DRIFT_TOLERANCE_MS } from "../blocker-freshness.ts";
import type { LspBoundaryValue } from "../runtime-guards.ts";
import type { ProjectDiagnosticsDeltaReport, ProjectDiagnosticsSnapshot } from "./types.ts";

export const PROJECT_DIAGNOSTICS_CACHE_VERSION = 2;
const SNAPSHOT_CACHE_FILE = "project-diagnostics.json";
const DELTA_CACHE_FILE = "project-diagnostics-delta.json";

function cachePath(cwd: string, fileName: string): string {
  return path.join(getProjectDataDir(cwd), "cache", fileName);
}

async function cachePathAsync(cwd: string, fileName: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), "cache", fileName);
}

function parseSnapshot(parsed: LspBoundaryValue): ProjectDiagnosticsSnapshot | undefined {
  return isProjectDiagnosticsSnapshot(parsed) &&
    parsed.version === PROJECT_DIAGNOSTICS_CACHE_VERSION
    ? parsed
    : undefined;
}

function parseDeltaReport(parsed: LspBoundaryValue): ProjectDiagnosticsDeltaReport | undefined {
  return isProjectDiagnosticsDeltaReport(parsed) &&
    parsed.version === PROJECT_DIAGNOSTICS_CACHE_VERSION
    ? parsed
    : undefined;
}

async function writeCacheFile(
  cwd: string,
  fileName: string,
  value: ProjectDiagnosticsSnapshot | ProjectDiagnosticsDeltaReport,
): Promise<void> {
  const filePath = await cachePathAsync(cwd, fileName);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomicAsync(filePath, JSON.stringify(value, null, 2));
}

export function loadProjectDiagnosticsSnapshot(
  cwd: string,
): ProjectDiagnosticsSnapshot | undefined {
  return readJsonCache(cachePath(cwd, SNAPSHOT_CACHE_FILE), parseSnapshot);
}

export async function loadProjectDiagnosticsSnapshotAsync(
  cwd: string,
): Promise<ProjectDiagnosticsSnapshot | undefined> {
  return readJsonCacheAsync(await cachePathAsync(cwd, SNAPSHOT_CACHE_FILE), parseSnapshot);
}

export function saveProjectDiagnosticsSnapshot(
  cwd: string,
  snapshot: ProjectDiagnosticsSnapshot,
): void {
  const filePath = cachePath(cwd, SNAPSHOT_CACHE_FILE);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(snapshot, null, 2));
}

export function saveProjectDiagnosticsSnapshotAsync(
  cwd: string,
  snapshot: ProjectDiagnosticsSnapshot,
): Promise<void> {
  return writeCacheFile(cwd, SNAPSHOT_CACHE_FILE, snapshot);
}

export function loadProjectDiagnosticsDeltaReport(
  cwd: string,
): ProjectDiagnosticsDeltaReport | undefined {
  return readJsonCache(cachePath(cwd, DELTA_CACHE_FILE), parseDeltaReport);
}

export async function loadProjectDiagnosticsDeltaReportAsync(
  cwd: string,
): Promise<ProjectDiagnosticsDeltaReport | undefined> {
  return readJsonCacheAsync(await cachePathAsync(cwd, DELTA_CACHE_FILE), parseDeltaReport);
}

export function writeProjectDiagnosticsDeltaReport(
  cwd: string,
  report: ProjectDiagnosticsDeltaReport,
): void {
  const filePath = cachePath(cwd, DELTA_CACHE_FILE);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(report, null, 2));
}

export function writeProjectDiagnosticsDeltaReportAsync(
  cwd: string,
  report: ProjectDiagnosticsDeltaReport,
): Promise<void> {
  return writeCacheFile(cwd, DELTA_CACHE_FILE, report);
}

export function reconcileProjectDiagnosticsSnapshot(snapshot: ProjectDiagnosticsSnapshot) {
  const scannedAtMs = Date.parse(snapshot.scannedAt);
  if (!Number.isFinite(scannedAtMs)) return { snapshot, staleDropped: 0 };

  const staleByFile = new Map<string, boolean>();
  const isStale = (filePath: string): boolean => {
    const cached = staleByFile.get(filePath);
    if (cached !== undefined) return cached;
    let stale: boolean;
    try {
      stale = fs.statSync(filePath).mtimeMs > scannedAtMs + MTIME_DRIFT_TOLERANCE_MS;
    } catch {
      stale = true;
    }
    staleByFile.set(filePath, stale);
    return stale;
  };

  const kept = snapshot.diagnostics.filter((d) => !isStale(d.filePath));
  if (kept.length === snapshot.diagnostics.length) {
    return { snapshot, staleDropped: 0 };
  }
  const staleDropped = [...staleByFile.values()].filter(Boolean).length;
  return { snapshot: { ...snapshot, diagnostics: kept }, staleDropped };
}

export async function reconcileProjectDiagnosticsSnapshotAsync(
  snapshot: ProjectDiagnosticsSnapshot,
): Promise<{ snapshot: ProjectDiagnosticsSnapshot; staleDropped: number }> {
  const scannedAtMs = Date.parse(snapshot.scannedAt);
  if (!Number.isFinite(scannedAtMs)) return { snapshot, staleDropped: 0 };
  const filePaths = [...new Set(snapshot.diagnostics.map((d) => d.filePath))];
  const staleFlags = await mapBounded(filePaths, FS_FAN_OUT_LIMIT, async (filePath) => {
    try {
      return (await fsp.stat(filePath)).mtimeMs > scannedAtMs + MTIME_DRIFT_TOLERANCE_MS;
    } catch {
      return true;
    }
  });
  const staleByFile = new Map(filePaths.map((filePath, i) => [filePath, staleFlags[i]] as const));
  const kept = snapshot.diagnostics.filter((d) => !staleByFile.get(d.filePath));
  if (kept.length === snapshot.diagnostics.length) {
    return { snapshot, staleDropped: 0 };
  }
  const staleDropped = staleFlags.filter(Boolean).length;
  return { snapshot: { ...snapshot, diagnostics: kept }, staleDropped };
}
