import { normalizeFilePath, uriToPathAsync } from "../path-utils.ts";
import { type LspMutationContext } from "../lsp-mutation.ts";
import { isProjectExecutionAllowed } from "../project-trust.ts";
import type { LSPClientInfo } from "./client.ts";
import { getServersForFileWithConfig } from "./config.ts";
import { type LSPCapabilitySnapshot } from "./wait-policy/index.ts";
import { checkDestroyed, resolveServerRoot } from "./service-client-capacity.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import { NAV_CLIENT_WAIT_TIMEOUT_MS } from "./service-tunables.ts";

export async function definition(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.definition(filePath, line, character);
}

export async function typeDefinition(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.typeDefinition(filePath, line, character);
}

export async function declaration(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.declaration(filePath, line, character);
}

export async function references(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
  includeDeclaration = true,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.references(filePath, line, character, includeDeclaration);
}

export async function hover(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return null;
  return spawned.client.hover(filePath, line, character);
}

export async function signatureHelp(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return null;
  return spawned.client.signatureHelp(filePath, line, character);
}

export async function documentSymbol(core: LSPServiceInternals, filePath: string) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.documentSymbol(filePath);
}

export async function workspaceSymbol(core: LSPServiceInternals, query: string, filePath?: string) {
  if (filePath) {
    const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
    if (!spawned) return [];
    return spawned.client.workspaceSymbol(query);
  }

  const clients = isProjectExecutionAllowed() ? Array.from(core.state.clients.values()) : [];

  if (clients.length === 0) return [];
  return clients[0].workspaceSymbol(query);
}

export async function getAdvertisedCommands(
  core: LSPServiceInternals,
  filePath?: string,
): Promise<string[]> {
  if (filePath) {
    const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
    if (!spawned) return [];
    return spawned.client.getAdvertisedCommands();
  }
  const first = core.state.clients.values().next().value;
  return first ? first.getAdvertisedCommands() : [];
}

export async function executeCommand(
  core: LSPServiceInternals,
  filePath: string | undefined,
  command: string,
  args?: unknown[],
  mutationContext?: LspMutationContext,
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
  if (filePath) {
    const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
    if (!spawned) {
      return { executed: false, reason: "no LSP server for file" };
    }
    return spawned.client.executeCommand(command, args, mutationContext);
  }
  if (!isProjectExecutionAllowed()) return { executed: false, reason: "project is not trusted" };
  const first = core.state.clients.values().next().value;
  if (!first) return { executed: false, reason: "no active LSP server" };
  return first.executeCommand(command, args, mutationContext);
}

export async function executeReadOnlyCommandOnLiveClient(
  core: LSPServiceInternals,
  filePath: string,
  command: string,
  args?: unknown[],
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
  if (checkDestroyed(core)) {
    return { executed: false, reason: "lsp service destroyed" };
  }
  for (const server of getServersForFileWithConfig(filePath)) {
    const root = await resolveServerRoot(core, server, filePath);
    if (!root) continue;
    const entry = core.state.clients.get(`${server.id}:${normalizeFilePath(root)}`);
    if (!entry?.isAlive()) continue;
    if (!entry.executeReadOnlyCommand) continue;
    return entry.executeReadOnlyCommand(command, args);
  }
  return { executed: false, reason: "no live LSP server for file" };
}

export async function getOperationSupport(
  core: LSPServiceInternals,
  filePath?: string,
): Promise<import("./client.ts").LSPOperationSupport | null> {
  if (filePath) {
    const spawned = await core.service.getClientForFile(filePath);
    if (!spawned) return null;
    if (!spawned.client.getOperationSupport) return null;
    return spawned.client.getOperationSupport();
  }

  const first = core.state.clients.values().next().value;
  if (!first) return null;
  if (!first.getOperationSupport) return null;
  return first.getOperationSupport();
}

function capabilitySnapshot(
  serverId: string,
  root: string,
  client: LSPClientInfo,
): LSPCapabilitySnapshot {
  return {
    serverId,
    root,
    operationSupport: client.getOperationSupport(),
    workspaceDiagnosticsSupport: client.getWorkspaceDiagnosticsSupport(),
    advertisedCommands: client.getAdvertisedCommands(),
    rawCapabilityKeys: client.getRawCapabilityKeys?.() ?? [],
    launchVariant: client.getLaunchVariant?.(),
  };
}

async function capabilitySnapshotsForFile(
  core: LSPServiceInternals,
  filePath: string,
): Promise<LSPCapabilitySnapshot[]> {
  const snapshots: LSPCapabilitySnapshot[] = [];
  for (const server of getServersForFileWithConfig(filePath)) {
    const root = await resolveServerRoot(core, server, filePath);
    if (!root) continue;
    const client = core.state.clients.get(`${server.id}:${normalizeFilePath(root)}`);
    if (!client?.isAlive()) continue;
    snapshots.push(capabilitySnapshot(server.id, root, client));
  }
  return snapshots;
}

function serverIdFromClientKey(key: string): string {
  const separator = key.indexOf(":");
  return separator >= 0 ? key.slice(0, separator) : key;
}

export async function getCapabilitySnapshots(
  core: LSPServiceInternals,
  filePath?: string,
): Promise<LSPCapabilitySnapshot[]> {
  if (checkDestroyed(core)) return [];
  if (filePath) return capabilitySnapshotsForFile(core, filePath);
  return [...core.state.clients]
    .filter(([, client]) => client.isAlive())
    .map(([key, client]) => capabilitySnapshot(serverIdFromClientKey(key), client.root, client));
}

export async function getWorkspaceDiagnosticsSupport(
  core: LSPServiceInternals,
  filePath?: string,
): Promise<import("./client.ts").LSPWorkspaceDiagnosticsSupport | null> {
  if (filePath) {
    const spawned = await core.service.getClientForFile(filePath);
    if (!spawned) return null;
    if (!spawned.client.getWorkspaceDiagnosticsSupport) return null;
    return spawned.client.getWorkspaceDiagnosticsSupport();
  }

  const first = core.state.clients.values().next().value;
  if (!first) return null;
  if (!first.getWorkspaceDiagnosticsSupport) return null;
  return first.getWorkspaceDiagnosticsSupport();
}

export async function codeAction(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
  endLine: number,
  endCharacter: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.codeAction(filePath, line, character, endLine, endCharacter);
}

export async function implementation(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.implementation(filePath, line, character);
}

export async function prepareCallHierarchy(
  core: LSPServiceInternals,
  filePath: string,
  line: number,
  character: number,
) {
  const spawned = await core.service.getClientForFile(filePath, NAV_CLIENT_WAIT_TIMEOUT_MS);
  if (!spawned) return [];
  return spawned.client.prepareCallHierarchy(filePath, line, character);
}

export async function incomingCalls(
  core: LSPServiceInternals,
  item: import("./client.ts").LSPCallHierarchyItem,
) {
  const spawned = await core.service.getClientForFile(
    await uriToPathAsync(item.uri),
    NAV_CLIENT_WAIT_TIMEOUT_MS,
  );
  if (!spawned) return [];
  return spawned.client.incomingCalls(item);
}

export async function outgoingCalls(
  core: LSPServiceInternals,
  item: import("./client.ts").LSPCallHierarchyItem,
) {
  const spawned = await core.service.getClientForFile(
    await uriToPathAsync(item.uri),
    NAV_CLIENT_WAIT_TIMEOUT_MS,
  );
  if (!spawned) return [];
  return spawned.client.outgoingCalls(item);
}
