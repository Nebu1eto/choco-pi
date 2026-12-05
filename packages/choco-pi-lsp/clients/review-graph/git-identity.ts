import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { BoundedLruCache } from "../bounded-cache.ts";
import { normalizeFilePathAsync, walkUpDirs } from "../path-utils.ts";

export interface GitIdentity {
  headCommit: string;
  worktreeRoot: string;
}

interface ResolvedGitDir {
  gitDir: string;
  commonDir: string;
  worktreeRoot: string;
}

const _gitDirCache = new BoundedLruCache<string, ResolvedGitDir | null>(32);
const _gitDirLoads = new Map<string, Promise<ResolvedGitDir | null>>();

export function _resetGitIdentityCacheForTests(): void {
  _gitDirCache.clear();
  _gitDirLoads.clear();
}

function commonDirFrom(gitDir: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return gitDir;
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(gitDir, trimmed);
}

async function readCommonDirAsync(gitDir: string): Promise<string> {
  try {
    return commonDirFrom(gitDir, await readFile(path.join(gitDir, "commondir"), "utf-8"));
  } catch {
    return gitDir;
  }
}

function linkedGitDirFrom(dir: string, contents: string): string | null {
  const match = /^gitdir:\s*(.+)$/.exec(contents.trim());
  if (!match) return null;
  return path.isAbsolute(match[1]) ? match[1] : path.resolve(dir, match[1]);
}

async function resolveLinkedGitDirAsync(
  dir: string,
  gitPath: string,
): Promise<ResolvedGitDir | null> {
  try {
    const linkedGitDir = linkedGitDirFrom(dir, await readFile(gitPath, "utf-8"));
    if (!linkedGitDir || !(await stat(linkedGitDir)).isDirectory()) return null;
    return {
      gitDir: linkedGitDir,
      commonDir: await readCommonDirAsync(linkedGitDir),
      worktreeRoot: dir,
    };
  } catch {
    return null;
  }
}

async function statOrUndefinedAsync(gitPath: string): Promise<Stats | undefined> {
  try {
    return await stat(gitPath);
  } catch {
    return undefined;
  }
}

async function resolveGitDirAsync(cwd: string): Promise<ResolvedGitDir | null> {
  for (const dir of walkUpDirs(cwd)) {
    const gitPath = path.join(dir, ".git");
    const gitStat = await statOrUndefinedAsync(gitPath);
    if (!gitStat) continue;
    if (gitStat.isDirectory()) {
      return { gitDir: gitPath, commonDir: await readCommonDirAsync(gitPath), worktreeRoot: dir };
    }
    if (gitStat.isFile()) return resolveLinkedGitDirAsync(dir, gitPath);
    return null;
  }
  return null;
}

function gitDirCacheKeyAsync(cwd: string): Promise<string> {
  return normalizeFilePathAsync(path.resolve(cwd));
}

async function loadResolvedGitDir(cwd: string, key: string): Promise<ResolvedGitDir | null> {
  let resolved: ResolvedGitDir | null;
  try {
    resolved = await resolveGitDirAsync(cwd);
  } catch {
    resolved = null;
  }
  _gitDirCache.set(key, resolved);
  return resolved;
}

async function getResolvedGitDirAsync(cwd: string): Promise<ResolvedGitDir | null> {
  const key = await gitDirCacheKeyAsync(cwd);
  if (_gitDirCache.has(key)) return _gitDirCache.get(key) ?? null;
  const inFlight = _gitDirLoads.get(key);
  if (inFlight) return inFlight;
  const load = loadResolvedGitDir(cwd, key).finally(() => {
    if (_gitDirLoads.get(key) === load) _gitDirLoads.delete(key);
  });
  _gitDirLoads.set(key, load);
  return load;
}

function packedRefSha(packed: string, ref: string): string | null {
  for (const line of packed.split("\n")) {
    if (line.startsWith("#") || line.startsWith("^") || !line.trim()) continue;
    const [sha, packedRef] = line.trim().split(/\s+/, 2);
    if (packedRef === ref) return sha;
  }
  return null;
}

async function resolveRefToShaAsync(commonDir: string, ref: string): Promise<string | null> {
  try {
    const loose = (await readFile(path.join(commonDir, ref), "utf-8")).trim();
    if (loose) return loose;
  } catch {}
  try {
    return packedRefSha(await readFile(path.join(commonDir, "packed-refs"), "utf-8"), ref);
  } catch {
    return null;
  }
}

function headRefName(headRaw: string): string | undefined {
  return /^ref:\s*(.+)$/.exec(headRaw)?.[1].trim();
}

function detachedHeadCommit(headRaw: string): string | null {
  return /^[0-9a-f]{7,40}$/i.test(headRaw) ? headRaw : null;
}

async function gitIdentityFromAsync(
  resolved: ResolvedGitDir,
  headCommit: string | null,
): Promise<GitIdentity | undefined> {
  if (!headCommit) return undefined;
  return {
    headCommit,
    worktreeRoot: await normalizeFilePathAsync(resolved.worktreeRoot),
  };
}

export async function resolveGitIdentityAsync(cwd: string): Promise<GitIdentity | undefined> {
  try {
    const resolved = await getResolvedGitDirAsync(cwd);
    if (!resolved) return undefined;
    const headRaw = (await readFile(path.join(resolved.gitDir, "HEAD"), "utf-8")).trim();
    const ref = headRefName(headRaw);
    const headCommit =
      ref === undefined
        ? detachedHeadCommit(headRaw)
        : await resolveRefToShaAsync(resolved.commonDir, ref);
    return await gitIdentityFromAsync(resolved, headCommit);
  } catch {
    return undefined;
  }
}
