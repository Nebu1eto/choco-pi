import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import { errorMessage, stringValue } from "@choco-pi/shared/value-guards";
import { pathExists } from "./fs-async.ts";

const execFileAsync = promisify(execFile);
const SAVE_TIMEOUT_MS = 60_000;
const MAX_GIT_ERROR_CHARS = 500;

async function git(args: string[], cwd: string, timeout: number): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout, encoding: "utf8" });
  return stdout.trim();
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  baseSha: string;
  workPath: string;
  hookManaged?: boolean;
}

export async function adoptHookWorktree(
  cwd: string,
  worktreePath: string,
  agentId: string,
): Promise<WorktreeInfo | undefined> {
  try {
    if (!(await pathExists(worktreePath))) return undefined;
    const [baseSha, resolved] = await Promise.all([
      git(["rev-parse", "HEAD"], cwd, 5000),
      realpath(worktreePath),
    ]);
    return {
      path: resolved,
      workPath: resolved,
      branch: `pi-agent-${agentId}`,
      baseSha,
      hookManaged: true,
    };
  } catch {
    return undefined;
  }
}

let worktreeIsolationEnabled = true;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
  worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
  return worktreeIsolationEnabled;
}

export interface WorktreeCleanupResult {
  hasChanges: boolean;
  branch?: string;
  path?: string;
  retained?: true;
  error?: string;
}

export type WorktreeDisposition = "settle" | "retain";

export async function createWorktree(
  cwd: string,
  agentId: string,
): Promise<WorktreeInfo | undefined> {
  let baseSha: string;
  let subdir: string;
  try {
    await git(["rev-parse", "--is-inside-work-tree"], cwd, 5000);
    baseSha = await git(["rev-parse", "HEAD"], cwd, 5000);
    const topLevel = await git(["rev-parse", "--show-toplevel"], cwd, 5000);
    const [realTop, realCwd] = await Promise.all([realpath(topLevel), realpath(cwd)]);
    subdir = relative(realTop, realCwd);
  } catch {
    return undefined;
  }

  const branch = `pi-agent-${agentId}`;
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmpdir(), `pi-agent-${agentId}-${suffix}`);

  try {
    await git(["worktree", "add", "--detach", worktreePath, "HEAD"], cwd, 30000);
    return {
      path: worktreePath,
      branch,
      baseSha,
      workPath: subdir ? join(worktreePath, subdir) : worktreePath,
    };
  } catch {
    return undefined;
  }
}

export async function cleanupWorktree(
  cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
  disposition: WorktreeDisposition = "settle",
): Promise<WorktreeCleanupResult> {
  if (!(await pathExists(worktree.path))) {
    return { hasChanges: false };
  }

  if (disposition === "retain") {
    let hasChanges = true;
    try {
      hasChanges = (await git(["status", "--porcelain"], worktree.path, 10000)) !== "";
    } catch {}
    return { hasChanges, path: worktree.path, retained: true };
  }

  try {
    const status = await git(["status", "--porcelain"], worktree.path, 10000);

    if (status) {
      await git(["add", "-A"], worktree.path, SAVE_TIMEOUT_MS);
      const safeDesc = agentDescription.slice(0, 200);
      const commitMsg = `pi-agent: ${safeDesc}`;
      await git(
        ["-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "--no-verify", "-m", commitMsg],
        worktree.path,
        SAVE_TIMEOUT_MS,
      );
    } else {
      const currentSha = await git(["rev-parse", "HEAD"], worktree.path, 5000);

      if (currentSha === worktree.baseSha) {
        await removeWorktree(cwd, worktree.path);
        return { hasChanges: false };
      }
    }

    let branchName = worktree.branch;
    try {
      await git(["branch", branchName], worktree.path, 5000);
    } catch {
      branchName = `${worktree.branch}-${Date.now()}`;
      await git(["branch", branchName], worktree.path, 5000);
    }
    worktree.branch = branchName;

    await removeWorktree(cwd, worktree.path);

    return {
      hasChanges: true,
      branch: worktree.branch,
      path: worktree.path,
    };
  } catch (cause) {
    return {
      hasChanges: true,
      path: worktree.path,
      retained: true,
      error: describeGitFailure(cause),
    };
  }
}

function describeGitFailure(cause: unknown): string {
  const failure = isRuntimeRecord(cause) ? cause : {};
  const stderr = stringValue(failure.stderr)?.trim() ?? "";
  const detail = failure.killed === true ? `Git timed out. ${stderr}`.trim() : stderr;
  return (detail || errorMessage(cause)).slice(0, MAX_GIT_ERROR_CHARS);
}

export function unsavedWorktreeNotice(result: WorktreeCleanupResult): string | undefined {
  if (result.path === undefined || result.error === undefined) return undefined;
  return `\n\n---\nWork kept in worktree \`${result.path}\` because saving it to a branch failed. Commit it there and merge it, or run \`git worktree remove --force ${result.path}\` to discard it.\nGit error: ${result.error}`;
}

async function removeWorktree(cwd: string, worktreePath: string): Promise<void> {
  try {
    await git(["worktree", "remove", "--force", worktreePath], cwd, 10000);
  } catch {
    try {
      await git(["worktree", "prune"], cwd, 5000);
    } catch {}
  }
}

export async function pruneWorktrees(cwd: string): Promise<void> {
  try {
    await git(["worktree", "prune"], cwd, 5000);
  } catch {}
}
