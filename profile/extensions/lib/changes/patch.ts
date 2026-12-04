import { createHash } from "node:crypto";
import type { DiffFile, DiffHunk, DiffLine, DiffModel, DiffNotice } from "./types.ts";

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

type FileHeaderPaths = { oldPath: string; newPath: string };

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

const C_ESCAPES = new Map([
  ["a", 0x07],
  ["b", 0x08],
  ["t", 0x09],
  ["n", 0x0a],
  ["v", 0x0b],
  ["f", 0x0c],
  ["r", 0x0d],
  ['"', 0x22],
  ["\\", 0x5c],
]);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function readQuoted(value: string, start: number): { text: string; end: number } | undefined {
  if (value[start] !== '"') return undefined;
  const bytes: number[] = [];
  let index = start + 1;
  while (index < value.length) {
    const character = value[index];
    if (character === '"')
      return { text: utf8Decoder.decode(new Uint8Array(bytes)), end: index + 1 };
    if (character !== "\\") {
      const codePoint = value.codePointAt(index)!;
      const encoded = String.fromCodePoint(codePoint);
      bytes.push(...utf8Encoder.encode(encoded));
      index += encoded.length;
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(value.slice(index + 1, index + 4));
    const escaped = C_ESCAPES.get(value[index + 1] ?? "");
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 4;
    } else if (escaped !== undefined) {
      bytes.push(escaped);
      index += 2;
    } else return undefined;
  }
  return undefined;
}

function wholeQuoted(value: string): string | undefined {
  const quoted = readQuoted(value, 0);
  return quoted?.end === value.length ? quoted.text : undefined;
}

function patchPath(value: string): string {
  const quoted = readQuoted(value, 0);
  if (quoted) return quoted.text;
  return value.split("\t", 1)[0] ?? value;
}

function stripPatchPrefix(value: string): string | undefined {
  const path = patchPath(value);
  if (path === "/dev/null") return undefined;
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

function withoutPrefix(path: string | undefined, prefix: "a/" | "b/"): string | undefined {
  return path?.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

function parseQuotedDiffGitPaths(value: string): FileHeaderPaths | undefined {
  let oldRaw: string | undefined;
  let newRaw: string | undefined;
  if (value.startsWith('"')) {
    const quoted = readQuoted(value, 0);
    if (!quoted || value[quoted.end] !== " ") return undefined;
    oldRaw = quoted.text;
    const rest = value.slice(quoted.end + 1);
    newRaw = rest.startsWith('"') ? wholeQuoted(rest) : rest;
  } else if (value.endsWith('"')) {
    for (let index = value.indexOf(' "'); index >= 0; index = value.indexOf(' "', index + 1)) {
      const quoted = wholeQuoted(value.slice(index + 1));
      if (quoted === undefined) continue;
      oldRaw = value.slice(0, index);
      newRaw = quoted;
      break;
    }
  } else return undefined;
  const oldPath = withoutPrefix(oldRaw, "a/");
  const newPath = withoutPrefix(newRaw, "b/");
  return oldPath === undefined || newPath === undefined ? undefined : { oldPath, newPath };
}

function parseDiffGitPaths(header: string): FileHeaderPaths {
  const value = header.slice("diff --git ".length);
  if (value.startsWith('"') || value.endsWith('"')) {
    const quoted = parseQuotedDiffGitPaths(value);
    if (quoted) return quoted;
  }
  const delimiters: number[] = [];
  let offset = 0;
  while ((offset = value.indexOf(" b/", offset)) >= 0) {
    delimiters.push(offset);
    offset += 3;
  }
  for (const delimiter of delimiters) {
    const oldPath = value.slice(2, delimiter);
    const newPath = value.slice(delimiter + 3);
    if (value.startsWith("a/") && oldPath === newPath) return { oldPath, newPath };
  }
  const delimiter = delimiters[0];
  if (delimiter === undefined || !value.startsWith("a/")) {
    throw new Error(`Invalid git diff header: ${header}`);
  }
  return {
    oldPath: value.slice(2, delimiter),
    newPath: value.slice(delimiter + 3),
  };
}

function lineMarker(kind: DiffLine["kind"]): string {
  if (kind === "context") return " ";
  return kind === "add" ? "+" : "-";
}

function hunkId(path: string, header: string, lines: readonly DiffLine[]): string {
  const match = HUNK_HEADER.exec(header);
  const section = match?.[5] ?? header;
  const hash = createHash("sha256");
  hash.update(path);
  hash.update("\0");
  hash.update(section);
  for (const line of lines) {
    hash.update("\n");
    hash.update(lineMarker(line.kind));
    hash.update(line.text);
  }
  return hash.digest("hex");
}

export function computeHunkId(path: string, header: string, lines: readonly DiffLine[]): string {
  return hunkId(path, header, lines);
}

class PatchSectionError extends Error {}

function isMarkerLine(line: string | undefined): boolean {
  return line?.startsWith("\\") === true;
}

type HunkRange = { oldStart: number; oldLines: number; newStart: number; newLines: number };

type HunkCursor = { oldLeft: number; newLeft: number; oldLine: number; newLine: number };

type LineLocator = (index: number) => string;

type HunkRead = { hunk: DiffHunk; next: number };

function hunkRange(header: string, where: string): HunkRange {
  const match = HUNK_HEADER.exec(header);
  if (!match) throw new PatchSectionError(`${where} is not a hunk header`);
  const range: HunkRange = {
    oldStart: Number(match[1]),
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  };
  if (range.oldLines === 0 && range.newLines === 0) {
    throw new PatchSectionError(`the hunk at ${where} has no lines`);
  }
  return range;
}

function takeHunkLine(cursor: HunkCursor, rawLine: string): DiffLine | undefined {
  const marker = rawLine === "" ? " " : rawLine[0];
  const text = rawLine.slice(1);
  if (marker === " " && cursor.oldLeft > 0 && cursor.newLeft > 0) {
    const line: DiffLine = {
      kind: "context",
      oldLine: cursor.oldLine,
      newLine: cursor.newLine,
      text,
    };
    cursor.oldLine += 1;
    cursor.newLine += 1;
    cursor.oldLeft -= 1;
    cursor.newLeft -= 1;
    return line;
  }
  if (marker === "+" && cursor.newLeft > 0) {
    const line: DiffLine = { kind: "add", newLine: cursor.newLine, text };
    cursor.newLine += 1;
    cursor.newLeft -= 1;
    return line;
  }
  if (marker === "-" && cursor.oldLeft > 0) {
    const line: DiffLine = { kind: "del", oldLine: cursor.oldLine, text };
    cursor.oldLine += 1;
    cursor.oldLeft -= 1;
    return line;
  }
  return undefined;
}

function readHunk(
  section: readonly string[],
  headerAt: number,
  path: string,
  at: LineLocator,
): HunkRead {
  const header = section[headerAt] ?? "";
  const range = hunkRange(header, at(headerAt));
  const cursor: HunkCursor = {
    oldLeft: range.oldLines,
    newLeft: range.newLines,
    oldLine: range.oldStart,
    newLine: range.newStart,
  };
  const lines: DiffLine[] = [];
  let index = headerAt + 1;
  for (; cursor.oldLeft > 0 || cursor.newLeft > 0; index += 1) {
    const rawLine = section[index];
    if (rawLine === undefined) {
      throw new PatchSectionError(
        `the hunk at ${at(headerAt)} ends before the ${range.oldLines} old and ${range.newLines} new lines its header counts`,
      );
    }
    if (isMarkerLine(rawLine)) continue;
    const line = takeHunkLine(cursor, rawLine);
    if (!line) {
      throw new PatchSectionError(
        `${at(index)} does not fit the hunk at ${at(headerAt)} (${cursor.oldLeft} old and ${cursor.newLeft} new lines left)`,
      );
    }
    lines.push(line);
  }
  while (isMarkerLine(section[index])) index += 1;
  return { hunk: { id: hunkId(path, header, lines), header, ...range, lines }, next: index };
}

function parseHunks(section: readonly string[], path: string, firstLine: number): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const at: LineLocator = (index) => `line ${firstLine + index}`;
  let index = section.findIndex((line) => line.startsWith("@@"));
  if (index < 0) return hunks;
  while (index < section.length) {
    if (section.slice(index).every((line) => line === "")) break;
    const { hunk, next } = readHunk(section, index, path, at);
    hunks.push(hunk);
    index = next;
  }
  return hunks;
}

type ParsedSection = { file: DiffFile; notice?: DiffNotice };

function unreadableFile(path: string, reason: string): ParsedSection {
  return {
    file: { path, kind: "modified", hunks: [], additions: 0, deletions: 0 },
    notice: {
      path,
      message: `The patch text for this file could not be read (${reason}); its changes are not shown.`,
    },
  };
}

type HeaderPathField =
  | "oldPath"
  | "newPath"
  | "renamedFrom"
  | "renamedTo"
  | "copiedFrom"
  | "copiedTo";

type ExtendedHeader = Record<HeaderPathField, string | undefined> & {
  added: boolean;
  deleted: boolean;
  binary: boolean;
};

const HEADER_PATH_LINES: ReadonlyArray<
  [prefix: string, field: HeaderPathField, read: (value: string) => string | undefined]
> = [
  ["--- ", "oldPath", stripPatchPrefix],
  ["+++ ", "newPath", stripPatchPrefix],
  ["rename from ", "renamedFrom", patchPath],
  ["rename to ", "renamedTo", patchPath],
  ["copy from ", "copiedFrom", patchPath],
  ["copy to ", "copiedTo", patchPath],
];

function applyHeaderLine(header: ExtendedHeader, line: string): void {
  const pathLine = HEADER_PATH_LINES.find(([prefix]) => line.startsWith(prefix));
  if (pathLine) {
    const [prefix, field, read] = pathLine;
    header[field] = read(line.slice(prefix.length));
  } else if (line.startsWith("new file mode ")) header.added = true;
  else if (line.startsWith("deleted file mode ")) header.deleted = true;
  else if (line.startsWith("Binary files ") || line === "GIT binary patch") header.binary = true;
}

function readExtendedHeader(lines: readonly string[]): ExtendedHeader {
  const header: ExtendedHeader = {
    oldPath: undefined,
    newPath: undefined,
    renamedFrom: undefined,
    renamedTo: undefined,
    copiedFrom: undefined,
    copiedTo: undefined,
    added: false,
    deleted: false,
    binary: false,
  };
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    applyHeaderLine(header, line);
  }
  return header;
}

function diffGitPathsOf(header: string): FileHeaderPaths | undefined {
  try {
    return parseDiffGitPaths(header);
  } catch {
    return undefined;
  }
}

function countLines(hunks: readonly DiffHunk[], kind: DiffLine["kind"]): number {
  return hunks.reduce(
    (total, hunk) => total + hunk.lines.filter((line) => line.kind === kind).length,
    0,
  );
}

function classifiedFile(
  header: ExtendedHeader,
  path: string,
  basePath: string,
  hunks: DiffHunk[],
): DiffFile {
  const additions = countLines(hunks, "add");
  const deletions = countLines(hunks, "del");
  if (header.binary) return { path, kind: "binary", hunks, additions, deletions };
  if (header.renamedFrom !== undefined || header.renamedTo !== undefined) {
    return { path, oldPath: basePath, kind: "renamed", hunks, additions, deletions };
  }
  if (header.copiedFrom !== undefined || header.copiedTo !== undefined) {
    return { path, oldPath: basePath, kind: "copied", hunks, additions, deletions };
  }
  if (header.added) return { path, kind: "added", hunks, additions, deletions };
  if (header.deleted) return { path, kind: "deleted", hunks, additions, deletions };
  return { path, kind: "modified", hunks, additions, deletions };
}

function parseFile(section: readonly string[], firstLine: number): ParsedSection {
  const header = section[0];
  if (!header) throw new Error("A diff file section must have a header.");
  const headerPaths = diffGitPathsOf(header);
  if (!headerPaths) {
    return unreadableFile(
      header.slice("diff --git ".length),
      `line ${firstLine} is not a diff --git header git writes`,
    );
  }
  const extended = readExtendedHeader(section.slice(1));
  const basePath =
    extended.renamedFrom ?? extended.copiedFrom ?? extended.oldPath ?? headerPaths.oldPath;
  const headPath =
    extended.renamedTo ?? extended.copiedTo ?? extended.newPath ?? headerPaths.newPath;
  const path = extended.deleted ? basePath : headPath;
  if (extended.binary) return { file: classifiedFile(extended, path, basePath, []) };
  let hunks: DiffHunk[];
  try {
    hunks = parseHunks(section, path, firstLine);
  } catch (error) {
    if (!(error instanceof PatchSectionError)) throw error;
    return unreadableFile(path, error.message);
  }
  return { file: classifiedFile(extended, path, basePath, hunks) };
}

export function parseGitDiff(rawDiff: string, baseSha: string, headSha: string): DiffModel {
  const lines = rawDiff.split("\n").map(stripCarriageReturn);
  const sections: Array<{ lines: string[]; firstLine: number }> = [];
  let current: string[] | undefined;
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("diff --git ")) {
      current = [line];
      sections.push({ lines: current, firstLine: index + 1 });
    } else if (current) {
      current.push(line);
    }
  }
  const files: DiffFile[] = [];
  const notices: DiffNotice[] = [];
  for (const section of sections) {
    const parsed = parseFile(section.lines, section.firstLine);
    files.push(parsed.file);
    if (parsed.notice) notices.push(parsed.notice);
  }
  return notices.length > 0 ? { baseSha, headSha, files, notices } : { baseSha, headSha, files };
}

export const parseDiff = parseGitDiff;
