import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectIgnoreMatcher } from "./file-utils.ts";
import { isExcludedDirName } from "./excluded-dirs.ts";
import { isGeneratedArtifactDirectoryName } from "./generated-artifacts.ts";
import { createDeadline, yieldIfOverBudget } from "./cooperative-budget.ts";

export async function readDirEntriesSafeAsync(dirPath: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export interface DirWalkPolicy {
  ignoreMatcher: ProjectIgnoreMatcher;
  extraExcludeDirs?: string[];
  skipGeneratedArtifactDirs?: boolean;
  followSymlinks?: boolean;
}

export function shouldRecurseIntoDir(
  entry: fs.Dirent,
  fullPath: string,
  policy: DirWalkPolicy,
  onGeneratedDirSkip?: () => void,
): boolean {
  if (isExcludedDirName(entry.name, policy.extraExcludeDirs ?? [])) {
    return false;
  }
  if (policy.ignoreMatcher.isIgnored(fullPath, true)) return false;
  if (policy.skipGeneratedArtifactDirs === true && isGeneratedArtifactDirectoryName(entry.name)) {
    onGeneratedDirSkip?.();
    return false;
  }
  if (policy.followSymlinks !== true && entry.isSymbolicLink()) return false;
  return true;
}

export type WalkDisposition = "recurse" | "skip" | "stop";

export type WalkVisitor = (
  entry: fs.Dirent,
  fullPath: string,
) => WalkDisposition | Promise<WalkDisposition>;

export interface StackWalkOptions {
  shouldStop?: () => boolean;
}

export interface AsyncStackWalkOptions extends StackWalkOptions {
  budgetMs?: number;
  beforeWalk?: () => Promise<void>;
  enterDirectory?: (dir: string) => Promise<void>;
}

type StackDirectoryOutcome = { stopped: true } | { stopped: false; subDirs: string[] };

async function visitStackDirectory(
  dir: string,
  visit: WalkVisitor,
  opts: AsyncStackWalkOptions,
  deadline: ReturnType<typeof createDeadline>,
): Promise<StackDirectoryOutcome> {
  await opts.enterDirectory?.(dir);
  const entries = await readDirEntriesSafeAsync(dir);
  deadline.reset();
  const subDirs: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const disposition = await visit(entry, fullPath);
    if (disposition === "stop") return { stopped: true };
    if (disposition === "recurse") subDirs.push(fullPath);
    if (deadline.expired()) await yieldIfOverBudget(deadline);
  }
  return { stopped: false, subDirs };
}

export async function walkTreeStackAsync(
  rootDir: string,
  visit: WalkVisitor,
  opts: AsyncStackWalkOptions,
): Promise<boolean> {
  await opts.beforeWalk?.();
  const deadline = createDeadline(opts.budgetMs ?? 8);
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    if (opts.shouldStop?.()) return false;
    const dir = stack.pop();
    if (dir === undefined) continue;
    const outcome = await visitStackDirectory(dir, visit, opts, deadline);
    if (outcome.stopped) return true;
    for (let i = outcome.subDirs.length - 1; i >= 0; i--) stack.push(outcome.subDirs[i]);
  }
  return false;
}

export async function walkTreeRecursiveAsync(
  rootDir: string,
  visit: WalkVisitor,
  enterDirectory?: (dir: string) => Promise<void>,
): Promise<boolean> {
  async function scan(currentDir: string): Promise<boolean> {
    await enterDirectory?.(currentDir);
    for (const entry of await readDirEntriesSafeAsync(currentDir)) {
      const fullPath = path.join(currentDir, entry.name);
      const disposition = await visit(entry, fullPath);
      if (disposition === "stop") return true;
      if (disposition === "recurse" && (await scan(fullPath))) return true;
    }
    return false;
  }
  return scan(rootDir);
}
