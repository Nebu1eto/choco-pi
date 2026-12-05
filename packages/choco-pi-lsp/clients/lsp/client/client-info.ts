import { pathToFileURL } from "node:url";
import type { StoredDiagnosticBinding } from "../diagnostic-binding.ts";
import { normalizeFilePathLexical } from "../../path-utils.ts";
import {
  normalizeClientWorkspaceEdit,
  resolveCodeActionBestEffort,
  runReadOnlyServerCommand,
  runServerCommand,
} from "./commands.ts";
import { DIAGNOSTICS_WAIT_TIMEOUT_MS, EXECUTE_COMMAND_TIMEOUT_MS } from "./constants.ts";
import {
  clearDiagnosticsForPath,
  diagnosticsVersionForPath,
  getMergedDiagnosticsForPath,
  latestDiagnosticTimestamp,
  trackedDiagnosticKeys,
} from "./diagnostics-store.ts";
import {
  closeDocument,
  handleNotifyChange,
  handleNotifyExternalChange,
  handleNotifyOpen,
} from "./document-sync.ts";
import { clientPingLiveness, navRequest, toWirePosition } from "./navigation.ts";
import { clientShutdown, isClientAlive } from "./process.ts";
import { isLspCodeAction, parseWorkspaceEditPayload, type JsonValue } from "./schemas.ts";
import { activeRequestsByConnection, safeSendNotification } from "./transport.ts";
import type {
  LSPCallHierarchyIncomingCall,
  LSPCallHierarchyItem,
  LSPCallHierarchyOutgoingCall,
  LSPClientInfo,
  LSPClientState,
  LSPCodeAction,
  LSPDiagnostic,
  LSPHover,
  LSPLocation,
  LSPShutdownOptions,
  LSPSignatureHelp,
  LSPSymbol,
  LSPWorkspaceEdit,
} from "./types.ts";
import {
  clientRequestWorkspaceDiagnostics,
  clientWaitForDiagnostics,
} from "./workspace-diagnostics.ts";

type RecentStderr = (lines?: number) => string;

type LifecycleApi = Pick<
  LSPClientInfo,
  | "isAlive"
  | "processExited"
  | "wasShutdownIntentional"
  | "getExitedAt"
  | "recentStderr"
  | "getPullFailureHistory"
  | "checkAlive"
  | "pingLiveness"
  | "isBusy"
  | "shutdown"
>;

type DocumentApi = Pick<
  LSPClientInfo,
  "notify" | "isDocumentOpen" | "getDocumentUri" | "closeDocument"
>;

type DiagnosticsApi = Pick<
  LSPClientInfo,
  | "getDiagnostics"
  | "getDiagnosticBinding"
  | "getDiagnosticsVersionForPath"
  | "getAllDiagnostics"
  | "getTrackedDiagnosticPaths"
  | "pruneDiagnostics"
  | "requestWorkspaceDiagnostics"
  | "waitForDiagnostics"
>;

type CapabilityApi = Pick<
  LSPClientInfo,
  | "getWorkspaceDiagnosticsSupport"
  | "getOperationSupport"
  | "getAdvertisedCommands"
  | "getRawCapabilityKeys"
  | "getLaunchVariant"
  | "executeCommand"
  | "executeReadOnlyCommand"
>;

type NavigationApi = Pick<
  LSPClientInfo,
  | "definition"
  | "typeDefinition"
  | "declaration"
  | "implementation"
  | "references"
  | "hover"
  | "signatureHelp"
  | "documentSymbol"
  | "workspaceSymbol"
  | "codeAction"
  | "prepareCallHierarchy"
  | "incomingCalls"
  | "outgoingCalls"
>;

type RenameApi = Pick<LSPClientInfo, "rename" | "willRenameFiles" | "didRenameFiles">;

interface DiagnosticSnapshot {
  diags: LSPDiagnostic[];
  ts: number;
  binding?: StoredDiagnosticBinding;
}

export function buildClientInfo(state: LSPClientState, recentStderr: RecentStderr): LSPClientInfo {
  return {
    serverId: state.serverId,
    root: state.root,
    connection: state.connection,
    ...lifecycleApi(state, recentStderr),
    ...documentApi(state),
    ...diagnosticsApi(state),
    get diagnosticsVersion() {
      return state.diagnosticsVersion;
    },
    ...capabilityApi(state),
    ...navigationApi(state),
    ...renameApi(state),
  };
}

function lifecycleApi(state: LSPClientState, recentStderr: RecentStderr): LifecycleApi {
  const { lspProcess } = state;
  return {
    isAlive: () => isClientAlive(state),
    processExited: () => lspProcess.process.exitCode !== null || lspProcess.process.killed,
    wasShutdownIntentional: () => state.shutdownRequested,
    getExitedAt: () => state.exitedAt,
    recentStderr: (lines?: number) => recentStderr(lines),
    getPullFailureHistory: () =>
      state.pullFailureHistory.map((entry) => ({
        ...entry,
        message: entry.message.slice(0, 200),
      })),
    checkAlive: () => describeProcessDeath(state, recentStderr),
    pingLiveness: (timeoutMs?: number) => clientPingLiveness(state, timeoutMs),
    isBusy: () => (activeRequestsByConnection.get(state.connection) ?? 0) > 0,
    shutdown: (options?: LSPShutdownOptions) => clientShutdown(state, options),
  };
}

function describeProcessDeath(
  state: LSPClientState,
  recentStderr: RecentStderr,
): string | undefined {
  const { process: child } = state.lspProcess;
  const exited = child.exitCode;
  if (exited !== null) {
    const tail = recentStderr(20);
    return `LSP server ${state.serverId} exited with code ${exited}${tail ? `. stderr: ${tail}` : ""}`;
  }
  if (child.killed) return `LSP server ${state.serverId} was killed`;
  return undefined;
}

function documentApi(state: LSPClientState): DocumentApi {
  return {
    notify: {
      open: (filePath, content, languageId, preserveDiagnostics, silent) =>
        handleNotifyOpen(state, filePath, content, languageId, preserveDiagnostics, silent),
      change: (filePath, content) => handleNotifyChange(state, filePath, content),
      watchedFileChange(filePath, type) {
        handleNotifyExternalChange(state, filePath, type);
      },
    },
    isDocumentOpen: (filePath) => state.openDocuments.has(normalizeFilePathLexical(filePath)),
    getDocumentUri: (filePath) => state.openDocumentUris?.get(normalizeFilePathLexical(filePath)),
    closeDocument: (filePath) => closeDocument(state, filePath),
  };
}

function diagnosticsApi(state: LSPClientState): DiagnosticsApi {
  return {
    getDiagnostics: (filePath) =>
      attributedDiagnosticsForPath(state, normalizeFilePathLexical(filePath)),
    getDiagnosticBinding: (filePath) =>
      state.diagnosticBindings.get(normalizeFilePathLexical(filePath)),
    getDiagnosticsVersionForPath: (filePath) =>
      diagnosticsVersionForPath(state, normalizeFilePathLexical(filePath)),
    getAllDiagnostics: () => snapshotAllDiagnostics(state),
    getTrackedDiagnosticPaths: () =>
      [...trackedDiagnosticKeys(state)].map((filePath) =>
        process.platform === "win32" ? filePath.replace(/\//g, "\\") : filePath,
      ),
    pruneDiagnostics: (predicate) => pruneDiagnostics(state, predicate),
    requestWorkspaceDiagnostics: (budgetMs: number) =>
      clientRequestWorkspaceDiagnostics(state, budgetMs),
    waitForDiagnostics: (filePath, timeoutMs = DIAGNOSTICS_WAIT_TIMEOUT_MS, options) =>
      clientWaitForDiagnostics(state, filePath, timeoutMs, options),
  };
}

function snapshotAllDiagnostics(state: LSPClientState): Map<string, DiagnosticSnapshot> {
  const result = new Map<string, DiagnosticSnapshot>();
  for (const key of trackedDiagnosticKeys(state)) {
    result.set(key, {
      diags: attributedDiagnosticsForPath(state, key),
      ts: latestDiagnosticTimestamp(state, key),
      binding: state.diagnosticBindings.get(key),
    });
  }
  return result;
}

function attributedDiagnosticsForPath(
  state: LSPClientState,
  normalizedPath: string,
): LSPDiagnostic[] {
  return getMergedDiagnosticsForPath(state, normalizedPath).map((diagnostic) => ({
    ...diagnostic,
    serverId: state.serverId,
  }));
}

function pruneDiagnostics(
  state: LSPClientState,
  predicate: (filePath: string, ts: number, diags: LSPDiagnostic[]) => boolean,
): number {
  let removed = 0;
  for (const key of trackedDiagnosticKeys(state)) {
    const diags = getMergedDiagnosticsForPath(state, key);
    const ts = latestDiagnosticTimestamp(state, key);
    if (!predicate(key, ts, diags)) continue;
    clearDiagnosticsForPath(state, key);
    removed++;
  }
  return removed;
}

function capabilityApi(state: LSPClientState): CapabilityApi {
  return {
    getWorkspaceDiagnosticsSupport: () => state.workspaceDiagnosticsSupport,
    getOperationSupport: () => state.operationSupport,
    getAdvertisedCommands: () => [...state.advertisedCommands],
    getRawCapabilityKeys: () => state.rawCapabilityKeys ?? [],
    getLaunchVariant: () => state.launchVariant,
    executeCommand: (command, args, mutationContext) =>
      runServerCommand(state, command, args, EXECUTE_COMMAND_TIMEOUT_MS, mutationContext),
    executeReadOnlyCommand: (command, args) => runReadOnlyServerCommand(state, command, args),
  };
}

async function positionParams(
  state: LSPClientState,
  filePath: string,
  line: number,
  character: number,
) {
  const textDocument = { uri: pathToFileURL(filePath).href };
  return { textDocument, position: await toWirePosition(state, filePath, line, character) };
}

async function requestLocations(
  state: LSPClientState,
  method: string,
  filePath: string,
  line: number,
  character: number,
): Promise<LSPLocation[]> {
  const params = await positionParams(state, filePath, line, character);
  const result = await navRequest<LSPLocation | LSPLocation[]>(state, method, params, filePath);
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

function navigationApi(state: LSPClientState): NavigationApi {
  return {
    definition: (filePath, line, character) =>
      requestLocations(state, "textDocument/definition", filePath, line, character),
    typeDefinition: (filePath, line, character) =>
      requestLocations(state, "textDocument/typeDefinition", filePath, line, character),
    declaration: (filePath, line, character) =>
      requestLocations(state, "textDocument/declaration", filePath, line, character),
    implementation: (filePath, line, character) =>
      requestLocations(state, "textDocument/implementation", filePath, line, character),
    references: (filePath, line, character, includeDeclaration = true) =>
      requestReferences(state, filePath, line, character, includeDeclaration),
    hover: async (filePath, line, character) => {
      const params = await positionParams(state, filePath, line, character);
      return (await navRequest<LSPHover>(state, "textDocument/hover", params, filePath)) ?? null;
    },
    signatureHelp: async (filePath, line, character) => {
      const params = await positionParams(state, filePath, line, character);
      const method = "textDocument/signatureHelp";
      return (await navRequest<LSPSignatureHelp>(state, method, params, filePath)) ?? null;
    },
    documentSymbol: async (filePath) => {
      const params = { textDocument: { uri: pathToFileURL(filePath).href } };
      const method = "textDocument/documentSymbol";
      return (await navRequest<LSPSymbol[]>(state, method, params, filePath)) ?? [];
    },
    workspaceSymbol: async (query) => {
      if (!isClientAlive(state)) return [];
      return (await navRequest<LSPSymbol[]>(state, "workspace/symbol", { query })) ?? [];
    },
    codeAction: (filePath, line, character, endLine, endCharacter) =>
      requestCodeActions(
        state,
        filePath,
        { line, character },
        { line: endLine, character: endCharacter },
      ),
    prepareCallHierarchy: (filePath, line, character) =>
      prepareCallHierarchy(state, filePath, line, character),
    incomingCalls: async (item) =>
      (await navRequest<LSPCallHierarchyIncomingCall[]>(state, "callHierarchy/incomingCalls", {
        item,
      })) ?? [],
    outgoingCalls: async (item) =>
      (await navRequest<LSPCallHierarchyOutgoingCall[]>(state, "callHierarchy/outgoingCalls", {
        item,
      })) ?? [],
  };
}

async function requestReferences(
  state: LSPClientState,
  filePath: string,
  line: number,
  character: number,
  includeDeclaration: boolean,
): Promise<LSPLocation[]> {
  const { textDocument, position } = await positionParams(state, filePath, line, character);
  const params = { textDocument, position, context: { includeDeclaration } };
  return (
    (await navRequest<LSPLocation[]>(state, "textDocument/references", params, filePath)) ?? []
  );
}

async function prepareCallHierarchy(
  state: LSPClientState,
  filePath: string,
  line: number,
  character: number,
): Promise<LSPCallHierarchyItem[]> {
  const params = await positionParams(state, filePath, line, character);
  const result = await navRequest<LSPCallHierarchyItem | LSPCallHierarchyItem[]>(
    state,
    "textDocument/prepareCallHierarchy",
    params,
    filePath,
  );
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

interface LinePosition {
  line: number;
  character: number;
}

async function requestCodeActions(
  state: LSPClientState,
  filePath: string,
  start: LinePosition,
  end: LinePosition,
): Promise<LSPCodeAction[]> {
  if (!isClientAlive(state)) return [];
  const uri = pathToFileURL(filePath).href;
  const result = await navRequest<JsonValue[]>(
    state,
    "textDocument/codeAction",
    {
      textDocument: { uri },
      range: {
        start: await toWirePosition(state, filePath, start.line, start.character),
        end: await toWirePosition(state, filePath, end.line, end.character),
      },
      context: {
        diagnostics: getMergedDiagnosticsForPath(state, normalizeFilePathLexical(filePath)),
      },
    },
    filePath,
  );
  if (!result || !Array.isArray(result)) return [];
  const actions: LSPCodeAction[] = [];
  for (const item of result) {
    if (isLspCodeAction(item)) actions.push(item);
  }
  return Promise.all(actions.map((action) => resolveCodeActionBestEffort(state, action)));
}

function renameApi(state: LSPClientState): RenameApi {
  return {
    rename: async (filePath, line, character, newName) => {
      const params = { ...(await positionParams(state, filePath, line, character)), newName };
      const result = await navRequest<JsonValue>(state, "textDocument/rename", params, filePath);
      return normalizeEditResult(state, result);
    },
    willRenameFiles: async (oldFilePath, newFilePath) => {
      const result = await navRequest<JsonValue>(state, "workspace/willRenameFiles", {
        files: [
          {
            oldUri: pathToFileURL(oldFilePath).href,
            newUri: pathToFileURL(newFilePath).href,
          },
        ],
      });
      return normalizeEditResult(state, result);
    },
    didRenameFiles: async (oldFilePath, newFilePath, oldUri, newUri) => {
      if (!isClientAlive(state)) return;
      await safeSendNotification(state.connection, "workspace/didRenameFiles", {
        files: [
          {
            oldUri: oldUri ?? pathToFileURL(oldFilePath).href,
            newUri: newUri ?? pathToFileURL(newFilePath).href,
          },
        ],
      });
    },
  };
}

async function normalizeEditResult(
  state: LSPClientState,
  result: JsonValue | null | undefined,
): Promise<LSPWorkspaceEdit | null> {
  const edit = parseWorkspaceEditPayload(result);
  return edit ? normalizeClientWorkspaceEdit(state, edit) : null;
}
