import type { Dirent } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { piAgentDir } from "@choco-pi/shared/pi-paths";
import { isBoundaryArray, isBoundaryRecord, isString, parseJsonLine } from "../boundary.ts";

export type PiSessionListItem = {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string | null;
  sessionFile: string;
};

const DEFAULT_TAIL_BYTES = 256 * 1024;
const DEFAULT_HEAD_BYTES = 64 * 1024;
const SESSION_METADATA_BYTES = 256 * 1024;

function getPiAgentDir(): string {
  return resolve(piAgentDir(process.env));
}

async function readSessionDirFromSettings(agentDir: string): Promise<string | null> {
  const settingsPath = join(agentDir, "settings.json");
  try {
    const raw = await readFile(settingsPath, "utf8");
    const data = parseJsonLine(raw);
    if (!isBoundaryRecord(data)) return null;

    const sessionDir = data.sessionDir;
    if (!isString(sessionDir) || !sessionDir.trim()) return null;

    return isAbsolute(sessionDir) ? sessionDir : resolve(agentDir, sessionDir);
  } catch {
    return null;
  }
}

export async function getPiSessionsDir(): Promise<string> {
  const agentDir = getPiAgentDir();
  return (await readSessionDirFromSettings(agentDir)) ?? join(agentDir, "sessions");
}

async function directoryEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function walkJsonlFiles(dir: string): Promise<string[]> {
  let files: string[] = [];
  for (const entry of await directoryEntries(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files = files.concat(await walkJsonlFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
  }
  return files;
}

async function listDirectJsonlFiles(dir: string): Promise<string[]> {
  const entries = await directoryEntries(dir);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => join(dir, entry.name));
}

async function readSlice(path: string, start: number, length: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readHead(path: string, headBytes = DEFAULT_HEAD_BYTES): Promise<string | null> {
  try {
    const head = await readSlice(path, 0, headBytes);
    return head.length > 0 ? head : null;
  } catch {
    return null;
  }
}

async function readFirstLine(path: string): Promise<string | null> {
  const head = await readHead(path);
  if (!head) return null;
  const idx = head.indexOf("\n");
  return idx === -1 ? head.trim() : head.slice(0, idx).trim();
}

async function readTail(path: string, tailBytes = DEFAULT_TAIL_BYTES): Promise<string> {
  const { size } = await stat(path);
  const start = Math.max(0, size - tailBytes);
  return readSlice(path, start, size - start);
}

type PiSessionHeader = { sessionId: string; cwd: string; parentSession: string | null };

function parseSessionHeader(firstLine: string): PiSessionHeader | null {
  const obj = parseJsonLine(firstLine);
  if (!isBoundaryRecord(obj) || obj.type !== "session") return null;
  const sessionId = isString(obj.id) ? obj.id : null;
  const cwd = isString(obj.cwd) ? obj.cwd : null;
  const parentSession = isString(obj.parentSession) ? obj.parentSession : null;
  if (!sessionId || !cwd || !isAbsolute(cwd)) return null;
  return { sessionId, cwd, parentSession };
}

function pickTitleFromTail(tail: string): string | null {
  const lines = tail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (isBoundaryRecord(obj) && obj.type === "session_info" && isString(obj.name)) {
      const name = obj.name.trim();
      if (name) return name;
    }
  }
  return null;
}

function lastSessionInfoName(head: string): string | null {
  let lastName: string | null = null;
  for (const line0 of head.split(/\r?\n/)) {
    const line = line0.trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (isBoundaryRecord(obj) && obj.type === "session_info" && isString(obj.name)) {
      const name = obj.name.trim();
      if (name) lastName = name;
    }
  }
  return lastName;
}

function firstSessionInfoName(head: string): string | null {
  for (const line0 of head.split(/\r?\n/)) {
    const line = line0.trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (isBoundaryRecord(obj) && obj.type === "session_info" && isString(obj.name)) {
      const name = obj.name.trim();
      if (name) return name;
    }
  }
  return null;
}

function pickUpdatedAtFromTail(tail: string): string | null {
  const lines = tail.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (!isBoundaryRecord(obj) || obj.type !== "message" || !isString(obj.timestamp)) continue;
    const d = new Date(obj.timestamp);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (!isBoundaryRecord(obj) || !isString(obj.timestamp)) continue;
    const d = new Date(obj.timestamp);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }

  return null;
}

function pickFallbackTitleFromHead(head: string): string | null {
  const lines = head.split(/\r?\n/);
  for (const line0 of lines) {
    const line = line0.trim();
    if (!line) continue;
    const obj = parseJsonLine(line);
    if (!isBoundaryRecord(obj) || obj.type !== "message" || !isBoundaryRecord(obj.message)) {
      continue;
    }
    if (obj.message.role !== "user") continue;
    const content = obj.message.content;
    if (isString(content)) return content.slice(0, 80);
    if (!isBoundaryArray(content)) continue;
    for (const entry of content) {
      if (isBoundaryRecord(entry) && entry.type === "text" && isString(entry.text) && entry.text) {
        return entry.text.slice(0, 80);
      }
    }
  }

  return null;
}

function encodedProjectDirectory(cwd: string): string {
  return `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
}

interface ResolvedProjectPath {
  resolved: string;
  real: string | null;
}

async function resolvedProjectPath(path: string): Promise<ResolvedProjectPath> {
  const resolved = resolve(path);
  try {
    return { resolved, real: await realpath(resolved) };
  } catch {
    return { resolved, real: null };
  }
}

async function projectPathsMatch(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([resolvedProjectPath(left), resolvedProjectPath(right)]);
  return a.real !== null && b.real !== null && a.real === b.real;
}

function isDirectProjectSessionFile(sessionsDir: string, file: string): boolean {
  const rel = relative(sessionsDir, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  return rel.split(/[/\\]/).length === 2;
}

function isSubagentSidechain(parentSession: string | null, firstName: string | null): boolean {
  return (
    parentSession !== null && firstName !== null && /^[^#\r\n]+#[0-9a-f]{5,8}$/i.test(firstName)
  );
}

export async function listPiSessions(cwd?: string): Promise<PiSessionListItem[]> {
  const sessionsDir = await getPiSessionsDir();
  const files = cwd
    ? await projectSessionFiles(sessionsDir, cwd)
    : await walkJsonlFiles(sessionsDir);

  const items: PiSessionListItem[] = [];
  for (const file of files) {
    const item = await sessionListItem(sessionsDir, file, cwd);
    if (item) items.push(item);
  }

  items.sort((a, b) => {
    const aa = a.updatedAt ?? "";
    const bb = b.updatedAt ?? "";
    return bb.localeCompare(aa);
  });

  return items;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function projectSessionFiles(sessionsDir: string, cwd: string): Promise<string[]> {
  const project = await resolvedProjectPath(cwd);
  const candidates = new Set([
    join(sessionsDir, encodedProjectDirectory(project.resolved)),
    ...(project.real ? [join(sessionsDir, encodedProjectDirectory(project.real))] : []),
  ]);
  let files: string[] = [];
  let foundCandidate = false;
  for (const candidate of candidates) {
    if (!(await isDirectory(candidate))) continue;
    foundCandidate = true;
    files = files.concat(await listDirectJsonlFiles(candidate));
  }
  return foundCandidate ? files : walkJsonlFiles(sessionsDir);
}

async function listableSessionHeader(
  sessionsDir: string,
  file: string,
  cwd: string | undefined,
): Promise<PiSessionHeader | undefined> {
  if (!isDirectProjectSessionFile(sessionsDir, file)) return undefined;
  const first = await readFirstLine(file);
  if (!first) return undefined;
  const header = parseSessionHeader(first);
  if (!header) return undefined;
  if (cwd && !(await projectPathsMatch(header.cwd, cwd))) return undefined;
  if (header.parentSession === null) return header;
  const metadata = await readHead(file, SESSION_METADATA_BYTES);
  const firstName = metadata === null ? null : firstSessionInfoName(metadata);
  if (isSubagentSidechain(header.parentSession, firstName)) return undefined;
  return header;
}

async function sessionListItem(
  sessionsDir: string,
  file: string,
  cwd: string | undefined,
): Promise<PiSessionListItem | undefined> {
  const header = await listableSessionHeader(sessionsDir, file, cwd);
  if (!header) return undefined;

  let updatedAt: string | null = null;
  let title: string | null = null;
  try {
    const tail = await readTail(file);
    title = pickTitleFromTail(tail);
    updatedAt = pickUpdatedAtFromTail(tail);
  } catch {}

  if (title === null || title === "") title = await headTitle(file);
  updatedAt ??= await fileModifiedAt(file);

  return {
    sessionId: header.sessionId,
    cwd: header.cwd,
    title,
    updatedAt,
    sessionFile: file,
  };
}

async function headTitle(file: string): Promise<string | null> {
  const metadata = await readHead(file, SESSION_METADATA_BYTES);
  if (metadata === null) return null;
  const named = lastSessionInfoName(metadata);
  return named === null || named === "" ? pickFallbackTitleFromHead(metadata) : named;
}

async function fileModifiedAt(file: string): Promise<string | null> {
  try {
    return (await stat(file)).mtime.toISOString();
  } catch {
    return null;
  }
}

export async function findPiSession(sessionId: string): Promise<PiSessionListItem | null> {
  const all = await listPiSessions();
  return all.find((s) => s.sessionId === sessionId) ?? null;
}

export async function findPiSessionFile(sessionId: string): Promise<string | null> {
  return (await findPiSession(sessionId))?.sessionFile ?? null;
}
