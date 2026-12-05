import { withTimeout } from "../../deadline-utils.ts";
import type { LspMutationContext } from "../../lsp-mutation.ts";
import { normalizeWorkspaceEditToUtf16 } from "../edits.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../../bounded-map.ts";
import { normalizeFilePathLexical, uriToPathAsync } from "../../path-utils.ts";
import {
  EXECUTE_COMMAND_TIMEOUT_MS,
  NAV_REQUEST_TIMEOUT_MS,
  PROBE_COMMAND_TIMEOUT_MS,
} from "./constants.ts";
import { isClientAlive } from "./process.ts";
import {
  isLspCodeAction,
  isVersionedTextDocumentChange,
  parseWorkspaceEditPayload,
} from "./schemas.ts";
import { safeSendRequest } from "./transport.ts";
import type { LSPClientState, LSPCodeAction, LSPWorkspaceEdit } from "./types.ts";

export async function runServerCommand(
  state: LSPClientState,
  command: string,
  args: unknown[] | undefined,
  timeoutMs: number = EXECUTE_COMMAND_TIMEOUT_MS,
  mutationContext?: LspMutationContext,
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
  if (!isClientAlive(state)) {
    return { executed: false, reason: "lsp client not alive" };
  }
  if (!state.advertisedCommands.has(command)) {
    return {
      executed: false,
      reason: `command "${command}" is not advertised by the ${state.serverId} server`,
    };
  }
  state.serverEditsAllowed += 1;
  state.activeMutationDepth = (state.activeMutationDepth ?? 0) + 1;
  if (state.activeMutationDepth === 1) state.activeMutationContext = mutationContext;
  else state.activeMutationContext = undefined;
  try {
    let result: unknown;
    try {
      result = await withTimeout(
        safeSendRequest<unknown>(state.connection, "workspace/executeCommand", {
          command,
          arguments: args ?? [],
        }),
        timeoutMs,
      );
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Timeout after")) {
        return {
          executed: false,
          reason: `workspace/executeCommand timed out after ${timeoutMs}ms — the command may still be applying server-side`,
        };
      }
      throw err;
    }
    return { executed: true, result };
  } finally {
    state.serverEditsAllowed -= 1;
    state.activeMutationDepth = Math.max(0, (state.activeMutationDepth ?? 0) - 1);
    if (state.activeMutationDepth === 0) state.activeMutationContext = undefined;
  }
}

export async function runReadOnlyServerCommand(
  state: LSPClientState,
  command: string,
  args: unknown[] | undefined,
  timeoutMs: number = PROBE_COMMAND_TIMEOUT_MS,
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
  if (!isClientAlive(state)) {
    return { executed: false, reason: "lsp client not alive" };
  }
  if (!state.advertisedCommands.has(command)) {
    return {
      executed: false,
      reason: `command "${command}" is not advertised by the ${state.serverId} server`,
    };
  }
  try {
    const result = await withTimeout(
      safeSendRequest<unknown>(state.connection, "workspace/executeCommand", {
        command,
        arguments: args ?? [],
      }),
      timeoutMs,
    );
    return { executed: true, result };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Timeout after")) {
      return {
        executed: false,
        reason: `workspace/executeCommand timed out after ${timeoutMs}ms`,
      };
    }
    throw err;
  }
}

async function validateWorkspaceEditVersions(
  state: LSPClientState,
  edit: { documentChanges?: unknown[] },
): Promise<void> {
  const versioned: Array<{ uri: string; version: number }> = [];
  for (const change of edit.documentChanges ?? []) {
    if (!isVersionedTextDocumentChange(change)) continue;
    const textDocument = change.textDocument;
    if (textDocument.uri === undefined || textDocument.version == null) continue;
    versioned.push({ uri: textDocument.uri, version: textDocument.version });
  }
  const paths = await mapBounded(versioned, FS_FAN_OUT_LIMIT, ({ uri }) => uriToPathAsync(uri));
  for (const [index, { uri, version }] of versioned.entries()) {
    const current = state.documentVersions.get(normalizeFilePathLexical(paths[index]));
    if (current === undefined || current !== version) {
      throw new Error(`stale workspace edit document version for ${uri}`);
    }
  }
}

function stripDocumentVersions(edit: LSPWorkspaceEdit): LSPWorkspaceEdit {
  if (!Array.isArray(edit.documentChanges)) return edit;
  const documentChanges = edit.documentChanges.map((change) => {
    if (
      isVersionedTextDocumentChange(change) &&
      Object.hasOwn(change, "edits") &&
      change.textDocument.version !== undefined &&
      change.textDocument.version !== null
    ) {
      return {
        ...change,
        textDocument: { ...change.textDocument, version: null },
      };
    }
    return change;
  });
  return { ...edit, documentChanges };
}

export async function normalizeClientWorkspaceEdit(
  state: LSPClientState,
  edit: LSPWorkspaceEdit,
): Promise<LSPWorkspaceEdit> {
  await validateWorkspaceEditVersions(state, edit);
  const normalized = await normalizeWorkspaceEditToUtf16(edit, state.positionEncoding, state.root);
  return stripDocumentVersions(normalized);
}

export async function resolveCodeActionBestEffort(
  state: LSPClientState,
  action: LSPCodeAction,
): Promise<LSPCodeAction> {
  if (!isClientAlive(state)) return action;
  if (action.edit) {
    const edit = parseWorkspaceEditPayload(action.edit);
    if (!edit) return action;
    return {
      ...action,
      edit: await normalizeClientWorkspaceEdit(state, edit),
    };
  }
  let resolved: LSPCodeAction | undefined;
  try {
    const rawResolved = await withTimeout(
      safeSendRequest(state.connection, "codeAction/resolve", action),
      NAV_REQUEST_TIMEOUT_MS,
    );
    resolved = isLspCodeAction(rawResolved) ? rawResolved : undefined;
  } catch {
    return action;
  }
  if (!resolved) return action;
  const merged = { ...action, ...resolved };
  if (!merged.edit) return merged;
  const edit = parseWorkspaceEditPayload(merged.edit);
  if (!edit) return merged;
  return {
    ...merged,
    edit: await normalizeClientWorkspaceEdit(state, edit),
  };
}
