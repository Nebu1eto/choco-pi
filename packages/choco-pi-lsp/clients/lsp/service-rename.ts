import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, URL } from "node:url";
import { logLatency } from "../latency-logger.ts";
import { withTimeout } from "../deadline-utils.ts";
import { normalizeFilePathLexical } from "../path-utils.ts";
import { recordLspMutationAsync, type LspMutationContext } from "../lsp-mutation.ts";
import { getServersForFileWithConfig } from "./config.ts";
import { getLanguageId } from "./language.ts";
import type { LSPClientInfo } from "./client.ts";
import {
  applyWorkspaceEdit,
  type AppliedWorkspaceEdit,
  type MergeWorkspaceEditsResult,
  mergeWorkspaceTextEditsByPriority,
  partialAppliedWorkspaceEdit,
  summarizeWorkspaceEdit,
  validateWorkspaceEdit,
} from "./edits.ts";
import { activeClientsForCwd } from "./service-clients.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import { NAV_CLIENT_WAIT_TIMEOUT_MS, RENAME_NOTIFY_TIMEOUT_MS } from "./service-tunables.ts";
import type {
  LSPRenameFileResult,
  RenameNotifyDisposition,
  RenameNotifyFailure,
} from "./service-types.ts";

export function destinationUriPreservingSpelling(
  oldUri: string,
  oldFilePath: string,
  newFilePath: string,
): string {
  const canonical = pathToFileURL(newFilePath);
  try {
    const original = new URL(oldUri);
    const authority = /^file:\/\/([^/]*)/i.exec(oldUri)?.[1] ?? "";
    if (
      original.protocol !== "file:" ||
      (original.host !== "" && original.hostname !== "localhost")
    ) {
      return canonical.href;
    }
    const canonicalDestination = () => `${original.protocol}//${authority}${canonical.pathname}`;
    const oldParent = path.resolve(path.dirname(oldFilePath));
    const newParent = path.resolve(path.dirname(newFilePath));
    if (normalizeFilePathLexical(oldParent) !== normalizeFilePathLexical(newParent)) {
      return canonicalDestination();
    }
    const slash = original.pathname.lastIndexOf("/");
    if (slash < 0) return canonicalDestination();
    let rawName = canonical.pathname.slice(canonical.pathname.lastIndexOf("/") + 1);
    const oldRawName = original.pathname.slice(slash + 1);
    const oldName = decodeURIComponent(oldRawName);
    const expectedOldName = path.basename(oldFilePath);
    if (oldName.toLowerCase() !== expectedOldName.toLowerCase()) {
      return canonicalDestination();
    }
    for (const match of oldRawName.matchAll(/%([0-9a-f]{2})/gi)) {
      const encoded = match[0];
      const decoded = String.fromCharCode(Number.parseInt(match[1], 16));
      rawName = rawName.split(decoded).join(encoded);
    }
    return `${original.protocol}//${authority}${original.pathname.slice(0, slash + 1)}${rawName}`;
  } catch {
    return canonical.href;
  }
}

export type RenameNotifyResult =
  | { ok: true }
  | { ok: false; error: string; disposition: RenameNotifyDisposition };

export async function runRenameNotify(
  send: () => Promise<void>,
  timeoutMs: number,
): Promise<RenameNotifyResult> {
  try {
    await withTimeout(send(), timeoutMs);
    return { ok: true };
  } catch (err) {
    const timedOut = err instanceof Error && err.message.startsWith("Timeout after");
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      disposition: timedOut ? "timedOut" : "rejected",
    };
  }
}

export async function rename(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
  newName: string,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return null;
  return spawned.client.rename(filePath, line, character, newName);
}

interface RenameClient {
  serverId: string;
  client: LSPClientInfo;
}

interface OpenRenameDocument extends RenameClient {
  oldUri: string | undefined;
}

interface FileRenameRequest {
  oldFilePath: string;
  newFilePath: string;
  cwd: string;
  mutationContext: LspMutationContext | undefined;
}

interface WillRenamePlan {
  serverIds: string[];
  willRenameFailures: Array<{ serverId: string; error: string }>;
  merged: MergeWorkspaceEditsResult;
  summary: string[];
}

export async function renameFile(
  core: LSPServiceInternals,
  oldFilePath: string,
  newFilePath: string,
  options: { cwd: string; apply?: boolean; mutationContext?: LspMutationContext },
): Promise<LSPRenameFileResult> {
  const request: FileRenameRequest = {
    oldFilePath,
    newFilePath,
    cwd: options.cwd,
    mutationContext: options.mutationContext,
  };
  const apply = options.apply ?? false;
  await validateWorkspaceEdit(fileRenameEdit(request), request.cwd);
  const priorityServerIds = getServersForFileWithConfig(oldFilePath).map((server) => server.id);
  const activeClients = activeClientsForCwd(core, request.cwd, priorityServerIds);
  const plan = await planWillRenameEdits(activeClients, request);
  if (!apply) return renameResult(plan, []);

  const applied = await applyWillRenameEdits(plan.merged.edit, request);
  const openDocuments = openDocumentsAt(activeClients, oldFilePath);
  await closeOpenDocuments(openDocuments, applied, request);
  const renameApplied = await applyFileRename(applied, request);
  const didRenameFailures = await notifyDidRenameFiles(activeClients, openDocuments, request);

  const files = [...new Set([...applied.files, oldFilePath, newFilePath])];
  if (request.mutationContext) {
    await recordLspMutationAsync(request.mutationContext, {
      results: [combinedRenameEdit(applied, renameApplied, files)],
      status: "success",
    });
  }
  return {
    ...renameResult(plan, didRenameFailures),
    applied: true,
    descriptions: [...applied.descriptions, renameDescription(request)],
    files,
  };
}

function fileRenameEdit({ oldFilePath, newFilePath }: FileRenameRequest) {
  return {
    documentChanges: [
      {
        kind: "rename",
        oldUri: pathToFileURL(oldFilePath).href,
        newUri: pathToFileURL(newFilePath).href,
      },
    ],
  };
}

function renameResult(
  plan: WillRenamePlan,
  didRenameFailures: RenameNotifyFailure[],
): LSPRenameFileResult {
  return {
    applied: false,
    serverIds: plan.serverIds,
    willRenameFailures: plan.willRenameFailures,
    didRenameFailures,
    droppedConflicts: plan.merged.droppedConflicts,
    inputEditCount: plan.merged.inputEditCount,
    summary: plan.summary,
  };
}

async function planWillRenameEdits(
  activeClients: RenameClient[],
  { oldFilePath, newFilePath, cwd }: FileRenameRequest,
): Promise<WillRenamePlan> {
  const willRenameFailures: WillRenamePlan["willRenameFailures"] = [];
  const willResults = await Promise.all(
    activeClients.map(async ({ serverId, client }) => {
      try {
        return {
          serverId,
          edit: await client.willRenameFiles(oldFilePath, newFilePath),
        };
      } catch (err) {
        willRenameFailures.push({
          serverId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { serverId, edit: null };
      }
    }),
  );

  const successfulWillResults = willResults.filter(
    (result) => !willRenameFailures.some((failure) => failure.serverId === result.serverId),
  );
  if (activeClients.length > 0 && successfulWillResults.length === 0) {
    throw new Error(
      `workspace/willRenameFiles failed for all active LSP servers: ${willRenameFailures.map((failure) => `${failure.serverId}: ${failure.error}`).join("; ")}`,
    );
  }

  const merged = mergeWorkspaceTextEditsByPriority(successfulWillResults);
  return {
    serverIds: activeClients.map((entry) => entry.serverId),
    willRenameFailures,
    merged,
    summary: summarizeWorkspaceEdit(merged.edit, cwd),
  };
}

async function applyWillRenameEdits(
  edit: MergeWorkspaceEditsResult["edit"],
  { cwd, mutationContext }: FileRenameRequest,
): Promise<AppliedWorkspaceEdit> {
  try {
    return await applyWorkspaceEdit(edit, cwd, { mutationContext, observe: false });
  } catch (err) {
    const partial = mutationContext ? partialAppliedWorkspaceEdit(err) : undefined;
    if (mutationContext && partial) {
      await recordLspMutationAsync(mutationContext, { results: [partial], status: "failed" });
    }
    throw err;
  }
}

function openDocumentsAt(activeClients: RenameClient[], oldFilePath: string): OpenRenameDocument[] {
  return activeClients
    .filter(({ client }) => client.isDocumentOpen(oldFilePath))
    .map(({ serverId, client }) => ({
      serverId,
      client,
      oldUri: client.getDocumentUri(oldFilePath),
    }));
}

async function collectNotifyFailures<T extends RenameClient>(
  targets: readonly T[],
  send: (target: T) => Promise<void>,
): Promise<RenameNotifyFailure[]> {
  const failures: RenameNotifyFailure[] = [];
  await Promise.all(
    targets.map(async (target) => {
      const result = await runRenameNotify(() => send(target), RENAME_NOTIFY_TIMEOUT_MS);
      if (!result.ok) {
        failures.push({
          serverId: target.serverId,
          error: result.error,
          disposition: result.disposition,
        });
      }
    }),
  );
  return failures;
}

function describeNotifyFailures(failures: readonly RenameNotifyFailure[]): string {
  return failures
    .map((failure) => `${failure.serverId} (${failure.disposition}): ${failure.error}`)
    .join("; ");
}

async function closeOpenDocuments(
  openDocuments: OpenRenameDocument[],
  applied: AppliedWorkspaceEdit,
  request: FileRenameRequest,
): Promise<void> {
  const closeFailures = await collectNotifyFailures(openDocuments, ({ client }) =>
    client.closeDocument(request.oldFilePath),
  );
  if (closeFailures.length === 0) return;
  if (request.mutationContext) {
    await recordLspMutationAsync(request.mutationContext, {
      results: [applied],
      status: "failed",
    });
  }
  const resyncFailures = await resyncOldDocument(openDocuments, request.oldFilePath);
  const resyncFailureSummary =
    resyncFailures.length > 0
      ? ` (resync also failed: ${describeNotifyFailures(resyncFailures)})`
      : "";
  throw new Error(
    `workspace/didClose failed; rename aborted: ${describeNotifyFailures(closeFailures)}${resyncFailureSummary}`,
  );
}

async function resyncOldDocument(
  openDocuments: OpenRenameDocument[],
  oldFilePath: string,
): Promise<RenameNotifyFailure[]> {
  const content = await fs.readFile(oldFilePath, "utf-8");
  const languageId = getLanguageId(oldFilePath) ?? "plaintext";
  const resyncFailures = await collectNotifyFailures(openDocuments, ({ client }) =>
    client.notify.open(oldFilePath, content, languageId, true, true),
  );
  if (resyncFailures.length > 0) {
    logLatency({
      type: "phase",
      phase: "lsp_rename_resync_failed",
      filePath: oldFilePath,
      durationMs: 0,
      metadata: {
        failures: resyncFailures.map((failure) => ({
          serverId: failure.serverId,
          disposition: failure.disposition,
          error: failure.error,
        })),
      },
    });
  }
  return resyncFailures;
}

async function applyFileRename(
  applied: AppliedWorkspaceEdit,
  request: FileRenameRequest,
): Promise<AppliedWorkspaceEdit> {
  try {
    return await applyWorkspaceEdit(fileRenameEdit(request), request.cwd, { observe: false });
  } catch (err) {
    if (request.mutationContext) {
      await recordLspMutationAsync(request.mutationContext, {
        results: [applied],
        status: "failed",
      });
    }
    throw err;
  }
}

function notifyDidRenameFiles(
  activeClients: RenameClient[],
  openDocuments: OpenRenameDocument[],
  { oldFilePath, newFilePath }: FileRenameRequest,
): Promise<RenameNotifyFailure[]> {
  return collectNotifyFailures(activeClients, ({ serverId, client }) => {
    const oldUri = openDocuments.find((entry) => entry.serverId === serverId)?.oldUri;
    if (!oldUri) return client.didRenameFiles(oldFilePath, newFilePath);
    return client.didRenameFiles(
      oldFilePath,
      newFilePath,
      oldUri,
      destinationUriPreservingSpelling(oldUri, oldFilePath, newFilePath),
    );
  });
}

function renameDescription({ oldFilePath, newFilePath, cwd }: FileRenameRequest): string {
  const relOld = path.relative(cwd, oldFilePath).replace(/\\/g, "/") || path.basename(oldFilePath);
  const relNew = path.relative(cwd, newFilePath).replace(/\\/g, "/") || path.basename(newFilePath);
  return `Renamed ${relOld} → ${relNew}`;
}

function combinedRenameEdit(
  applied: AppliedWorkspaceEdit,
  renameApplied: AppliedWorkspaceEdit,
  files: string[],
): AppliedWorkspaceEdit {
  return {
    ...applied,
    files,
    operationTotal: applied.operationTotal + renameApplied.operationTotal,
    appliedOperationTotal: applied.appliedOperationTotal + renameApplied.appliedOperationTotal,
    appliedOperationIndexes: [
      ...applied.appliedOperationIndexes,
      ...renameApplied.appliedOperationIndexes.map((index) => applied.operationTotal + index),
    ],
    operationCounts: {
      textEdits: applied.operationCounts.textEdits + renameApplied.operationCounts.textEdits,
      create: applied.operationCounts.create + renameApplied.operationCounts.create,
      rename: applied.operationCounts.rename + renameApplied.operationCounts.rename,
      delete: applied.operationCounts.delete + renameApplied.operationCounts.delete,
    },
    fileDetails: [...applied.fileDetails, ...renameApplied.fileDetails],
  };
}
