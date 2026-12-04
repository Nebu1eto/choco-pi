import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type BoundaryValue, isBoundaryValue, isString } from "./runtime-values.ts";

const execFileAsync = promisify(execFile);
const GIT_COMMAND_TIMEOUT_MS = 2_000;

export type GitOperationState =
  | "REBASING"
  | "MERGING"
  | "CHERRY-PICKING"
  | "REVERTING"
  | "BISECTING";

export type GitCommitInfo = {
  oid: string | null;
  detached: boolean;
  tag: string | null;
};

export type GitMetricsInfo = {
  added: number;
  deleted: number;
};

export type GitStatusSummary = {
  branch?: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  conflicted: number;
  untracked: number;
  stashed: number;
  modified: number;
  staged: number;
  renamed: number;
  deleted: number;
  typechanged: number;
  gitState?: GitOperationState;
  gitStateLabel?: string;
  commit?: GitCommitInfo;
  metrics?: GitMetricsInfo | null;
};

export type GitReadResult =
  | { kind: "ok"; status: GitStatusSummary }
  | { kind: "not_a_repo" }
  | { kind: "error" };

export type GitStatePaths = {
  rebaseMerge?: string;
  rebaseApply?: string;
  mergeHead?: string;
  cherryPickHead?: string;
  revertHead?: string;
  bisectLog?: string;
  rebaseMsgnum?: string;
  rebaseEnd?: string;
};

export function emptyGitStatus(): GitStatusSummary {
  return {
    branch: undefined,
    dirty: false,
    ahead: 0,
    behind: 0,
    conflicted: 0,
    untracked: 0,
    stashed: 0,
    modified: 0,
    staged: 0,
    renamed: 0,
    deleted: 0,
    typechanged: 0,
    gitState: undefined,
    gitStateLabel: undefined,
    commit: undefined,
    metrics: undefined,
  };
}

type GitChangeCounter = "renamed" | "deleted" | "typechanged" | "modified";

type BranchHeader = { oid: string | null; sawBranchHead: boolean; detached: boolean };

const INDEX_CHANGE_COUNTERS = new Map<string, GitChangeCounter>([
  ["R", "renamed"],
  ["D", "deleted"],
  ["T", "typechanged"],
]);

const WORKTREE_CHANGE_COUNTERS = new Map<string, GitChangeCounter>([
  ["M", "modified"],
  ["D", "deleted"],
  ["T", "typechanged"],
]);

function applyBranchHead(line: string, status: GitStatusSummary, header: BranchHeader): void {
  header.sawBranchHead = true;
  const branch = line.slice("# branch.head ".length).trim();
  if (branch === "(detached)") {
    header.detached = true;
    status.branch = undefined;
    return;
  }
  if (branch) status.branch = branch;
}

function applyAheadBehind(line: string, status: GitStatusSummary): void {
  const match = /\+(\d+)\s+-(\d+)/.exec(line);
  if (!match) return;
  status.ahead = Number(match[1] ?? 0);
  status.behind = Number(match[2] ?? 0);
}

function applyHeaderLine(line: string, status: GitStatusSummary, header: BranchHeader): boolean {
  if (line.startsWith("# branch.oid ")) {
    const value = line.slice("# branch.oid ".length).trim();
    if (value && value !== "(initial)") header.oid = value;
    return true;
  }
  if (line.startsWith("# branch.head ")) {
    applyBranchHead(line, status, header);
    return true;
  }
  if (line.startsWith("# branch.ab ")) {
    applyAheadBehind(line, status);
    return true;
  }
  return line.startsWith("#");
}

function countIndexChange(status: GitStatusSummary, code: string): void {
  const counter = INDEX_CHANGE_COUNTERS.get(code);
  if (counter) status[counter] += 1;
  else if (code !== "." && code !== " ") status.staged += 1;
}

function countWorktreeChange(status: GitStatusSummary, code: string): void {
  const counter = WORKTREE_CHANGE_COUNTERS.get(code);
  if (counter) status[counter] += 1;
}

function applyEntryLine(line: string, status: GitStatusSummary): void {
  status.dirty = true;
  if (line.startsWith("? ")) {
    status.untracked += 1;
    return;
  }
  if (line.startsWith("u ")) {
    status.conflicted += 1;
    return;
  }
  if (!(line.startsWith("1 ") || line.startsWith("2 "))) return;
  const xy = line.split(" ")[1] ?? "..";
  countIndexChange(status, xy[0] ?? ".");
  countWorktreeChange(status, xy[1] ?? ".");
}

export function parseGitStatusPorcelain(stdoutText: string, stashCount: number): GitStatusSummary {
  const status = emptyGitStatus();
  status.stashed = stashCount;
  const header: BranchHeader = { oid: null, sawBranchHead: false, detached: false };

  for (const line of stdoutText.split(/\r?\n/)) {
    if (!line || applyHeaderLine(line, status, header)) continue;
    applyEntryLine(line, status);
  }

  if (header.sawBranchHead) {
    status.commit = { oid: header.oid, detached: header.detached, tag: null };
  }

  return status;
}

export function parseGitNumstat(stdoutText: string): GitMetricsInfo {
  let added = 0;
  let deleted = 0;
  for (const line of stdoutText.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const a = parts[0];
    const d = parts[1];
    if (a === "-" || d === "-") continue;
    const na = Number(a);
    const nd = Number(d);
    if (!Number.isFinite(na) || !Number.isFinite(nd)) continue;
    if (na < 0 || nd < 0) continue;
    added += na;
    deleted += nd;
  }
  return { added, deleted };
}

function readOptionalText(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

export type GitStateDetection = {
  gitState?: GitOperationState;
  gitStateLabel?: string;
};

export function detectGitState(paths: GitStatePaths): GitStateDetection {
  if (paths.rebaseMerge || paths.rebaseApply) {
    const msgnum = readOptionalText(paths.rebaseMsgnum);
    const end = readOptionalText(paths.rebaseEnd);
    if (msgnum && end) {
      return { gitState: "REBASING", gitStateLabel: `REBASING ${msgnum}/${end}` };
    }
    return { gitState: "REBASING", gitStateLabel: "REBASING" };
  }
  if (paths.mergeHead) return { gitState: "MERGING", gitStateLabel: "MERGING" };
  if (paths.cherryPickHead) {
    return { gitState: "CHERRY-PICKING", gitStateLabel: "CHERRY-PICKING" };
  }
  if (paths.revertHead) return { gitState: "REVERTING", gitStateLabel: "REVERTING" };
  if (paths.bisectLog) return { gitState: "BISECTING", gitStateLabel: "BISECTING" };
  return {};
}

async function resolveGitPath(cwd: string, pathSpec: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-path", pathSpec], {
      cwd,
      timeout: GIT_COMMAND_TIMEOUT_MS,
    });
    const resolved = (isString(stdout) ? stdout : String(stdout)).trim();
    if (!resolved) return undefined;
    return resolved.startsWith("/") ? resolved : join(cwd, resolved);
  } catch {
    return undefined;
  }
}

async function readGitOperationState(cwd: string): Promise<{
  gitState?: GitOperationState;
  gitStateLabel?: string;
}> {
  const [rebaseMerge, rebaseApply, mergeHead, cherryPickHead, revertHead, bisectLog] =
    await Promise.all([
      resolveGitPath(cwd, "rebase-merge"),
      resolveGitPath(cwd, "rebase-apply"),
      resolveGitPath(cwd, "MERGE_HEAD"),
      resolveGitPath(cwd, "CHERRY_PICK_HEAD"),
      resolveGitPath(cwd, "REVERT_HEAD"),
      resolveGitPath(cwd, "BISECT_LOG"),
    ]);

  const existing = (path: string | undefined) => (path && existsSync(path) ? path : undefined);
  const rebaseDir = existing(rebaseMerge) ?? existing(rebaseApply);

  return detectGitState({
    rebaseMerge: existing(rebaseMerge),
    rebaseApply: existing(rebaseApply),
    mergeHead: existing(mergeHead),
    cherryPickHead: existing(cherryPickHead),
    revertHead: existing(revertHead),
    bisectLog: existing(bisectLog),
    rebaseMsgnum: rebaseDir ? join(rebaseDir, "msgnum") : undefined,
    rebaseEnd: rebaseDir ? join(rebaseDir, "end") : undefined,
  });
}

function gitErrorText(error: BoundaryValue): string {
  if (isString(error)) return error;
  if (!(error instanceof Error)) return "";
  const stderr = "stderr" in error && isBoundaryValue(error.stderr) ? stderrText(error.stderr) : "";
  return `${error.message}\n${stderr}`;
}

function isNotARepoError(error: BoundaryValue): boolean {
  return /not a git repository|outside repository|not a git repo/i.test(gitErrorText(error));
}

function stderrText(stderr: BoundaryValue): string {
  if (isString(stderr)) return stderr;
  if (Buffer.isBuffer(stderr)) return stderr.toString();
  return "";
}

export type ReadGitStatusOptions = {
  readExactTag?: boolean;
  readMetrics?: boolean;
  ignoreSubmodules?: boolean;
};

function runGit(cwd: string, args: string[]) {
  return execFileAsync("git", args, { cwd, timeout: GIT_COMMAND_TIMEOUT_MS });
}

function outputText(output: string | Buffer): string {
  return isString(output) ? output : String(output);
}

function readOptionalGitOutput(cwd: string, args: string[]): Promise<string> {
  return runGit(cwd, args).then(
    (result) => outputText(result.stdout),
    () => "",
  );
}

function numstatArgs(options: ReadGitStatusOptions): string[] {
  const args = ["diff", "HEAD", "--numstat"];
  if (options.ignoreSubmodules) args.push("--ignore-submodules=all");
  return args;
}

function countStashEntries(stashStdout: string): number {
  return stashStdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

async function readRepositoryStatus(
  cwd: string,
  options: ReadGitStatusOptions,
): Promise<GitStatusSummary> {
  const readMetrics = options.readMetrics === true;
  const [statusStdout, stashStdout, tagStdout, metrics] = await Promise.all([
    runGit(cwd, ["status", "--porcelain=2", "--branch"]).then((result) =>
      outputText(result.stdout),
    ),
    readOptionalGitOutput(cwd, ["stash", "list"]),
    options.readExactTag === true
      ? readOptionalGitOutput(cwd, ["describe", "--tags", "--exact-match", "HEAD"])
      : Promise.resolve(""),
    readMetrics
      ? runGit(cwd, numstatArgs(options)).then(
          (result) => parseGitNumstat(outputText(result.stdout)),
          () => null,
        )
      : Promise.resolve(null),
  ]);
  const status = parseGitStatusPorcelain(statusStdout, countStashEntries(stashStdout));
  if (status.commit) status.commit = { ...status.commit, tag: tagStdout.trim() || null };
  if (readMetrics) status.metrics = metrics;
  const operation = await readGitOperationState(cwd);
  return { ...status, ...operation };
}

async function classifyGitFailure(cwd: string, failure: BoundaryValue): Promise<GitReadResult> {
  if (isNotARepoError(failure)) return { kind: "not_a_repo" };
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return outputText(stdout).trim() === "true" ? { kind: "error" } : { kind: "not_a_repo" };
  } catch (inner) {
    return isNotARepoError(inner) ? { kind: "not_a_repo" } : { kind: "error" };
  }
}

export async function readGitStatus(
  cwd: string,
  options: ReadGitStatusOptions = {},
): Promise<GitReadResult> {
  try {
    return { kind: "ok", status: await readRepositoryStatus(cwd, options) };
  } catch (error) {
    return classifyGitFailure(cwd, error);
  }
}
