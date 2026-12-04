import { isAbsolute, resolve } from "node:path";

import {
  type BoundaryRecord,
  type BoundaryValue,
  isBoundaryArray,
  isBoundaryRecord,
  isNumber,
  isString,
} from "../boundary.ts";
import { type PiToolArguments, type PiToolResult, recordField } from "../pi-rpc/protocol.ts";

const MAX_STREAMED_TEXT = 32 * 1024;
const MAX_TERMINAL_CALLS = 8_192;
const MAX_PATCH_INPUT = 256 * 1024;
const MAX_PATCH_FILES = 256;
const MAX_PATCH_PATH = 4_096;
const MAX_PATCH_DIFF_TEXT = 32 * 1024;
const TRUNCATION_INDICATOR = "\n…[truncated]";

export interface EditorToolPresentation {
  title?: string;
  summary?: string;
  locations?: Array<{ path: string; line?: number; column?: number }>;
  diff?: { path: string; oldText: string; newText: string };
  diffs?: Array<{ path: string; oldText: string; newText: string; line?: number }>;
  terminal?: { command?: string; cwd?: string; exitCode?: number };
}

type EditorLocation = NonNullable<EditorToolPresentation["locations"]>[number];
type EditorDiff = NonNullable<EditorToolPresentation["diffs"]>[number];

export interface ToolPresentationResult {
  toolCallId: string;
  toolName: string;
  kind: "read" | "write" | "edit" | "terminal" | "generic";
  status: "running" | "completed" | "failed";
  text?: string;
  presentation: EditorToolPresentation;
}

type StartInput = {
  toolCallId: string;
  toolName: string;
  args?: PiToolArguments;
  cwd?: string;
};

type UpdateInput = { toolCallId: string; result?: PiToolResult };
type EndInput = UpdateInput & { isError?: boolean };

type Tracked = {
  result: ToolPresentationResult;
  terminal: boolean;
  cwd: string;
};

function nonEmptyString(value: BoundaryValue): string | undefined {
  return isString(value) && value.length > 0 ? value : undefined;
}

function absolutePath(value: BoundaryValue, cwd: string): string | undefined {
  const path = nonEmptyString(value);
  if (path === undefined) return undefined;
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function positiveSafeInteger(value: BoundaryValue): number | undefined {
  return isNumber(value) && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function streamedText(value: BoundaryValue): string | undefined {
  let text: string | undefined;
  if (isString(value)) {
    text = value;
  } else {
    const object = isBoundaryRecord(value) ? value : undefined;
    text =
      nonEmptyString(object?.text) ??
      nonEmptyString(object?.output) ??
      nonEmptyString(object?.stdout);
  }
  if (text === undefined) return undefined;
  if (text.length <= MAX_STREAMED_TEXT) return text;
  return `${text.slice(0, MAX_STREAMED_TEXT - TRUNCATION_INDICATOR.length)}${TRUNCATION_INDICATOR}`;
}

type EditValues = { oldText?: string; newText?: string };

function editValues(args: BoundaryRecord): EditValues {
  let source = args;
  if (isBoundaryArray(args.edits)) {
    const firstEdit = args.edits[0];
    source = isBoundaryRecord(firstEdit) ? firstEdit : args;
  }
  return {
    oldText: isString(source.oldText) ? source.oldText : undefined,
    newText: isString(source.newText) ? source.newText : undefined,
  };
}

type ParsedPatchFile = {
  path: string;
  oldText?: string;
  newText?: string;
  line?: number;
};

type ReconstructedUpdate = {
  oldText?: string;
  newText?: string;
  line?: number;
};

function joinedPatchLines(lines: string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

type HunkScan = {
  readonly oldLines: string[];
  readonly newLines: string[];
  sawContent: boolean;
  firstChangedLine: number | undefined;
  hunkStart: number;
  leadingContext: number;
};

function scanPatchLine(scan: HunkScan, line: string): boolean {
  if (line.startsWith("@@")) {
    const match = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    scan.hunkStart = match ? Number(match[1]) : scan.oldLines.length + 1;
    scan.leadingContext = 0;
    return true;
  }
  if (line === "*** End of File") return true;
  const prefix = line[0];
  if (prefix !== " " && prefix !== "+" && prefix !== "-") return false;
  scan.sawContent = true;
  if (scan.firstChangedLine === undefined) {
    if (prefix === " ") scan.leadingContext += 1;
    else scan.firstChangedLine = scan.hunkStart + scan.leadingContext;
  }
  const content = line.slice(1);
  if (prefix !== "+") scan.oldLines.push(content);
  if (prefix !== "-") scan.newLines.push(content);
  return true;
}

function reconstructUpdate(lines: string[]): ReconstructedUpdate | undefined {
  const scan: HunkScan = {
    oldLines: [],
    newLines: [],
    sawContent: false,
    firstChangedLine: undefined,
    hunkStart: 1,
    leadingContext: 0,
  };
  for (const line of lines) {
    if (!scanPatchLine(scan, line)) return undefined;
  }
  if (!scan.sawContent) return undefined;
  const oldText = joinedPatchLines(scan.oldLines);
  const newText = joinedPatchLines(scan.newLines);
  if (oldText.length > MAX_PATCH_DIFF_TEXT || newText.length > MAX_PATCH_DIFF_TEXT)
    return scan.firstChangedLine ? { line: scan.firstChangedLine } : {};
  const reconstructed: ReconstructedUpdate = { oldText, newText };
  if (scan.firstChangedLine) reconstructed.line = scan.firstChangedLine;
  return reconstructed;
}

const INVALID_SECTION = Symbol("invalid-section");

type PatchSection = {
  readonly path: string;
  readonly movePath: string | undefined;
  readonly reconstructed: ReconstructedUpdate | undefined;
  readonly nextIndex: number;
};

function patchEnvelopeLines(value: BoundaryValue): string[] | undefined {
  if (!isString(value) || value.length === 0 || value.length > MAX_PATCH_INPUT) return undefined;
  const lines = value.trim().split(/\r?\n/);
  if (
    lines.length < 3 ||
    !lines[0]?.startsWith("*** Begin Patch") ||
    lines.at(-1) !== "*** End Patch"
  )
    return undefined;
  return lines;
}

function moveHeaderTarget(
  line: string | undefined,
  operation: string | undefined,
  cwd: string,
): { movePath: string | undefined; consumed: number } | undefined {
  if (operation !== "Update" || !line?.startsWith("*** Move to: ")) {
    return { movePath: undefined, consumed: 0 };
  }
  const rawMovePath = line.slice("*** Move to: ".length);
  if (rawMovePath.length === 0 || rawMovePath.length > MAX_PATCH_PATH) return undefined;
  const movePath = absolutePath(rawMovePath, cwd);
  if (movePath === undefined) return undefined;
  return { movePath, consumed: 1 };
}

function sectionEnd(lines: string[], start: number): number {
  let index = start;
  while (
    index < lines.length - 1 &&
    !/^\*\*\* (?:Update|Add|Delete) File: /.test(lines[index] ?? "")
  )
    index += 1;
  return index;
}

function reconstructAddedFile(body: string[]): ReconstructedUpdate | typeof INVALID_SECTION {
  if (!body.every((line) => line.startsWith("+"))) return INVALID_SECTION;
  const newText = joinedPatchLines(body.map((line) => line.slice(1)));
  return newText.length <= MAX_PATCH_DIFF_TEXT ? { oldText: "", newText, line: 1 } : { line: 1 };
}

function reconstructSection(
  operation: string | undefined,
  body: string[],
): ReconstructedUpdate | undefined | typeof INVALID_SECTION {
  if (operation === "Update") return reconstructUpdate(body) ?? INVALID_SECTION;
  if (operation === "Add") return reconstructAddedFile(body);
  if (operation === "Delete" && body.length !== 0) return INVALID_SECTION;
  return undefined;
}

function parsePatchSection(lines: string[], start: number, cwd: string): PatchSection | undefined {
  const header = /^(?:\*\*\* )(Update|Add|Delete) File: (.+)$/.exec(lines[start] ?? "");
  if (!header) return undefined;
  const operation = header[1];
  const rawPath = header[2];
  if (rawPath === undefined || rawPath.length > MAX_PATCH_PATH) return undefined;
  const path = absolutePath(rawPath, cwd);
  if (path === undefined) return undefined;
  const move = moveHeaderTarget(lines[start + 1], operation, cwd);
  if (!move) return undefined;
  const bodyStart = start + 1 + move.consumed;
  const nextIndex = sectionEnd(lines, bodyStart);
  const reconstructed = reconstructSection(operation, lines.slice(bodyStart, nextIndex));
  if (reconstructed === INVALID_SECTION) return undefined;
  return { path, movePath: move.movePath, reconstructed, nextIndex };
}

function patchFileEntry(
  path: string,
  reconstructed: ReconstructedUpdate | undefined,
): ParsedPatchFile {
  const file: ParsedPatchFile = { path };
  if (reconstructed?.oldText !== undefined && reconstructed.newText !== undefined) {
    file.oldText = reconstructed.oldText;
    file.newText = reconstructed.newText;
  }
  if (reconstructed?.line !== undefined) file.line = reconstructed.line;
  return file;
}

function recordPatchSection(
  files: ParsedPatchFile[],
  seenPaths: Set<string>,
  section: PatchSection,
): boolean {
  const { path, movePath, reconstructed } = section;
  for (const touchedPath of movePath === undefined ? [path] : [path, movePath]) {
    if (seenPaths.has(touchedPath)) continue;
    if (files.length >= MAX_PATCH_FILES) return false;
    seenPaths.add(touchedPath);
    files.push(patchFileEntry(touchedPath, touchedPath === path ? reconstructed : undefined));
  }
  return true;
}

function parseApplyPatch(value: BoundaryValue, cwd: string): ParsedPatchFile[] | undefined {
  const lines = patchEnvelopeLines(value);
  if (!lines) return undefined;
  const files: ParsedPatchFile[] = [];
  const seenPaths = new Set<string>();
  let index = 1;
  while (index < lines.length - 1) {
    const section = parsePatchSection(lines, index, cwd);
    if (!section || !recordPatchSection(files, seenPaths, section)) return undefined;
    index = section.nextIndex;
  }
  return files.length === 0 ? undefined : files;
}

const PATCH_ARGUMENT_KEYS = ["code", "input", "source", "script", "cmd", "command"] as const;

function* extractPatchRegions(value: string): Generator<string> {
  const begin = "*** Begin Patch";
  const end = "*** End Patch";
  let cursor = 0;
  let count = 0;
  while (count < MAX_PATCH_FILES) {
    const start = value.indexOf(begin, cursor);
    if (start < 0) break;
    const endStart = value.indexOf(end, start + begin.length);
    if (endStart < 0) break;
    const regionEnd = endStart + end.length;
    if (regionEnd - start <= MAX_PATCH_INPUT) yield value.slice(start, regionEnd);
    count += 1;
    cursor = regionEnd;
  }
}

function parseExtractedPatch(region: string, cwd: string): ParsedPatchFile[] | undefined {
  const direct = parseApplyPatch(region, cwd);
  if (direct || region.includes("\n") || !region.includes("\\n")) return direct;
  try {
    const decoded: unknown = JSON.parse(`"${region}"`);
    if (isString(decoded) && decoded.length <= MAX_PATCH_INPUT)
      return parseApplyPatch(decoded, cwd);
  } catch {}
  const decodedLines = region.replaceAll("\\r\\n", "\n").replaceAll("\\n", "\n");
  return decodedLines.length <= MAX_PATCH_INPUT ? parseApplyPatch(decodedLines, cwd) : undefined;
}

function parsedPatchesFromArgs(args: BoundaryRecord, cwd: string): ParsedPatchFile[] | undefined {
  const files: ParsedPatchFile[] = [];
  for (const key of PATCH_ARGUMENT_KEYS) {
    const value = args[key];
    if (!isString(value)) continue;
    for (const region of extractPatchRegions(value)) {
      const parsed = parseExtractedPatch(region, cwd);
      if (!parsed || files.length + parsed.length > MAX_PATCH_FILES) continue;
      files.push(...parsed);
    }
  }
  return files.length > 0 ? files : undefined;
}

function applyParsedPatchPresentation(
  presentation: EditorToolPresentation,
  files: ParsedPatchFile[],
): void {
  const locations = new Map<string, EditorLocation>();
  const diffs: NonNullable<EditorToolPresentation["diffs"]> = [];
  for (const file of files.slice(0, MAX_PATCH_FILES)) {
    if (!locations.has(file.path)) {
      const location: EditorLocation = { path: file.path };
      if (file.line) location.line = file.line;
      locations.set(file.path, location);
    }
    if (file.oldText !== undefined && file.newText !== undefined) {
      const diff: NonNullable<EditorToolPresentation["diffs"]>[number] = {
        path: file.path,
        oldText: file.oldText,
        newText: file.newText,
      };
      if (file.line) diff.line = file.line;
      diffs.push(diff);
    }
  }
  presentation.locations = [...locations.values()];
  if (diffs.length > 0) presentation.diffs = diffs;
  const [diff] = diffs;
  if (files.length === 1 && diffs.length === 1 && diff !== undefined) {
    presentation.diff = { path: diff.path, oldText: diff.oldText, newText: diff.newText };
  } else if (files.length > 1) {
    presentation.summary = `Patch touches ${files.length} files`;
  }
}

const PATCH_RESULT_KEYS = ["changedFiles", "createdFiles", "deletedFiles", "movedFiles"] as const;

function resultContentText(object: BoundaryRecord | undefined): string {
  if (!isBoundaryArray(object?.content)) return "";
  const contentItems: string[] = [];
  for (const item of object.content.slice(0, 32)) {
    if (!isBoundaryRecord(item)) continue;
    const itemText = nonEmptyString(item.text);
    if (itemText !== undefined) contentItems.push(itemText);
  }
  return contentItems.join("\n");
}

function appendDetailPaths(paths: string[], values: BoundaryValue, cwd: string): void {
  if (!isBoundaryArray(values)) return;
  for (const rawPath of values.slice(0, MAX_PATCH_FILES - paths.length)) {
    const path = absolutePath(rawPath, cwd);
    if (path && path.length <= MAX_PATCH_PATH && !paths.includes(path)) paths.push(path);
  }
}

function resultPatchPaths(value: PiToolResult, cwd: string): string[] {
  const text = streamedText(value);
  const object = isBoundaryRecord(value) ? value : undefined;
  const content = resultContentText(object);
  if (!`${text ?? ""}\n${content}`.includes("Applied patch successfully")) return [];

  const details = isBoundaryRecord(object?.details) ? object.details : undefined;
  const detailsResult = isBoundaryRecord(details?.result) ? details.result : undefined;
  const paths: string[] = [];
  for (const key of PATCH_RESULT_KEYS) appendDetailPaths(paths, detailsResult?.[key], cwd);
  return paths;
}

const INVALID = Symbol("invalid");

type Parsed<T> = T | undefined | typeof INVALID;

function optionalPositiveInteger(value: BoundaryValue): Parsed<number> {
  if (value === undefined) return undefined;
  return positiveSafeInteger(value) ?? INVALID;
}

function isOptionalString(value: BoundaryValue): boolean {
  return value === undefined || isString(value);
}

function isOptionalSafeInteger(value: BoundaryValue): boolean {
  return value === undefined || (isNumber(value) && Number.isSafeInteger(value));
}

function assignCustomText(candidate: BoundaryRecord, result: EditorToolPresentation): boolean {
  for (const key of ["title", "summary"] as const) {
    const field = candidate[key];
    if (!isOptionalString(field)) return false;
    if (isString(field)) result[key] = field;
  }
  return true;
}

function customLocation(item: BoundaryValue): EditorLocation | undefined {
  if (!isBoundaryRecord(item) || !isString(item.path)) return undefined;
  const line = optionalPositiveInteger(item.line);
  const column = optionalPositiveInteger(item.column);
  if (line === INVALID || column === INVALID) return undefined;
  const location: EditorLocation = { path: item.path };
  if (line !== undefined) location.line = line;
  if (column !== undefined) location.column = column;
  return location;
}

function customLocations(value: BoundaryValue): Parsed<EditorLocation[]> {
  if (value === undefined) return undefined;
  if (!isBoundaryArray(value)) return INVALID;
  const locations: EditorLocation[] = [];
  for (const item of value) {
    const location = customLocation(item);
    if (!location) return INVALID;
    locations.push(location);
  }
  return locations;
}

function customDiff(value: BoundaryValue): Parsed<NonNullable<EditorToolPresentation["diff"]>> {
  if (value === undefined) return undefined;
  const diff = isBoundaryRecord(value) ? value : undefined;
  if (!diff || !isString(diff.path) || !isString(diff.oldText) || !isString(diff.newText))
    return INVALID;
  return { path: diff.path, oldText: diff.oldText, newText: diff.newText };
}

function customDiffEntry(item: BoundaryValue): EditorDiff | undefined {
  const value = isBoundaryRecord(item) ? item : undefined;
  if (!value || !isString(value.path) || !isString(value.oldText) || !isString(value.newText))
    return undefined;
  if (value.oldText.length > MAX_PATCH_DIFF_TEXT || value.newText.length > MAX_PATCH_DIFF_TEXT)
    return undefined;
  const line = optionalPositiveInteger(value.line);
  if (line === INVALID) return undefined;
  const diff: EditorDiff = { path: value.path, oldText: value.oldText, newText: value.newText };
  if (line !== undefined) diff.line = line;
  return diff;
}

function customDiffs(value: BoundaryValue): Parsed<EditorDiff[]> {
  if (value === undefined) return undefined;
  if (!isBoundaryArray(value) || value.length > MAX_PATCH_FILES) return INVALID;
  const diffs: EditorDiff[] = [];
  for (const item of value) {
    const diff = customDiffEntry(item);
    if (!diff) return INVALID;
    diffs.push(diff);
  }
  return diffs;
}

function customTerminal(
  value: BoundaryValue,
): Parsed<NonNullable<EditorToolPresentation["terminal"]>> {
  if (value === undefined) return undefined;
  const terminal = isBoundaryRecord(value) ? value : undefined;
  if (
    !terminal ||
    !isOptionalString(terminal.command) ||
    !isOptionalString(terminal.cwd) ||
    !isOptionalSafeInteger(terminal.exitCode)
  )
    return INVALID;
  const result: NonNullable<EditorToolPresentation["terminal"]> = {};
  if (isString(terminal.command)) result.command = terminal.command;
  if (isString(terminal.cwd)) result.cwd = terminal.cwd;
  if (isNumber(terminal.exitCode)) result.exitCode = terminal.exitCode;
  return result;
}

function customPresentation(value: BoundaryValue): EditorToolPresentation | undefined {
  const candidate = isBoundaryRecord(value) ? value : undefined;
  if (!candidate) return undefined;
  const result: EditorToolPresentation = {};
  if (!assignCustomText(candidate, result)) return undefined;
  const locations = customLocations(candidate.locations);
  const diff = customDiff(candidate.diff);
  const diffs = customDiffs(candidate.diffs);
  const terminal = customTerminal(candidate.terminal);
  if (locations === INVALID || diff === INVALID || diffs === INVALID || terminal === INVALID)
    return undefined;
  if (locations) result.locations = locations;
  if (diff) result.diff = diff;
  if (diffs) result.diffs = diffs;
  if (terminal) result.terminal = terminal;
  return result;
}

function copy(result: ToolPresentationResult): ToolPresentationResult {
  return { ...result, presentation: structuredClone(result.presentation) };
}

type StartDescriber = (
  result: ToolPresentationResult,
  values: BoundaryRecord,
  baseCwd: string,
) => void;

function argumentPath(values: BoundaryRecord, baseCwd: string): string | undefined {
  return absolutePath(values.path ?? values.file_path, baseCwd);
}

function describeFileTool(kind: "read" | "write" | "edit"): StartDescriber {
  return (result, values, baseCwd) => {
    result.kind = kind;
    const path = argumentPath(values, baseCwd);
    if (path) {
      const location: EditorLocation = { path };
      const line = positiveSafeInteger(values.line);
      const column = positiveSafeInteger(values.column);
      if (line) location.line = line;
      if (column) location.column = column;
      result.presentation.locations = [location];
    }
    if (kind !== "edit") return;
    const edit = editValues(values);
    if (path && edit.oldText !== undefined && edit.newText !== undefined)
      result.presentation.diff = { path, oldText: edit.oldText, newText: edit.newText };
  };
}

const describeShellTool: StartDescriber = (result, values, baseCwd) => {
  const parsedPatch = parsedPatchesFromArgs(values, baseCwd);
  if (parsedPatch) {
    result.kind = "edit";
    result.presentation.title = `${result.toolName} (apply_patch)`;
    applyParsedPatchPresentation(result.presentation, parsedPatch);
    return;
  }
  result.kind = "terminal";
  result.presentation.terminal = {
    command: nonEmptyString(values.command ?? values.cmd),
    cwd: absolutePath(values.cwd, baseCwd) ?? baseCwd,
  };
};

const describeApplyPatchTool: StartDescriber = (result, values, baseCwd) => {
  result.kind = "edit";
  const parsedPatch = parsedPatchesFromArgs(values, baseCwd);
  if (parsedPatch) {
    applyParsedPatchPresentation(result.presentation, parsedPatch);
    return;
  }
  const path = argumentPath(values, baseCwd);
  if (!path) return;
  result.presentation.locations = [{ path }];
  if (!isString(values.oldText) || !isString(values.newText)) return;
  result.presentation.diff = { path, oldText: values.oldText, newText: values.newText };
  const diff: EditorDiff = { path, oldText: values.oldText, newText: values.newText };
  const line = positiveSafeInteger(values.line);
  if (line) diff.line = line;
  result.presentation.diffs = [diff];
};

const describeCustomTool: StartDescriber = (result, values) => {
  const details = isBoundaryRecord(values.details) ? values.details : undefined;
  const custom = customPresentation(details?.editorToolPresentation);
  if (custom) result.presentation = custom;
};

const START_DESCRIBERS: ReadonlyMap<string, StartDescriber> = new Map([
  ["read", describeFileTool("read")],
  ["write", describeFileTool("write")],
  ["edit", describeFileTool("edit")],
  ["shell", describeShellTool],
  ["bash", describeShellTool],
  ["exec", describeShellTool],
  ["apply_patch", describeApplyPatchTool],
  ["apply-patch", describeApplyPatchTool],
]);

function appendResultPatchLocations(
  presentation: EditorToolPresentation,
  resultPaths: readonly string[],
): void {
  if (resultPaths.length === 0) return;
  const locations = presentation.locations ?? [];
  const seen = new Set(locations.map((location) => location.path));
  for (const path of resultPaths) {
    if (locations.length >= MAX_PATCH_FILES) break;
    if (seen.has(path)) continue;
    seen.add(path);
    locations.push({ path });
  }
  presentation.locations = locations;
}

function applyResultExitCode(presentation: EditorToolPresentation, value: PiToolResult): void {
  const resultRecord = isBoundaryRecord(value) ? value : undefined;
  const exitCode = resultRecord?.exitCode ?? resultRecord?.exit_code;
  if (isNumber(exitCode) && Number.isSafeInteger(exitCode) && presentation.terminal)
    presentation.terminal.exitCode = exitCode;
}

export class ToolPresentationTracker {
  readonly #calls = new Map<string, Tracked>();
  readonly #terminalCalls: string[] = [];

  isTerminal(toolCallId: string): boolean {
    return this.#calls.get(toolCallId)?.terminal === true;
  }

  #mergeCustomPresentation(tracked: Tracked, value: PiToolResult): void {
    if (tracked.result.kind !== "generic") return;
    const details = recordField(value, "details");
    const custom = customPresentation(details?.editorToolPresentation);
    if (custom) tracked.result.presentation = { ...tracked.result.presentation, ...custom };
  }

  #absorbResult(tracked: Tracked, value: PiToolResult): void {
    const text = streamedText(value);
    if (text !== undefined) tracked.result.text = text;
    this.#mergeCustomPresentation(tracked, value);
    appendResultPatchLocations(tracked.result.presentation, resultPatchPaths(value, tracked.cwd));
  }

  #retainTerminal(toolCallId: string): void {
    this.#terminalCalls.push(toolCallId);
    if (this.#terminalCalls.length <= MAX_TERMINAL_CALLS) return;
    const evicted = this.#terminalCalls.shift();
    if (evicted !== undefined && this.#calls.get(evicted)?.terminal) this.#calls.delete(evicted);
  }

  start({ toolCallId, toolName, args, cwd }: StartInput): ToolPresentationResult {
    const existing = this.#calls.get(toolCallId);
    if (existing) return copy(existing.result);

    const values = isBoundaryRecord(args) ? args : {};
    const baseCwd = resolve(cwd ?? process.cwd());
    const result: ToolPresentationResult = {
      presentation: { title: toolName },
      kind: "generic",
      status: "running",
      toolCallId,
      toolName,
    };
    const describe = START_DESCRIBERS.get(toolName.toLowerCase()) ?? describeCustomTool;
    describe(result, values, baseCwd);

    this.#calls.set(toolCallId, { result, terminal: false, cwd: baseCwd });
    return copy(result);
  }

  update({ toolCallId, result }: UpdateInput): ToolPresentationResult | undefined {
    const tracked = this.#calls.get(toolCallId);
    if (!tracked || tracked.terminal) return undefined;
    this.#absorbResult(tracked, result);
    return copy(tracked.result);
  }

  end({ toolCallId, result, isError }: EndInput): ToolPresentationResult | undefined {
    const tracked = this.#calls.get(toolCallId);
    if (!tracked || tracked.terminal) return undefined;
    this.#absorbResult(tracked, result);
    applyResultExitCode(tracked.result.presentation, result);
    tracked.result.status = isError ? "failed" : "completed";
    tracked.terminal = true;
    this.#retainTerminal(toolCallId);
    return copy(tracked.result);
  }
}
