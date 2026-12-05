import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  readObjectProperty,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { normalizeMapKey } from "./path-utils.ts";

export type ProjectChangeSource =
  | "agent-write"
  | "agent-edit"
  | "format"
  | "autofix"
  | "partial-apply"
  | "lsp-edit"
  | "external";

export interface ProjectChangeRange {
  start: number;
  end: number;
}

export interface ProjectChangeEntry {
  seq: number;
  timestamp: string;
  sessionId: string;
  turnIndex: number;
  source: ProjectChangeSource;
  filePath: string;
  fileSeq: number;
  changedRange?: ProjectChangeRange;
}

const CHANGE_LOG_FILE = "change-log.jsonl";

export function getProjectChangeLogPath(cwd: string): string {
  return path.join(getProjectDataDir(cwd), CHANGE_LOG_FILE);
}

export async function getProjectChangeLogPathAsync(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), CHANGE_LOG_FILE);
}

const PROJECT_CHANGE_SOURCES: ReadonlySet<string> = new Set([
  "agent-write",
  "agent-edit",
  "format",
  "autofix",
  "partial-apply",
  "lsp-edit",
  "external",
]);

function isProjectChangeSource(value: string): value is ProjectChangeSource {
  return PROJECT_CHANGE_SOURCES.has(value);
}

function changedRangeOf(value: LspDictionaryValue): ProjectChangeRange | undefined {
  const start = readObjectProperty(value, "start");
  const end = readObjectProperty(value, "end");
  return isFiniteNumber(start) && isFiniteNumber(end) ? { start, end } : undefined;
}

function parseChangeLine(line: string): ProjectChangeEntry | undefined {
  let parsed: LspBoundaryValue;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObjectRecord(parsed)) return undefined;
  const { seq, fileSeq, filePath, source, timestamp, sessionId, turnIndex } = parsed;
  if (
    !isFiniteNumber(seq) ||
    !isFiniteNumber(fileSeq) ||
    !isString(filePath) ||
    !isString(source)
  ) {
    return undefined;
  }
  return {
    seq,
    timestamp: isString(timestamp) ? timestamp : new Date(0).toISOString(),
    sessionId: isString(sessionId) ? sessionId : "unknown",
    turnIndex: isFiniteNumber(turnIndex) ? turnIndex : 0,
    source: isProjectChangeSource(source) ? source : "external",
    filePath,
    fileSeq,
    changedRange: changedRangeOf(parsed.changedRange),
  };
}

export function readProjectChanges(cwd: string): ProjectChangeEntry[] {
  const logPath = getProjectChangeLogPath(cwd);
  try {
    return parseChangeLog(fs.readFileSync(logPath, "utf-8"));
  } catch {
    return [];
  }
}

export async function readProjectChangesAsync(cwd: string): Promise<ProjectChangeEntry[]> {
  try {
    const logPath = await getProjectChangeLogPathAsync(cwd);
    return parseChangeLog(await fs.promises.readFile(logPath, "utf-8"));
  } catch {
    return [];
  }
}

function parseChangeLog(content: string): ProjectChangeEntry[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseChangeLine)
    .filter((entry): entry is ProjectChangeEntry => Boolean(entry));
}

export async function readChangesSince(
  cwd: string,
  seq: number,
  maxEntries = 200,
): Promise<ProjectChangeEntry[]> {
  const limit = Math.max(1, maxEntries);
  return (await readProjectChangesAsync(cwd))
    .filter((entry) => entry.seq > seq)
    .sort((a, b) => a.seq - b.seq)
    .slice(-limit);
}

export interface ProjectSequenceIndex {
  projectSeq: number;
  fileSeqByPath: Map<string, number>;
}

export interface ProjectSequenceBase {
  projectSeq: number;
  fileSeqByPath: Iterable<readonly [string, number]>;
  sinceSeq: number;
}

let _sequenceFoldCountForTests = 0;
export function getSequenceFoldCountForTests(): number {
  return _sequenceFoldCountForTests;
}
export function resetSequenceFoldCountForTests(): void {
  _sequenceFoldCountForTests = 0;
}

function foldEntry(entry: ProjectChangeEntry, fileSeqByPath: Map<string, number>): void {
  _sequenceFoldCountForTests++;
  const key = normalizeMapKey(path.resolve(entry.filePath));
  fileSeqByPath.set(key, Math.max(fileSeqByPath.get(key) ?? 0, entry.fileSeq));
}

function fullReplay(entries: ProjectChangeEntry[]): ProjectSequenceIndex {
  let projectSeq = 0;
  const fileSeqByPath = new Map<string, number>();
  for (const entry of entries) {
    projectSeq = Math.max(projectSeq, entry.seq);
    foldEntry(entry, fileSeqByPath);
  }
  return { projectSeq, fileSeqByPath };
}

function partialReplay(
  entries: ProjectChangeEntry[],
  base: ProjectSequenceBase,
): ProjectSequenceIndex | null {
  let logMaxSeq = 0;
  for (const entry of entries) {
    if (entry.seq > logMaxSeq) logMaxSeq = entry.seq;
  }
  if (base.sinceSeq > logMaxSeq) return null;

  const fileSeqByPath = new Map<string, number>(base.fileSeqByPath);
  let projectSeq = Math.max(0, base.projectSeq);
  for (const entry of entries) {
    if (entry.seq <= base.sinceSeq) continue;
    projectSeq = Math.max(projectSeq, entry.seq);
    foldEntry(entry, fileSeqByPath);
  }
  return { projectSeq, fileSeqByPath };
}

export function readLatestProjectSequence(
  cwd: string,
  base?: ProjectSequenceBase,
): ProjectSequenceIndex {
  const entries = readProjectChanges(cwd);
  if (base) {
    const partial = partialReplay(entries, base);
    if (partial) return partial;
  }
  return fullReplay(entries);
}

export async function readLatestProjectSequenceAsync(
  cwd: string,
  base?: ProjectSequenceBase,
): Promise<ProjectSequenceIndex> {
  const entries = await readProjectChangesAsync(cwd);
  if (base) {
    const partial = partialReplay(entries, base);
    if (partial) return partial;
  }
  return fullReplay(entries);
}

export function appendProjectChange(cwd: string, entry: ProjectChangeEntry): void {
  const logPath = getProjectChangeLogPath(cwd);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf-8");
}

export async function appendProjectChangeAsync(
  cwd: string,
  entry: ProjectChangeEntry,
): Promise<void> {
  const logPath = await getProjectChangeLogPathAsync(cwd);
  await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
  await fs.promises.appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf-8");
}
