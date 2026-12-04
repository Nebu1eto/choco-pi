import { normalizePatchPath } from "./paths.ts";
import { DiffError, type ParsedPatchAction, type ParserState, type PatchAction } from "./types.ts";

function parserIsDone({
  state,
  prefixes,
}: {
  state: ParserState;
  prefixes?: string[] | undefined;
}): boolean {
  if (state.index >= state.lines.length) {
    return true;
  }
  if (prefixes?.some((prefix) => state.lines[state.index]!.startsWith(prefix))) {
    return true;
  }
  return false;
}

function parserReadStr({
  state,
  prefix,
  returnEverything,
}: {
  state: ParserState;
  prefix?: string | undefined;
  returnEverything?: boolean | undefined;
}): string {
  if (state.index >= state.lines.length) {
    throw new DiffError(`Index: ${state.index} >= ${state.lines.length}`);
  }

  const expectedPrefix = prefix ?? "";
  if (state.lines[state.index]!.startsWith(expectedPrefix)) {
    const text = returnEverything
      ? state.lines[state.index]!
      : state.lines[state.index]!.slice(expectedPrefix.length);
    state.index += 1;
    return text;
  }
  return "";
}

function parseAddFile({ state }: { state: ParserState }): PatchAction {
  const lines: string[] = [];
  while (
    !parserIsDone({
      state,
      prefixes: ["*** End Patch", "*** Update File:", "*** Delete File:", "*** Add File:"],
    })
  ) {
    const value = parserReadStr({ state, prefix: "" });
    if (!value.startsWith("+")) {
      throw new DiffError(`Invalid Add File Line: ${value}`);
    }
    lines.push(value.slice(1));
  }

  return {
    type: "add",
    newFile: lines.length === 0 ? "" : `${lines.join("\n")}\n`,
    chunks: [],
  };
}

const VALID_HUNK_HEADERS = [
  "'*** Add File: {path}'",
  "'*** Delete File: {path}'",
  "'*** Update File: {path}'",
].join(", ");

const UPDATE_FILE_HEADER = "*** Update File: ";
const DELETE_FILE_HEADER = "*** Delete File: ";
const ADD_FILE_HEADER = "*** Add File: ";
const MOVE_TO_HEADER = "*** Move to: ";

type PatchParseContext = {
  lines: string[];
  bodyEnd: number;
  actions: ParsedPatchAction[];
  seenPaths: Set<string>;
};

type HunkParser = (context: PatchParseContext, index: number, path: string) => number;

const HUNK_PARSERS: ReadonlyArray<readonly [string, HunkParser]> = [
  [UPDATE_FILE_HEADER, parseUpdateHunk],
  [DELETE_FILE_HEADER, parseDeleteHunk],
  [ADD_FILE_HEADER, parseAddHunk],
];

export function parsePatchActions({ text }: { text: string }): ParsedPatchAction[] {
  const lines = text.trim().split("\n");
  if (!isEnvelopedPatch(lines)) {
    throw new DiffError("Invalid patch text");
  }

  const context: PatchParseContext = {
    lines,
    bodyEnd: lines.length - 1,
    actions: [],
    seenPaths: new Set<string>(),
  };
  let index = 1;
  while (index < context.bodyEnd) {
    index = parseHunk(context, index);
  }

  if (context.actions.length === 0) {
    throw new DiffError("No files were modified.");
  }

  return context.actions;
}

function isEnvelopedPatch(lines: string[]): boolean {
  return (
    lines.length >= 2 &&
    lines[0]!.startsWith("*** Begin Patch") &&
    lines[lines.length - 1] === "*** End Patch"
  );
}

function isFileHeader(line: string): boolean {
  return HUNK_PARSERS.some(([header]) => line.startsWith(header));
}

function parseHunk(context: PatchParseContext, index: number): number {
  const line = context.lines[index]!;
  for (const [header, parse] of HUNK_PARSERS) {
    if (line.startsWith(header)) {
      return parse(context, index, normalizePatchPath({ path: line.slice(header.length) }));
    }
  }
  throw new DiffError(
    `Invalid patch hunk on line ${index + 1}: '${line}' is not a valid hunk header. Valid hunk headers: ${VALID_HUNK_HEADERS}`,
  );
}

function claimUniquePath(
  context: PatchParseContext,
  path: string,
  operation: "Update" | "Delete",
): void {
  if (context.seenPaths.has(path)) {
    throw new DiffError(`${operation} File Error: Duplicate Path: ${path}`);
  }
  context.seenPaths.add(path);
}

function parseUpdateHunk(context: PatchParseContext, index: number, updatePath: string): number {
  claimUniquePath(context, updatePath, "Update");
  const { lines, bodyEnd } = context;
  let next = index + 1;
  let movePath: string | undefined;
  if (next < bodyEnd && lines[next]!.startsWith(MOVE_TO_HEADER)) {
    movePath = normalizePatchPath({ path: lines[next]!.slice(MOVE_TO_HEADER.length) });
    next += 1;
  }
  const bodyStart = next;
  while (next < bodyEnd && !isFileHeader(lines[next]!)) {
    next += 1;
  }
  const bodyLines = lines.slice(bodyStart, next);
  if (bodyLines.length === 0) {
    throw new DiffError(
      `Invalid patch hunk on line ${index + 1}: Update file hunk for path '${updatePath}' is empty`,
    );
  }
  context.actions.push({
    type: "update",
    path: updatePath,
    movePath,
    lines: bodyLines,
  });
  return next;
}

function parseDeleteHunk(context: PatchParseContext, index: number, deletePath: string): number {
  claimUniquePath(context, deletePath, "Delete");
  context.actions.push({
    type: "delete",
    path: deletePath,
  });
  return index + 1;
}

function parseAddHunk(context: PatchParseContext, index: number, addPath: string): number {
  const previous = context.actions.at(-1);
  const replacesDeletedPath = previous?.type === "delete" && previous.path === addPath;
  if (context.seenPaths.has(addPath) && !replacesDeletedPath) {
    throw new DiffError(`Add File Error: Duplicate Path: ${addPath}`);
  }
  context.seenPaths.add(addPath);
  const state: ParserState = {
    lines: context.lines,
    index: index + 1,
    fuzz: 0,
  };
  const action = parseAddFile({ state });
  context.actions.push({
    type: "add",
    path: addPath,
    newFile: action.newFile,
  });
  return state.index;
}
