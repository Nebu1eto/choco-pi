import { join } from "node:path";
import { computeHunkId, parseGitDiff } from "../patch.ts";
import type { DiffFile, DiffHunk, ExecRunner } from "../types.ts";
import { PINNED_DIFF_OPTIONS, runGit, shortErrorMessage } from "./exec.ts";
import type { DiffLimits } from "./limits.ts";
import type { FileBody, FileSummary } from "./model.ts";
import type { ListedFile } from "./snapshot.ts";
import { readWorktreeFile, worktreeSize } from "./worktree-files.ts";

export type BodyRead = {
  body: FileBody;
  cacheable: boolean;
};

export type BodyContext = {
  runner: ExecRunner;
  repoRoot: string;
  base: string;
  limits: DiffLimits;
  head?: string;
};

const PARSE_PATH = "diff-pane-file";

export function diffKind(summary: FileSummary): DiffFile["kind"] {
  switch (summary.status) {
    case "added":
    case "untracked":
      return "added";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "copied":
      return "copied";
    case "conflicted":
    case "modified":
    case "type-changed":
    default:
      return "modified";
  }
}

function hunksFor(path: string, hunkLines: readonly string[]): DiffHunk[] | undefined {
  if (hunkLines.length === 0) return [];
  const synthetic = [
    `diff --git a/${PARSE_PATH} b/${PARSE_PATH}`,
    `--- a/${PARSE_PATH}`,
    `+++ b/${PARSE_PATH}`,
    ...hunkLines,
  ].join("\n");
  const model = parseGitDiff(synthetic, "", "");
  if ((model.notices ?? []).length > 0) return undefined;
  const parsed = model.files[0];
  return (parsed?.hunks ?? []).map((hunk) => ({
    ...hunk,
    id: computeHunkId(path, hunk.header, hunk.lines),
  }));
}

export const UNPARSABLE_PATCH = "the patch git produced for this file could not be parsed";

function sectionsBody(summary: FileSummary, sections: ReadonlyArray<readonly string[]>): BodyRead {
  const hunks: DiffHunk[] = [];
  for (const lines of sections) {
    const parsed = hunksFor(summary.path, lines);
    if (parsed === undefined) {
      return { body: { kind: "unreadable", reason: UNPARSABLE_PATCH }, cacheable: true };
    }
    hunks.push(...parsed);
  }
  return { body: { kind: "text", file: textFile(summary, hunks) }, cacheable: true };
}

function textFile(summary: FileSummary, hunks: DiffHunk[]): DiffFile {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
  }
  const file: DiffFile = {
    path: summary.path,
    kind: diffKind(summary),
    hunks,
    additions,
    deletions,
  };
  if (summary.oldPath !== undefined) file.oldPath = summary.oldPath;
  return file;
}

type PatchSection = {
  header: string[];
  hunkLines: string[];
};

function splitSections(patch: string): PatchSection[] {
  const sections: PatchSection[] = [];
  let current: PatchSection | undefined;
  let inHunks = false;
  for (const rawLine of patch.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      current = { header: [line], hunkLines: [] };
      sections.push(current);
      inHunks = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("@@ ")) inHunks = true;
    if (inHunks) current.hunkLines.push(rawLine);
    else current.header.push(line);
  }
  return sections;
}

function isBinarySection(section: PatchSection): boolean {
  return section.header.some(
    (line) => line.startsWith("Binary files ") || line === "GIT binary patch",
  );
}

function isPairedSection(section: PatchSection): boolean {
  return section.header.some(
    (line) => line.startsWith("rename to ") || line.startsWith("copy to "),
  );
}

async function recordedSize(
  context: BodyContext,
  summary: FileSummary,
): Promise<number | undefined> {
  if (context.head === undefined && summary.status !== "deleted") {
    return worktreeSize(join(context.repoRoot, summary.path));
  }
  const revision = summary.status === "deleted" ? context.base : context.head;
  const result = await context.runner("git", ["cat-file", "-s", `${revision}:${summary.path}`], {
    cwd: context.repoRoot,
  });
  return result.code === 0 ? Number(result.stdout.trim()) : undefined;
}

function trackedPatch(context: BodyContext, summary: FileSummary): Promise<string> {
  const paths =
    summary.oldPath !== undefined && summary.oldPath !== summary.path
      ? [summary.oldPath, summary.path]
      : [summary.path];
  return runGit(context.runner, context.repoRoot, [
    ...(context.head === undefined ? ["diff-index"] : ["diff-tree", "-r"]),
    "--patch",
    "-M",
    "-C",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...PINNED_DIFF_OPTIONS,
    context.base,
    ...(context.head === undefined ? [] : [context.head]),
    "--",
    ...paths,
  ]);
}

function patchBody(summary: FileSummary, patch: string, limit: number): BodyRead {
  const patchBytes = Buffer.byteLength(patch, "utf8");
  if (patchBytes > limit * 2 + 64 * 1024) {
    return { body: { kind: "too-large", bytes: patchBytes, limit }, cacheable: true };
  }
  const sections = splitSections(patch);
  if (sections.length === 0) return { body: { kind: "gone" }, cacheable: true };
  const paired = sections.filter(isPairedSection);
  const chosen = summary.oldPath !== undefined && paired.length > 0 ? paired : sections;
  if (chosen.some(isBinarySection)) return { body: { kind: "binary" }, cacheable: true };
  return sectionsBody(
    summary,
    chosen.map((section) => section.hunkLines),
  );
}

async function trackedBody(context: BodyContext, listed: ListedFile): Promise<BodyRead> {
  const { summary } = listed;
  if (listed.submodule) {
    return {
      body: { kind: "unreadable", reason: "Submodule changes have no file body." },
      cacheable: true,
    };
  }
  if (summary.binary) return { body: { kind: "binary" }, cacheable: true };
  const limit = context.limits.maxFileBytes;
  const bytes = await recordedSize(context, summary);
  if (bytes !== undefined && Number.isFinite(bytes) && bytes > limit) {
    return { body: { kind: "too-large", bytes, limit }, cacheable: true };
  }
  return patchBody(summary, await trackedPatch(context, summary), limit);
}

async function untrackedBody(context: BodyContext, listed: ListedFile): Promise<BodyRead> {
  const { summary } = listed;
  if (listed.untrackedDirectory) {
    return {
      body: {
        kind: "unreadable",
        reason: "Untracked directory, such as a nested repository; it has no single file body.",
      },
      cacheable: true,
    };
  }
  const limit = context.limits.maxFileBytes;
  const read = await readWorktreeFile(join(context.repoRoot, summary.path), limit);
  switch (read.kind) {
    case "missing":
      return { body: { kind: "gone" }, cacheable: true };
    case "too-large":
      return { body: { kind: "too-large", bytes: read.bytes, limit }, cacheable: true };
    case "binary":
      return { body: { kind: "binary" }, cacheable: true };
    case "unreadable":
      return { body: { kind: "unreadable", reason: read.reason }, cacheable: false };
    case "text":
      break;
  }
  const text = read.content.toString("utf8");
  if (text.length === 0) {
    return { body: { kind: "text", file: textFile(summary, []) }, cacheable: true };
  }
  const endsWithNewline = text.endsWith("\n");
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split("\n");
  const header = lines.length === 1 ? "@@ -0,0 +1 @@" : `@@ -0,0 +1,${lines.length} @@`;
  const hunkLines = [header, ...lines.map((line) => `+${line}`)];
  if (!endsWithNewline) hunkLines.push("\\ No newline at end of file");
  return sectionsBody(summary, [hunkLines]);
}

async function untrackedAgainstBaseBody(
  context: BodyContext,
  listed: ListedFile,
  blob: string,
): Promise<BodyRead> {
  const { summary } = listed;
  if (summary.binary) return { body: { kind: "binary" }, cacheable: true };
  const limit = context.limits.maxFileBytes;
  const sizes = await Promise.all([
    worktreeSize(join(context.repoRoot, summary.path)),
    runGit(context.runner, context.repoRoot, ["cat-file", "-s", blob]).then((out) =>
      Number(out.trim()),
    ),
  ]);
  const bytes = Math.max(
    ...sizes.map((size) => (size !== undefined && Number.isFinite(size) ? size : 0)),
  );
  if (bytes > limit) return { body: { kind: "too-large", bytes, limit }, cacheable: true };
  const original = await runGit(context.runner, context.repoRoot, ["cat-file", "blob", blob]);
  if (original.includes("\uFFFD")) {
    return {
      body: { kind: "unreadable", reason: "The checkpoint version is not UTF-8 text." },
      cacheable: true,
    };
  }
  const patch = await runGit(
    context.runner,
    context.repoRoot,
    [
      "diff",
      "--no-index",
      "--patch",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      ...PINNED_DIFF_OPTIONS,
      "--",
      "-",
      summary.path,
    ],
    [0, 1],
    original,
  );
  const sections = splitSections(patch);
  if (sections.length === 0) {
    return { body: { kind: "text", file: textFile(summary, []) }, cacheable: true };
  }
  if (sections.some(isBinarySection)) return { body: { kind: "binary" }, cacheable: true };
  return sectionsBody(
    summary,
    sections.map((section) => section.hunkLines),
  );
}

export async function readFileBody(context: BodyContext, listed: ListedFile): Promise<BodyRead> {
  try {
    if (listed.untrackedBase !== undefined) {
      return await untrackedAgainstBaseBody(context, listed, listed.untrackedBase);
    }
    return listed.summary.status === "untracked"
      ? await untrackedBody(context, listed)
      : await trackedBody(context, listed);
  } catch (error) {
    return {
      body: {
        kind: "unreadable",
        reason: shortErrorMessage(error instanceof Error ? error : String(error)),
      },
      cacheable: false,
    };
  }
}
