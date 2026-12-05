import { pathToFileURL } from "node:url";
import { isRuntimeString } from "../../../tools/runtime-values.ts";
import { isBooleanValue } from "../schema-guards.ts";
import { incrementDegradationCount } from "../../degradation-ledger.ts";
import { logExtension } from "../../extension-log.ts";
import { logLatency } from "../../latency-logger.ts";
import { type LspMutationContext, newLspMutationCorrelationId } from "../../lsp-mutation.ts";
import { applyWorkspaceEdit } from "../edits.ts";
import { normalizeFilePathLexical, uriToPathAsync } from "../../path-utils.ts";
import { getStrategy } from "../wait-policy/index.ts";
import {
  clearAllWorkspaceDiagnosticsCachesAsync,
  clearWorkspaceDiagnosticsCacheAsync,
} from "../workspace-diagnostics-cache.ts";
import { applyDynamicCapabilities, resolveConfigurationSection } from "./capabilities.ts";
import { REFRESH_REPULL_CONCURRENCY, mapWithConcurrency } from "./constants.ts";
import {
  bumpDiagnosticsVersion,
  clearDiagnosticsForPath,
  normalizeLspDiagnostics,
  retirePullSource,
} from "./diagnostics-store.ts";
import { disposeClientConnection } from "./process.ts";
import { clientRequestPullDiagnostics } from "./pull-diagnostics.ts";
import {
  PUB_DEBUG,
  isDynamicRegistrationParams,
  parseWorkspaceEditPayload,
  type DynamicRegistrationParams,
  type JsonObject,
  type JsonValue,
  type MutableDynamicRegistration,
} from "./schemas.ts";
import type { LSPClientState, LSPDiagnostic } from "./types.ts";

interface PublishDiagnosticsParams {
  uri: string;
  diagnostics?: LSPDiagnostic[];
  version?: number;
}

interface PushPublication {
  normalizedPath: string;
  diagnostics: LSPDiagnostic[];
  version: number | undefined;
  receivedAt: number;
  publicationIndex: number;
  diagnosticCodes: string[];
}

type PushSettleSource = "first-push" | "quiet-window" | "publication";

const publishIngressTails = new WeakMap<LSPClientState, Promise<void>>();

type DynamicRegistrationEntry = NonNullable<DynamicRegistrationParams["registrations"]>[number];

type RegistrationOptions = NonNullable<DynamicRegistrationEntry["registerOptions"]>;

interface ParsedRegistrationOptions {
  commands: string[] | undefined;
  identifier: string | undefined;
  workspaceDiagnostics: boolean | undefined;
}

interface UnregistrationParams {
  unregisterations?: Array<{ id: string }>;
}

interface ApplyEditParams {
  edit?: { changes?: unknown; documentChanges?: unknown };
}

interface ApplyEditResult {
  applied: boolean;
  failureReason?: string;
}

interface ConfigurationParams {
  items?: Array<{ section?: string }>;
}

export function setupIncomingHandlers(
  state: LSPClientState,
  initialization: JsonObject | undefined,
): void {
  const { connection } = state;
  connection.onNotification(
    "textDocument/publishDiagnostics",
    (params: PublishDiagnosticsParams) => {
      enqueuePublishDiagnostics(state, params);
    },
  );
  connection.onRequest("workspace/workspaceFolders", () => [
    { name: "workspace", uri: pathToFileURL(state.root).href },
  ]);
  connection.onRequest("client/registerCapability", (rawParams) => {
    if (!isDynamicRegistrationParams(rawParams)) return;
    registerCapabilities(state, rawParams);
  });
  connection.onRequest("client/unregisterCapability", (params: UnregistrationParams) => {
    unregisterCapabilities(state, params);
  });
  connection.onRequest("workspace/applyEdit", (params: ApplyEditParams) =>
    applyServerEdit(state, params),
  );
  connection.onRequest("workspace/configuration", (params: ConfigurationParams) =>
    resolveConfigurationItems(initialization, params),
  );
  connection.onRequest("window/workDoneProgress/create", async () => {});
  const refreshRepull = new RefreshRepullQueue(state);
  connection.onRequest("workspace/diagnostic/refresh", async () => {
    await handleDiagnosticRefresh(state, refreshRepull);
    return null;
  });
}

function isClientGone(state: LSPClientState): boolean {
  return state.isDestroyed || state.connectionDisposed;
}

function enqueuePublishDiagnostics(state: LSPClientState, params: PublishDiagnosticsParams): void {
  const receivedAt = Date.now();
  const canonicalPath = uriToPathAsync(params.uri);
  const previous = publishIngressTails.get(state) ?? Promise.resolve();
  const next = previous.then(async () => {
    const filePath = await canonicalPath;
    if (isClientGone(state)) return;
    try {
      handlePublishDiagnostics(state, params, normalizeFilePathLexical(filePath), receivedAt);
    } catch (err) {
      logExtension({
        subsystem: "lsp-pub",
        message: `server=${state.serverId} publishDiagnostics handler failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
  publishIngressTails.set(state, next);
}

function handlePublishDiagnostics(
  state: LSPClientState,
  params: PublishDiagnosticsParams,
  normalizedPath: string,
  receivedAt: number,
): void {
  if (state.closedDocuments?.has(normalizedPath)) return;
  const diagnostics = normalizeLspDiagnostics(params.diagnostics ?? []);
  const version = params.version;
  logPublicationDebug(state, normalizedPath, version, diagnostics.length);
  const strategy = getStrategy(state.serverId, state.launchVariant);
  const publication: PushPublication = {
    normalizedPath,
    diagnostics,
    version,
    receivedAt,
    ...countTypeScriptPublication(state, normalizedPath, diagnostics),
  };
  if (strategy.seedFirstPush && !state.pushDiagnostics.has(normalizedPath)) {
    if (isSupersededPush(state, publication)) return;
    commitPushDiagnostics(state, publication);
    logDiagnosticSequence(state, publication, true, "first-push", 0);
    return;
  }
  logDiagnosticSequence(state, publication, false, "publication", 0);
  schedulePushCommit(state, publication, strategy.debounceMs);
}

function logPublicationDebug(
  state: LSPClientState,
  normalizedPath: string,
  version: number | undefined,
  diagnosticCount: number,
): void {
  if (!PUB_DEBUG) return;
  logExtension({
    subsystem: "lsp-pub",
    level: "debug",
    message: `server=${state.serverId} pubVersion=${version} docVersion=${state.documentVersions?.get(normalizedPath)} diags=${diagnosticCount}`,
  });
}

function countTypeScriptPublication(
  state: LSPClientState,
  normalizedPath: string,
  diagnostics: LSPDiagnostic[],
): Pick<PushPublication, "publicationIndex" | "diagnosticCodes"> {
  if (state.serverId !== "typescript") return { publicationIndex: 0, diagnosticCodes: [] };
  const publicationIndex = (state.diagnosticPublicationCounts.get(normalizedPath) ?? 0) + 1;
  state.diagnosticPublicationCounts.set(normalizedPath, publicationIndex);
  return { publicationIndex, diagnosticCodes: distinctDiagnosticCodes(diagnostics) };
}

function distinctDiagnosticCodes(diagnostics: LSPDiagnostic[]): string[] {
  const codes = diagnostics
    .map((diagnostic) => diagnostic.code)
    .filter((code): code is string | number => code !== undefined)
    .map(String);
  return [...new Set(codes)].slice(0, 8);
}

function isSupersededPush(state: LSPClientState, publication: PushPublication): boolean {
  if (publication.version === undefined) return false;
  const currentVersion = state.documentVersions.get(publication.normalizedPath);
  return currentVersion !== undefined && publication.version < currentVersion;
}

function schedulePushCommit(
  state: LSPClientState,
  publication: PushPublication,
  debounceMs: number,
): void {
  const { normalizedPath } = publication;
  const existingTimer = state.pendingDiagnostics.get(normalizedPath);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    state.pendingDiagnostics.delete(normalizedPath);
    if (isSupersededPush(state, publication)) return;
    commitPushDiagnostics(state, publication);
    logDiagnosticSequence(
      state,
      publication,
      true,
      "quiet-window",
      Date.now() - publication.receivedAt,
    );
  }, debounceMs);
  state.pendingDiagnostics.set(normalizedPath, timer);
}

function commitPushDiagnostics(state: LSPClientState, publication: PushPublication): void {
  const { normalizedPath } = publication;
  state.pushDiagnostics.set(normalizedPath, publication.diagnostics);
  state.pushDiagnosticTimestamps.set(normalizedPath, Date.now());
  recordPublishedVersion(state, publication);
  bumpDiagnosticsVersion(state, normalizedPath);
  state.diagnosticEmitter.emit("diagnostics", normalizedPath);
}

function recordPublishedVersion(state: LSPClientState, publication: PushPublication): void {
  const { normalizedPath, version } = publication;
  if (version === undefined) {
    state.diagnosticBindings.delete(normalizedPath);
    return;
  }
  state.diagnosticDocVersions.set(normalizedPath, version);
  const sent = state.documentContentHashes.get(normalizedPath);
  state.diagnosticBindings.set(normalizedPath, {
    version,
    contentHash: sent?.version === version ? sent.hash : undefined,
  });
}

function logDiagnosticSequence(
  state: LSPClientState,
  publication: PushPublication,
  settledReturn: boolean,
  settleSource: PushSettleSource,
  durationMs: number,
): void {
  if (state.serverId !== "typescript") return;
  const { normalizedPath } = publication;
  const elapsedSinceDidOpenMs = Math.max(
    0,
    Date.now() - (state.documentOpenedAt.get(normalizedPath) ?? Date.now()),
  );
  logLatency({
    type: "phase",
    phase: "lsp_typescript_diagnostic_sequence",
    filePath: normalizedPath,
    durationMs,
    metadata: {
      launchVariant: state.launchVariant ?? "unknown",
      publicationIndex: publication.publicationIndex,
      version: publication.version ?? "push-unversioned",
      diagnosticCount: publication.diagnostics.length,
      diagnosticCodes: publication.diagnosticCodes,
      elapsedSinceDidOpenMs,
      settledReturn,
      settleSource,
    },
  });
}

function registerCapabilities(state: LSPClientState, params: DynamicRegistrationParams): void {
  for (const registration of params.registrations ?? []) {
    registerCapability(state, registration);
  }
  applyDynamicCapabilities(state);
}

function registerCapability(state: LSPClientState, registration: DynamicRegistrationEntry): void {
  const options = parseRegistrationOptions(registration.registerOptions ?? undefined);
  if (registration.id && registration.method) {
    state.dynamicRegistrations.set(
      registration.id,
      buildDynamicRegistration(registration.method, options),
    );
  }
  if (registration.method === "workspace/executeCommand" && options.commands) {
    for (const command of options.commands) state.advertisedCommands.add(command);
  }
}

function parseRegistrationOptions(
  options: RegistrationOptions | undefined,
): ParsedRegistrationOptions {
  const commands = Array.isArray(options?.commands)
    ? options.commands.filter((command): command is string => isRuntimeString(command))
    : undefined;
  const identifier = isRuntimeString(options?.identifier) ? options.identifier : undefined;
  const workspaceDiagnostics = isBooleanValue(options?.workspaceDiagnostics)
    ? options.workspaceDiagnostics
    : undefined;
  return { commands, identifier, workspaceDiagnostics };
}

function buildDynamicRegistration(
  method: string,
  options: ParsedRegistrationOptions,
): MutableDynamicRegistration {
  const registration: MutableDynamicRegistration = { method };
  if (options.identifier) registration.identifier = options.identifier;
  if (options.workspaceDiagnostics !== undefined) {
    registration.workspaceDiagnostics = options.workspaceDiagnostics;
  }
  if (options.commands) registration.commands = options.commands;
  return registration;
}

function unregisterCapabilities(state: LSPClientState, params: UnregistrationParams): void {
  const retiredIdentifiers = removeRegistrations(state, params?.unregisterations ?? []);
  const stillRegistered = new Set(
    [...state.dynamicRegistrations.values()]
      .filter((registration) => registration.method === "textDocument/diagnostic")
      .map((registration) => registration.identifier),
  );
  for (const identifier of retiredIdentifiers) {
    if (!stillRegistered.has(identifier)) retirePullSource(state, identifier);
  }
  applyDynamicCapabilities(state);
}

function removeRegistrations(
  state: LSPClientState,
  unregistrations: Array<{ id: string }>,
): Set<string> {
  const retiredIdentifiers = new Set<string>();
  for (const unregistration of unregistrations) {
    if (!unregistration.id) continue;
    const registration = state.dynamicRegistrations.get(unregistration.id);
    state.dynamicRegistrations.delete(unregistration.id);
    if (registration?.method === "textDocument/diagnostic" && registration.identifier) {
      retiredIdentifiers.add(registration.identifier);
    }
  }
  return retiredIdentifiers;
}

async function applyServerEdit(
  state: LSPClientState,
  params: ApplyEditParams,
): Promise<ApplyEditResult> {
  if (state.serverEditsAllowed <= 0 || !params?.edit) {
    return { applied: false, failureReason: "edit not solicited" };
  }
  const edit = parseWorkspaceEditPayload(params.edit);
  if (!edit) return { applied: false, failureReason: "malformed workspace edit" };
  try {
    await applyWorkspaceEdit(edit, state.root, {
      positionEncoding: state.positionEncoding,
      documentVersions: state.documentVersions,
      mutationContext: serverEditMutationContext(state),
    });
    return { applied: true };
  } catch (err) {
    return {
      applied: false,
      failureReason: err instanceof Error ? err.message : String(err),
    };
  }
}

function serverEditMutationContext(state: LSPClientState): LspMutationContext {
  const context = (state.activeMutationDepth ?? 0) === 1 ? state.activeMutationContext : undefined;
  return (
    context ?? {
      cwd: state.root,
      correlationId: newLspMutationCorrelationId(),
      tool: "lsp-workspace-applyEdit",
      source: "lsp-edit",
    }
  );
}

function resolveConfigurationItems(
  initialization: JsonObject | undefined,
  params: ConfigurationParams,
): Array<JsonValue | undefined> {
  const items = params?.items ?? [];
  return items.map((item) => resolveConfigurationSection(initialization, item?.section));
}

async function handleDiagnosticRefresh(
  state: LSPClientState,
  refreshRepull: RefreshRepullQueue,
): Promise<void> {
  state.workspacePullResultCache.clear();
  for (const normalizedPath of state.openDocuments) {
    clearDiagnosticsForPath(state, normalizedPath);
  }
  await clearAllWorkspaceDiagnosticsCachesAsync();
  await clearWorkspaceDiagnosticsCacheAsync(state.root);
  if (isClientGone(state)) return;
  if (state.workspaceDiagnosticsSupport.mode === "pull" && state.openDocuments.size > 0) {
    refreshRepull.request();
  }
}

class RefreshRepullQueue {
  private readonly state: LSPClientState;
  private running = false;
  private rerunRequested = false;

  constructor(state: LSPClientState) {
    this.state = state;
  }

  request(): void {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    setImmediate(() => {
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    do {
      this.rerunRequested = false;
      await repullOpenDocuments(this.state);
    } while (this.rerunRequested);
    this.running = false;
  }
}

async function repullOpenDocuments(state: LSPClientState): Promise<void> {
  const toRepull =
    state.workspaceDiagnosticsSupport.mode === "pull" ? [...state.openDocuments] : [];
  if (toRepull.length === 0) return;
  try {
    await mapWithConcurrency(toRepull, REFRESH_REPULL_CONCURRENCY, async (normalizedPath) => {
      const uri = state.openDocumentUris?.get(normalizedPath);
      const filePath = uri ? await uriToPathAsync(uri) : normalizedPath;
      if (isClientGone(state)) return;
      await clientRequestPullDiagnostics(state, filePath);
    });
  } catch (err) {
    incrementDegradationCount({
      kind: "lsp-pull-unconfirmed",
      subject: state.serverId,
      reason: `refresh re-pull threw: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function markConnectionLost(state: LSPClientState): void {
  state.isConnected = false;
  state.isDestroyed = true;
  state.exitedAt ??= Date.now();
  disposeClientConnection(state);
}

export function setupConnectionLifecycle(
  state: LSPClientState,
  recentStderr: (lines?: number) => string,
): void {
  state.connection.onError(([error]: [Error, ...unknown[]]) => {
    state.lastError = error instanceof Error ? error : new Error(String(error));
    markConnectionLost(state);
  });

  state.connection.onClose(() => {
    markConnectionLost(state);
  });

  state.lspProcess.process.on("exit", (code, signal) => {
    const wasIntentional = state.shutdownRequested;
    markConnectionLost(state);
    if (wasIntentional) return;
    logLatency({
      type: "phase",
      phase: "lsp_server_unexpected_exit",
      filePath: state.root,
      durationMs: 0,
      metadata: {
        serverId: state.serverId,
        pid: state.lspProcess.pid,
        exitCode: code ?? null,
        exitSignal: signal ?? null,
        stderrTail: recentStderr(20),
      },
    });
  });
}
