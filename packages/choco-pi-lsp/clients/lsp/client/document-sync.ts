import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { logLatency } from "../../latency-logger.ts";
import { hashDiagnosticContent } from "../diagnostic-binding.ts";
import { normalizeFilePath } from "../../path-utils.ts";
import { convertCharacterOffset } from "../position-encoding.ts";
import { TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL } from "../sync-kind.ts";
import { probeTsserverProjectIdentity } from "../tsserver-sync.ts";
import { getStrategy } from "../wait-policy/index.ts";
import { runReadOnlyServerCommand } from "./commands.ts";
import { clearDiagnosticsForPath } from "./diagnostics-store.ts";
import { isClientAlive } from "./process.ts";
import { safeSendNotification } from "./transport.ts";
import type { IssuedContent, LSPClientState } from "./types.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

function recordIssuedContent(
  state: LSPClientState,
  normalizedPath: string,
  version: number,
  content: string,
  method: "textDocument/didOpen" | "textDocument/didChange",
): IssuedContent {
  const previous =
    method === "textDocument/didOpen" ? undefined : state.documentContentHashes.get(normalizedPath);
  const issued: IssuedContent = {
    version,
    hash: hashDiagnosticContent(content),
    opening: previous?.opening ?? Symbol("opening"),
    textLineage: previous?.text === undefined ? Symbol("text lineage") : previous.textLineage,
    ...(state.syncKind === TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL && {
      text: content,
    }),
  };
  state.documentContentHashes.set(normalizedPath, issued);
  return issued;
}

function logDocumentSend(normalizedPath: string, version: number, content: string): void {
  let newlineCount = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) newlineCount++;
  }
  logLatency({
    type: "phase",
    phase: "lsp_document_send",
    filePath: normalizedPath,
    durationMs: 0,
    metadata: {
      version,
      contentLength: content.length,
      contentLineCount: newlineCount + 1,
    },
  });
}

function buildContentChanges(
  state: LSPClientState,
  normalizedPath: string,
  content: string,
): Array<{
  range?: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  text: string;
}> {
  if (state.syncKind !== TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL) {
    return [{ text: content }];
  }
  const previousText = state.documentContentHashes.get(normalizedPath)?.text;
  if (previousText === undefined) {
    return [{ text: content }];
  }
  const previousLines = previousText.split(/\r\n|\r|\n/);
  const lastLine = previousLines.length - 1;
  const lastLineText = previousLines[lastLine] ?? "";
  return [
    {
      range: {
        start: { line: 0, character: 0 },
        end: {
          line: lastLine,
          character: convertCharacterOffset(
            state.positionEncoding,
            lastLineText,
            lastLineText.length,
          ),
        },
      },
      text: content,
    },
  ];
}

export function handleNotifyExternalChange(
  state: LSPClientState,
  filePath: string,
  type: number,
): void {
  if (!isClientAlive(state)) return;
  const normalizedPath = normalizeFilePath(filePath);
  const uri = state.openDocumentUris?.get(normalizedPath) ?? pathToFileURL(filePath).href;
  state.watchQueue.enqueue(uri, type);
}

interface DocumentSnapshot {
  filePath: string;
  normalizedPath: string;
  uri: string;
  content: string;
}

function snapshotDocument(
  state: LSPClientState,
  filePath: string,
  content: string,
): DocumentSnapshot {
  const normalizedPath = normalizeFilePath(filePath);
  const uri = state.openDocumentUris?.get(normalizedPath) ?? pathToFileURL(filePath).href;
  return { filePath, normalizedPath, uri, content };
}

function markDocumentOpened(
  state: LSPClientState,
  { uri, normalizedPath }: DocumentSnapshot,
  version: number,
): void {
  state.documentVersions.set(normalizedPath, version);
  state.documentOpenedAt.set(normalizedPath, Date.now());
  state.diagnosticPublicationCounts.set(normalizedPath, 0);
  state.openDocuments.add(normalizedPath);
  state.closedDocuments?.delete(normalizedPath);
  state.openDocumentUris?.set(normalizedPath, uri);
}

function nextDocumentVersion(state: LSPClientState, normalizedPath: string): number {
  const version = (state.documentVersions.get(normalizedPath) ?? 0) + 1;
  state.documentVersions.set(normalizedPath, version);
  return version;
}

function sendDidOpen(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  version: number,
): Promise<void> {
  const { uri, content } = document;
  markDocumentOpened(state, document, version);
  return deliverContent(state, document, version, "textDocument/didOpen", {
    textDocument: { uri, languageId, version, text: content },
  });
}

function sendDidChange(state: LSPClientState, document: DocumentSnapshot): Promise<void> {
  const { uri, normalizedPath, content } = document;
  const version = nextDocumentVersion(state, normalizedPath);
  return deliverContent(state, document, version, "textDocument/didChange", {
    textDocument: { uri, version },
    contentChanges: buildContentChanges(state, normalizedPath, content),
  });
}

async function deliverContent(
  state: LSPClientState,
  document: DocumentSnapshot,
  version: number,
  method: "textDocument/didOpen" | "textDocument/didChange",
  params: RuntimeValue,
): Promise<void> {
  const { normalizedPath, content } = document;
  const issued = recordIssuedContent(state, normalizedPath, version, content, method);
  let delivered = false;
  try {
    delivered = await safeSendNotification(state.connection, method, params);
  } finally {
    if (!delivered) forgetUndeliveredContent(state, normalizedPath, method, issued);
  }
  if (delivered) logDocumentSend(normalizedPath, version, content);
}

function forgetUndeliveredContent(
  state: LSPClientState,
  normalizedPath: string,
  method: "textDocument/didOpen" | "textDocument/didChange",
  undelivered: IssuedContent,
): void {
  const current = state.documentContentHashes.get(normalizedPath);
  if (method === "textDocument/didOpen" && current?.opening === undelivered.opening) {
    state.openDocuments.delete(normalizedPath);
    state.documentContentHashes.delete(normalizedPath);
  } else if (current?.textLineage === undelivered.textLineage) {
    state.documentContentHashes.delete(normalizedPath);
  }
}

async function sendDidClose(
  state: LSPClientState,
  { uri, normalizedPath }: Pick<DocumentSnapshot, "uri" | "normalizedPath">,
): Promise<void> {
  state.openDocuments.delete(normalizedPath);
  await safeSendNotification(state.connection, "textDocument/didClose", {
    textDocument: { uri },
  });
}

export async function handleNotifyOpen(
  state: LSPClientState,
  filePath: string,
  content: string,
  languageId: string,
  preserveDiagnostics = false,
  silent = false,
): Promise<void> {
  if (!isClientAlive(state)) return;
  const document = snapshotDocument(state, filePath, content);
  if (state.openDocuments.has(document.normalizedPath)) {
    await resyncOpenDocument(state, document, languageId, preserveDiagnostics);
    return;
  }
  await openNewDocument(state, document, languageId, silent);
}

async function resyncOpenDocument(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  preserveDiagnostics: boolean,
): Promise<void> {
  if (!preserveDiagnostics) {
    clearDiagnosticsForPath(state, document.normalizedPath);
  }
  if (getStrategy(state.serverId, state.launchVariant).reopenOnResync) {
    const version = nextDocumentVersion(state, document.normalizedPath);
    await Promise.all([
      sendDidClose(state, document),
      sendDidOpen(state, document, languageId, version),
    ]);
    return;
  }
  await sendDidChange(state, document);
}

async function openNewDocument(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  silent: boolean,
): Promise<void> {
  const { filePath, normalizedPath, uri } = document;
  clearDiagnosticsForPath(state, normalizedPath);
  await sendDidOpen(state, document, languageId, 0);
  if (!isClientAlive(state)) return;
  probeProjectIdentity(state, filePath, normalizedPath);
  if (!silent) await announceOpenedFile(state, filePath, uri);
}

async function announceOpenedFile(
  state: LSPClientState,
  filePath: string,
  uri: string,
): Promise<void> {
  let fileExists = true;
  try {
    await access(filePath);
  } catch {
    fileExists = false;
  }
  if (!isClientAlive(state)) return;
  state.watchQueue.enqueue(uri, fileExists ? 2 : 1);
}

function probeProjectIdentity(
  state: LSPClientState,
  filePath: string,
  normalizedPath: string,
): void {
  void probeTsserverProjectIdentity({
    serverId: state.serverId,
    launchVariant: state.launchVariant,
    clientRoot: state.root,
    file: filePath,
    normalizedFile: normalizedPath,
    probedFiles: state.projectIdentityProbedFiles ?? (state.projectIdentityProbedFiles = new Set()),
    commandChannel: {
      executeCommand: (command, args) => runReadOnlyServerCommand(state, command, args),
    },
  });
}

export async function handleNotifyChange(
  state: LSPClientState,
  filePath: string,
  content: string,
): Promise<void> {
  if (!isClientAlive(state)) return;
  const document = snapshotDocument(state, filePath, content);
  if (!state.openDocuments.has(document.normalizedPath)) {
    await sendDidOpen(state, document, "plaintext", 0);
    return;
  }
  clearDiagnosticsForPath(state, document.normalizedPath);
  await sendDidChange(state, document);
}

export async function closeDocument(state: LSPClientState, filePath: string): Promise<void> {
  if (!isClientAlive(state)) return;
  const normalizedPath = normalizeFilePath(filePath);
  if (!state.openDocuments.has(normalizedPath)) return;
  const uri = state.openDocumentUris?.get(normalizedPath) ?? pathToFileURL(filePath).href;
  const closing = sendDidClose(state, { uri, normalizedPath });
  state.closedDocuments?.add(normalizedPath);
  state.openDocumentUris?.delete(normalizedPath);
  state.documentVersions.delete(normalizedPath);
  state.documentOpenedAt.delete(normalizedPath);
  state.diagnosticPublicationCounts.delete(normalizedPath);
  state.projectIdentityProbedFiles?.delete(normalizedPath);
  clearDiagnosticsForPath(state, normalizedPath);
  await closing;
}
