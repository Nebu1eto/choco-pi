import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { withTimeout } from "../../deadline-utils.ts";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "../../deps/vscode-jsonrpc.ts";
import { recordLspChild } from "../../instance-registry.ts";
import { installLspCrashGuard } from "../crash-guard.ts";
import type { LSPProcess } from "../launch.ts";
import { negotiatePositionEncoding } from "../position-encoding.ts";
import { negotiateSyncKind, TEXT_DOCUMENT_SYNC_KIND_FULL } from "../sync-kind.ts";
import { WatchedFilesQueue, type WatchedFileChange } from "../watch-queue.ts";
import {
  detectExecuteCommands,
  detectOperationSupport,
  detectWorkspaceDiagnosticsSupport,
} from "./capabilities.ts";
import { buildClientInfo } from "./client-info.ts";
import { CLIENT_CAPABILITIES, INITIALIZE_TIMEOUT_MS } from "./constants.ts";
import { setupConnectionLifecycle, setupIncomingHandlers } from "./incoming-handlers.ts";
import {
  isClientAlive,
  killProcessTree,
  logRegistryWriteFailure,
  unregisterLspChild,
} from "./process.ts";
import {
  extractSpawnMarker,
  isInitializeResult,
  type InitializeResult,
  type JsonObject,
  type JsonValue,
} from "./schemas.ts";
import { safeSendNotification, safeSendRequest } from "./transport.ts";
import type { LSPClientInfo, LSPClientState } from "./types.ts";

const MAX_STDERR_LINES = 100;
const MAX_STDERR_CHUNK_CHARS = 4096;
const STARTUP_STDERR_CAPTURE_LIMIT = 4096;
const FAILED_INITIALIZE_FORCE_KILL_DELAY_MS = 2000;

interface LspStartupState {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  closeCode: number | null;
  closeSignal: NodeJS.Signals | null;
  stderr: string;
}

interface StartupWatch {
  readonly state: LspStartupState;
  readonly recentStderr: (lines?: number) => string;
  readonly stopCapturingStderr: () => void;
}

interface ClientStateInit {
  serverId: string;
  launchVariant: "classic" | "native-ts7" | undefined;
  root: string;
  lspProcess: LSPProcess;
  connection: MessageConnection;
}

export async function createLSPClient(options: {
  serverId: string;
  process: LSPProcess;
  root: string;
  initialization?: JsonObject;
  initializeTimeoutMs?: number;
  launchVariant?: "classic" | "native-ts7";
}): Promise<LSPClientInfo> {
  installLspCrashGuard();

  const {
    serverId,
    process: lspProcess,
    root,
    initialization,
    initializeTimeoutMs = INITIALIZE_TIMEOUT_MS,
    launchVariant,
  } = options;

  registerSpawnedChild(serverId, lspProcess);
  const startup = watchStartup(lspProcess);
  ignoreStreamErrors(lspProcess);
  const connection = createMessageConnection(
    new StreamMessageReader(lspProcess.stdout),
    new StreamMessageWriter(lspProcess.stdin),
  );
  const state = createClientState({ serverId, launchVariant, root, lspProcess, connection });

  setupIncomingHandlers(state, initialization);
  connection.listen();
  setupConnectionLifecycle(state, startup.recentStderr);

  const rawInitResult = await sendInitialize(state, startup, initialization, initializeTimeoutMs);
  if (rawInitResult === undefined) {
    startup.stopCapturingStderr();
    throw initializationFailure(state, startup.state);
  }
  applyServerCapabilities(state, rawInitResult);
  await announceInitialized(connection, initialization);

  return buildClientInfo(state, startup.recentStderr);
}

function registerSpawnedChild(serverId: string, lspProcess: LSPProcess): void {
  void recordLspChild({
    pid: lspProcess.pid,
    serverId,
    command: lspProcess.command,
    marker: extractSpawnMarker(lspProcess.args),
  }).catch((cause: unknown) => {
    logRegistryWriteFailure("record", lspProcess.pid, cause);
  });
}

function watchStartup(lspProcess: LSPProcess): StartupWatch {
  const startupState: LspStartupState = {
    exitCode: null,
    exitSignal: null,
    closeCode: null,
    closeSignal: null,
    stderr: "",
  };
  const stderrRing: string[] = [];
  const onStderr = (chunk: Buffer | string): void => {
    const text = chunk.toString();
    stderrRing.push(text.slice(-MAX_STDERR_CHUNK_CHARS));
    if (stderrRing.length > MAX_STDERR_LINES) stderrRing.shift();
    if (startupState.stderr.length < STARTUP_STDERR_CAPTURE_LIMIT) {
      startupState.stderr += text;
    }
  };
  lspProcess.stderr.on("data", onStderr);
  lspProcess.process.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    startupState.exitCode = code;
    startupState.exitSignal = signal;
  });
  lspProcess.process.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    startupState.closeCode = code;
    startupState.closeSignal = signal;
  });
  return {
    state: startupState,
    recentStderr: (lines = 10) => stderrRing.slice(-lines).join("").trim(),
    stopCapturingStderr: () => {
      lspProcess.stderr.off("data", onStderr);
    },
  };
}

function ignoreStreamErrors(lspProcess: LSPProcess): void {
  for (const stream of [lspProcess.stdin, lspProcess.stdout, lspProcess.stderr]) {
    stream.on("error", ignoreStreamError);
  }
}

function ignoreStreamError(): void {}

function createClientState(init: ClientStateInit): LSPClientState {
  const diagnosticEmitter = new EventEmitter();
  diagnosticEmitter.setMaxListeners(50);
  const state: LSPClientState = {
    isConnected: true,
    isDestroyed: false,
    shutdownRequested: false,
    exitedAt: undefined,
    connectionDisposed: false,
    lastError: undefined,
    connection: init.connection,
    pushDiagnostics: new Map(),
    pushDiagnosticTimestamps: new Map(),
    documentPullDiagnostics: new Map(),
    documentPullDiagnosticTimestamps: new Map(),
    pullFailureHistory: [],
    pendingDiagnostics: new Map(),
    diagnosticPublicationCounts: new Map(),
    documentOpenedAt: new Map(),
    diagnosticEmitter,
    diagnosticsVersion: 0,
    diagnosticsVersionsByPath: new Map(),
    documentVersions: new Map(),
    diagnosticDocVersions: new Map(),
    documentContentHashes: new Map(),
    diagnosticBindings: new Map(),
    pullResultIds: new Map(),
    documentPullDiagnosticsBySource: new Map(),
    pullGenerations: new Map(),
    pullRequestSequences: new Map(),
    workspacePullResultCache: new Map(),
    openDocuments: new Set(),
    closedDocuments: new Set(),
    openDocumentUris: new Map(),
    pendingOpens: new Set(),
    projectIdentityProbedFiles: new Set(),
    workspaceDiagnosticsSupport: detectWorkspaceDiagnosticsSupport(undefined),
    operationSupport: detectOperationSupport(undefined),
    staticDiagnosticsMode: "push-only",
    positionEncoding: "utf-16",
    syncKind: TEXT_DOCUMENT_SYNC_KIND_FULL,
    dynamicRegistrations: new Map(),
    advertisedCommands: new Set(),
    serverEditsAllowed: 0,
    activeMutationDepth: 0,
    serverId: init.serverId,
    launchVariant: init.launchVariant,
    root: init.root,
    lspProcess: init.lspProcess,
    watchQueue: new WatchedFilesQueue((changes) => {
      flushWatchedFiles(state, changes);
    }),
  };
  return state;
}

function flushWatchedFiles(state: LSPClientState, changes: WatchedFileChange[]): void {
  if (!isClientAlive(state)) return;
  void safeSendNotification(state.connection, "workspace/didChangeWatchedFiles", { changes });
}

async function sendInitialize(
  state: LSPClientState,
  startup: StartupWatch,
  initialization: JsonObject | undefined,
  initializeTimeoutMs: number,
): Promise<JsonValue | undefined> {
  try {
    return await withTimeout(
      safeSendRequest(state.connection, "initialize", initializeParams(state.root, initialization)),
      initializeTimeoutMs,
    );
  } catch (err) {
    startup.stopCapturingStderr();
    abandonUninitializedServer(state.lspProcess);
    throw err;
  }
}

function initializeParams(root: string, initialization: JsonObject | undefined) {
  const rootUri = pathToFileURL(root).href;
  return {
    processId: process.pid,
    rootUri,
    workspaceFolders: [{ name: "workspace", uri: rootUri }],
    capabilities: CLIENT_CAPABILITIES,
    initializationOptions: initialization,
  };
}

function abandonUninitializedServer(lspProcess: LSPProcess): void {
  void killProcessTree(lspProcess.process, lspProcess.pid);
  unregisterLspChild(lspProcess);
  setTimeout(() => {
    const child = lspProcess.process;
    if (child.exitCode === null && child.signalCode === null && process.platform !== "win32") {
      child.kill("SIGKILL");
    }
  }, FAILED_INITIALIZE_FORCE_KILL_DELAY_MS);
}

function initializationFailure(state: LSPClientState, startupState: LspStartupState): Error {
  const { serverId } = state;
  const compactStderr = startupState.stderr.replace(/\s+/g, " ").trim().slice(0, 320);
  const telemetry = [
    `pid=${state.lspProcess.pid}`,
    `exitCode=${startupState.exitCode ?? "none"}`,
    `exitSignal=${startupState.exitSignal ?? "none"}`,
    `closeCode=${startupState.closeCode ?? "none"}`,
    `closeSignal=${startupState.closeSignal ?? "none"}`,
    `root=${state.root}`,
    compactStderr ? `stderr=${compactStderr}` : "stderr=<empty>",
  ].join(" ");
  return new Error(
    `[lsp] ${serverId} failed to initialize - stream may have been destroyed. ` +
      `The server binary may be missing or crashed immediately. ${reinstallHint(serverId)} ` +
      `telemetry: ${telemetry}`,
  );
}

function reinstallHint(serverId: string): string {
  if (serverId === "cpp")
    return "Install clangd (LLVM/clang-tools) and ensure clangd.exe is on PATH.";
  return `Try reinstalling: npm install -g ${serverId}-language-server.`;
}

function applyServerCapabilities(state: LSPClientState, rawInitResult: JsonValue): void {
  const initResult: InitializeResult = isInitializeResult(rawInitResult) ? rawInitResult : {};
  const serverCapabilities = initResult.capabilities ?? undefined;
  state.workspaceDiagnosticsSupport = detectWorkspaceDiagnosticsSupport(serverCapabilities);
  state.operationSupport = detectOperationSupport(serverCapabilities);
  state.positionEncoding = negotiatePositionEncoding(serverCapabilities);
  state.syncKind = negotiateSyncKind(serverCapabilities);
  state.rawCapabilityKeys = Object.keys(serverCapabilities ?? {}).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const cmd of detectExecuteCommands(serverCapabilities)) {
    state.advertisedCommands.add(cmd);
  }
  state.staticDiagnosticsMode = state.workspaceDiagnosticsSupport.mode;
}

async function announceInitialized(
  connection: MessageConnection,
  initialization: JsonObject | undefined,
): Promise<void> {
  await safeSendNotification(connection, "initialized", {});
  if (initialization) {
    await safeSendNotification(connection, "workspace/didChangeConfiguration", {
      settings: initialization,
    });
  }
}
