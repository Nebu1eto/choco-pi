import path from "node:path";
import { logSessionStart } from "../sessionstart-logger.ts";
import { recordDegradation } from "../degradation-ledger.ts";
import { isWindowsPath, normalizeFilePath } from "../path-utils.ts";
import type { LSPServerInfo } from "./server.ts";
import { enforceLspRootCeiling, hasProjectBoundaryMarker } from "./server.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import { getLspClientCeiling, getTypeScriptIdleEvictMs } from "./service-tunables.ts";

function nearestClientAncestorKey(
  core: LSPServiceInternals,
  serverId: string,
  rootKey: string,
): string | undefined {
  const prefix = `${serverId}:`;
  let nearestAncestor: string | undefined;
  for (const key of new Set([...core.state.clients.keys(), ...core.state.inFlight.keys()])) {
    if (!key.startsWith(prefix)) continue;
    const ancestorKey = key.slice(prefix.length);
    const pathApi = isWindowsPath(ancestorKey) || isWindowsPath(rootKey) ? path.win32 : path;
    const relative = pathApi.relative(ancestorKey, rootKey);
    const isStrictAncestor =
      relative !== "" && !relative.startsWith("..") && !pathApi.isAbsolute(relative);
    if (isStrictAncestor && (!nearestAncestor || ancestorKey.length > nearestAncestor.length)) {
      nearestAncestor = ancestorKey;
    }
  }
  return nearestAncestor;
}

function cachedProjectBoundary(
  core: LSPServiceInternals,
  root: string,
  rootKey: string,
): Promise<boolean> {
  let boundary = core.projectBoundaryCache.get(rootKey);
  if (!boundary) {
    boundary = hasProjectBoundaryMarker(root);
    core.projectBoundaryCache.set(rootKey, boundary);
  }
  return boundary;
}

export async function resolveServerRoot(
  core: LSPServiceInternals,
  server: LSPServerInfo,
  filePath: string,
): Promise<string | undefined> {
  const candidate = await server.root(filePath);
  if (!candidate) return undefined;
  const root = enforceLspRootCeiling(candidate, process.cwd(), filePath);
  if (normalizeFilePath(root) === normalizeFilePath(process.cwd())) return root;

  const rootKey = normalizeFilePath(root);
  const nearestAncestor = nearestClientAncestorKey(core, server.id, rootKey);
  if (!nearestAncestor) return root;
  if (await cachedProjectBoundary(core, root, rootKey)) return root;
  return core.state.clients.get(`${server.id}:${nearestAncestor}`)?.root ?? nearestAncestor;
}

export function checkDestroyed(core: LSPServiceInternals): boolean {
  return core.isDestroyed;
}

export async function withClientSpawnGate<T>(
  core: LSPServiceInternals,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = core.clientSpawnGate;
  let release!: () => void;
  core.clientSpawnGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

export async function makeCapacityForClient(
  core: LSPServiceInternals,
  key: string,
): Promise<boolean> {
  const occupiedKeys = new Set(core.state.inFlight.keys());
  for (const [clientKey, client] of core.state.clients) {
    if (client.isAlive()) occupiedKeys.add(clientKey);
  }
  const occupied = occupiedKeys.size;
  if (occupied < getLspClientCeiling()) return true;

  const idle = [...core.state.clients.entries()]
    .filter(
      ([candidateKey, client]) =>
        candidateKey !== key &&
        client.isAlive() &&
        client.isBusy?.() !== true &&
        (core.clientLeases.get(candidateKey) ?? 0) === 0,
    )
    .sort(
      ([a], [b]) =>
        (core.clientLastUsedAt.get(a) ?? core.state.clientSpawnedAt.get(a) ?? 0) -
        (core.clientLastUsedAt.get(b) ?? core.state.clientSpawnedAt.get(b) ?? 0),
    );
  const victim = idle[0];
  if (!victim) {
    logSessionStart(
      `lsp client ceiling ${getLspClientCeiling()}: spawn declined; all clients are in use`,
    );
    return false;
  }

  const [victimKey, victimClient] = victim;
  await victimClient.shutdown({ reason: "client_ceiling_lru" });
  core.state.clients.delete(victimKey);
  core.state.clientSpawnedAt.delete(victimKey);
  core.state.demonstratedReady.delete(victimKey);
  core.state.demonstratedCold.delete(victimKey);
  core.clientLastUsedAt.delete(victimKey);
  clearTypeScriptIdleTimer(core, victimKey);
  logSessionStart(`lsp client ceiling ${getLspClientCeiling()}: evicted idle LRU ${victimKey}`);
  return true;
}

export function clearTypeScriptIdleTimer(core: LSPServiceInternals, key: string): void {
  const timer = core.typeScriptIdleTimers.get(key);
  if (timer) clearTimeout(timer);
  core.typeScriptIdleTimers.delete(key);
}

export function scheduleTypeScriptIdleEviction(core: LSPServiceInternals, key: string): void {
  if (!key.startsWith("typescript:")) return;
  clearTypeScriptIdleTimer(core, key);
  const lastUsedAt = core.clientLastUsedAt.get(key) ?? Date.now();
  const timer = setTimeout(() => {
    core.typeScriptIdleTimers.delete(key);
    void withClientSpawnGate(core, async () => {
      if (core.isDestroyed) return;
      const client = core.state.clients.get(key);
      if (!client?.isAlive()) return;
      if (
        client.isBusy?.() === true ||
        (core.clientLeases.get(key) ?? 0) > 0 ||
        (core.clientLastUsedAt.get(key) ?? 0) !== lastUsedAt
      ) {
        scheduleTypeScriptIdleEviction(core, key);
        return;
      }

      core.state.clients.delete(key);
      core.state.clientSpawnedAt.delete(key);
      core.state.demonstratedReady.delete(key);
      core.state.demonstratedCold.delete(key);
      core.clientLastUsedAt.delete(key);
      try {
        await client.shutdown({ reason: "typescript_idle_eviction" });
      } catch {}
      logSessionStart(`lsp typescript idle eviction: released ${key}`);
      recordDegradation({
        kind: "ts-idle-eviction",
        subject: key,
        reason: "idle TypeScript client released to bound memory",
      });
    }).catch(() => {});
  }, getTypeScriptIdleEvictMs());
  timer.unref?.();
  core.typeScriptIdleTimers.set(key, timer);
}
