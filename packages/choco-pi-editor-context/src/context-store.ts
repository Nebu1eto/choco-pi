import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
  BRIDGE_DIRECTORY,
  HEARTBEAT_STALE_MS,
  createLiveSessionClient,
  parseLiveState,
  readJson,
  writeJsonAtomic,
} from "./live-session-client.ts";
import {
  isEditorContextOwnerId,
  isEditorContextSessionId,
  type EditorContextDocument,
} from "./protocol.ts";
import {
  type EditorContextDiagnostic,
  type EditorContextValidationOptions,
  validateEditorContextDocument,
} from "./security.ts";
import { errorCode, isBoundaryRecord, isString, type BoundaryValue } from "./runtime-values.ts";

export const EDITOR_CONTEXT_DIRECTORY_NAME = "editor-context";
export const DEFAULT_CONTEXT_CLEANUP_LIMIT = 64;

export type ContextStoreDiagnostic =
  | EditorContextDiagnostic
  | Readonly<{ code: "CONTEXT_READ_FAILED" }>
  | Readonly<{ code: "DUPLICATE_REQUEST_ID" }>;

export type ConsumeEditorContextResult =
  | Readonly<{ status: "missing" }>
  | Readonly<{ status: "consumed"; document: EditorContextDocument }>
  | Readonly<{ status: "rejected"; diagnostics: readonly ContextStoreDiagnostic[] }>;

export interface ContextStoreOptions {
  bridgeDirectory?: string;
  now?: () => number;
  cleanupLimit?: number;
  currentUid?: number;
  pidAlive?: (pid: number) => boolean;
}

export interface ConsumeEditorContextOptions extends Omit<
  EditorContextValidationOptions,
  "contextFile"
> {
  lastConsumedRequestId?: string;
}

export interface CleanupEditorContextOptions {
  currentOwnerId?: string;
}

export interface CleanupEditorContextResult {
  inspected: number;
  removed: number;
  retainedLive: number;
}

export interface EditorContextStore {
  readonly directory: string;
  contextPath(sessionId: string, ownerId: string): string;
  write(document: EditorContextDocument): Promise<string>;
  consume(options: ConsumeEditorContextOptions): Promise<ConsumeEditorContextResult>;
  cleanup(options?: CleanupEditorContextOptions): Promise<CleanupEditorContextResult>;
  removeOwned(sessionId: string, ownerId: string): Promise<void>;
}

function safeCleanupLimit(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, 1_024)
    : DEFAULT_CONTEXT_CLEANUP_LIMIT;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function contextFileIdentity(file: string): { sessionId: string; ownerId: string } | undefined {
  const target = file.endsWith(".json")
    ? file
    : /^(.*\.json)\.\d+\.[A-Za-z0-9-]+\.(?:tmp|claimed)$/.exec(file)?.[1];
  if (!target?.endsWith(".json")) return undefined;
  const stem = target.slice(0, -5);
  const split = stem.lastIndexOf(".");
  if (split <= 0) return undefined;
  const sessionId = stem.slice(0, split);
  const ownerId = stem.slice(split + 1);
  return isEditorContextSessionId(sessionId) && isEditorContextOwnerId(ownerId)
    ? { sessionId, ownerId }
    : undefined;
}

function expired(value: BoundaryValue, now: number): boolean {
  if (!isBoundaryRecord(value) || !isString(value.expiresAt)) return true;
  const expiresAt = Date.parse(value.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

interface StoreContext {
  directory: string;
  liveClient: ReturnType<typeof createLiveSessionClient>;
  now: () => number;
  cleanupLimit: number;
  currentUid: number | undefined;
  pidAlive: (pid: number) => boolean;
}

type ContextFileClaim =
  | Readonly<{ claimed: true; claimedPath: string; fileStat: Stats }>
  | Readonly<{ claimed: false; result: ConsumeEditorContextResult }>;

type CleanupOutcome = "ignored" | "inspected" | "retained" | "removed";

function rejected(diagnostic: ContextStoreDiagnostic): ConsumeEditorContextResult {
  return { status: "rejected", diagnostics: [diagnostic] };
}

function unclaimed(result: ConsumeEditorContextResult): ContextFileClaim {
  return { claimed: false, result };
}

function isOwnedRegularFile(fileStat: Stats, currentUid: number | undefined): boolean {
  return !fileStat.isSymbolicLink() && (currentUid === undefined || fileStat.uid === currentUid);
}

function contextPathIn(directory: string, sessionId: string, ownerId: string): string {
  if (!isEditorContextSessionId(sessionId)) throw new Error("Invalid editor-context session ID.");
  if (!isEditorContextOwnerId(ownerId)) throw new Error("Invalid editor-context owner ID.");
  return join(directory, `${sessionId}.${ownerId}.json`);
}

async function claimContextFile(context: StoreContext, path: string): Promise<ContextFileClaim> {
  let fileStat: Stats;
  try {
    fileStat = await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return unclaimed({ status: "missing" });
    return unclaimed(rejected({ code: "CONTEXT_READ_FAILED" }));
  }
  if (fileStat.isSymbolicLink()) return unclaimed(rejected({ code: "CONTEXT_FILE_SYMLINK" }));
  if (context.currentUid !== undefined && fileStat.uid !== context.currentUid) {
    return unclaimed(rejected({ code: "CONTEXT_FILE_FOREIGN_OWNER" }));
  }

  const claimedPath = `${path}.${process.pid}.${randomUUID()}.claimed`;
  try {
    await rename(path, claimedPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return unclaimed({ status: "missing" });
    return unclaimed(rejected({ code: "CONTEXT_READ_FAILED" }));
  }
  return { claimed: true, claimedPath, fileStat };
}

async function validateClaimedDocument(
  context: StoreContext,
  claimedPath: string,
  fileStat: Stats,
  consumeOptions: ConsumeEditorContextOptions,
): Promise<ConsumeEditorContextResult> {
  let value: BoundaryValue;
  try {
    const parsed: unknown = JSON.parse(await readFile(claimedPath, "utf8"));
    value = parsed;
  } catch {
    return rejected({ code: "DOCUMENT_SHAPE_INVALID" });
  }
  const validation = await validateEditorContextDocument(value, {
    ...consumeOptions,
    now: context.now,
    contextFile: {
      path: claimedPath,
      currentUid: context.currentUid,
      lstat: () => ({ isSymbolicLink: () => false, uid: fileStat.uid }),
    },
  });
  if (!validation.ok) return { status: "rejected", diagnostics: validation.diagnostics };
  if (validation.document.requestId === consumeOptions.lastConsumedRequestId) {
    return rejected({ code: "DUPLICATE_REQUEST_ID" });
  }
  return { status: "consumed", document: validation.document };
}

async function consumeContext(
  context: StoreContext,
  consumeOptions: ConsumeEditorContextOptions,
): Promise<ConsumeEditorContextResult> {
  const path = contextPathIn(context.directory, consumeOptions.sessionId, consumeOptions.ownerId);
  const claim = await claimContextFile(context, path);
  if (!claim.claimed) return claim.result;
  try {
    return await validateClaimedDocument(
      context,
      claim.claimedPath,
      claim.fileStat,
      consumeOptions,
    );
  } finally {
    await unlinkIfPresent(claim.claimedPath);
  }
}

async function ownerIsLive(
  context: StoreContext,
  sessionId: string,
  ownerId: string,
): Promise<boolean> {
  const state = parseLiveState(
    await readJson(context.liveClient.liveStatePath(sessionId, ownerId)),
  );
  if (!state || state.ownerId !== ownerId || state.sessionId !== sessionId) return false;
  const heartbeatFresh = context.now() - Date.parse(state.updatedAt) <= HEARTBEAT_STALE_MS;
  return heartbeatFresh || context.pidAlive(state.pid);
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch {
    return undefined;
  }
}

async function readJsonOrUndefined(path: string): Promise<BoundaryValue> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    const value: BoundaryValue = parsed;
    return value;
  } catch {
    return undefined;
  }
}

async function cleanupContextFile(
  context: StoreContext,
  file: string,
  currentOwnerId: string | undefined,
): Promise<CleanupOutcome> {
  const identity = contextFileIdentity(file);
  if (!identity) return "ignored";
  const path = join(context.directory, file);
  const fileStat = await lstatOrUndefined(path);
  if (!fileStat || !isOwnedRegularFile(fileStat, context.currentUid)) return "inspected";
  const isCurrentOwner = identity.ownerId === currentOwnerId;
  if (!isCurrentOwner && (await ownerIsLive(context, identity.sessionId, identity.ownerId))) {
    return "retained";
  }
  const value = await readJsonOrUndefined(path);
  if (!isCurrentOwner && !expired(value, context.now())) return "inspected";
  await unlinkIfPresent(path);
  return "removed";
}

async function cleanupContexts(
  context: StoreContext,
  cleanupOptions: CleanupEditorContextOptions,
): Promise<CleanupEditorContextResult> {
  let files: string[];
  try {
    files = await readdir(context.directory);
    files = files.slice(0, context.cleanupLimit);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { inspected: 0, removed: 0, retainedLive: 0 };
    }
    throw error;
  }
  const result = { inspected: 0, removed: 0, retainedLive: 0 };
  for (const file of files) {
    const outcome = await cleanupContextFile(context, file, cleanupOptions.currentOwnerId);
    if (outcome === "ignored") continue;
    result.inspected += 1;
    if (outcome === "retained") result.retainedLive += 1;
    if (outcome === "removed") result.removed += 1;
  }
  return result;
}

async function removeOwnedContext(
  context: StoreContext,
  sessionId: string,
  ownerId: string,
): Promise<void> {
  const path = contextPathIn(context.directory, sessionId, ownerId);
  try {
    const fileStat = await lstat(path);
    if (!isOwnedRegularFile(fileStat, context.currentUid)) return;
    await unlinkIfPresent(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export function createEditorContextStore(options: ContextStoreOptions = {}): EditorContextStore {
  const bridgeDirectory = options.bridgeDirectory ?? BRIDGE_DIRECTORY;
  const directory = join(bridgeDirectory, EDITOR_CONTEXT_DIRECTORY_NAME);
  const context: StoreContext = {
    directory,
    liveClient: createLiveSessionClient({ bridgeDirectory }),
    now: options.now ?? Date.now,
    cleanupLimit: safeCleanupLimit(options.cleanupLimit),
    currentUid: options.currentUid ?? process.getuid?.(),
    pidAlive: options.pidAlive ?? processIsAlive,
  };
  let directoryReady: Promise<void> | undefined;

  async function ensureDirectory(): Promise<void> {
    directoryReady ??= mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => undefined)
      .catch((cause: unknown) => {
        directoryReady = undefined;
        throw cause;
      });
    await directoryReady;
  }

  function contextPath(sessionId: string, ownerId: string): string {
    return contextPathIn(directory, sessionId, ownerId);
  }

  async function write(document: EditorContextDocument): Promise<string> {
    const path = contextPath(document.session.sessionId, document.session.ownerId);
    await ensureDirectory();
    await writeJsonAtomic(path, document);
    return path;
  }

  return {
    directory,
    contextPath,
    write,
    consume: (consumeOptions) => consumeContext(context, consumeOptions),
    cleanup: (cleanupOptions = {}) => cleanupContexts(context, cleanupOptions),
    removeOwned: (sessionId, ownerId) => removeOwnedContext(context, sessionId, ownerId),
  };
}

const defaultStore = createEditorContextStore();
export const editorContextPath = defaultStore.contextPath.bind(defaultStore);
export const writeEditorContext = defaultStore.write.bind(defaultStore);
export const consumeEditorContext = defaultStore.consume.bind(defaultStore);
export const cleanupEditorContext = defaultStore.cleanup.bind(defaultStore);
