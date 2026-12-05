import fs from "node:fs/promises";
import type { BigIntStats, Stats } from "node:fs";
import path from "node:path";
import { URL } from "node:url";
import { isRuntimeArray, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  arr,
  bool,
  int,
  map,
  nul,
  obj,
  opt,
  str,
  union,
  unknown,
  compile,
} from "@earendil-works/pi-schema";
import { isBooleanValue } from "./schema-guards.ts";
import {
  isUnderDirLexical,
  normalizeEphemeralMapKey,
  normalizeFilePathLexical,
  pathsEqualLexical,
  uriToDiskPath,
  uriToPathAsync,
} from "../path-utils.ts";
import { convertCharacterOffset, lineTextAt, type PositionEncoding } from "./position-encoding.ts";
import { recordLspMutationAsync, type LspMutationContext } from "../lsp-mutation.ts";
import { detectLineEnding, normalizeToLF, restoreLineEndings } from "../host-edit-normalize.ts";

export interface LSPPosition {
  line: number;
  character: number;
}

export interface LSPRange {
  start: LSPPosition;
  end: LSPPosition;
}

export interface LSPTextEdit {
  range: LSPRange;
  newText: string;
}

interface TextDocumentEdit {
  textDocument: { uri: string; version?: number | null };
  edits: LSPTextEdit[];
}

interface NormalizedWorkspaceEdit {
  changes?: Record<string, unknown[]>;
  documentChanges?: unknown[];
}

interface ResourceOptions {
  overwrite?: boolean;
  ignoreIfExists?: boolean;
  ignoreIfNotExists?: boolean;
  recursive?: boolean;
}

interface CreateFileOp {
  kind: "create";
  uri: string;
  options?: ResourceOptions;
}

interface RenameFileOp {
  kind: "rename";
  oldUri: string;
  newUri: string;
  options?: ResourceOptions;
}

interface DeleteFileOp {
  kind: "delete";
  uri: string;
  options?: ResourceOptions;
}

export interface AppliedWorkspaceFileDetail {
  filePath: string;
  range?: { start: number; end: number };
  importsChanged?: boolean;
}

export interface AppliedWorkspaceEdit {
  descriptions: string[];
  files: string[];
  operationTotal: number;
  appliedOperationTotal: number;
  appliedOperationIndexes: number[];
  operationCounts: {
    textEdits: number;
    create: number;
    rename: number;
    delete: number;
  };
  fileDetails: AppliedWorkspaceFileDetail[];
}

const AppliedWorkspaceEditSchema = obj({
  descriptions: arr(str()),
  files: arr(str()),
  operationTotal: int(),
  appliedOperationTotal: int(),
  appliedOperationIndexes: arr(int()),
  operationCounts: obj({ textEdits: int(), create: int(), rename: int(), delete: int() }),
  fileDetails: arr(
    obj({
      filePath: str(),
      range: opt(obj({ start: int(), end: int() })),
      importsChanged: opt(bool()),
    }),
  ),
});
const isAppliedWorkspaceEdit = compile(AppliedWorkspaceEditSchema).check;

export function partialAppliedWorkspaceEdit(cause: unknown): AppliedWorkspaceEdit | undefined {
  if (!(cause instanceof Error) || !("appliedWorkspaceEdit" in cause)) return undefined;
  const partial = cause.appliedWorkspaceEdit;
  return isAppliedWorkspaceEdit(partial) ? partial : undefined;
}

export interface ApplyWorkspaceEditOptions {
  positionEncoding?: PositionEncoding;
  documentVersions?: ReadonlyMap<string, number>;
  mutationContext?: LspMutationContext;
  observe?: boolean;
}

const JsonObjectSchema = obj({}, { open: true });
const isJsonObject = compile(JsonObjectSchema).check;
const PositionSchema = obj(
  {
    line: int({ minimum: 0 }),
    character: int({ minimum: 0 }),
  },
  { open: true },
);
const TextDocumentEditSchema = obj(
  {
    textDocument: obj(
      {
        uri: str(),
        version: opt(union([int({ minimum: 0 }), nul()])),
      },
      { open: true },
    ),
    edits: arr(unknown()),
  },
  { open: true },
);
const isTextDocumentEdit = compile(TextDocumentEditSchema).check;
const WorkspaceEditEnvelopeSchema = obj(
  { changes: opt(map(arr(unknown()))), documentChanges: opt(arr(unknown())) },
  { open: true },
);
export const isWorkspaceEditEnvelope = compile(WorkspaceEditEnvelopeSchema).check;
const ResourceOptionsSchema = obj(
  {
    overwrite: opt(bool()),
    ignoreIfExists: opt(bool()),
    ignoreIfNotExists: opt(bool()),
    recursive: opt(bool()),
  },
  { open: true },
);
const isResourceOptions = compile(ResourceOptionsSchema).check;
const FsErrorSchema = obj({ code: opt(str()) }, { open: true });
const isFsError = compile(FsErrorSchema).check;
const ResourceOperationSchema = obj(
  {
    kind: str(),
    uri: opt(str()),
    oldUri: opt(str()),
    newUri: opt(str()),
    options: opt(JsonObjectSchema),
  },
  { open: true },
);
const isResourceOperation = compile(ResourceOperationSchema).check;

function comparePosition(a: LSPPosition, b: LSPPosition): number {
  return a.line === b.line ? a.character - b.character : a.line - b.line;
}

const isWireRange = compile(
  obj({ start: PositionSchema, end: PositionSchema }, { open: true }),
).check;
const isWireTextEdit = compile(obj({ range: unknown(), newText: str() }, { open: true })).check;
const isNonNegativeInteger = compile(int({ minimum: 0 })).check;

function isRange<T>(value: T): value is T & LSPRange {
  if (!isWireRange(value)) return false;
  return comparePosition(value.start, value.end) <= 0;
}

function isTextEdit<T>(value: T): value is T & LSPTextEdit {
  return isWireTextEdit(value) && isRange(value.range);
}

function parseTextEdits(value: RuntimeValue, context: string): LSPTextEdit[] {
  if (!isRuntimeArray(value)) throw new Error(`${context}.edits must be an array`);
  if (!value.every(isTextEdit)) throw new Error(`malformed text edit in ${context}`);
  return value;
}

function parseVersion(value: RuntimeValue, context: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isNonNegativeInteger(value)) {
    throw new Error(`${context}.version must be a nonnegative integer or null`);
  }
  return value;
}

function parseResourceOptions(value: RuntimeValue, kind: string): ResourceOptions | undefined {
  if (value === undefined) return undefined;
  if (!isJsonObject(value)) throw new Error(`${kind}.options must be an object`);
  const allowed = new Set(
    kind === "delete" ? ["ignoreIfNotExists", "recursive"] : ["overwrite", "ignoreIfExists"],
  );
  for (const [key, option] of Object.entries(value)) {
    if (!allowed.has(key) || !isBooleanValue(option)) {
      throw new Error(`invalid ${kind}.options.${key}`);
    }
  }
  if (!isResourceOptions(value)) {
    throw new Error(`${kind}.options must contain boolean values`);
  }
  if (value.overwrite === true && value.ignoreIfExists === true) {
    throw new Error(`${kind} cannot set both overwrite and ignoreIfExists`);
  }
  if (kind !== "delete" && value.ignoreIfNotExists !== undefined) {
    throw new Error(`${kind} does not support ignoreIfNotExists`);
  }
  if (kind === "delete" && value.overwrite !== undefined) {
    throw new Error(`delete does not support overwrite`);
  }
  return value;
}

function parseTextDocumentEdit(value: RuntimeValue, context: string): TextDocumentEdit | null {
  if (!isTextDocumentEdit(value)) return null;
  const version = parseVersion(value.textDocument.version, `${context}.textDocument`);
  return {
    textDocument: { uri: value.textDocument.uri, version },
    edits: parseTextEdits(value.edits, context),
  };
}

function parseWorkspaceEdit(edit: {
  changes?: Record<string, unknown[]>;
  documentChanges?: unknown[];
}): void {
  if (edit.changes !== undefined) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      parseTextEdits(edits, `changes[${uri}]`);
    }
  }
  for (const [index, change] of (edit.documentChanges ?? []).entries()) {
    const text = parseTextDocumentEdit(change, `documentChanges[${index}]`);
    if (text) continue;
    if (!isResourceOperation(change)) {
      throw new Error(`malformed documentChanges[${index}]`);
    }
    switch (change.kind) {
      case "create":
        if (change.uri === undefined) throw new Error("create.uri must be a string");
        parseResourceOptions(change.options, "create");
        break;
      case "rename":
        if (change.oldUri === undefined || change.newUri === undefined) {
          throw new Error("rename requires oldUri and newUri strings");
        }
        parseResourceOptions(change.options, "rename");
        break;
      case "delete":
        if (change.uri === undefined) throw new Error("delete.uri must be a string");
        parseResourceOptions(change.options, "delete");
        break;
      default:
        throw new Error(`unsupported workspace resource operation: ${change.kind}`);
    }
  }
}

function formatRange(range: LSPRange): string {
  return `${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`;
}

export function rangesOverlap(a: LSPRange, b: LSPRange): boolean {
  return comparePosition(a.start, b.end) < 0 && comparePosition(b.start, a.end) < 0;
}

function positionsEqual(a: LSPPosition, b: LSPPosition): boolean {
  return a.line === b.line && a.character === b.character;
}

function isEmptyRange(range: LSPRange): boolean {
  return positionsEqual(range.start, range.end);
}

function sortEditsForApplication(edits: LSPTextEdit[]): LSPTextEdit[] {
  return edits
    .map((edit, index) => ({ edit, index }))
    .sort((a, b) => {
      const startDelta = comparePosition(b.edit.range.start, a.edit.range.start);
      if (startDelta !== 0) return startDelta;
      const endDelta = comparePosition(b.edit.range.end, a.edit.range.end);
      if (endDelta !== 0) return endDelta;
      return b.index - a.index;
    })
    .map(({ edit }) => edit);
}

function validateTextEdits(edits: LSPTextEdit[]): LSPTextEdit[] {
  const unique: LSPTextEdit[] = [];
  const seen = new Set<string>();
  for (const edit of edits) {
    if (!isEmptyRange(edit.range)) {
      const key = textEditKey("", edit);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    unique.push(edit);
  }
  const ordered = sortEditsForApplication(unique);
  for (let index = 0; index < ordered.length - 1; index++) {
    const later = ordered[index]?.range;
    const earlier = ordered[index + 1]?.range;
    if (later && earlier && comparePosition(earlier.end, later.start) > 0) {
      throw new Error(
        `overlapping LSP edits: ${formatRange(earlier)} conflicts with ${formatRange(later)}`,
      );
    }
  }
  return unique;
}

function utf16Position(
  content: string,
  position: LSPPosition,
  encoding: PositionEncoding,
): LSPPosition {
  const line = lineTextAt(content, position.line);
  const wireLength = convertCharacterOffset(encoding, line, line.length);
  const hasTrailingCR = line.endsWith("\r");
  const clampedLength = hasTrailingCR ? line.length - 1 : line.length;
  const clampedWireLength = hasTrailingCR ? wireLength - 1 : wireLength;
  if (position.character > clampedWireLength) {
    return { line: position.line, character: clampedLength };
  }
  if (encoding === "utf-16") return position;
  for (let offset = 0; offset <= line.length; offset++) {
    if (encoding === "utf-32" && offset > 0 && offset < line.length) {
      const previous = line.charCodeAt(offset - 1);
      const current = line.charCodeAt(offset);
      if (previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff)
        continue;
    }
    if (convertCharacterOffset(encoding, line, offset) === position.character) {
      return { line: position.line, character: offset };
    }
  }
  throw new Error(`text edit character ${position.character} is not a ${encoding} boundary`);
}

function normalizeTextEditsForContent(
  content: string,
  edits: LSPTextEdit[],
  encoding: PositionEncoding,
): LSPTextEdit[] {
  const lines = content.split("\n");
  const lastLine = Math.max(0, lines.length - 1);
  const ending = detectLineEnding(content);
  const clamp = (position: LSPPosition): LSPPosition => {
    if (position.line >= lines.length) {
      return { line: lastLine, character: (lines[lastLine] ?? "").length };
    }
    return utf16Position(content, position, encoding);
  };
  const converted = edits.map((edit) => {
    const start = clamp(edit.range.start);
    const end = clamp(edit.range.end);
    if (comparePosition(start, end) > 0) throw new Error("text edit range is out of order");
    return {
      ...edit,
      range: { start, end },
      newText: restoreLineEndings(normalizeToLF(edit.newText), ending),
    };
  });
  return validateTextEdits(converted);
}

export function applyTextEditsToString(
  content: string,
  edits: LSPTextEdit[],
  positionEncoding: PositionEncoding = "utf-16",
): string {
  const lines = content.split("\n");
  const normalized = sortEditsForApplication(
    normalizeTextEditsForContent(content, edits, positionEncoding),
  );
  for (const edit of normalized) {
    const { start, end } = edit.range;
    if (start.line === end.line) {
      const line = lines[start.line] ?? "";
      lines[start.line] = line.slice(0, start.character) + edit.newText + line.slice(end.character);
      continue;
    }
    const startLine = lines[start.line] ?? "";
    const endLine = lines[end.line] ?? "";
    const replacement =
      startLine.slice(0, start.character) + edit.newText + endLine.slice(end.character);
    lines.splice(start.line, end.line - start.line + 1, ...replacement.split("\n"));
  }
  return lines.join("\n");
}

function normalizeDocumentChange(
  change: RuntimeValue,
  index: number,
  normalizedByOrigin: ReadonlyMap<string, LSPTextEdit[]>,
): RuntimeValue {
  const text = parseTextDocumentEdit(change, `documentChanges[${index}]`);
  if (!text || !isTextDocumentEdit(change)) return change;
  return {
    ...change,
    edits:
      normalizedByOrigin.get(textEditOriginKey({ kind: "documentChanges", index, edits: [] })) ??
      [],
  };
}

export async function normalizeWorkspaceEditToUtf16(
  edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] },
  positionEncoding: PositionEncoding,
  cwd: string,
): Promise<{ changes?: Record<string, unknown[]>; documentChanges?: unknown[] }> {
  parseWorkspaceEdit(edit);
  if (positionEncoding === "utf-16") return edit;

  const planned = planWorkspaceEdit(edit, true);
  const prepared = await preflightWorkspaceEdit(planned, cwd, { positionEncoding });
  const normalizedByOrigin = new Map<string, LSPTextEdit[]>();
  for (const op of planned) {
    if (op.kind !== "text") continue;
    for (const origin of op.origins ?? []) {
      normalizedByOrigin.set(
        textEditOriginKey(origin),
        prepared.textByOrigin.get(textEditOriginKey(origin)) ?? [],
      );
    }
  }

  const changes: Record<string, unknown[]> = {};
  for (const uri of Object.keys(edit.changes ?? {})) {
    changes[uri] =
      normalizedByOrigin.get(textEditOriginKey({ kind: "changes", uri, edits: [] })) ?? [];
  }
  const documentChanges = (edit.documentChanges ?? []).map((change, index) =>
    normalizeDocumentChange(change, index, normalizedByOrigin),
  );
  const normalized: NormalizedWorkspaceEdit = {};
  if (edit.changes !== undefined) normalized.changes = changes;
  if (edit.documentChanges !== undefined) normalized.documentChanges = documentChanges;
  return normalized;
}

export function flattenWorkspaceTextEdits(edit: {
  changes?: Record<string, unknown[]>;
  documentChanges?: unknown[];
}): Map<string, LSPTextEdit[]> {
  parseWorkspaceEdit(edit);
  const buckets = new Map<string, { uri: string; edits: LSPTextEdit[] }>();
  const push = (uri: string, edits: unknown[]) => {
    const textEdits = parseTextEdits(edits, uri);
    if (textEdits.length === 0) return;
    const key = pathIndexKey(uri);
    const existing = buckets.get(key);
    if (existing) existing.edits.push(...textEdits);
    else buckets.set(key, { uri, edits: [...textEdits] });
  };
  for (const [uri, edits] of Object.entries(edit.changes ?? {})) push(uri, edits);
  for (const change of edit.documentChanges ?? []) {
    const text = parseTextDocumentEdit(change, "documentChanges");
    if (text) push(text.textDocument.uri, text.edits);
  }
  return new Map([...buckets.values()].map(({ uri, edits }) => [uri, edits]));
}

function textEditKey(uri: string, edit: LSPTextEdit): string {
  return [
    pathIndexKey(uri),
    edit.range.start.line,
    edit.range.start.character,
    edit.range.end.line,
    edit.range.end.character,
    edit.newText,
  ].join(":");
}

export interface MergeWorkspaceEditsResult {
  edit: { changes: Record<string, LSPTextEdit[]> };
  droppedConflicts: number;
  inputEditCount: number;
  serverIds: string[];
}

interface MergeBucket {
  uri: string;
  edits: LSPTextEdit[];
}

interface MergeCounters {
  droppedConflicts: number;
  inputEditCount: number;
}

function mergeUriEdits(
  bucket: MergeBucket,
  uri: string,
  edits: LSPTextEdit[],
  seenExact: Set<string>,
  counters: MergeCounters,
): void {
  const kept = bucket.edits;
  for (const edit of edits) {
    counters.inputEditCount += 1;
    const exactKey = isEmptyRange(edit.range) ? undefined : textEditKey(uri, edit);
    if (exactKey !== undefined && seenExact.has(exactKey)) continue;
    if (kept.some((existing) => rangesOverlap(existing.range, edit.range))) {
      counters.droppedConflicts += 1;
      continue;
    }
    if (exactKey !== undefined) seenExact.add(exactKey);
    kept.push(edit);
  }
}

export function mergeWorkspaceTextEditsByPriority(
  entries: Array<{
    serverId: string;
    edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] } | null | undefined;
  }>,
): MergeWorkspaceEditsResult {
  const merged = new Map<string, MergeBucket>();
  const seenExact = new Set<string>();
  const counters: MergeCounters = { droppedConflicts: 0, inputEditCount: 0 };
  const serverIds: string[] = [];
  for (const entry of entries) {
    serverIds.push(entry.serverId);
    if (!entry.edit) continue;
    for (const [uri, edits] of flattenWorkspaceTextEdits(entry.edit)) {
      const key = pathIndexKey(uri);
      const bucket = merged.get(key) ?? { uri, edits: [] };
      mergeUriEdits(bucket, uri, edits, seenExact, counters);
      if (bucket.edits.length > 0) merged.set(key, bucket);
    }
  }
  const changes: Record<string, LSPTextEdit[]> = {};
  for (const { uri, edits } of merged.values()) changes[uri] = edits;
  return {
    edit: { changes },
    droppedConflicts: counters.droppedConflicts,
    inputEditCount: counters.inputEditCount,
    serverIds,
  };
}

type TextEditOrigin =
  | { kind: "changes"; uri: string; edits: LSPTextEdit[] }
  | { kind: "documentChanges"; index: number; edits: LSPTextEdit[] };

type WorkspaceEditOp =
  | {
      kind: "text";
      uri: string;
      edits: LSPTextEdit[];
      version?: number | null;
      origins?: TextEditOrigin[];
    }
  | CreateFileOp
  | RenameFileOp
  | DeleteFileOp;

function pathIndexKey(uri: string): string {
  return normalizeEphemeralMapKey(normalizeFilePathLexical(uriToDiskPath(uri)));
}

function textEditOriginKey(origin: TextEditOrigin): string {
  return origin.kind === "changes" ? `changes:${origin.uri}` : `documentChanges:${origin.index}`;
}

type ResourceOp = CreateFileOp | RenameFileOp | DeleteFileOp;
type TextEditOp = Extract<WorkspaceEditOp, { kind: "text" }>;

function parseResource(change: RuntimeValue): ResourceOp {
  if (!isResourceOperation(change)) {
    throw new Error("malformed workspace resource operation");
  }
  const kind = change.kind;
  if (kind === "create" && change.uri !== undefined) {
    return { kind, uri: change.uri, options: parseResourceOptions(change.options, kind) };
  }
  if (kind === "rename" && change.oldUri !== undefined && change.newUri !== undefined) {
    return {
      kind,
      oldUri: change.oldUri,
      newUri: change.newUri,
      options: parseResourceOptions(change.options, kind),
    };
  }
  if (kind === "delete" && change.uri !== undefined) {
    return { kind, uri: change.uri, options: parseResourceOptions(change.options, kind) };
  }
  throw new Error(`unsupported workspace resource operation: ${kind}`);
}

interface PendingTextEdit {
  uri: string;
  edits: LSPTextEdit[];
  version?: number | null;
  origins?: TextEditOrigin[];
}

interface WorkspaceEditPlan {
  ops: WorkspaceEditOp[];
  pending: Map<string, PendingTextEdit>;
  descendants: Map<string, Set<string>>;
  indexedAncestors: Map<string, string[]>;
  seenResources: Set<string>;
  pathKeys: Map<string, string>;
  trackOrigins: boolean;
}

function planIndexKey(plan: WorkspaceEditPlan, uri: string): string {
  const cached = plan.pathKeys.get(uri);
  if (cached !== undefined) return cached;
  const key = pathIndexKey(uri);
  plan.pathKeys.set(uri, key);
  return key;
}

function addPlanIndex(plan: WorkspaceEditPlan, key: string): void {
  const ancestors: string[] = [];
  let current = key;
  while (true) {
    const set = plan.descendants.get(current) ?? new Set<string>();
    set.add(key);
    plan.descendants.set(current, set);
    ancestors.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  plan.indexedAncestors.set(key, ancestors);
}

function removePlanIndex(plan: WorkspaceEditPlan, key: string): void {
  for (const ancestor of plan.indexedAncestors.get(key) ?? []) {
    plan.descendants.get(ancestor)?.delete(key);
  }
  plan.indexedAncestors.delete(key);
}

function numericVersion(version: number | null | undefined): number | undefined {
  return version === null ? undefined : version;
}

function mergeIntoPending(
  existing: PendingTextEdit,
  uri: string,
  edits: LSPTextEdit[],
  version: number | null | undefined,
  origin: TextEditOrigin | undefined,
): void {
  const existingNumeric = numericVersion(existing.version);
  const incomingNumeric = numericVersion(version);
  if (
    existingNumeric !== undefined &&
    incomingNumeric !== undefined &&
    existingNumeric !== incomingNumeric
  ) {
    throw new Error(`conflicting text document versions for ${uri}`);
  }
  existing.edits.push(...edits);
  if (origin) (existing.origins ??= []).push(origin);
  if (existingNumeric === undefined && incomingNumeric !== undefined) existing.version = version;
}

function queueTextEdits(
  plan: WorkspaceEditPlan,
  uri: string,
  edits: LSPTextEdit[],
  version: number | null | undefined,
  origin: TextEditOrigin | undefined,
): void {
  const key = planIndexKey(plan, uri);
  const existing = plan.pending.get(key);
  if (existing) {
    mergeIntoPending(existing, uri, edits, version, origin);
    return;
  }
  plan.pending.set(
    key,
    origin
      ? { uri, edits: [...edits], version, origins: [origin] }
      : { uri, edits: [...edits], version },
  );
  addPlanIndex(plan, key);
}

function flushPlannedUri(plan: WorkspaceEditPlan, uri: string): void {
  const key = planIndexKey(plan, uri);
  const item = plan.pending.get(key);
  if (!item) return;
  plan.pending.delete(key);
  removePlanIndex(plan, key);
  plan.ops.push({ kind: "text", ...item });
}

function flushPlannedSubtree(plan: WorkspaceEditPlan, uri: string): void {
  for (const candidate of plan.descendants.get(planIndexKey(plan, uri)) ?? []) {
    const item = plan.pending.get(candidate);
    if (item) flushPlannedUri(plan, item.uri);
  }
}

function resourcePlanKey(plan: WorkspaceEditPlan, resource: ResourceOp): string {
  if (resource.kind === "rename") {
    return `rename:${planIndexKey(plan, resource.oldUri)}:${planIndexKey(plan, resource.newUri)}`;
  }
  return `${resource.kind}:${planIndexKey(plan, resource.uri)}`;
}

function flushBeforeResource(plan: WorkspaceEditPlan, resource: ResourceOp): void {
  if (resource.kind === "create") {
    flushPlannedUri(plan, resource.uri);
    return;
  }
  if (resource.kind === "rename") {
    flushPlannedSubtree(plan, resource.oldUri);
    flushPlannedSubtree(plan, resource.newUri);
    return;
  }
  flushPlannedSubtree(plan, resource.uri);
}

function planDocumentChange(plan: WorkspaceEditPlan, change: RuntimeValue, index: number): void {
  const text = parseTextDocumentEdit(change, `documentChanges[${index}]`);
  if (text) {
    const origin: TextEditOrigin | undefined = plan.trackOrigins
      ? { kind: "documentChanges", index, edits: text.edits }
      : undefined;
    queueTextEdits(plan, text.textDocument.uri, text.edits, text.textDocument.version, origin);
    return;
  }
  const resource = parseResource(change);
  const resourceKey = resourcePlanKey(plan, resource);
  if (plan.seenResources.has(resourceKey)) {
    throw new Error(`duplicate workspace resource operation: ${resourceKey}`);
  }
  plan.seenResources.add(resourceKey);
  flushBeforeResource(plan, resource);
  plan.ops.push(resource);
}

function planWorkspaceEdit(
  edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] },
  trackOrigins = false,
): WorkspaceEditOp[] {
  parseWorkspaceEdit(edit);
  const plan: WorkspaceEditPlan = {
    ops: [],
    pending: new Map(),
    descendants: new Map(),
    indexedAncestors: new Map(),
    seenResources: new Set(),
    pathKeys: new Map(),
    trackOrigins,
  };
  for (const [uri, edits] of Object.entries(edit.changes ?? {})) {
    const parsed = parseTextEdits(edits, `changes[${uri}]`);
    const origin: TextEditOrigin | undefined = trackOrigins
      ? { kind: "changes", uri, edits: parsed }
      : undefined;
    queueTextEdits(plan, uri, parsed, undefined, origin);
  }
  for (const [index, change] of (edit.documentChanges ?? []).entries()) {
    planDocumentChange(plan, change, index);
  }
  for (const item of plan.pending.values()) flushPlannedUri(plan, item.uri);
  return plan.ops;
}

export function __planWorkspaceEditForTest(edit: {
  changes?: Record<string, unknown[]>;
  documentChanges?: unknown[];
}): number {
  return planWorkspaceEdit(edit).length;
}

function relativeToCwd(filePath: string, cwd: string): string {
  const rel = path.relative(cwd, filePath) || path.basename(filePath);
  return rel.replace(/\\/g, "/");
}

const IMPORT_RELEVANT_LINE = /^\s*import\b|^\s*export\s[^;]*\bfrom\s|\bfrom\s+['"]/;

function importsSignature(text: string): string {
  return text
    .split("\n")
    .filter((line) => IMPORT_RELEVANT_LINE.test(line))
    .join("\n");
}

export function summarizeWorkspaceEdit(
  edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] },
  cwd: string,
): string[] {
  const lines: string[] = [];
  for (const [uri, edits] of flattenWorkspaceTextEdits(edit))
    lines.push(`Apply ${edits.length} edit(s) to ${relativeToCwd(uriToDiskPath(uri), cwd)}`);
  for (const change of edit.documentChanges ?? []) {
    if (!isResourceOperation(change)) continue;
    if (change.kind === "create" && change.uri !== undefined) {
      lines.push(`Create ${relativeToCwd(uriToDiskPath(change.uri), cwd)}`);
    } else if (
      change.kind === "rename" &&
      change.oldUri !== undefined &&
      change.newUri !== undefined
    ) {
      lines.push(
        `Rename ${relativeToCwd(uriToDiskPath(change.oldUri), cwd)} → ${relativeToCwd(uriToDiskPath(change.newUri), cwd)}`,
      );
    } else if (change.kind === "delete" && change.uri !== undefined) {
      lines.push(`Delete ${relativeToCwd(uriToDiskPath(change.uri), cwd)}`);
    }
  }
  return lines;
}

type VirtualFile = { exists: boolean; directory: boolean; content?: string };

async function lstatOrMissing(filePath: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(filePath);
  } catch (err) {
    if (isFsError(err) && err.code === "ENOENT") return undefined;
    throw err;
  }
}

export function isSameFsIdentity(
  a: { dev: bigint; ino: bigint },
  b: { dev: bigint; ino: bigint },
): boolean {
  return a.dev === b.dev && a.ino !== 0n && b.ino !== 0n && a.ino === b.ino;
}

async function bigintLstatOrMissing(filePath: string): Promise<BigIntStats | undefined> {
  try {
    return await fs.lstat(filePath, { bigint: true });
  } catch (err) {
    if (isFsError(err) && err.code === "ENOENT") return undefined;
    throw err;
  }
}

async function isSameFsEntry(a: string, b: string): Promise<boolean> {
  const [statA, statB] = await Promise.all([bigintLstatOrMissing(a), bigintLstatOrMissing(b)]);
  return Boolean(statA && statB && isSameFsIdentity(statA, statB));
}

async function assertParentIsUsable(
  filePath: string,
  stateFor: (filePath: string) => Promise<VirtualFile>,
): Promise<void> {
  let current = path.dirname(filePath);
  while (true) {
    const known = await stateFor(current);
    if (known.exists) {
      if (!known.directory) throw new Error(`resource parent is not a directory: ${current}`);
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`resource parent does not exist: ${filePath}`);
    current = parent;
  }
}

async function resolveExistingAncestor(filePath: string): Promise<string> {
  let current = path.resolve(filePath);
  const tail: string[] = [];
  while (true) {
    try {
      const resolved = await fs.realpath(current);
      return path.join(resolved, ...tail.reverse());
    } catch (err) {
      const code = isFsError(err) ? err.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function createWorkspaceUriConfiner(cwd: string): Promise<(uri: string) => Promise<string>> {
  const root = await resolveExistingAncestor(cwd);
  return async (uri: string): Promise<string> => {
    let filePath = "";
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== "file:" || (parsed.host !== "" && parsed.hostname !== "localhost"))
        throw new Error("URI must be a local file URI");
      filePath = await uriToPathAsync(uri);
    } catch (err) {
      throw new Error(
        `invalid workspace edit URI ${uri}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!path.isAbsolute(filePath))
      throw new Error(`workspace edit path escapes workspace: ${uri}`);
    const resolved = await resolveExistingAncestor(filePath);
    if (!isUnderDirLexical(resolved, root))
      throw new Error(`workspace edit path escapes workspace: ${uri}`);
    return filePath;
  };
}

export async function validateWorkspaceEdit(
  edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] },
  cwd: string,
): Promise<void> {
  const planned = planWorkspaceEdit(edit);
  await preflightWorkspaceEdit(planned, cwd, {});
}

interface VirtualMove {
  from: string;
  to: string;
  directory: boolean;
}

interface VirtualWorkspace {
  files: Map<string, VirtualFile>;
  overrides: Map<string, VirtualFile>;
  moves: VirtualMove[];
  tombstones: Array<{ path: string; directory: boolean }>;
}

function resolveVirtualPath(vfs: VirtualWorkspace, filePath: string): string | undefined {
  let resolved = filePath;
  for (let index = vfs.moves.length - 1; index >= 0; index--) {
    const move = vfs.moves[index];
    if (
      isUnderDirLexical(resolved, move.to) &&
      (move.directory || pathsEqualLexical(resolved, move.to))
    ) {
      const suffix = path.relative(move.to, resolved);
      resolved = suffix ? path.join(move.from, suffix) : move.from;
      continue;
    }
    if (
      isUnderDirLexical(resolved, move.from) &&
      (move.directory || pathsEqualLexical(resolved, move.from))
    ) {
      return undefined;
    }
  }
  return resolved;
}

function isTombstoned(vfs: VirtualWorkspace, filePath: string): boolean {
  return vfs.tombstones.some(
    (tombstone) =>
      pathsEqualLexical(filePath, tombstone.path) ||
      (tombstone.directory && isUnderDirLexical(filePath, tombstone.path)),
  );
}

function clearTombstonesUnder(vfs: VirtualWorkspace, filePath: string): void {
  for (let index = vfs.tombstones.length - 1; index >= 0; index--) {
    const tombstone = vfs.tombstones[index];
    if (
      pathsEqualLexical(tombstone.path, filePath) ||
      isUnderDirLexical(tombstone.path, filePath)
    ) {
      vfs.tombstones.splice(index, 1);
    }
  }
}

async function virtualStateFor(vfs: VirtualWorkspace, filePath: string): Promise<VirtualFile> {
  if (isTombstoned(vfs, filePath)) return { exists: false, directory: false };
  const physicalPath = resolveVirtualPath(vfs, filePath);
  if (!physicalPath) {
    return (
      vfs.overrides.get(normalizeFilePathLexical(filePath)) ?? { exists: false, directory: false }
    );
  }
  const key = normalizeFilePathLexical(physicalPath);
  const known = vfs.files.get(key);
  if (known) return known;
  const stat = await lstatOrMissing(physicalPath);
  const value = { exists: Boolean(stat), directory: stat?.isDirectory() ?? false };
  vfs.files.set(key, value);
  return value;
}

async function virtualContentFor(
  vfs: VirtualWorkspace,
  filePath: string,
  state: VirtualFile,
): Promise<string> {
  if (!state.exists || state.directory) {
    throw new Error(`text edit target is not a file: ${filePath}`);
  }
  if (state.content !== undefined) return state.content;
  const physicalPath = resolveVirtualPath(vfs, filePath);
  if (!physicalPath) throw new Error(`text edit target does not exist: ${filePath}`);
  const content = await fs.readFile(physicalPath, "utf-8");
  state.content = content;
  return content;
}

interface PreflightResult {
  text: Map<WorkspaceEditOp, LSPTextEdit[]>;
  textByOrigin: Map<string, LSPTextEdit[]>;
  ignored: Set<WorkspaceEditOp>;
}

interface PreflightContext extends PreflightResult {
  confine: (uri: string) => Promise<string>;
  vfs: VirtualWorkspace;
  options: ApplyWorkspaceEditOptions;
}

function assertCurrentDocumentVersion(
  version: number | null | undefined,
  filePath: string,
  options: ApplyWorkspaceEditOptions,
): void {
  if (version === undefined || version === null) return;
  const current = options.documentVersions?.get(normalizeFilePathLexical(filePath));
  if (current === undefined || current !== version) {
    throw new Error(
      `stale text document version for ${filePath}: expected ${version}, current ${current ?? "unknown"}`,
    );
  }
}

async function preflightTextOp(ctx: PreflightContext, op: TextEditOp): Promise<void> {
  const filePath = await ctx.confine(op.uri);
  const state = await virtualStateFor(ctx.vfs, filePath);
  assertCurrentDocumentVersion(op.version, filePath, ctx.options);
  const content = await virtualContentFor(ctx.vfs, filePath, state);
  const encoding = ctx.options.positionEncoding ?? "utf-16";
  const normalized = normalizeTextEditsForContent(content, op.edits, encoding);
  ctx.text.set(op, normalized);
  for (const origin of op.origins ?? []) {
    ctx.textByOrigin.set(
      textEditOriginKey(origin),
      normalizeTextEditsForContent(content, origin.edits, encoding),
    );
  }
  state.content = applyTextEditsToString(content, normalized);
}

async function preflightCreateOp(ctx: PreflightContext, op: CreateFileOp): Promise<void> {
  const filePath = await ctx.confine(op.uri);
  const state = await virtualStateFor(ctx.vfs, filePath);
  await assertParentIsUsable(filePath, (candidate) => virtualStateFor(ctx.vfs, candidate));
  if (state.exists) {
    if (op.options?.ignoreIfExists) {
      ctx.ignored.add(op);
      return;
    }
    if (!op.options?.overwrite || state.directory) {
      throw new Error(`create target already exists: ${filePath}`);
    }
    state.content = "";
    return;
  }
  clearTombstonesUnder(ctx.vfs, filePath);
  state.exists = true;
  state.directory = false;
  state.content = "";
  const physicalPath = resolveVirtualPath(ctx.vfs, filePath);
  if (physicalPath) ctx.vfs.files.set(normalizeFilePathLexical(physicalPath), state);
  else ctx.vfs.overrides.set(normalizeFilePathLexical(filePath), state);
}

function sameResolvedDiskPath(oldDisk: string, newDisk: string): boolean {
  return path.resolve(oldDisk).replace(/\\/g, "/") === path.resolve(newDisk).replace(/\\/g, "/");
}

async function renameDestinationAccepted(
  ctx: PreflightContext,
  op: RenameFileOp,
  endpoints: { source: VirtualFile; destination: VirtualFile; oldDisk: string; newDisk: string },
  newPath: string,
): Promise<boolean> {
  const { source, destination, oldDisk, newDisk } = endpoints;
  if (!destination.exists) return true;
  if (destination === source || (await isSameFsEntry(oldDisk, newDisk))) return true;
  if (op.options?.ignoreIfExists) {
    ctx.ignored.add(op);
    return false;
  }
  if (!op.options?.overwrite) throw new Error(`rename destination already exists: ${newPath}`);
  return true;
}

function recordVirtualRename(
  vfs: VirtualWorkspace,
  move: VirtualMove,
  source: VirtualFile,
  sourceFromOverride: boolean,
): void {
  if (!sourceFromOverride) {
    vfs.moves.push(move);
    return;
  }
  vfs.overrides.delete(normalizeFilePathLexical(move.from));
  const destinationPhysicalPath = resolveVirtualPath(vfs, move.to);
  if (destinationPhysicalPath)
    vfs.files.set(normalizeFilePathLexical(destinationPhysicalPath), source);
  else vfs.overrides.set(normalizeFilePathLexical(move.to), source);
}

async function preflightRenameOp(ctx: PreflightContext, op: RenameFileOp): Promise<void> {
  const oldPath = await ctx.confine(op.oldUri);
  const newPath = await ctx.confine(op.newUri);
  const oldDisk = uriToDiskPath(op.oldUri);
  const newDisk = uriToDiskPath(op.newUri);
  if (sameResolvedDiskPath(oldDisk, newDisk)) {
    throw new Error("rename source and destination must differ");
  }
  const source = await virtualStateFor(ctx.vfs, oldPath);
  if (!source.exists) throw new Error(`rename source does not exist: ${oldPath}`);
  const sourceFromOverride = resolveVirtualPath(ctx.vfs, oldPath) === undefined;
  await assertParentIsUsable(newPath, (candidate) => virtualStateFor(ctx.vfs, candidate));
  const destination = await virtualStateFor(ctx.vfs, newPath);
  const endpoints = { source, destination, oldDisk, newDisk };
  if (!(await renameDestinationAccepted(ctx, op, endpoints, newPath))) return;
  clearTombstonesUnder(ctx.vfs, newPath);
  if (!source.directory) await virtualContentFor(ctx.vfs, oldPath, source);
  const move = { from: oldPath, to: newPath, directory: source.directory };
  recordVirtualRename(ctx.vfs, move, source, sourceFromOverride);
}

async function preflightDeleteOp(ctx: PreflightContext, op: DeleteFileOp): Promise<void> {
  const filePath = await ctx.confine(op.uri);
  const state = await virtualStateFor(ctx.vfs, filePath);
  if (!state.exists) {
    if (!op.options?.ignoreIfNotExists) {
      throw new Error(`delete target does not exist: ${filePath}`);
    }
    ctx.ignored.add(op);
    return;
  }
  if (state.directory && !op.options?.recursive) {
    throw new Error(`delete directory requires recursive: ${filePath}`);
  }
  state.exists = false;
  state.content = undefined;
  ctx.vfs.tombstones.push({ path: filePath, directory: state.directory });
}

function preflightOperation(ctx: PreflightContext, op: WorkspaceEditOp): Promise<void> {
  if (op.kind === "text") return preflightTextOp(ctx, op);
  if (op.kind === "create") return preflightCreateOp(ctx, op);
  if (op.kind === "rename") return preflightRenameOp(ctx, op);
  return preflightDeleteOp(ctx, op);
}

async function preflightWorkspaceEdit(
  planned: WorkspaceEditOp[],
  cwd: string,
  options: ApplyWorkspaceEditOptions,
): Promise<PreflightResult> {
  const ctx: PreflightContext = {
    confine: await createWorkspaceUriConfiner(cwd),
    vfs: { files: new Map(), overrides: new Map(), moves: [], tombstones: [] },
    options,
    text: new Map(),
    textByOrigin: new Map(),
    ignored: new Set(),
  };
  for (const op of planned) await preflightOperation(ctx, op);
  return { text: ctx.text, textByOrigin: ctx.textByOrigin, ignored: ctx.ignored };
}

interface ApplyProgress {
  cwd: string;
  descriptions: string[];
  touchedFiles: Set<string>;
  fileDetails: AppliedWorkspaceFileDetail[];
  appliedOperationIndexes: number[];
  appliedOperationTotal: number;
  operationIndex: number;
  operationTotal: number;
  operationCounts: AppliedWorkspaceEdit["operationCounts"];
  prepared: PreflightResult | undefined;
}

function operationSize(progress: ApplyProgress, op: WorkspaceEditOp): number {
  return op.kind === "text" ? (progress.prepared?.text.get(op)?.length ?? 0) : 1;
}

function markApplied(progress: ApplyProgress, op: WorkspaceEditOp): void {
  const count = operationSize(progress, op);
  for (let index = 0; index < count; index++) {
    if (progress.appliedOperationIndexes.length < 100) {
      progress.appliedOperationIndexes.push(progress.operationIndex + index);
    }
  }
  progress.appliedOperationTotal += count;
  progress.operationIndex += count;
}

function skipOperation(progress: ApplyProgress, op: WorkspaceEditOp): void {
  progress.operationIndex += operationSize(progress, op);
}

function progressResult(progress: ApplyProgress): AppliedWorkspaceEdit {
  return {
    descriptions: progress.descriptions,
    files: [...progress.touchedFiles],
    operationTotal: progress.operationTotal,
    appliedOperationTotal: progress.appliedOperationTotal,
    appliedOperationIndexes: progress.appliedOperationIndexes,
    operationCounts: progress.operationCounts,
    fileDetails: progress.fileDetails,
  };
}

function countPlannedOperations(progress: ApplyProgress, planned: WorkspaceEditOp[]): void {
  for (const op of planned) {
    const size = operationSize(progress, op);
    if (op.kind === "text") progress.operationCounts.textEdits += size;
    else progress.operationCounts[op.kind]++;
    progress.operationTotal += size;
  }
}

async function applyTextOp(progress: ApplyProgress, op: TextEditOp): Promise<void> {
  const filePath = await uriToPathAsync(op.uri);
  const diskPath = uriToDiskPath(op.uri);
  const edits = progress.prepared?.text.get(op) ?? [];
  if (edits.length === 0) {
    skipOperation(progress, op);
    return;
  }
  const content = await fs.readFile(diskPath, "utf-8");
  const updated = applyTextEditsToString(content, edits, "utf-16");
  await fs.writeFile(diskPath, updated, "utf-8");
  const start = Math.min(...edits.map((item) => item.range.start.line + 1));
  const end = Math.max(...edits.map((item) => item.range.end.line + 1));
  progress.touchedFiles.add(filePath);
  progress.fileDetails.push({
    filePath,
    range: { start, end },
    importsChanged: importsSignature(content) !== importsSignature(updated),
  });
  markApplied(progress, op);
  progress.descriptions.push(
    `Applied ${edits.length} edit(s) to ${relativeToCwd(filePath, progress.cwd)}`,
  );
}

async function applyCreateOp(progress: ApplyProgress, op: CreateFileOp): Promise<void> {
  const filePath = await uriToPathAsync(op.uri);
  const diskPath = uriToDiskPath(op.uri);
  await fs.mkdir(path.dirname(diskPath), { recursive: true });
  if (op.options?.overwrite) await fs.writeFile(diskPath, "", "utf-8");
  else await fs.writeFile(diskPath, "", { flag: "wx" });
  progress.touchedFiles.add(filePath);
  progress.fileDetails.push({ filePath, range: { start: 1, end: 1 }, importsChanged: false });
  markApplied(progress, op);
  progress.descriptions.push(`Created ${relativeToCwd(filePath, progress.cwd)}`);
}

async function applyRenameOp(progress: ApplyProgress, op: RenameFileOp): Promise<void> {
  const [oldPath, newPath] = await Promise.all([
    uriToPathAsync(op.oldUri),
    uriToPathAsync(op.newUri),
  ]);
  const newDisk = uriToDiskPath(op.newUri);
  await fs.mkdir(path.dirname(newDisk), { recursive: true });
  if (op.options?.overwrite) await fs.rm(newDisk, { recursive: true, force: true });
  await fs.rename(uriToDiskPath(op.oldUri), newDisk);
  progress.touchedFiles.add(oldPath);
  progress.touchedFiles.add(newPath);
  progress.fileDetails.push(
    { filePath: oldPath, range: { start: 1, end: 1 }, importsChanged: true },
    { filePath: newPath, range: { start: 1, end: 1 }, importsChanged: true },
  );
  markApplied(progress, op);
  const { cwd } = progress;
  progress.descriptions.push(
    `Renamed ${relativeToCwd(oldPath, cwd)} → ${relativeToCwd(newPath, cwd)}`,
  );
}

async function applyDeleteOp(progress: ApplyProgress, op: DeleteFileOp): Promise<void> {
  const filePath = await uriToPathAsync(op.uri);
  await fs.rm(uriToDiskPath(op.uri), { recursive: op.options?.recursive === true, force: false });
  progress.touchedFiles.add(filePath);
  progress.fileDetails.push({ filePath, range: { start: 1, end: 1 }, importsChanged: true });
  markApplied(progress, op);
  progress.descriptions.push(`Deleted ${relativeToCwd(filePath, progress.cwd)}`);
}

function applyPlannedOperation(progress: ApplyProgress, op: WorkspaceEditOp): Promise<void> {
  if (op.kind === "text") return applyTextOp(progress, op);
  if (op.kind === "create") return applyCreateOp(progress, op);
  if (op.kind === "rename") return applyRenameOp(progress, op);
  return applyDeleteOp(progress, op);
}

async function recordObservedMutation(
  options: ApplyWorkspaceEditOptions,
  result: AppliedWorkspaceEdit,
  status: "failed" | "success" | "skipped",
): Promise<void> {
  if (options.mutationContext && options.observe !== false) {
    await recordLspMutationAsync(options.mutationContext, { results: [result], status });
  }
}

function midApplicationFailure(
  cause: string,
  partial: AppliedWorkspaceEdit,
  cwd: string,
): Error & { appliedWorkspaceEdit: AppliedWorkspaceEdit } {
  const alreadyList = partial.files.map((f) => `  • ${relativeToCwd(f, cwd)}`).join("\n");
  return Object.assign(
    new Error(
      `Workspace edit failed mid-application — ${partial.files.length} file(s) already written, no rollback performed:\n${alreadyList}\nCause: ${cause}`,
    ),
    { appliedWorkspaceEdit: partial },
  );
}

export async function applyWorkspaceEdit(
  edit: { changes?: Record<string, unknown[]>; documentChanges?: unknown[] },
  cwd: string,
  options: ApplyWorkspaceEditOptions = {},
): Promise<AppliedWorkspaceEdit> {
  const progress: ApplyProgress = {
    cwd,
    descriptions: [],
    touchedFiles: new Set(),
    fileDetails: [],
    appliedOperationIndexes: [],
    appliedOperationTotal: 0,
    operationIndex: 0,
    operationTotal: 0,
    operationCounts: { textEdits: 0, create: 0, rename: 0, delete: 0 },
    prepared: undefined,
  };
  const planned = planWorkspaceEdit(edit);
  try {
    const prepared = await preflightWorkspaceEdit(planned, cwd, options);
    progress.prepared = prepared;
    countPlannedOperations(progress, planned);
    for (const op of planned) {
      if (prepared.ignored.has(op)) skipOperation(progress, op);
      else await applyPlannedOperation(progress, op);
    }
  } catch (err) {
    const partial = progressResult(progress);
    await recordObservedMutation(options, partial, "failed");
    if (partial.files.length > 0) {
      throw midApplicationFailure(err instanceof Error ? err.message : String(err), partial, cwd);
    }
    throw err;
  }
  const applied = progressResult(progress);
  await recordObservedMutation(
    options,
    applied,
    progress.appliedOperationTotal > 0 ? "success" : "skipped",
  );
  return applied;
}
