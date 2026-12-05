import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { logLatency } from "../../latency-logger.ts";
import { hashDiagnosticContent } from "../diagnostic-binding.ts";
import { normalizeFilePathLexical } from "../../path-utils.ts";
import { convertCharacterOffset } from "../position-encoding.ts";
import { TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL } from "../sync-kind.ts";
import { probeTsserverProjectIdentity } from "../tsserver-sync.ts";
import { getStrategy } from "../wait-policy/index.ts";
import { runReadOnlyServerCommand } from "./commands.ts";
import { clearDiagnosticsForPath } from "./diagnostics-store.ts";
import { isClientAlive } from "./process.ts";
import { safeSendNotification } from "./transport.ts";
import type { LSPClientState } from "./types.ts";

function recordSentContent(
  state: LSPClientState,
  normalizedPath: string,
  version: number,
  content: string,
): void {
  state.documentContentHashes.set(normalizedPath, {
    version,
    hash: hashDiagnosticContent(content),
    ...(state.syncKind === TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL && {
      text: content,
    }),
  });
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
  const normalizedPath = normalizeFilePathLexical(filePath);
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
  const normalizedPath = normalizeFilePathLexical(filePath);
  const uri = state.openDocumentUris?.get(normalizedPath) ?? pathToFileURL(filePath).href;
  return { filePath, normalizedPath, uri, content };
}

function markDocumentOpened(state: LSPClientState, normalizedPath: string, version: number): void {
  state.documentVersions.set(normalizedPath, version);
  state.documentOpenedAt.set(normalizedPath, Date.now());
  state.diagnosticPublicationCounts.set(normalizedPath, 0);
}

function nextDocumentVersion(state: LSPClientState, normalizedPath: string): number {
  const version = (state.documentVersions.get(normalizedPath) ?? 0) + 1;
  state.documentVersions.set(normalizedPath, version);
  return version;
}

async function sendDidOpen(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  version: number,
): Promise<void> {
  const { uri, normalizedPath, content } = document;
  const openSent = await safeSendNotification(state.connection, "textDocument/didOpen", {
    textDocument: { uri, languageId, version, text: content },
  });
  if (openSent) recordSentContent(state, normalizedPath, version, content);
}

async function sendDidChange(
  state: LSPClientState,
  document: DocumentSnapshot,
  version: number,
): Promise<void> {
  const { uri, normalizedPath, content } = document;
  const changeSent = await safeSendNotification(state.connection, "textDocument/didChange", {
    textDocument: { uri, version },
    contentChanges: buildContentChanges(state, normalizedPath, content),
  });
  if (changeSent) recordSentContent(state, normalizedPath, version, content);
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
  const { normalizedPath } = document;
  if (state.openDocuments.has(normalizedPath) || state.pendingOpens.has(normalizedPath)) {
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
  const version = nextDocumentVersion(state, document.normalizedPath);
  if (!preserveDiagnostics) {
    clearDiagnosticsForPath(state, document.normalizedPath);
  }
  if (getStrategy(state.serverId, state.launchVariant).reopenOnResync) {
    await reopenDocument(state, document, languageId, version);
    return;
  }
  await sendDidChange(state, document, version);
}

async function reopenDocument(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  version: number,
): Promise<void> {
  const { uri, normalizedPath } = document;
  await safeSendNotification(state.connection, "textDocument/didClose", {
    textDocument: { uri },
  });
  state.openDocuments.delete(normalizedPath);
  state.openDocumentUris?.delete(normalizedPath);
  markDocumentOpened(state, normalizedPath, version);
  if (!isClientAlive(state)) return;
  await sendDidOpen(state, document, languageId, version);
  state.openDocuments.add(normalizedPath);
  state.openDocumentUris?.set(normalizedPath, uri);
}

async function openNewDocument(
  state: LSPClientState,
  document: DocumentSnapshot,
  languageId: string,
  silent: boolean,
): Promise<void> {
  const { filePath, normalizedPath, uri } = document;
  state.pendingOpens.add(normalizedPath);
  markDocumentOpened(state, normalizedPath, 0);
  clearDiagnosticsForPath(state, normalizedPath);
  if (!silent) await announceOpenedFile(state, filePath, uri);
  if (!isClientAlive(state)) return;
  await sendDidOpen(state, document, languageId, 0);
  state.pendingOpens.delete(normalizedPath);
  state.openDocuments.add(normalizedPath);
  state.closedDocuments?.delete(normalizedPath);
  state.openDocumentUris?.set(normalizedPath, uri);
  probeProjectIdentity(state, filePath, normalizedPath);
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
  const { normalizedPath } = document;
  if (!state.openDocuments.has(normalizedPath)) {
    await openAsPlaintext(state, document);
    return;
  }
  const version = nextDocumentVersion(state, normalizedPath);
  clearDiagnosticsForPath(state, normalizedPath);
  await sendDidChange(state, document, version);
}

async function openAsPlaintext(state: LSPClientState, document: DocumentSnapshot): Promise<void> {
  const { uri, normalizedPath, content } = document;
  const fallbackOpenSent = await safeSendNotification(state.connection, "textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "plaintext",
      version: 0,
      text: content,
    },
  });
  markDocumentOpened(state, normalizedPath, 0);
  if (fallbackOpenSent) recordSentContent(state, normalizedPath, 0, content);
  state.openDocuments.add(normalizedPath);
  state.openDocumentUris?.set(normalizedPath, uri);
}

export async function closeDocument(state: LSPClientState, filePath: string): Promise<void> {
  if (!isClientAlive(state)) return;
  const normalizedPath = normalizeFilePathLexical(filePath);
  if (!state.openDocuments.has(normalizedPath)) return;
  await safeSendNotification(state.connection, "textDocument/didClose", {
    textDocument: {
      uri: state.openDocumentUris?.get(normalizedPath) ?? pathToFileURL(filePath).href,
    },
  });
  state.openDocuments.delete(normalizedPath);
  state.closedDocuments?.add(normalizedPath);
  state.openDocumentUris?.delete(normalizedPath);
  state.documentVersions.delete(normalizedPath);
  state.documentOpenedAt.delete(normalizedPath);
  state.diagnosticPublicationCounts.delete(normalizedPath);
  state.projectIdentityProbedFiles?.delete(normalizedPath);
  clearDiagnosticsForPath(state, normalizedPath);
}
