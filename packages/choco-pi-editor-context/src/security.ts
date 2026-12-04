import { lstat, realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { errorCode } from "@choco-pi/shared/value-guards";

import {
  EDITOR_CONTEXT_VERSION,
  isEditorContextDocument,
  isEditorContextId,
  isEditorContextOwnerId,
  type EditorContextDocument,
  type EditorPosition,
} from "./protocol.ts";
import {
  isBoundaryRecord,
  isNumber,
  isString,
  type BoundaryRecord,
  type BoundaryValue,
} from "./runtime-values.ts";

export const DEFAULT_SELECTION_TEXT_BYTES = 16 * 1024;
export const DEFAULT_CONTEXT_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_PATH_LENGTH = 4096;
export const DEFAULT_CLOCK_SKEW_MS = 30_000;
export const MAX_EDITOR_CONTEXT_DIAGNOSTICS = 16;

export interface EditorContextValidationLimits {
  selectionTextBytes: number;
  payloadBytes: number;
  pathLength: number;
  clockSkewMs: number;
}

export const DEFAULT_EDITOR_CONTEXT_VALIDATION_LIMITS: Readonly<EditorContextValidationLimits> = {
  selectionTextBytes: DEFAULT_SELECTION_TEXT_BYTES,
  payloadBytes: DEFAULT_CONTEXT_PAYLOAD_BYTES,
  pathLength: DEFAULT_PATH_LENGTH,
  clockSkewMs: DEFAULT_CLOCK_SKEW_MS,
};

export interface EditorContextFileStat {
  isSymbolicLink(): boolean;
  uid?: number;
}

export type EditorContextFileStatCheck = (path: string) => EditorContextFileStat | undefined;

export type EditorContextPathPlatform = "posix" | "win32";
export type EditorContextRealpathResolver = (path: string) => string | undefined;

export interface EditorContextFileSecurityOptions {
  path: string;
  lstat?: EditorContextFileStatCheck;
  currentUid?: number;
}

export interface EditorContextValidationOptions {
  cwd: string;
  sessionId: string;
  ownerId: string;
  generation: number;
  approvedWorkspaceRoots?: readonly string[];
  now?: () => number;
  limits?: Partial<EditorContextValidationLimits>;
  pathPlatform?: EditorContextPathPlatform;
  realpath?: EditorContextRealpathResolver;
  contextFile?: EditorContextFileSecurityOptions;
}

export type EditorContextFileSecurityStatus =
  | "not-applicable"
  | "verified"
  | "ownership-unavailable";

export type EditorContextDiagnosticField =
  | "workspace.root"
  | "buffer.path"
  | "cursor.line"
  | "cursor.column"
  | "selection.start.line"
  | "selection.start.column"
  | "selection.end.line"
  | "selection.end.column";

export type EditorContextDiagnostic =
  | Readonly<{ code: "DOCUMENT_SHAPE_INVALID" }>
  | Readonly<{ code: "UNSUPPORTED_VERSION"; actual?: number }>
  | Readonly<{ code: "INVALID_REQUEST_ID" }>
  | Readonly<{ code: "INVALID_SESSION_ID" }>
  | Readonly<{ code: "INVALID_OWNER_ID" }>
  | Readonly<{ code: "PATH_NOT_ABSOLUTE"; field: "workspace.root" | "buffer.path" }>
  | Readonly<{
      code: "PATH_TOO_LONG";
      field: "workspace.root" | "buffer.path";
      actual: number;
      limit: number;
    }>
  | Readonly<{ code: "WORKSPACE_NOT_APPROVED" }>
  | Readonly<{ code: "WORKSPACE_ROOT_UNRESOLVABLE" }>
  | Readonly<{ code: "BUFFER_PATH_UNRESOLVABLE" }>
  | Readonly<{ code: "BUFFER_OUTSIDE_WORKSPACE" }>
  | Readonly<{ code: "SESSION_MISMATCH" }>
  | Readonly<{ code: "OWNER_MISMATCH" }>
  | Readonly<{ code: "GENERATION_MISMATCH" }>
  | Readonly<{ code: "TIMESTAMP_INVALID" }>
  | Readonly<{ code: "EXPIRY_NOT_AFTER_CAPTURE" }>
  | Readonly<{ code: "CONTEXT_EXPIRED" }>
  | Readonly<{ code: "CAPTURE_TIME_IN_FUTURE"; actual: number; limit: number }>
  | Readonly<{ code: "INVALID_POSITION"; field: EditorContextDiagnosticField }>
  | Readonly<{ code: "SELECTION_RANGE_INVALID" }>
  | Readonly<{ code: "SELECTION_TEXT_TOO_LARGE"; actual: number; limit: number }>
  | Readonly<{ code: "PAYLOAD_TOO_LARGE"; actual: number; limit: number }>
  | Readonly<{ code: "PAYLOAD_NOT_SERIALIZABLE" }>
  | Readonly<{ code: "CONTEXT_FILE_SYMLINK" }>
  | Readonly<{ code: "CONTEXT_FILE_FOREIGN_OWNER" }>
  | Readonly<{ code: "CONTEXT_FILE_SECURITY_UNAVAILABLE" }>;

export type EditorContextValidationResult =
  | Readonly<{
      ok: true;
      document: EditorContextDocument;
      fileSecurity: EditorContextFileSecurityStatus;
    }>
  | Readonly<{ ok: false; diagnostics: readonly EditorContextDiagnostic[] }>;

type PathApi = typeof posix;

function valueRecord(value: BoundaryValue): BoundaryRecord | undefined {
  return isBoundaryRecord(value) ? value : undefined;
}

function validPositivePosition(value: BoundaryValue): value is EditorPosition {
  const position = valueRecord(value);
  return (
    position !== undefined &&
    isNumber(position.line) &&
    Number.isSafeInteger(position.line) &&
    position.line >= 1 &&
    isNumber(position.column) &&
    Number.isSafeInteger(position.column) &&
    position.column >= 1
  );
}

function addDiagnostic(
  diagnostics: EditorContextDiagnostic[],
  diagnostic: EditorContextDiagnostic,
): void {
  if (diagnostics.length < MAX_EDITOR_CONTEXT_DIAGNOSTICS) diagnostics.push(diagnostic);
}

function boundedNumber(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1_000_000_000) : 1_000_000_000;
}

function resolvedLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function resolveLimits(options: EditorContextValidationOptions): EditorContextValidationLimits {
  return {
    selectionTextBytes: resolvedLimit(
      options.limits?.selectionTextBytes,
      DEFAULT_SELECTION_TEXT_BYTES,
    ),
    payloadBytes: resolvedLimit(options.limits?.payloadBytes, DEFAULT_CONTEXT_PAYLOAD_BYTES),
    pathLength: resolvedLimit(options.limits?.pathLength, DEFAULT_PATH_LENGTH),
    clockSkewMs: resolvedLimit(options.limits?.clockSkewMs, DEFAULT_CLOCK_SKEW_MS),
  };
}

function pathApiFor(options: EditorContextValidationOptions): PathApi {
  return options.pathPlatform === "win32" ||
    (options.pathPlatform === undefined && process.platform === "win32")
    ? win32
    : posix;
}

function normalizedAbsolutePath(path: string, api: PathApi): string | undefined {
  const normalized = api.normalize(path);
  return api.isAbsolute(normalized) ? normalized : undefined;
}

function resolvedRealpath(
  path: string,
  api: PathApi,
  resolver: EditorContextRealpathResolver,
): string | undefined {
  let resolved: string | undefined;
  try {
    resolved = resolver(path);
  } catch {
    return undefined;
  }
  return resolved === undefined ? undefined : normalizedAbsolutePath(resolved, api);
}

function resolvedBufferPath(
  path: string,
  api: PathApi,
  resolver: EditorContextRealpathResolver,
): string | undefined {
  let candidate = path;
  const remaining: string[] = [];
  while (true) {
    const resolved = resolvedRealpath(candidate, api, resolver);
    if (resolved !== undefined) return api.join(resolved, ...remaining);
    const parent = api.dirname(candidate);
    if (parent === candidate) return undefined;
    remaining.unshift(api.basename(candidate));
    candidate = parent;
  }
}

async function realpathOnDisk(path: string, api: PathApi): Promise<string | undefined> {
  try {
    return normalizedAbsolutePath(await realpath(path), api);
  } catch {
    return undefined;
  }
}

async function isMissingOnDisk(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function bufferRealpathOnDisk(path: string, api: PathApi): Promise<string | undefined> {
  let candidate = path;
  const remaining: string[] = [];
  while (true) {
    const resolved = await realpathOnDisk(candidate, api);
    if (resolved !== undefined) return api.join(resolved, ...remaining);
    if (!(await isMissingOnDisk(candidate))) return undefined;
    const parent = api.dirname(candidate);
    if (parent === candidate) return undefined;
    remaining.unshift(api.basename(candidate));
    candidate = parent;
  }
}

interface PathFacts {
  readonly realpath: (path: string) => string | undefined;
  readonly bufferRealpath: (path: string) => string | undefined;
}

function resolverPathFacts(resolver: EditorContextRealpathResolver, api: PathApi): PathFacts {
  return {
    realpath: (path) => resolvedRealpath(path, api, resolver),
    bufferRealpath: (path) => resolvedBufferPath(path, api, resolver),
  };
}

function rootCandidates(
  document: BoundaryRecord | undefined,
  options: EditorContextValidationOptions,
  api: PathApi,
): string[] {
  const roots = [options.cwd, ...(options.approvedWorkspaceRoots ?? [])];
  const workspaceRoot = valueRecord(document?.workspace)?.root;
  if (isString(workspaceRoot)) roots.push(workspaceRoot);
  const normalized = roots.map((root) => normalizedAbsolutePath(root, api));
  return [...new Set(normalized.filter((root): root is string => root !== undefined))];
}

function bufferCandidate(document: BoundaryRecord | undefined, api: PathApi): string | undefined {
  const bufferPath = valueRecord(document?.buffer)?.path;
  return isString(bufferPath) ? normalizedAbsolutePath(bufferPath, api) : undefined;
}

async function diskPathFacts(
  document: BoundaryRecord | undefined,
  options: EditorContextValidationOptions,
  api: PathApi,
): Promise<PathFacts> {
  const roots = rootCandidates(document, options, api);
  const bufferPath = bufferCandidate(document, api);
  const [resolvedRoots, resolvedBuffer] = await Promise.all([
    Promise.all(roots.map((root) => realpathOnDisk(root, api))),
    bufferPath === undefined ? undefined : bufferRealpathOnDisk(bufferPath, api),
  ]);
  const rootRealpaths = new Map(roots.map((root, index) => [root, resolvedRoots[index]]));
  return {
    realpath: (path) => rootRealpaths.get(path),
    bufferRealpath: (path) => (path === bufferPath ? resolvedBuffer : undefined),
  };
}

function containsPath(root: string, candidate: string, api: PathApi): boolean {
  const relative = api.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${api.sep}`) && relative !== ".." && !api.isAbsolute(relative))
  );
}

function validatePosition(
  value: BoundaryValue,
  lineField: EditorContextDiagnosticField,
  columnField: EditorContextDiagnosticField,
  diagnostics: EditorContextDiagnostic[],
): void {
  const position = valueRecord(value);
  if (
    position === undefined ||
    !isNumber(position.line) ||
    !Number.isSafeInteger(position.line) ||
    position.line < 1
  ) {
    addDiagnostic(diagnostics, { code: "INVALID_POSITION", field: lineField });
  }
  if (
    position === undefined ||
    !isNumber(position.column) ||
    !Number.isSafeInteger(position.column) ||
    position.column < 1
  ) {
    addDiagnostic(diagnostics, { code: "INVALID_POSITION", field: columnField });
  }
}

function selectionEndPrecedesStart(start: EditorPosition, end: EditorPosition): boolean {
  return end.line < start.line || (end.line === start.line && end.column < start.column);
}

function serializedPayloadBytes(value: BoundaryValue): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : Buffer.byteLength(serialized, "utf8");
  } catch {
    return undefined;
  }
}

function validateContextFile(
  options: EditorContextValidationOptions,
  diagnostics: EditorContextDiagnostic[],
): EditorContextFileSecurityStatus {
  const contextFile = options.contextFile;
  if (contextFile === undefined) return "not-applicable";
  if (contextFile.lstat === undefined) {
    if (process.platform !== "win32")
      addDiagnostic(diagnostics, { code: "CONTEXT_FILE_SECURITY_UNAVAILABLE" });
    return "ownership-unavailable";
  }

  let stat: EditorContextFileStat | undefined;
  try {
    stat = contextFile.lstat(contextFile.path);
  } catch {
    addDiagnostic(diagnostics, { code: "CONTEXT_FILE_SECURITY_UNAVAILABLE" });
    return "ownership-unavailable";
  }
  if (stat === undefined) {
    addDiagnostic(diagnostics, { code: "CONTEXT_FILE_SECURITY_UNAVAILABLE" });
    return "ownership-unavailable";
  }
  if (stat.isSymbolicLink()) addDiagnostic(diagnostics, { code: "CONTEXT_FILE_SYMLINK" });

  const currentUid = contextFile.currentUid ?? process.getuid?.();
  if (process.platform === "win32" || currentUid === undefined || stat.uid === undefined) {
    return "ownership-unavailable";
  }
  if (stat.uid !== currentUid) addDiagnostic(diagnostics, { code: "CONTEXT_FILE_FOREIGN_OWNER" });
  return "verified";
}

interface DocumentValidation {
  readonly options: EditorContextValidationOptions;
  readonly limits: EditorContextValidationLimits;
  readonly api: PathApi;
  readonly paths: PathFacts;
  readonly diagnostics: EditorContextDiagnostic[];
}

type PathField = "workspace.root" | "buffer.path";

function validateVersion(version: BoundaryValue, diagnostics: EditorContextDiagnostic[]): void {
  if (version === EDITOR_CONTEXT_VERSION) return;
  if (isNumber(version)) {
    addDiagnostic(diagnostics, { code: "UNSUPPORTED_VERSION", actual: boundedNumber(version) });
    return;
  }
  addDiagnostic(diagnostics, { code: "UNSUPPORTED_VERSION" });
}

function validateRequestId(requestId: BoundaryValue, diagnostics: EditorContextDiagnostic[]): void {
  if (!isString(requestId) || !isEditorContextId(requestId)) {
    addDiagnostic(diagnostics, { code: "INVALID_REQUEST_ID" });
  }
}

function validateSessionBinding(
  session: BoundaryRecord | undefined,
  { diagnostics, options }: DocumentValidation,
): void {
  if (session === undefined) return;
  if (!isString(session.sessionId) || !isEditorContextId(session.sessionId)) {
    addDiagnostic(diagnostics, { code: "INVALID_SESSION_ID" });
  } else if (session.sessionId !== options.sessionId) {
    addDiagnostic(diagnostics, { code: "SESSION_MISMATCH" });
  }
  if (!isString(session.ownerId) || !isEditorContextOwnerId(session.ownerId)) {
    addDiagnostic(diagnostics, { code: "INVALID_OWNER_ID" });
  } else if (session.ownerId !== options.ownerId) {
    addDiagnostic(diagnostics, { code: "OWNER_MISMATCH" });
  }
  if (session.generation !== options.generation) {
    addDiagnostic(diagnostics, { code: "GENERATION_MISMATCH" });
  }
}

function validatePathLength(path: string, field: PathField, validation: DocumentValidation): void {
  const limit = validation.limits.pathLength;
  if (path.length <= limit) return;
  addDiagnostic(validation.diagnostics, {
    code: "PATH_TOO_LONG",
    field,
    actual: boundedNumber(path.length),
    limit,
  });
}

function approvedWorkspaceRoots({ options, api, paths }: DocumentValidation): string[] {
  return [options.cwd, ...(options.approvedWorkspaceRoots ?? [])]
    .map((root) => normalizedAbsolutePath(root, api))
    .filter((root): root is string => root !== undefined)
    .map((root) => paths.realpath(root))
    .filter((root): root is string => root !== undefined);
}

function validateWorkspace(
  workspace: BoundaryRecord | undefined,
  validation: DocumentValidation,
): string | undefined {
  if (workspace === undefined || !isString(workspace.root)) return undefined;
  const { api, paths, diagnostics } = validation;
  validatePathLength(workspace.root, "workspace.root", validation);
  const normalizedRoot = normalizedAbsolutePath(workspace.root, api);
  if (normalizedRoot === undefined) {
    addDiagnostic(diagnostics, { code: "PATH_NOT_ABSOLUTE", field: "workspace.root" });
    return undefined;
  }
  const resolvedRoot = paths.realpath(normalizedRoot);
  if (resolvedRoot === undefined)
    addDiagnostic(diagnostics, { code: "WORKSPACE_ROOT_UNRESOLVABLE" });
  const approvedRoots = approvedWorkspaceRoots(validation);
  if (resolvedRoot !== undefined && !approvedRoots.includes(resolvedRoot)) {
    addDiagnostic(diagnostics, { code: "WORKSPACE_NOT_APPROVED" });
  }
  return resolvedRoot;
}

function validateBuffer(
  buffer: BoundaryRecord | undefined,
  workspaceRoot: string | undefined,
  validation: DocumentValidation,
): void {
  if (buffer === undefined || !isString(buffer.path)) return;
  const { api, paths, diagnostics } = validation;
  validatePathLength(buffer.path, "buffer.path", validation);
  const normalizedPath = normalizedAbsolutePath(buffer.path, api);
  if (normalizedPath === undefined) {
    addDiagnostic(diagnostics, { code: "PATH_NOT_ABSOLUTE", field: "buffer.path" });
    return;
  }
  const realBufferPath = paths.bufferRealpath(normalizedPath);
  if (realBufferPath === undefined) {
    addDiagnostic(diagnostics, { code: "BUFFER_PATH_UNRESOLVABLE" });
    return;
  }
  if (workspaceRoot !== undefined && !containsPath(workspaceRoot, realBufferPath, api)) {
    addDiagnostic(diagnostics, { code: "BUFFER_OUTSIDE_WORKSPACE" });
  }
}

function parsedTimestamp(value: BoundaryValue): number {
  return isString(value) ? Date.parse(value) : Number.NaN;
}

function validateTimestamps(
  document: BoundaryRecord,
  { diagnostics, limits, options }: DocumentValidation,
): void {
  const capturedAt = parsedTimestamp(document.capturedAt);
  const expiresAt = parsedTimestamp(document.expiresAt);
  if (!Number.isFinite(capturedAt) || !Number.isFinite(expiresAt)) {
    addDiagnostic(diagnostics, { code: "TIMESTAMP_INVALID" });
    return;
  }
  if (expiresAt <= capturedAt) addDiagnostic(diagnostics, { code: "EXPIRY_NOT_AFTER_CAPTURE" });
  const now = options.now?.() ?? Date.now();
  if (expiresAt <= now) addDiagnostic(diagnostics, { code: "CONTEXT_EXPIRED" });
  if (capturedAt > now + limits.clockSkewMs) {
    addDiagnostic(diagnostics, {
      code: "CAPTURE_TIME_IN_FUTURE",
      actual: boundedNumber(capturedAt - now),
      limit: limits.clockSkewMs,
    });
  }
}

function validateSelectionText(
  text: BoundaryValue,
  { diagnostics, limits }: DocumentValidation,
): void {
  if (!isString(text)) return;
  const size = Buffer.byteLength(text, "utf8");
  if (size <= limits.selectionTextBytes) return;
  addDiagnostic(diagnostics, {
    code: "SELECTION_TEXT_TOO_LARGE",
    actual: boundedNumber(size),
    limit: limits.selectionTextBytes,
  });
}

function validateSelection(
  selection: BoundaryRecord | undefined,
  validation: DocumentValidation,
): void {
  if (selection === undefined) return;
  const { diagnostics } = validation;
  const { start, end } = selection;
  if (start !== undefined) {
    validatePosition(start, "selection.start.line", "selection.start.column", diagnostics);
  }
  if (end !== undefined) {
    validatePosition(end, "selection.end.line", "selection.end.column", diagnostics);
  }
  if (
    validPositivePosition(start) &&
    validPositivePosition(end) &&
    selectionEndPrecedesStart(start, end)
  ) {
    addDiagnostic(diagnostics, { code: "SELECTION_RANGE_INVALID" });
  }
  validateSelectionText(selection.text, validation);
}

function validatePayloadSize(
  value: BoundaryValue,
  { diagnostics, limits }: DocumentValidation,
): void {
  const payloadBytes = serializedPayloadBytes(value);
  if (payloadBytes === undefined) {
    addDiagnostic(diagnostics, { code: "PAYLOAD_NOT_SERIALIZABLE" });
    return;
  }
  if (payloadBytes <= limits.payloadBytes) return;
  addDiagnostic(diagnostics, {
    code: "PAYLOAD_TOO_LARGE",
    actual: boundedNumber(payloadBytes),
    limit: limits.payloadBytes,
  });
}

function validateDocumentFields(document: BoundaryRecord, validation: DocumentValidation): void {
  const { diagnostics } = validation;
  validateVersion(document.version, diagnostics);
  validateRequestId(document.requestId, diagnostics);
  validateSessionBinding(valueRecord(document.session), validation);
  const workspaceRoot = validateWorkspace(valueRecord(document.workspace), validation);
  validateBuffer(valueRecord(document.buffer), workspaceRoot, validation);
  validateTimestamps(document, validation);
  if (document.cursor !== undefined) {
    validatePosition(document.cursor, "cursor.line", "cursor.column", diagnostics);
  }
  validateSelection(valueRecord(document.selection), validation);
}

export async function validateEditorContextDocument(
  value: BoundaryValue,
  options: EditorContextValidationOptions,
): Promise<EditorContextValidationResult> {
  const api = pathApiFor(options);
  const document = valueRecord(value);
  const validation: DocumentValidation = {
    options,
    limits: resolveLimits(options),
    api,
    paths:
      options.realpath === undefined
        ? await diskPathFacts(document, options, api)
        : resolverPathFacts(options.realpath, api),
    diagnostics: [],
  };
  const { diagnostics } = validation;
  const isWellFormedDocument = isEditorContextDocument(value);
  if (!isWellFormedDocument) addDiagnostic(diagnostics, { code: "DOCUMENT_SHAPE_INVALID" });
  if (document === undefined) return { ok: false, diagnostics };

  validateDocumentFields(document, validation);
  validatePayloadSize(value, validation);
  const fileSecurity = validateContextFile(options, diagnostics);
  if (!isWellFormedDocument || diagnostics.length > 0) return { ok: false, diagnostics };
  return { ok: true, document: value, fileSecurity };
}
