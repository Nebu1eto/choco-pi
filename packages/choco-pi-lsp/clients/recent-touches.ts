import { compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { FS_FAN_OUT_LIMIT, filterBounded, mapBounded } from "./bounded-map.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { pathExists } from "./path-exists.ts";
import { normalizeFilePathAsync, normalizeFilePathLexical } from "./path-utils.ts";
import { finite, isObjectRecord, type LspBoundaryValue } from "./runtime-guards.ts";

export const RECENT_TOUCHES_MAX_ENTRIES = 50;
export const RECENT_TOUCHES_FRESHNESS_MS = 15 * 60 * 1000;

export type RecentTouchReason = "autofix" | "format";

export interface RecentTouchEntry {
  path: string;
  reason: RecentTouchReason;
  ts: number;
  pid: number;
  sessionId?: string;
}

interface RecentTouchesFile {
  entries: RecentTouchEntry[];
}

const RecentTouchEntrySchema = obj(
  {
    path: str(),
    reason: oneOf(["autofix", "format"]),
    ts: finite(),
    pid: finite(),
    sessionId: opt(str()),
  },
  { open: true },
);
const isRecentTouchEntry = compile(RecentTouchEntrySchema).check;

const RECENT_TOUCHES_FILE = "recent-touches.json";

async function recentTouchesPath(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), RECENT_TOUCHES_FILE);
}

let _enabledCache: boolean | undefined;

export function isRecentTouchesEnabled(): boolean {
  _enabledCache ??= process.env.CHOCO_PI_LSP_AGENT_NUDGE !== "0";
  return _enabledCache;
}

export function _resetRecentTouchesForTests(): void {
  _enabledCache = undefined;
  _lastSeenMtimeMs = undefined;
  _lastConsumedCursor.clear();
}

async function readRecentTouchesAsync(cwd: string): Promise<RecentTouchesFile> {
  try {
    const raw = await fs.promises.readFile(await recentTouchesPath(cwd), "utf-8");
    const parsed: LspBoundaryValue = JSON.parse(raw);
    if (isObjectRecord(parsed) && Array.isArray(parsed.entries)) {
      const entries: LspBoundaryValue[] = parsed.entries;
      return { entries: entries.filter((entry) => isRecentTouchEntry(entry)) };
    }
    return { entries: [] };
  } catch {
    return { entries: [] };
  }
}

async function writeRecentTouchesAsync(cwd: string, file: RecentTouchesFile): Promise<void> {
  const dir = await getProjectDataDirAsync(cwd);
  const target = path.join(dir, RECENT_TOUCHES_FILE);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
  } catch {
    return;
  }
  await writeFileAtomicAsync(target, JSON.stringify(file));
}

export interface AppendRecentTouchesArgs {
  cwd: string;
  reason: RecentTouchReason;
  paths: string[];
  sessionId?: string;
}

export async function appendRecentTouches(args: AppendRecentTouchesArgs): Promise<void> {
  if (!isRecentTouchesEnabled()) return;
  if (args.paths.length === 0) return;
  const now = Date.now();
  const pid = process.pid;
  const normalizedPaths = await mapBounded(args.paths, FS_FAN_OUT_LIMIT, normalizeFilePathAsync);
  const newEntries: RecentTouchEntry[] = normalizedPaths.map((normalizedPath) => ({
    path: normalizedPath,
    reason: args.reason,
    ts: now,
    pid,
    sessionId: args.sessionId,
  }));
  const file = await readRecentTouchesAsync(args.cwd);
  const merged = [...file.entries, ...newEntries];
  const capped =
    merged.length > RECENT_TOUCHES_MAX_ENTRIES
      ? merged.slice(merged.length - RECENT_TOUCHES_MAX_ENTRIES)
      : merged;
  await writeRecentTouchesAsync(args.cwd, { entries: capped });
}

function isForeignFreshEntry(
  entry: RecentTouchEntry,
  selfPid: number,
  now: number,
  freshnessMs: number,
): boolean {
  if (entry.pid === selfPid) return false;
  return now - entry.ts <= freshnessMs;
}

function keepExistingEntries(entries: RecentTouchEntry[]): Promise<RecentTouchEntry[]> {
  return filterBounded(entries, FS_FAN_OUT_LIMIT, (entry) => pathExists(entry.path));
}

export interface ReadCrossProcessTouchesForSessionStartArgs {
  cwd: string;
  selfPid?: number;
  now?: number;
  freshnessMs?: number;
}

export async function readCrossProcessTouchesForSessionStart(
  args: ReadCrossProcessTouchesForSessionStartArgs,
): Promise<RecentTouchEntry[]> {
  if (!isRecentTouchesEnabled()) return [];
  try {
    const selfPid = args.selfPid ?? process.pid;
    const now = args.now ?? Date.now();
    const freshnessMs = args.freshnessMs ?? RECENT_TOUCHES_FRESHNESS_MS;
    const file = await readRecentTouchesAsync(args.cwd);
    return await keepExistingEntries(
      file.entries.filter((e) => isForeignFreshEntry(e, selfPid, now, freshnessMs)),
    );
  } catch {
    return [];
  }
}

let _lastSeenMtimeMs: number | undefined;
const _lastConsumedCursor = new Map<string, number>();

export interface ReadCrossProcessTouchesForTurnStartArgs {
  cwd: string;
  selfPid?: number;
  now?: number;
  freshnessMs?: number;
}

export async function readCrossProcessTouchesForTurnStart(
  args: ReadCrossProcessTouchesForTurnStartArgs,
): Promise<RecentTouchEntry[]> {
  if (!isRecentTouchesEnabled()) return [];
  try {
    const target = await recentTouchesPath(args.cwd);
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.promises.stat(target)).mtimeMs;
    } catch {
      return [];
    }
    if (_lastSeenMtimeMs === mtimeMs) return [];
    _lastSeenMtimeMs = mtimeMs;

    const selfPid = args.selfPid ?? process.pid;
    const now = args.now ?? Date.now();
    const freshnessMs = args.freshnessMs ?? RECENT_TOUCHES_FRESHNESS_MS;
    const file = await readRecentTouchesAsync(args.cwd);
    const cursorKey = normalizeFilePathLexical(args.cwd);
    const cursor = _lastConsumedCursor.get(cursorKey) ?? 0;
    const candidates = file.entries.filter(
      (e) => e.ts > cursor && isForeignFreshEntry(e, selfPid, now, freshnessMs),
    );
    if (file.entries.length > 0) {
      const maxTs = file.entries.reduce((max, e) => Math.max(max, e.ts), -Infinity);
      _lastConsumedCursor.set(cursorKey, Math.max(cursor, maxTs));
    }
    return await keepExistingEntries(candidates);
  } catch {
    return [];
  }
}
