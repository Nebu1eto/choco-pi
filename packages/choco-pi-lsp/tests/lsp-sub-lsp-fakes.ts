import { PassThrough } from "node:stream";
import { createMessageConnection } from "../clients/deps/vscode-jsonrpc.ts";
import {
  detectOperationSupport,
  detectWorkspaceDiagnosticsSupport,
} from "../clients/lsp/client/capabilities.ts";
import type { LSPClientInfo, LSPDiagnostic } from "../clients/lsp/client.ts";
import type { StoredDiagnosticBinding } from "../clients/lsp/diagnostic-binding.ts";
import { LSPService } from "../clients/lsp/index.ts";
import type { LSPServerInfo } from "../clients/lsp/server.ts";
import { clientKeyFor } from "../clients/lsp/service-clients.ts";
import { hashContent } from "../clients/lsp/service-diagnostics.ts";
import {
  createLSPServiceInternals,
  type LSPServiceInternals,
} from "../clients/lsp/service-internals.ts";
import type { SpawnedServer } from "../clients/lsp/service-types.ts";
import type { LSPCapabilitySnapshot } from "../clients/lsp/wait-policy/index.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";

export interface FakeClientScript {
  serverId: string;
  root: string;
  role?: "language" | "auxiliary";
  launchVariant?: "classic" | "native-ts7";
  openBehavior?: "resolve" | "reject" | "hang";
  publishOnOpen?: LSPDiagnostic[];
  waitBehavior?: "resolve" | "timeout";
  alive?: boolean;
}

export interface FakeClientRecord {
  opens: Array<{ filePath: string; languageId: string; silent: boolean | undefined }>;
  waits: Array<{
    timeoutMs: number | undefined;
    pullOnly: boolean | undefined;
    minVersion: number | undefined;
  }>;
  pings: number;
}

export interface FakeSpawned {
  entry: SpawnedServer;
  record: FakeClientRecord;
}

interface PathDiagnostics {
  diags: LSPDiagnostic[];
  ts: number;
  binding?: StoredDiagnosticBinding;
}

function waitFor(script: FakeClientScript, timeoutMs: number | undefined): Promise<void> {
  if (script.waitBehavior !== "timeout") return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, timeoutMs ?? 0);
  });
}

function openResult(script: FakeClientScript): Promise<void> {
  if (script.openBehavior === "reject") return Promise.reject(new Error("write failed"));
  if (script.openBehavior === "hang") return new Promise<void>(() => {});
  return Promise.resolve();
}

export function fakeServerInfo(script: FakeClientScript): LSPServerInfo {
  return {
    id: script.serverId,
    name: script.serverId,
    extensions: [".ts"],
    role: script.role ?? "language",
    root: () => Promise.resolve(script.root),
    spawn: () => Promise.resolve(undefined),
  };
}

type InertClientRequest =
  | "executeCommand"
  | "executeReadOnlyCommand"
  | "definition"
  | "typeDefinition"
  | "declaration"
  | "references"
  | "hover"
  | "signatureHelp"
  | "documentSymbol"
  | "isDocumentOpen"
  | "getDocumentUri"
  | "closeDocument"
  | "workspaceSymbol"
  | "codeAction"
  | "rename"
  | "willRenameFiles"
  | "didRenameFiles"
  | "implementation"
  | "prepareCallHierarchy"
  | "incomingCalls"
  | "outgoingCalls"
  | "shutdown";

function inertClientRequests(): Pick<LSPClientInfo, InertClientRequest> {
  return {
    executeCommand: () => Promise.resolve({ executed: false }),
    executeReadOnlyCommand: () => Promise.resolve({ executed: false }),
    definition: () => Promise.resolve([]),
    typeDefinition: () => Promise.resolve([]),
    declaration: () => Promise.resolve([]),
    references: () => Promise.resolve([]),
    hover: () => Promise.resolve(null),
    signatureHelp: () => Promise.resolve(null),
    documentSymbol: () => Promise.resolve([]),
    isDocumentOpen: () => false,
    getDocumentUri: () => undefined,
    closeDocument: () => Promise.resolve(),
    workspaceSymbol: () => Promise.resolve([]),
    codeAction: () => Promise.resolve([]),
    rename: () => Promise.resolve(null),
    willRenameFiles: () => Promise.resolve(null),
    didRenameFiles: () => Promise.resolve(),
    implementation: () => Promise.resolve([]),
    prepareCallHierarchy: () => Promise.resolve([]),
    incomingCalls: () => Promise.resolve([]),
    outgoingCalls: () => Promise.resolve([]),
    shutdown: () => Promise.resolve(),
  };
}

export function createFakeClient(script: FakeClientScript): FakeSpawned {
  const record: FakeClientRecord = { opens: [], waits: [], pings: 0 };
  const byPath = new Map<string, PathDiagnostics>();
  const versions = new Map<string, number>();
  let diagnosticsVersion = 0;
  const connection = createMessageConnection(new PassThrough(), new PassThrough());

  const publish = (filePath: string, content: string): void => {
    if (!script.publishOnOpen) return;
    const key = normalizeMapKey(filePath);
    const version = (versions.get(key) ?? 0) + 1;
    versions.set(key, version);
    diagnosticsVersion++;
    byPath.set(key, {
      diags: script.publishOnOpen,
      ts: Date.now(),
      binding: { version, contentHash: hashContent(content) },
    });
  };

  const client: LSPClientInfo = {
    serverId: script.serverId,
    root: script.root,
    connection,
    isAlive: () => true,
    processExited: () => false,
    wasShutdownIntentional: () => false,
    getExitedAt: () => undefined,
    recentStderr: () => "",
    checkAlive: () => undefined,
    pingLiveness: () => {
      record.pings++;
      return Promise.resolve(script.alive ?? true);
    },
    notify: {
      open: async (filePath, content, languageId, _preserve, silent) => {
        record.opens.push({ filePath, languageId, silent });
        await openResult(script);
        publish(filePath, content);
      },
      change: () => Promise.resolve(),
      watchedFileChange: () => {},
    },
    getDiagnostics: (filePath) => byPath.get(normalizeMapKey(filePath))?.diags ?? [],
    getDiagnosticBinding: (filePath) => byPath.get(normalizeMapKey(filePath))?.binding,
    get diagnosticsVersion() {
      return diagnosticsVersion;
    },
    getDiagnosticsVersionForPath: (filePath) => versions.get(normalizeMapKey(filePath)) ?? 0,
    waitForDiagnostics: (_filePath, timeoutMs, options) => {
      record.waits.push({
        timeoutMs,
        pullOnly: options?.pullOnly,
        minVersion: options?.minVersion,
      });
      return waitFor(script, timeoutMs);
    },
    getAllDiagnostics: () => new Map(byPath),
    pruneDiagnostics: () => 0,
    getTrackedDiagnosticPaths: () => [...byPath.keys()],
    getWorkspaceDiagnosticsSupport: () => detectWorkspaceDiagnosticsSupport(undefined),
    requestWorkspaceDiagnostics: () => Promise.resolve(undefined),
    getOperationSupport: () => detectOperationSupport(undefined),
    getAdvertisedCommands: () => [],
    getRawCapabilityKeys: () => [],
    getLaunchVariant: () => script.launchVariant,
    ...inertClientRequests(),
  };
  return { entry: { client, info: fakeServerInfo(script) }, record };
}

export class FakeLspService extends LSPService {
  primary: SpawnedServer | undefined;
  auxiliaries: SpawnedServer[] = [];
  snapshots: LSPCapabilitySnapshot[] = [];

  override getClientForFile(): Promise<SpawnedServer | undefined> {
    return Promise.resolve(this.primary);
  }

  override getClientsForFile(): Promise<{
    clients: SpawnedServer[];
    serverCountAttempted: number;
  }> {
    const clients = this.primary ? [this.primary, ...this.auxiliaries] : [...this.auxiliaries];
    return Promise.resolve({ clients, serverCountAttempted: clients.length });
  }

  override getAuxiliaryClientsForFile(): Promise<SpawnedServer[]> {
    return Promise.resolve(this.auxiliaries);
  }

  override getCapabilitySnapshots(): Promise<LSPCapabilitySnapshot[]> {
    return Promise.resolve(this.snapshots);
  }
}

export interface FakeLspCore {
  core: LSPServiceInternals;
  service: FakeLspService;
}

export function createFakeLspCore(): FakeLspCore {
  const service = new FakeLspService();
  return { service, core: createLSPServiceInternals(service, undefined) };
}

export async function registerFakeClient(
  harness: FakeLspCore,
  spawned: FakeSpawned,
  filePath: string,
): Promise<void> {
  const key = await clientKeyFor(harness.core, spawned.entry, filePath);
  if (key === undefined) throw new Error(`no client key for ${spawned.entry.info.id}`);
  harness.core.state.clients.set(key, spawned.entry.client);
}
