import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import { createHash } from "node:crypto";
import type { AcquiredWebSocket, ProviderEnv, SessionWebSocketCacheEntry } from "./types.ts";
import { clearCanonicalSessions } from "./session-continuity.ts";
import { clearAsyncCodeModeCalls } from "./native-features.ts";
import { closeNativeSteering } from "./native-steering.ts";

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

function closeWebSocketSessions(sessionId: string | undefined): void {
  closeNativeSteering(sessionId);
  clearAsyncCodeModeCalls(sessionId);
  const closeEntry = (entry: SessionWebSocketCacheEntry) => {
    closeWebSocketSilently(entry.socket, 1000, "session_shutdown");
  };

  if (sessionId) {
    for (const entry of websocketSessionCache.get(sessionId)?.values() ?? []) closeEntry(entry);
    websocketSessionCache.delete(sessionId);
    return;
  }

  for (const routeEntries of websocketSessionCache.values()) {
    for (const entry of routeEntries.values()) closeEntry(entry);
  }
  websocketSessionCache.clear();
}

export function resetOpenAICodexWebSocketSessions(sessionId?: string): void {
  closeWebSocketSessions(sessionId);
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
    if (!options?.keep || !isReusable(entry.socket)) {
      closeWebSocketSilently(entry.socket);
      forgetCachedEntry(sessionId, routeKey, entry);
      return;
    }
    entry.busy = false;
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
  const { connectWebSocket, isWebSocketReusable } = await loadWebSocketConnection();
  const connect = () => connectWebSocket(url, headers, signal, connectTimeoutMs, env);
  if (!sessionId) return uncachedSocket(await connect());

  const routeKey = await websocketRouteKey(url, headers, accountId, env);
  const routeEntries = websocketSessionCache.get(sessionId);
  const cached = routeEntries?.get(routeKey);
  if (cached && !cached.busy && isWebSocketReusable(cached.socket)) {
    cached.busy = true;
    return {
      socket: cached.socket,
      entry: cached,
      reused: true,
      release: cachedEntryRelease(sessionId, routeKey, cached, isWebSocketReusable),
    };
  }
  if (cached?.busy) return uncachedSocket(await connect());
  if (cached && !isWebSocketReusable(cached.socket)) {
    closeWebSocketSilently(cached.socket);
    routeEntries?.delete(routeKey);
    if (routeEntries?.size === 0) websocketSessionCache.delete(sessionId);
  }
  return cacheNewSocket(sessionId, routeKey, await connect(), isWebSocketReusable);
}
