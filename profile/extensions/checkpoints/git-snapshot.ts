import { spawn, type ExecException } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  lstat,
  mkdtemp,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import {
  execFileCapture,
  execFileCaptureBuffer,
  isSpawnFailure,
  type CapturedExec,
} from "../lib/changes/git/exec.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { isNumber, isString, propertiesWhen, type RuntimeValue } from "../lib/runtime-values.ts";
import {
  isSameEntry,
  parseTreeEntries,
  planRestore,
  type RestorePlan,
  type TreeEntries,
} from "./restore-plan.ts";

const MAX_BUFFER = 128 * 1024 * 1024;

const FULL_CHECKOUT = ["-c", "core.sparseCheckout=false"];

type CheckpointFailureKind = "unsupported" | "transient" | "blocked";

export class CheckpointError extends Error {
  readonly kind: CheckpointFailureKind;

  constructor(kind: CheckpointFailureKind, message: string, cause?: RuntimeValue) {
    super(message, { cause });
    this.name = "CheckpointError";
    this.kind = kind;
  }
}

type GitRepository = {
  root: string;
  gitDir: string;
  indexFile: string;
};

export type GitSnapshot = {
  worktreeTree: string;
  indexTree?: string;
  indexBlob?: string;
  head?: string;
  commit?: string;
  ref?: string;
};

export type ChangeSummary = {
  added: number;
  deleted: number;
  files: number;
};

type GitEnvironment = NodeJS.ProcessEnv;

function identityEnvironment(indexFile?: string): GitEnvironment {
  const { GIT_INDEX_FILE: _inherited, ...ambient } = process.env;
  return {
    ...ambient,
    ...propertiesWhen(indexFile, () => ({ GIT_INDEX_FILE: indexFile })),
    GIT_AUTHOR_NAME: "choco-pi",
    GIT_AUTHOR_EMAIL: "checkpoint@choco-pi.local",
    GIT_COMMITTER_NAME: "choco-pi",
    GIT_COMMITTER_EMAIL: "checkpoint@choco-pi.local",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

function describeGitFailure(error: RuntimeValue): string {
  if (!(error instanceof Error)) return errorMessage(error);
  const stderr = "stderr" in error && isString(error.stderr) ? error.stderr.trim() : "";
  const detail = stderr || error.message;
  return (
    detail
      .split("\n")
      .find((line) => line.trim().length > 0)
      ?.trim() ?? detail
  );
}

function failureWithOutput<Output>(
  result: CapturedExec<Output>,
): (Error & ExecException) | undefined {
  const { error, stdout, stderr } = result;
  if (!error) return undefined;
  return Object.assign(error, { stdout, stderr });
}

function subcommand(args: readonly string[]): string {
  return args.find((argument, index) => argument !== "-c" && args[index - 1] !== "-c") ?? "";
}

async function git(cwd: string, args: readonly string[], environment?: GitEnvironment) {
  const result = await execFileCapture("git", args, {
    cwd,
    env: environment ?? identityEnvironment(),
    maxBuffer: MAX_BUFFER,
  });
  const failure = failureWithOutput(result);
  if (failure) {
    throw new CheckpointError(
      "transient",
      `git ${subcommand(args)} failed: ${describeGitFailure(failure)}`,
      failure,
    );
  }
  return result.stdout.trim();
}

async function gitBuffer(cwd: string, args: readonly string[]): Promise<Buffer> {
  const result = await execFileCaptureBuffer("git", args, { cwd, maxBuffer: MAX_BUFFER });
  const failure = failureWithOutput(result);
  if (failure) throw failure;
  return result.stdout;
}

async function optionalGit(
  cwd: string,
  args: readonly string[],
  environment?: GitEnvironment,
): Promise<string | undefined> {
  try {
    return await git(cwd, args, environment);
  } catch {
    return undefined;
  }
}

async function gitWithInput(
  cwd: string,
  args: readonly string[],
  input: string,
  environment?: GitEnvironment,
): Promise<string> {
  const { stdout, stderr, error } = await execFileCapture("git", args, {
    cwd,
    env: environment ?? identityEnvironment(),
    input,
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (!error) return stdout;
  if (isSpawnFailure(error)) throw error;
  const code = isNumber(error.code) ? error.code : null;
  throw new Error(stderr.trim() || `git ${subcommand(args)} exited with code ${code}`);
}

export async function openRepository(cwd: string): Promise<GitRepository> {
  let output: string;
  try {
    output = await git(cwd, ["rev-parse", "--show-toplevel", "--git-dir", "--git-path", "index"]);
  } catch (error) {
    throw new CheckpointError(
      "unsupported",
      `No Git repository with a working tree at ${cwd}.`,
      error,
    );
  }
  const [root, gitDir, indexFile] = output.split("\n").map((line) => line.trim());
  if (!root || !gitDir || !indexFile) {
    throw new CheckpointError("unsupported", `No Git repository with a working tree at ${cwd}.`);
  }
  return {
    root: path.resolve(cwd, root),
    gitDir: path.resolve(cwd, gitDir),
    indexFile: path.resolve(cwd, indexFile),
  };
}

async function withScratchDirectory<Result>(
  repository: GitRepository,
  prefix: string,
  run: (directory: string) => Promise<Result>,
): Promise<Result> {
  const directory = await mkdtemp(path.join(repository.gitDir, prefix));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function copyWithTimes(source: string, destination: string): Promise<void> {
  const { atime, mtime } = await stat(source);
  await copyFile(source, destination);
  await utimes(destination, atime, mtime);
}

async function copyIndexFile(repository: GitRepository, destination: string): Promise<boolean> {
  try {
    await copyWithTimes(repository.indexFile, destination);
    return true;
  } catch {
    return false;
  }
}

type IndexEntryFlags = {
  relativePath: string;
  oid: string;
  assumeUnchanged: boolean;
  skipWorktree: boolean;
};

async function flaggedIndexEntries(
  root: string,
  environment: GitEnvironment,
): Promise<IndexEntryFlags[]> {
  const listing = await gitWithInput(
    root,
    [...FULL_CHECKOUT, "ls-files", "-v", "-s", "-z"],
    "",
    environment,
  );
  const entries: IndexEntryFlags[] = [];
  for (const record of listing.split("\0")) {
    const separator = record.indexOf("\t");
    if (separator === -1) continue;
    const [tag = "", , oid = ""] = record.slice(0, separator).split(" ");
    const assumeUnchanged = tag !== tag.toUpperCase();
    const skipWorktree = tag.toUpperCase() === "S";
    if (!assumeUnchanged && !skipWorktree) continue;
    entries.push({
      relativePath: record.slice(separator + 1),
      oid,
      assumeUnchanged,
      skipWorktree,
    });
  }
  return entries;
}

async function filesOnDisk(root: string, relativePaths: readonly string[]): Promise<string[]> {
  const directories = new Map<string, boolean>([[".", true]]);
  const statPath = (relativePath: string) =>
    lstat(path.join(root, relativePath)).catch(() => undefined);
  const isDirectory = async (relativePath: string): Promise<boolean> => {
    const known = directories.get(relativePath);
    if (known !== undefined) return known;
    const found =
      (await isDirectory(path.posix.dirname(relativePath))) &&
      (await statPath(relativePath))?.isDirectory() === true;
    directories.set(relativePath, found);
    return found;
  };
  const present: string[] = [];
  for (const relativePath of relativePaths) {
    if (!(await isDirectory(path.posix.dirname(relativePath)))) continue;
    const stats = await statPath(relativePath);
    if (stats && !stats.isDirectory()) present.push(relativePath);
  }
  return present;
}

async function clearIndexFlag(
  root: string,
  option: string,
  relativePaths: readonly string[],
  environment: GitEnvironment,
): Promise<void> {
  if (relativePaths.length === 0) return;
  await gitWithInput(
    root,
    [...FULL_CHECKOUT, "update-index", option, "-z", "--stdin"],
    `${relativePaths.join("\0")}\0`,
    environment,
  );
}

async function exposeFlaggedFiles(root: string, environment: GitEnvironment): Promise<void> {
  const flagged = await flaggedIndexEntries(root, environment);
  const pathsWith = (flag: "assumeUnchanged" | "skipWorktree") =>
    flagged.filter((entry) => entry[flag]).map((entry) => entry.relativePath);
  await clearIndexFlag(root, "--no-assume-unchanged", pathsWith("assumeUnchanged"), environment);
  const present = await filesOnDisk(root, pathsWith("skipWorktree"));
  await clearIndexFlag(root, "--no-skip-worktree", present, environment);
}

export async function captureGitSnapshot(
  cwd: string,
  options: {
    ref: string;
    message: string;
    previous?: GitSnapshot;
  },
): Promise<GitSnapshot> {
  const repository = await openRepository(cwd);
  const { root } = repository;

  return withScratchDirectory(repository, "choco-pi-capture-", async (scratch) => {
    const stagedIndex = path.join(scratch, "staged");
    const worktreeIndex = path.join(scratch, "worktree");

    const hasIndex = await copyIndexFile(repository, stagedIndex);
    if (!hasIndex) await git(root, ["read-tree", "--empty"], identityEnvironment(stagedIndex));
    await copyWithTimes(stagedIndex, worktreeIndex);

    await exposeFlaggedFiles(root, identityEnvironment(worktreeIndex));
    await git(root, [...FULL_CHECKOUT, "add", "-A", "--", "."], identityEnvironment(worktreeIndex));
    const worktreeTree = await git(root, ["write-tree"], identityEnvironment(worktreeIndex));

    const indexTree = await optionalGit(root, ["write-tree"], identityEnvironment(stagedIndex));
    const indexBlob = await git(root, [
      "hash-object",
      "-w",
      "-t",
      "blob",
      "--no-filters",
      "--",
      stagedIndex,
    ]);
    const head = await optionalGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);

    const previous = options.previous;
    if (
      previous?.commit &&
      previous.worktreeTree === worktreeTree &&
      previous.indexBlob === indexBlob &&
      previous.head === head
    ) {
      return previous;
    }

    const metaTree = await writeMetadataTree(repository, scratch, indexBlob, indexTree);
    const metaCommit = await git(root, [
      "commit-tree",
      metaTree,
      "-m",
      "choco-pi checkpoint state",
    ]);
    const commit = await extendCheckpointChain(
      root,
      options.ref,
      worktreeTree,
      [metaCommit],
      options.message,
    );

    return {
      worktreeTree,
      ...propertiesWhen(indexTree, () => ({ indexTree })),
      indexBlob,
      ...propertiesWhen(head, () => ({ head })),
      commit,
      ref: options.ref,
    };
  });
}

async function refTip(root: string, ref: string): Promise<string | undefined> {
  return optionalGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

async function extendCheckpointChain(
  root: string,
  ref: string,
  tree: string,
  parents: readonly string[],
  message: string,
): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const parent = await refTip(root, ref);
    const allParents = [...parents, ...(parent ? [parent] : [])];
    const commit = await git(root, [
      "commit-tree",
      tree,
      ...allParents.flatMap((value) => ["-p", value]),
      "-m",
      message,
    ]);
    const swapped = await optionalGit(root, ["update-ref", ref, commit, parent ?? ""]);
    if (swapped !== undefined) return commit;
    const backoff = Math.min(100, 5 * 2 ** attempt);
    await new Promise((resolve) => setTimeout(resolve, Math.random() * backoff));
  }
  throw new CheckpointError(
    "transient",
    `Another process kept moving ${ref} while this checkpoint was being recorded.`,
  );
}

async function writeMetadataTree(
  repository: GitRepository,
  scratch: string,
  indexBlob: string,
  indexTree: string | undefined,
): Promise<string> {
  const metaIndex = path.join(scratch, "meta");
  const environment = identityEnvironment(metaIndex);
  await git(repository.root, ["read-tree", "--empty"], environment);
  if (indexTree) {
    await git(repository.root, ["read-tree", "--prefix=staged/", indexTree], environment);
  }
  await git(
    repository.root,
    ["update-index", "--add", "--cacheinfo", `100644,${indexBlob},index`],
    environment,
  );
  return git(repository.root, ["write-tree"], environment);
}

async function treePaths(root: string, tree: string): Promise<TreeEntries> {
  const stdout = await gitBuffer(root, ["ls-tree", "-r", "-z", tree]);
  return parseTreeEntries(stdout.toString("utf8"));
}

async function pruneEmptyDirectories(root: string, relativePath: string): Promise<void> {
  let directory = path.dirname(path.join(root, relativePath));
  while (directory.startsWith(root) && directory !== root) {
    const entries = await readdir(directory).catch(() => undefined);
    if (entries === undefined || entries.length > 0) return;
    const removed = await rmdir(directory).then(
      () => true,
      () => false,
    );
    if (!removed) return;
    directory = path.dirname(directory);
  }
}

async function removeEmptyDirectories(directory: string): Promise<void> {
  const stats = await lstat(directory).catch(() => undefined);
  if (!stats?.isDirectory()) return;
  for (const name of await readdir(directory)) {
    await removeEmptyDirectories(path.join(directory, name));
  }
  await rmdir(directory);
}

async function restoreIndexFile(repository: GitRepository, indexBlob: string): Promise<void> {
  const content = await gitBuffer(repository.root, ["cat-file", "blob", indexBlob]);
  const lockFile = `${repository.indexFile}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await writeFile(lockFile, content, { flag: "wx" });
      break;
    } catch (error) {
      if (attempt >= 20) {
        throw new CheckpointError(
          "transient",
          "Another Git process is holding the index lock; the index was left unchanged.",
          error,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  await rename(lockFile, repository.indexFile);
  await optionalGit(repository.root, ["update-index", "-q", "--refresh"]);
}

export type RestoreOutcome = {
  keptRepositories: readonly string[];
  keptFiles: readonly string[];
};

const LISTED_BLOCKERS = 5;

function listedPaths(paths: readonly string[]): string {
  const listed = paths.slice(0, LISTED_BLOCKERS).join(", ");
  const hidden = paths.length - LISTED_BLOCKERS;
  return hidden > 0 ? `${listed} and ${hidden} more` : listed;
}

const UNCHANGED_NOTICE = "No file was changed: ";

export function blockedReason(error: RuntimeValue): string {
  return errorMessage(error).replace(UNCHANGED_NOTICE, "");
}

function assertRestorable(plan: RestorePlan): void {
  if (plan.occupyingRepositories.length > 0) {
    throw new CheckpointError(
      "blocked",
      `${UNCHANGED_NOTICE}this checkpoint needs a change where a nested Git repository now is (${listedPaths(plan.occupyingRepositories)}). Move the repository elsewhere and try again.`,
    );
  }
  if (plan.uncapturedPaths.length > 0) {
    throw new CheckpointError(
      "blocked",
      `${UNCHANGED_NOTICE}rolling back would destroy content that no checkpoint holds, such as ignored files, text that a Git filter removes, or edits made during the rollback (${listedPaths(plan.uncapturedPaths)}). Move it elsewhere and try again.`,
    );
  }
}

function assertDecodableNames(current: TreeEntries, target: TreeEntries): void {
  const damaged = [...new Set([...current.keys(), ...target.keys()])].filter(
    (relativePath) =>
      relativePath.includes("\uFFFD") &&
      !isSameEntry(current.get(relativePath), target.get(relativePath)),
  );
  if (damaged.length === 0) return;
  throw new CheckpointError(
    "blocked",
    `${UNCHANGED_NOTICE}this checkpoint changes files whose names are not valid UTF-8 (${listedPaths(damaged)}).`,
  );
}

const NAME_UNSAFE_ON_STDIN = /^"|[\r\n]/;

async function hashFiles(root: string, relativePaths: readonly string[]): Promise<string[]> {
  const isNamed = (relativePath: string) => NAME_UNSAFE_ON_STDIN.test(relativePath);
  const listed = relativePaths.filter((relativePath) => !isNamed(relativePath));
  const named = relativePaths.filter(isNamed);
  const oids = new Map<string, string>();
  const record = (hashed: readonly string[], output: string): void => {
    for (const [index, oid] of output.trim().split("\n").entries()) {
      const relativePath = hashed[index];
      if (relativePath !== undefined) oids.set(relativePath, oid);
    }
  };
  if (listed.length > 0) {
    const input = `${listed.join("\n")}\n`;
    record(listed, await gitWithInput(root, ["hash-object", "--stdin-paths"], input));
  }
  if (named.length > 0) record(named, await git(root, ["hash-object", "--", ...named]));
  return relativePaths.map((relativePath) => oids.get(relativePath) ?? "");
}

const NO_FILTER_VALUES = ["unspecified", "unset"];

async function driversNamedLikeNoFilter(root: string): Promise<Set<string>> {
  const listing = await git(root, ["config", "--list", "--name-only", "-z"]);
  const keys = listing.split("\0");
  return new Set(
    NO_FILTER_VALUES.filter((name) => keys.some((key) => key.startsWith(`filter.${name}.`))),
  );
}

async function filterDrivers(
  root: string,
  relativePaths: readonly string[],
): Promise<Map<string, string>> {
  const output = await gitWithInput(
    root,
    ["check-attr", "-z", "--stdin", "filter"],
    `${relativePaths.join("\0")}\0`,
  );
  const fields = output.split("\0");
  const drivers = relativePaths.map((_relativePath, index) => fields[index * 3 + 2] ?? "");
  const isAmbiguous = (driver: string) => NO_FILTER_VALUES.includes(driver);
  const configured = drivers.some(isAmbiguous)
    ? await driversNamedLikeNoFilter(root)
    : new Set<string>();
  const filtered = new Map<string, string>();
  for (const [index, relativePath] of relativePaths.entries()) {
    const driver = drivers[index] ?? "";
    if (!isAmbiguous(driver) || configured.has(driver)) filtered.set(relativePath, driver);
  }
  return filtered;
}

function hashWithoutDriver(driver: string): string[] {
  const settings = ["clean=", "process=", "required=false"];
  return [...settings.flatMap((setting) => ["-c", `filter.${driver}.${setting}`]), "hash-object"];
}

async function checkoutOidWithoutDriver(
  root: string,
  relativePath: string,
  oid: string,
  driver: string,
): Promise<string | undefined> {
  const options = { cwd: root, env: identityEnvironment() };
  const checkout = spawn("git", ["cat-file", "--filters", `--path=${relativePath}`, oid], {
    ...options,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const hashing = spawn(
    "git",
    [...hashWithoutDriver(driver), "--stdin", `--path=${relativePath}`],
    { ...options, stdio: ["pipe", "pipe", "ignore"] },
  );
  const [hashed] = await Promise.allSettled([
    text(hashing.stdout),
    pipeline(checkout.stdout, hashing.stdin),
    once(checkout, "close"),
    once(hashing, "close"),
  ]);
  const succeeded = checkout.exitCode === 0 && hashing.exitCode === 0;
  return succeeded && hashed.status === "fulfilled" ? hashed.value.trim() : undefined;
}

async function differsOnlyByGitConversion(
  root: string,
  relativePath: string,
  oid: string,
  driver: string,
): Promise<boolean> {
  if (driver.includes("=")) return false;
  const written = await checkoutOidWithoutDriver(root, relativePath, oid, driver);
  if (written === undefined) return false;
  const onDisk = await optionalGit(root, [...hashWithoutDriver(driver), "--", relativePath]);
  return onDisk === written;
}

function checkoutBytes(
  root: string,
  relativePath: string,
  oid: string,
): Promise<Buffer | undefined> {
  return gitBuffer(root, ["cat-file", "--filters", `--path=${relativePath}`, oid]).catch(
    () => undefined,
  );
}

async function pathsLeftOutOfCheckout(
  repository: GitRepository,
  snapshot: GitSnapshot,
  entries: TreeEntries,
): Promise<Set<string>> {
  const { indexBlob } = snapshot;
  if (!indexBlob) return new Set();
  const content = await gitBuffer(repository.root, ["cat-file", "blob", indexBlob]);
  return withScratchDirectory(repository, "choco-pi-restore-", async (scratch) => {
    const indexFile = path.join(scratch, "index");
    await writeFile(indexFile, content);
    const flagged = await flaggedIndexEntries(repository.root, identityEnvironment(indexFile));
    return new Set(
      flagged
        .filter((entry) => entry.skipWorktree && entries.get(entry.relativePath)?.oid === entry.oid)
        .map((entry) => entry.relativePath),
    );
  });
}

type RestoreRequest = {
  target: GitSnapshot;
  current: GitSnapshot;
  keep: readonly string[];
  interrupted?: boolean;
};

async function planSnapshotRestore(
  repository: GitRepository,
  request: RestoreRequest,
): Promise<{ plan: RestorePlan; targetEntries: TreeEntries }> {
  const { root } = repository;
  const { target, current, keep, interrupted = false } = request;
  const [currentEntries, targetEntries] = await Promise.all([
    treePaths(root, current.worktreeTree),
    treePaths(root, target.worktreeTree),
  ]);
  assertDecodableNames(currentEntries, targetEntries);
  const plan = await planRestore({
    root,
    current: currentEntries,
    target: targetEntries,
    keep: new Set(keep),
    leftOut: await pathsLeftOutOfCheckout(repository, target, targetEntries),
    interrupted,
    hashFiles: (relativePaths) => hashFiles(root, relativePaths),
    checkoutBytes: (relativePath, oid) => checkoutBytes(root, relativePath, oid),
    filterDrivers: (relativePaths) => filterDrivers(root, relativePaths),
    differsOnlyByGitConversion: (relativePath, oid, driver) =>
      differsOnlyByGitConversion(root, relativePath, oid, driver),
  });
  assertRestorable(plan);
  return { plan, targetEntries };
}

async function treeOfWrites(
  root: string,
  plan: RestorePlan,
  targetEntries: TreeEntries,
  indexFile: string,
): Promise<string> {
  const environment = identityEnvironment(indexFile);
  await git(root, ["read-tree", "--empty"], environment);
  const records = plan.writes.flatMap((relativePath) => {
    const entry = targetEntries.get(relativePath);
    return entry ? [`${entry.mode} ${entry.oid}\t${relativePath}\0`] : [];
  });
  await gitWithInput(root, ["update-index", "-z", "--index-info"], records.join(""), environment);
  return git(root, ["write-tree"], environment);
}

async function applyRestorePlan(
  repository: GitRepository,
  target: GitSnapshot,
  plan: RestorePlan,
  targetEntries: TreeEntries,
): Promise<void> {
  const { root } = repository;
  await withScratchDirectory(repository, "choco-pi-restore-", async (scratch) => {
    const tree = await treeOfWrites(root, plan, targetEntries, path.join(scratch, "writes"));
    for (const relativePath of plan.deletions) {
      await rm(path.join(root, relativePath), { force: true });
      await pruneEmptyDirectories(root, relativePath);
    }
    for (const relativePath of plan.writes) {
      await removeEmptyDirectories(path.join(root, relativePath));
    }
    const environment = identityEnvironment(path.join(scratch, "checkout"));
    await git(root, ["read-tree", "--empty"], environment);
    await git(
      root,
      [...FULL_CHECKOUT, "read-tree", "--reset", "-u", "--no-recurse-submodules", tree],
      environment,
    );
  });

  if (target.indexBlob) {
    await restoreIndexFile(repository, target.indexBlob);
    return;
  }
  if (target.indexTree) {
    await git(root, ["read-tree", "--reset", target.indexTree], identityEnvironment());
  }
}

async function restoreFiles(
  repository: GitRepository,
  request: RestoreRequest,
): Promise<RestoreOutcome> {
  const { plan, targetEntries } = await planSnapshotRestore(repository, request);
  await applyRestorePlan(repository, request.target, plan, targetEntries);
  return { keptRepositories: plan.keptRepositories, keptFiles: plan.keptFiles };
}

export async function restoreSnapshotFiles(
  cwd: string,
  target: GitSnapshot,
  current: GitSnapshot,
  keep: readonly string[] = [],
): Promise<RestoreOutcome> {
  return restoreFiles(await openRepository(cwd), { target, current, keep });
}

export async function restoreGitSnapshot(
  cwd: string,
  target: GitSnapshot,
  safety: GitSnapshot,
  keep: readonly string[] = [],
): Promise<RestoreOutcome> {
  const repository = await openRepository(cwd);
  const request = { target, current: safety, keep };
  const { plan, targetEntries } = await planSnapshotRestore(repository, request);
  try {
    await applyRestorePlan(repository, target, plan, targetEntries);
  } catch (error) {
    const kept = [...keep, ...plan.keptFiles, ...plan.keptRepositories];
    try {
      await restoreFiles(repository, {
        target: safety,
        current: target,
        keep: kept,
        interrupted: true,
      });
    } catch (recoveryError) {
      throw new CheckpointError(
        "transient",
        `${errorMessage(error)} The files could not be put back: ${blockedReason(recoveryError)}`,
        new AggregateError([error, recoveryError]),
      );
    }
    throw error;
  }
  return { keptRepositories: plan.keptRepositories, keptFiles: plan.keptFiles };
}

export async function summarizeChanges(
  cwd: string,
  from: GitSnapshot,
  to: GitSnapshot,
): Promise<ChangeSummary> {
  const output = await git(cwd, [
    "diff",
    "--numstat",
    "--no-ext-diff",
    from.worktreeTree,
    to.worktreeTree,
  ]);
  let added = 0;
  let deleted = 0;
  let files = 0;
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [addedText, deletedText] = line.split("\t");
    files += 1;
    if (addedText !== "-") added += Number(addedText) || 0;
    if (deletedText !== "-") deleted += Number(deletedText) || 0;
  }
  return { added, deleted, files };
}

type HeadDrift = {
  commits: number;
};

export async function headDriftSince(
  cwd: string,
  snapshotHead: string | undefined,
): Promise<HeadDrift | undefined> {
  if (!snapshotHead) return undefined;
  const repository = await openRepository(cwd).catch(() => undefined);
  if (!repository) return undefined;
  const head = await optionalGit(repository.root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head || head === snapshotHead) return undefined;
  const counted = await optionalGit(repository.root, [
    "rev-list",
    "--count",
    `${snapshotHead}..HEAD`,
  ]);
  return { commits: Number(counted) || 0 };
}

const CHECKPOINT_REF_PREFIX = "refs/choco-pi/checkpoints";

export function sessionCheckpointRef(sessionId: string): string {
  const segment = sessionId.replaceAll(/[^A-Za-z0-9._-]/g, "-").slice(0, 128) || "session";
  return `${CHECKPOINT_REF_PREFIX}/${segment}`;
}

export type CheckpointAnchors = {
  commits: readonly string[];
  trees: readonly string[];
};

async function existingObjects(root: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const report = await gitWithInput(
    root,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    `${ids.join("\n")}\n`,
  ).catch(() => "");
  const alive = new Set<string>();
  for (const line of report.split("\n")) {
    const [name, type] = line.trim().split(" ");
    if (name && type && type !== "missing") alive.add(name);
  }
  return ids.filter((id) => alive.has(id));
}

export async function adoptCheckpoints(
  cwd: string,
  options: { ref: string; anchors: CheckpointAnchors },
): Promise<string | undefined> {
  const { commits, trees } = options.anchors;
  if (commits.length === 0 && trees.length === 0) return undefined;
  const repository = await openRepository(cwd);
  const { root } = repository;

  const liveCommits = await existingObjects(root, [...new Set(commits)]);
  const liveTrees = await existingObjects(root, [...new Set(trees)]);
  if (liveCommits.length === 0 && liveTrees.length === 0) return undefined;

  const tip = await refTip(root, options.ref);
  const minimal =
    liveCommits.length > 1
      ? ((
          await optionalGit(root, [
            "merge-base",
            "--independent",
            ...liveCommits,
            ...(tip ? [tip] : []),
          ])
        )
          ?.split("\n")
          .filter(Boolean) ?? liveCommits)
      : liveCommits;
  if (liveTrees.length === 0 && tip && minimal.length === 1 && minimal[0] === tip) return undefined;

  return withScratchDirectory(repository, "choco-pi-adopt-", async (scratch) => {
    const adoptedTree = await writeAdoptedTree(repository, scratch, liveTrees);
    return extendCheckpointChain(
      root,
      options.ref,
      adoptedTree,
      minimal.filter((commit) => commit !== tip),
      "choco-pi checkpoint adoption",
    );
  });
}

async function writeAdoptedTree(
  repository: GitRepository,
  scratch: string,
  trees: readonly string[],
): Promise<string> {
  if (trees.length === 0) {
    return (
      await gitWithInput(repository.root, ["hash-object", "-w", "-t", "tree", "--stdin"], "")
    ).trim();
  }
  const adoptIndex = path.join(scratch, "adopt");
  const environment = identityEnvironment(adoptIndex);
  await git(repository.root, ["read-tree", "--empty"], environment);
  for (const [position, tree] of trees.entries()) {
    await git(repository.root, ["read-tree", `--prefix=adopted/${position}/`, tree], environment);
  }
  return git(repository.root, ["write-tree"], environment);
}

const DEFAULT_RETENTION_DAYS = 14;
export const CHECKPOINT_RETENTION_ENV = "CHOCO_PI_CHECKPOINT_RETENTION_DAYS";

export function checkpointRetentionMs(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(environment[CHECKPOINT_RETENTION_ENV]);
  const days = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_RETENTION_DAYS;
  return days * 24 * 60 * 60 * 1000;
}

export async function pruneCheckpointRefs(
  cwd: string,
  options: { maxAgeMs: number; keepRef?: string },
): Promise<number> {
  const repository = await openRepository(cwd);
  const listing = await git(repository.root, [
    "for-each-ref",
    "--format=%(objectname) %(committerdate:unix) %(refname)",
    CHECKPOINT_REF_PREFIX,
  ]);
  if (!listing) return 0;

  const cutoff = (Date.now() - options.maxAgeMs) / 1000;
  const commands: string[] = [];
  for (const line of listing.split("\n")) {
    const separator = line.indexOf(" ");
    if (separator === -1) continue;
    const objectName = line.slice(0, separator);
    const rest = line.slice(separator + 1);
    const secondSeparator = rest.indexOf(" ");
    if (secondSeparator === -1) continue;
    const committed = Number(rest.slice(0, secondSeparator));
    const refName = rest.slice(secondSeparator + 1);
    if (!refName || refName === options.keepRef) continue;
    if (Number.isFinite(committed) && committed >= cutoff) continue;
    commands.push(`delete ${refName} ${objectName}`);
  }
  if (commands.length === 0) return 0;

  await gitWithInput(repository.root, ["update-ref", "--stdin"], `${commands.join("\n")}\n`);
  return commands.length;
}
