import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import { createHash } from "node:crypto";
import type { AcquiredWebSocket, ProviderEnv, SessionWebSocketCacheEntry } from "./types.ts";
import { clearCanonicalSessions } from "./session-continuity.ts";
import { clearAsyncCodeModeCalls } from "./native-features.ts";
import { closeNativeSteering, nativeSteeringForSocket } from "./native-steering.ts";

const loadWebSocketConnection = memoizedImport(() => import("./websocket-connection.ts"));

function closeWebSocketSilently(
  socket: SessionWebSocketCacheEntry["socket"],
  code = 1000,
  reason = "done",
): void {
  try {
    socket.close(code, reason);
  } catch {}
}

const websocketSessionCache = new Map<string, Map<string, SessionWebSocketCacheEntry>>();
const detachedSockets = new Map<string, Set<SessionWebSocketCacheEntry["socket"]>>();
const pendingAcquisitions = new Map<string, Set<symbol>>();
const websocketSseFallbackSessions = new Set<string>();
const CONTINUATION_HEADERS = new Set([
  "openai-beta",
  "session-id",
  "thread-id",
  "x-client-request-id",
  "x-codex-beta-features",
  "x-codex-turn-metadata",
  "x-codex-window-id",
  "user-agent",
]);

function routeIdentityHeaders(headers: Headers): [string, string][] {
  return [...headers.entries()]
    .filter(([name]) => !CONTINUATION_HEADERS.has(name.toLowerCase()))
    .sort(([left], [right]) => left.localeCompare(right));
}

async function websocketRouteKey(
  url: string,
  headers: Headers,
  accountId: string,
  env: ProviderEnv | undefined,
): Promise<string> {
  const { resolveWebSocketProxyForTarget } = await loadWebSocketConnection();
  const proxy = await resolveWebSocketProxyForTarget(url, env);
  const handshakeIdentity = JSON.stringify([
    accountId,
    URL.parse(url)?.href ?? url,
    proxy ?? null,
    routeIdentityHeaders(headers),
  ]);
  return createHash("sha256").update(handshakeIdentity).digest("base64url");
}

export function isWebSocketSseFallbackActive(sessionId: string | undefined): boolean {
  return sessionId ? websocketSseFallbackSessions.has(sessionId) : false;
}

export function recordWebSocketSseFallback(sessionId: string | undefined): void {
  if (sessionId) websocketSseFallbackSessions.add(sessionId);
}

function closeSessionSocket(socket: SessionWebSocketCacheEntry["socket"]): void {
  nativeSteeringForSocket(socket)?.close(false);
  closeWebSocketSilently(socket, 1000, "session_shutdown");
}

function closeWebSocketSessions(sessionId: string | undefined): void {
  clearAsyncCodeModeCalls(sessionId);
  const sessionIds = sessionId
    ? [sessionId]
    : new Set([
        ...websocketSessionCache.keys(),
        ...detachedSockets.keys(),
        ...pendingAcquisitions.keys(),
      ]);
  for (const id of sessionIds) {
    for (const entry of websocketSessionCache.get(id)?.values() ?? [])
      closeSessionSocket(entry.socket);
    for (const socket of detachedSockets.get(id) ?? []) closeSessionSocket(socket);
    websocketSessionCache.delete(id);
    detachedSockets.delete(id);
    pendingAcquisitions.delete(id);
  }
  closeNativeSteering(sessionId);
}

function detachSocket(sessionId: string, socket: SessionWebSocketCacheEntry["socket"]): void {
  const sockets = detachedSockets.get(sessionId) ?? new Set();
  sockets.add(socket);
  detachedSockets.set(sessionId, sockets);
}

function forgetDetachedSocket(
  sessionId: string,
  socket: SessionWebSocketCacheEntry["socket"],
): boolean {
  const sockets = detachedSockets.get(sessionId);
  const owned = sockets?.delete(socket) === true;
  if (sockets?.size === 0) detachedSockets.delete(sessionId);
  return owned;
}

function closeIdleWebSocketSessions(sessionId: string): void {
  for (const entry of websocketSessionCache.get(sessionId)?.values() ?? []) {
    if (entry.busy) detachSocket(sessionId, entry.socket);
    else closeSessionSocket(entry.socket);
  }
  websocketSessionCache.delete(sessionId);
}

export function resetOpenAICodexWebSocketSessions(sessionId?: string): void {
  closeWebSocketSessions(sessionId);
  clearCanonicalSessions(sessionId);
}

export function resetIdleOpenAICodexWebSocketSessions(sessionId: string): void {
  closeIdleWebSocketSessions(sessionId);
  clearCanonicalSessions(sessionId);
}

export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
  closeWebSocketSessions(sessionId);
  clearCanonicalSessions(sessionId);
  if (sessionId) {
    websocketSseFallbackSessions.delete(sessionId);
    return;
  }
  websocketSseFallbackSessions.clear();
}

type SocketReusable = (socket: SessionWebSocketCacheEntry["socket"]) => boolean;

function uncachedSocket(socket: SessionWebSocketCacheEntry["socket"]): AcquiredWebSocket {
  return {
    socket,
    reused: false,
    release: () => {
      closeWebSocketSilently(socket);
    },
  };
}

function detachedSocket(
  sessionId: string,
  socket: SessionWebSocketCacheEntry["socket"],
): AcquiredWebSocket {
  detachSocket(sessionId, socket);
  return {
    socket,
    reused: false,
    release: () => {
      if (forgetDetachedSocket(sessionId, socket)) closeWebSocketSilently(socket);
    },
  };
}

function forgetCachedEntry(
  sessionId: string,
  routeKey: string,
  entry: SessionWebSocketCacheEntry,
): void {
  const currentEntries = websocketSessionCache.get(sessionId);
  if (currentEntries?.get(routeKey) === entry) currentEntries.delete(routeKey);
  if (currentEntries?.size === 0) websocketSessionCache.delete(sessionId);
}

function cachedEntryRelease(
  sessionId: string,
  routeKey: string,
  entry: SessionWebSocketCacheEntry,
  isReusable: SocketReusable,
): AcquiredWebSocket["release"] {
  return (options) => {
    const cached = websocketSessionCache.get(sessionId)?.get(routeKey) === entry;
    if (options?.keep && cached && isReusable(entry.socket)) {
      entry.busy = false;
      return;
    }
    if (cached) forgetCachedEntry(sessionId, routeKey, entry);
    if (cached || forgetDetachedSocket(sessionId, entry.socket))
      closeWebSocketSilently(entry.socket);
  };
}

function cacheNewSocket(
  sessionId: string,
  routeKey: string,
  socket: SessionWebSocketCacheEntry["socket"],
  isReusable: SocketReusable,
): AcquiredWebSocket {
  const entry: SessionWebSocketCacheEntry = { socket, busy: true };
  let routeEntries = websocketSessionCache.get(sessionId);
  if (!routeEntries) {
    routeEntries = new Map();
    websocketSessionCache.set(sessionId, routeEntries);
  }
  routeEntries.set(routeKey, entry);
  return {
    socket,
    entry,
    reused: false,
    release: cachedEntryRelease(sessionId, routeKey, entry, isReusable),
  };
}

export async function acquireWebSocket(
  url: string,
  headers: Headers,
  sessionId: string | undefined,
  accountId: string,
  signal: AbortSignal | undefined,
  connectTimeoutMs?: number,
  env?: ProviderEnv,
): Promise<AcquiredWebSocket> {
  if (!sessionId) {
    const { connectWebSocket } = await loadWebSocketConnection();
    return uncachedSocket(await connectWebSocket(url, headers, signal, connectTimeoutMs, env));
  }
  const acquisition = Symbol();
  const pending = pendingAcquisitions.get(sessionId) ?? new Set<symbol>();
  pending.add(acquisition);
  pendingAcquisitions.set(sessionId, pending);
  try {
    const { connectWebSocket, extractWebSocketCloseError, isWebSocketReusable } =
      await loadWebSocketConnection();
    const requireCurrent = () => {
      if (pendingAcquisitions.get(sessionId)?.has(acquisition)) return;
      throw extractWebSocketCloseError({ code: 1000, reason: "session_shutdown" });
    };
    const routeKey = await websocketRouteKey(url, headers, accountId, env);
    requireCurrent();
    const cached = websocketSessionCache.get(sessionId)?.get(routeKey);
    if (cached && !cached.busy) {
      if (isWebSocketReusable(cached.socket)) {
        cached.busy = true;
        return {
          socket: cached.socket,
          entry: cached,
          reused: true,
          release: cachedEntryRelease(sessionId, routeKey, cached, isWebSocketReusable),
        };
      }
      closeWebSocketSilently(cached.socket);
      forgetCachedEntry(sessionId, routeKey, cached);
    }
    const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
    try {
      requireCurrent();
    } catch (error) {
      closeWebSocketSilently(socket, 1000, "session_shutdown");
      throw error;
    }
    if (websocketSessionCache.get(sessionId)?.has(routeKey))
      return detachedSocket(sessionId, socket);
    return cacheNewSocket(sessionId, routeKey, socket, isWebSocketReusable);
  } finally {
    pending.delete(acquisition);
    if (pending.size === 0 && pendingAcquisitions.get(sessionId) === pending)
      pendingAcquisitions.delete(sessionId);
  }
}
