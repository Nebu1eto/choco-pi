import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { getGlobalPiLensDir } from "./file-utils.ts";
import { getRegisteredLogFiles } from "./ndjson-logger.ts";
import { pathExists } from "./path-exists.ts";
import { pathsEqual } from "./path-utils.ts";

type CleanupOldLogsResultContract = { deleted: string[]; errors: string[] };
type RotateLogIfNeededResultContract = { rotated: boolean; newFile?: string };
type RunLogCleanupResultContract = {
  cleaned: number;
  rotated: number;
  report: string;
};
type LogFileSummary = { name: string; sizeMB: number; ageDays: number };
type GetLogStorageSummaryResultContract = {
  totalMB: number;
  files: LogFileSummary[];
};

const LOG_DIR = getGlobalPiLensDir();
const LOGS_SUBDIR = path.join(LOG_DIR, "logs");
const MS_PER_DAY = 1000 * 60 * 60 * 24;
const BYTES_PER_MB = 1024 * 1024;

export const ROTATED_BACKUP_RE = /(\.\d{4}-\d{2}-\d{2}T.*\.log|\.log\..+)$/;

export interface LogCleanupConfig {
  retentionDays: number;
  maxSizeMB: number;
}

export function getMaxLogSizeMB(): number {
  return Math.max(1, Number.parseInt(process.env.CHOCO_PI_LSP_MAX_LOG_SIZE_MB ?? "10", 10) || 10);
}

function getConfig(): LogCleanupConfig {
  return {
    retentionDays: Math.max(
      1,
      Number.parseInt(process.env.CHOCO_PI_LSP_LOG_RETENTION_DAYS ?? "7", 10) || 7,
    ),
    maxSizeMB: getMaxLogSizeMB(),
  };
}

function isUnrotatedLogName(entry: string): boolean {
  return entry.endsWith(".log") && !ROTATED_BACKUP_RE.test(entry);
}

function registeredLogNames(dir: string): Set<string> {
  const names = new Set<string>();
  for (const absPath of getRegisteredLogFiles()) {
    if (pathsEqual(path.dirname(absPath), dir)) {
      names.add(path.basename(absPath));
    }
  }
  return names;
}

function sortedLogNames(names: Set<string>): string[] {
  return [...names].sort((a, b) => a.localeCompare(b));
}

export async function getManagedLogFiles(dir: string = LOG_DIR): Promise<string[]> {
  const names = registeredLogNames(dir);
  try {
    for (const entry of await fs.readdir(dir)) {
      if (isUnrotatedLogName(entry)) names.add(entry);
    }
  } catch {}
  return sortedLogNames(names);
}

async function getFileAgeDays(filePath: string): Promise<number> {
  try {
    const stats = await fs.stat(filePath);
    return (Date.now() - stats.mtime.getTime()) / MS_PER_DAY;
  } catch {
    return 0;
  }
}

async function getFileSizeMB(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).size / BYTES_PER_MB;
  } catch {
    return 0;
  }
}

async function deleteExpiredLog(
  filePath: string,
  file: string,
  result: CleanupOldLogsResultContract,
): Promise<void> {
  try {
    await fs.unlink(filePath);
    result.deleted.push(file);
  } catch (err) {
    result.errors.push(`${file}: ${String(err)}`);
  }
}

async function deleteExpiredLogs(
  directory: string,
  files: readonly string[],
  maxAge: number,
  result: CleanupOldLogsResultContract,
): Promise<void> {
  const ages = await mapBounded(files, FS_FAN_OUT_LIMIT, (file) =>
    getFileAgeDays(path.join(directory, file)),
  );
  for (const [index, file] of files.entries()) {
    if ((ages[index] ?? 0) > maxAge)
      await deleteExpiredLog(path.join(directory, file), file, result);
  }
}

export async function cleanupOldLogs(
  directory: string,
  pattern: RegExp,
  retentionDays?: number,
): Promise<CleanupOldLogsResultContract> {
  const maxAge = retentionDays ?? getConfig().retentionDays;
  const result: CleanupOldLogsResultContract = { deleted: [], errors: [] };

  let files: string[];
  try {
    files = await fs.readdir(directory);
  } catch (err) {
    if (await pathExists(directory)) result.errors.push(`Directory read failed: ${String(err)}`);
    return result;
  }
  await deleteExpiredLogs(
    directory,
    files.filter((file) => pattern.test(file)),
    maxAge,
    result,
  );
  return result;
}

function rotationBackupFile(logFile: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = path.extname(logFile);
  const base = logFile.slice(0, -ext.length);
  return `${base}.${timestamp}${ext}`;
}

export async function rotateLogIfNeeded(
  logFile: string,
  maxSizeMB?: number,
): Promise<RotateLogIfNeededResultContract> {
  const maxSize = maxSizeMB ?? getConfig().maxSizeMB;
  if ((await getFileSizeMB(logFile)) < maxSize) {
    return { rotated: false };
  }

  try {
    const backupFile = rotationBackupFile(logFile);
    await fs.rename(logFile, backupFile);
    await fs.writeFile(logFile, "", "utf8");
    return { rotated: true, newFile: backupFile };
  } catch {
    return { rotated: false };
  }
}

function cleanupReport(
  config: LogCleanupConfig,
  dailyDeleted: number,
  rotatedDeleted: number,
  rotatedActive: number,
): string {
  const parts: string[] = [];
  if (dailyDeleted > 0) parts.push(`${dailyDeleted} daily logs`);
  if (rotatedDeleted > 0) parts.push(`${rotatedDeleted} rotated logs`);
  if (rotatedActive > 0) parts.push(`${rotatedActive} active logs rotated`);
  const limits = `(retention: ${config.retentionDays}d, maxSize: ${config.maxSizeMB}MB)`;
  return parts.length > 0
    ? `log_cleanup: removed ${parts.join(", ")} ${limits}`
    : `log_cleanup: no cleanup needed ${limits}`;
}

function reportCleanupErrors(
  dbg: ((msg: string) => void) | undefined,
  daily: CleanupOldLogsResultContract,
  rotated: CleanupOldLogsResultContract,
): void {
  if (daily.errors.length > 0 || rotated.errors.length > 0) {
    dbg?.(`log_cleanup errors: ${[...daily.errors, ...rotated.errors].join("; ")}`);
  }
}

function rotationMessage(logFile: string, newFile: string, sizeMB: number): string {
  return `log_cleanup: rotated ${path.basename(logFile)} (${sizeMB.toFixed(1)}MB) → ${path.basename(newFile)}`;
}

async function rotateManagedLogs(
  config: LogCleanupConfig,
  dbg: ((msg: string) => void) | undefined,
): Promise<number> {
  let rotated = 0;
  for (const name of await getManagedLogFiles()) {
    const logFile = path.join(LOG_DIR, name);
    const rotation = await rotateLogIfNeeded(logFile, config.maxSizeMB);
    if (!rotation.rotated) continue;
    rotated++;
    if (rotation.newFile) {
      dbg?.(rotationMessage(logFile, rotation.newFile, await getFileSizeMB(rotation.newFile)));
    }
  }
  return rotated;
}

export async function runLogCleanupAsync(
  dbg?: (msg: string) => void,
): Promise<RunLogCleanupResultContract> {
  const config = getConfig();
  const dailyLogs = await cleanupOldLogs(LOGS_SUBDIR, /\.jsonl$/, config.retentionDays);
  const rotatedLogs = await cleanupOldLogs(LOG_DIR, ROTATED_BACKUP_RE, config.retentionDays);
  const rotated = await rotateManagedLogs(config, dbg);
  const report = cleanupReport(
    config,
    dailyLogs.deleted.length,
    rotatedLogs.deleted.length,
    rotated,
  );
  reportCleanupErrors(dbg, dailyLogs, rotatedLogs);
  return {
    cleaned: dailyLogs.deleted.length + rotatedLogs.deleted.length,
    rotated,
    report,
  };
}

async function summarizeLogFile(name: string, filePath: string): Promise<LogFileSummary> {
  const [sizeMB, ageDays] = await Promise.all([getFileSizeMB(filePath), getFileAgeDays(filePath)]);
  return { name, sizeMB, ageDays };
}

async function summarizeInBatches(
  entries: readonly { name: string; filePath: string }[],
): Promise<LogFileSummary[]> {
  return mapBounded(entries, FS_FAN_OUT_LIMIT, (entry) =>
    summarizeLogFile(entry.name, entry.filePath),
  );
}

async function existingManagedLogEntries(): Promise<{ name: string; filePath: string }[]> {
  const entries: { name: string; filePath: string }[] = [];
  for (const name of await getManagedLogFiles()) {
    const filePath = path.join(LOG_DIR, name);
    if (await pathExists(filePath)) entries.push({ name, filePath });
  }
  return entries;
}

async function dailyLogEntries(): Promise<{ name: string; filePath: string }[]> {
  try {
    return (await fs.readdir(LOGS_SUBDIR))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => ({ name: `logs/${name}`, filePath: path.join(LOGS_SUBDIR, name) }));
  } catch {
    return [];
  }
}

export async function getLogStorageSummary(): Promise<GetLogStorageSummaryResultContract> {
  const files = [
    ...(await summarizeInBatches(await existingManagedLogEntries())),
    ...(await summarizeInBatches(await dailyLogEntries())),
  ];
  let totalMB = 0;
  for (const file of files) totalMB += file.sizeMB;
  return { totalMB, files };
}

function getFileAgeDaysSync(filePath: string): number {
  try {
    return (Date.now() - fsSync.statSync(filePath).mtime.getTime()) / MS_PER_DAY;
  } catch {
    return 0;
  }
}

function getFileSizeMBSync(filePath: string): number {
  try {
    return fsSync.statSync(filePath).size / BYTES_PER_MB;
  } catch {
    return 0;
  }
}

function cleanupOldLogsSync(
  directory: string,
  pattern: RegExp,
  maxAge: number,
): CleanupOldLogsResultContract {
  const result: CleanupOldLogsResultContract = { deleted: [], errors: [] };
  try {
    if (!fsSync.existsSync(directory)) return result;
    for (const file of fsSync.readdirSync(directory)) {
      if (!pattern.test(file)) continue;
      const filePath = path.join(directory, file);
      if (getFileAgeDaysSync(filePath) <= maxAge) continue;
      try {
        fsSync.unlinkSync(filePath);
        result.deleted.push(file);
      } catch (err) {
        result.errors.push(`${file}: ${String(err)}`);
      }
    }
  } catch (err) {
    result.errors.push(`Directory read failed: ${String(err)}`);
  }
  return result;
}

function addUnrotatedLogNamesSync(dir: string, names: Set<string>): void {
  if (!fsSync.existsSync(dir)) return;
  for (const entry of fsSync.readdirSync(dir)) {
    if (isUnrotatedLogName(entry)) names.add(entry);
  }
}

function getManagedLogFilesSync(): string[] {
  const names = registeredLogNames(LOG_DIR);
  try {
    addUnrotatedLogNamesSync(LOG_DIR, names);
  } catch {}
  return sortedLogNames(names);
}

function rotateLogIfNeededSync(logFile: string, maxSize: number): RotateLogIfNeededResultContract {
  if (getFileSizeMBSync(logFile) < maxSize) return { rotated: false };
  try {
    const backupFile = rotationBackupFile(logFile);
    fsSync.renameSync(logFile, backupFile);
    fsSync.writeFileSync(logFile, "", "utf8");
    return { rotated: true, newFile: backupFile };
  } catch {
    return { rotated: false };
  }
}

export function runLogCleanup(dbg?: (msg: string) => void): RunLogCleanupResultContract {
  const config = getConfig();
  const dailyLogs = cleanupOldLogsSync(LOGS_SUBDIR, /\.jsonl$/, config.retentionDays);
  const rotatedLogs = cleanupOldLogsSync(LOG_DIR, ROTATED_BACKUP_RE, config.retentionDays);
  let rotated = 0;
  for (const name of getManagedLogFilesSync()) {
    const logFile = path.join(LOG_DIR, name);
    const rotation = rotateLogIfNeededSync(logFile, config.maxSizeMB);
    if (!rotation.rotated) continue;
    rotated++;
    if (rotation.newFile) {
      dbg?.(rotationMessage(logFile, rotation.newFile, getFileSizeMBSync(rotation.newFile)));
    }
  }
  const report = cleanupReport(
    config,
    dailyLogs.deleted.length,
    rotatedLogs.deleted.length,
    rotated,
  );
  reportCleanupErrors(dbg, dailyLogs, rotatedLogs);
  return {
    cleaned: dailyLogs.deleted.length + rotatedLogs.deleted.length,
    rotated,
    report,
  };
}
