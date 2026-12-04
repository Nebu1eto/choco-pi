import { join } from "node:path";
import type { DiffClock } from "../lib/changes/git/clock.ts";
import { createGitExecRunner, createPinnedGitRunner, runGit } from "../lib/changes/git/exec.ts";
import { DEFAULT_DIFF_LIMITS } from "../lib/changes/git/limits.ts";
import type { DiffSnapshot, DiffStoreState, FileSummary } from "../lib/changes/git/model.ts";
import { parseStatusV2 } from "../lib/changes/git/parse.ts";
import { readWorktreeFile } from "../lib/changes/git/worktree-files.ts";
import { isSensitiveFile } from "../lib/changes/sensitive.ts";
import { EDITOR_MARKDOWN_ENV, markdownFailure, markdownName } from "../lib/changes/markdown.ts";

export const NATIVE_DIFF_ENV = EDITOR_MARKDOWN_ENV;
export const NATIVE_DIFF_NOTIFY_PREFIX = "choco-pi-native-diff/v1\n";
export const NATIVE_DIFF_MAX_FILES = 30;
export const NATIVE_DIFF_MAX_TEXT_BYTES = 1024 * 1024;
export const NATIVE_DIFF_MAX_SKIPPED = 200;

export type NativeDiffFile = {
  path: string;
  displayPath: string;
  oldPath?: string;
  status: FileSummary["status"];
  additions: number | null;
  deletions: number | null;
  oldText: string | null;
  newText: string;
};

export type NativeDiffSkip = { path: string; reason: string };

export type NativeDiffPayload = {
  title: string;
  files: NativeDiffFile[];
  skipped: NativeDiffSkip[];
  omitted: number;
};

export type SideRead =
  | { kind: "text"; text: string }
  | { kind: "binary" }
  | { kind: "too-large"; bytes: number }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

export type NativeDiffReaders = {
  readOld(path: string, maxBytes: number): Promise<SideRead>;
  readNew(path: string, maxBytes: number): Promise<SideRead>;
  countUncommitted?(): Promise<number | undefined>;
};

export type NativeDiffCaps = { maxFiles: number; maxTextBytes: number; maxSkipped: number };

const DEFAULT_CAPS: NativeDiffCaps = {
  maxFiles: NATIVE_DIFF_MAX_FILES,
  maxTextBytes: NATIVE_DIFF_MAX_TEXT_BYTES,
  maxSkipped: NATIVE_DIFF_MAX_SKIPPED,
};

function displayPath(file: FileSummary): string {
  return file.oldPath !== undefined && file.oldPath !== file.path
    ? `${file.oldPath} -> ${file.path}`
    : file.path;
}

function sideProblem(read: SideRead): string | undefined {
  switch (read.kind) {
    case "binary":
      return "binary file";
    case "too-large":
      return `too large for the remaining text budget (${read.bytes} bytes)`;
    case "unreadable":
      return `unreadable: ${read.reason}`;
    case "missing":
    case "text":
    default:
      return undefined;
  }
}

function sideText(read: SideRead): string {
  return read.kind === "text" ? read.text : "";
}

function changesDescription(snapshot: DiffSnapshot): string {
  if (snapshot.source.kind !== "session") return "uncommitted changes";
  const baseline = snapshot.baseline;
  if (baseline?.kind === "checkpoint") return `session changes since ${baseline.label}`;
  return "session changes (no file checkpoint yet)";
}

function titleFor(snapshot: DiffSnapshot): string {
  const branch = snapshot.branch ? ` on ${snapshot.branch}` : "";
  const { files, additions, deletions } = snapshot.totals;
  const what = changesDescription(snapshot);
  return `/diff: ${what}${branch} (${files} ${files === 1 ? "file" : "files"}, +${additions} -${deletions})`;
}

type ReadSides =
  | { kind: "skip"; reason: string }
  | { kind: "read"; oldRead: SideRead; newText: string; bytes: number };

function upfrontSkipReason(
  file: FileSummary,
  shownFiles: number,
  caps: NativeDiffCaps,
): string | undefined {
  if (isSensitiveFile(file)) return "sensitive file; contents not sent";
  if (shownFiles >= caps.maxFiles) return `over the ${caps.maxFiles}-file limit`;
  if (file.binary) return "binary file";
  return undefined;
}

function hasOldSide(file: FileSummary): boolean {
  return file.status !== "added" && file.status !== "untracked";
}

async function readSides(
  file: FileSummary,
  readers: NativeDiffReaders,
  remaining: number,
): Promise<ReadSides> {
  const oldRead: SideRead = hasOldSide(file)
    ? await readers.readOld(file.oldPath ?? file.path, remaining)
    : { kind: "missing" };
  const oldProblem = sideProblem(oldRead);
  if (oldProblem !== undefined) return { kind: "skip", reason: oldProblem };
  const oldBytes = Buffer.byteLength(sideText(oldRead), "utf8");
  const newRead: SideRead =
    file.status === "deleted"
      ? { kind: "missing" }
      : await readers.readNew(file.path, Math.max(0, remaining - oldBytes));
  const newProblem = sideProblem(newRead);
  if (newProblem !== undefined) return { kind: "skip", reason: newProblem };
  const newText = sideText(newRead);
  return { kind: "read", oldRead, newText, bytes: oldBytes + Buffer.byteLength(newText, "utf8") };
}

function nativeDiffFile(
  snapshot: DiffSnapshot,
  file: FileSummary,
  oldRead: SideRead,
  newText: string,
): NativeDiffFile {
  const shownFile: NativeDiffFile = {
    path: join(snapshot.repoRoot, file.path),
    displayPath: file.path,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    oldText: hasOldSide(file) && oldRead.kind === "text" ? oldRead.text : null,
    newText,
  };
  const moved = file.status === "renamed" || file.status === "copied";
  if (moved && file.oldPath !== undefined) {
    shownFile.oldPath = join(snapshot.repoRoot, file.oldPath);
  }
  return shownFile;
}

export async function selectNativeDiff(
  snapshot: DiffSnapshot,
  readers: NativeDiffReaders,
  caps: NativeDiffCaps = DEFAULT_CAPS,
): Promise<NativeDiffPayload> {
  const files: NativeDiffFile[] = [];
  const skipped: NativeDiffSkip[] = [];
  let omitted = snapshot.omittedFiles;
  let used = 0;
  const skip = (path: string, reason: string): void => {
    if (skipped.length < caps.maxSkipped) skipped.push({ path, reason });
    else omitted += 1;
  };

  for (const file of snapshot.files) {
    const shown = displayPath(file);
    const upfront = upfrontSkipReason(file, files.length, caps);
    if (upfront !== undefined) {
      skip(shown, upfront);
      continue;
    }
    const sides = await readSides(file, readers, caps.maxTextBytes - used);
    if (sides.kind === "skip") {
      skip(shown, sides.reason);
      continue;
    }
    if (used + sides.bytes > caps.maxTextBytes) {
      skip(shown, `too large for the remaining text budget (${sides.bytes} bytes)`);
      continue;
    }
    used += sides.bytes;
    files.push(nativeDiffFile(snapshot, file, sides.oldRead, sides.newText));
  }
  return { title: titleFor(snapshot), files, skipped, omitted };
}
export function createNativeDiffReaders(
  repoRoot: string,
  base: string | null,
  clock: DiffClock,
): NativeDiffReaders & { dispose(): void } {
  const limits = {
    timeoutMs: DEFAULT_DIFF_LIMITS.timeoutMs,
    maxOutputBytes: NATIVE_DIFF_MAX_TEXT_BYTES + 64 * 1024,
  };
  const git = createPinnedGitRunner(createGitExecRunner(limits), clock, limits);
  return {
    async readOld(path, maxBytes) {
      if (base === null) return { kind: "missing" };
      try {
        const object = `${base}:${path}`;
        const size = Number((await runGit(git.run, repoRoot, ["cat-file", "-s", object])).trim());
        if (!Number.isFinite(size)) return { kind: "unreadable", reason: "unknown blob size" };
        if (size > maxBytes) return { kind: "too-large", bytes: size };
        const text = await runGit(git.run, repoRoot, ["cat-file", "blob", object]);
        return text.includes("\u0000") ? { kind: "binary" } : { kind: "text", text };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { kind: "unreadable", reason: message.split("\n", 1)[0] ?? message };
      }
    },
    async readNew(path, maxBytes) {
      const read = await readWorktreeFile(join(repoRoot, path), maxBytes);
      switch (read.kind) {
        case "text":
          return { kind: "text", text: read.content.toString("utf8") };
        case "too-large":
          return { kind: "too-large", bytes: read.bytes };
        case "binary":
        case "missing":
          return { kind: read.kind };
        case "unreadable":
        default:
          return { kind: "unreadable", reason: read.reason };
      }
    },
    dispose: () => {
      git.cancelAll();
    },
    async countUncommitted() {
      try {
        const args = ["status", "--porcelain=v2", "-z", "--untracked-files=all"];
        const output = await runGit(git.run, repoRoot, [...args, "--ignore-submodules=dirty"]);
        return parseStatusV2(output).entries.length;
      } catch {
        return undefined;
      }
    },
  };
}

export function uncommittedHint(count: number): string {
  const changes = count === 1 ? "1 uncommitted change" : `${count} uncommitted changes`;
  return `This session has changed no files yet, but the working tree has ${changes}: \`/diff source uncommitted\` shows ${count === 1 ? "it" : "them"}.`;
}

export type NativeDiffDeps = {
  env: Readonly<Partial<Record<string, string>>>;
  clock: DiffClock;
  alive: () => boolean;
  readers?: (repoRoot: string, base: string | null) => NativeDiffReaders & { dispose(): void };
};

type NotifyTarget = {
  mode: string;
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
};

function notifyUnavailableDiff(
  ctx: NotifyTarget,
  state: Extract<DiffStoreState, { kind: "error" | "not-a-repository" }>,
): void {
  if (state.kind === "error") {
    ctx.ui.notify(markdownFailure("Diff failed:", state.message), "info");
    return;
  }
  ctx.ui.notify(`Diff: ${markdownName(state.cwd)} is not inside a git repository.`, "info");
}

async function hintUncommittedChanges(
  ui: NotifyTarget["ui"],
  readers: NativeDiffReaders,
  deps: NativeDiffDeps,
): Promise<void> {
  if (!readers.countUncommitted) return;
  const count = await readers.countUncommitted();
  if (!deps.alive()) return;
  if (count !== undefined && count > 0) ui.notify(uncommittedHint(count), "info");
}

async function sendNativeDiff(
  ctx: NotifyTarget,
  snapshot: DiffSnapshot,
  kind: "uncommitted" | "session",
  deps: NativeDiffDeps,
): Promise<void> {
  const base = kind === "uncommitted" ? snapshot.head : snapshot.base || null;
  const ui = ctx.ui;
  const readers = (
    deps.readers ?? ((root, tree) => createNativeDiffReaders(root, tree, deps.clock))
  )(snapshot.repoRoot, base);
  try {
    const payload = await selectNativeDiff(snapshot, readers);
    if (!deps.alive()) return;
    ui.notify(`${NATIVE_DIFF_NOTIFY_PREFIX}${JSON.stringify(payload)}`, "info");
    const empty = snapshot.files.length === 0 && snapshot.omittedFiles === 0;
    if (kind === "session" && empty) await hintUncommittedChanges(ui, readers, deps);
  } finally {
    readers.dispose();
  }
}

export async function presentNativeDiff(
  ctx: NotifyTarget,
  state: DiffStoreState,
  deps: NativeDiffDeps,
): Promise<boolean> {
  if (ctx.mode === "tui" || deps.env[NATIVE_DIFF_ENV] !== "1") return false;
  if (state.kind === "error" || state.kind === "not-a-repository") {
    notifyUnavailableDiff(ctx, state);
    return true;
  }
  if (state.kind !== "ready") return false;
  const kind = state.snapshot.source.kind;
  if (kind !== "uncommitted" && kind !== "session") return false;
  await sendNativeDiff(ctx, state.snapshot, kind, deps);
  return true;
}
