import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { isFunction, isNumber, isString } from "@choco-pi/code-mode/value-guards";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import { type ProxyEnvironment, withNpmConfigProxyAliases } from "@choco-pi/shared/proxy-env";
import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
  WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE,
} from "./constants.ts";
import { headersToRecord } from "./headers.ts";
import type {
  ProviderEnv,
  WebSocketConstructorLike,
  WebSocketEvent,
  WebSocketLike,
} from "./types.ts";

const dynamicImport = (specifier: string) => import(specifier);

const PROXY_ENV_KEYS = new Set([
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "npm_config_http_proxy",
  "npm_config_https_proxy",
  "npm_config_no_proxy",
  "npm_config_proxy",
]);

const RESOLVER_PROXY_ENV_KEYS = ["all_proxy", "http_proxy", "https_proxy", "no_proxy"].flatMap(
  (key) => [key, key.toUpperCase()],
);

type GetProxyForUrl = (url: string) => string;

interface ProxyFromEnvModule {
  getProxyForUrl: GetProxyForUrl;
}

function isProxyFromEnvModule(value: BoundaryValue): value is ProxyFromEnvModule {
  return isJsonObject(value) && isFunction(value.getProxyForUrl);
}

type ErrorRecord = JsonObject;
interface ErrorCodeLike {
  code?: unknown;
}
interface ErrorEventLike {
  message?: unknown;
  error?: unknown;
}
interface CloseEventLike {
  code?: unknown;
  reason?: unknown;
}

function hasErrorCode<T>(value: T): value is T & ErrorCodeLike {
  return isJsonObject(value);
}

function isErrorEvent<T>(value: T): value is T & ErrorEventLike {
  return isJsonObject(value);
}

function isCloseEvent<T>(value: T): value is T & CloseEventLike {
  return isJsonObject(value);
}

let proxyFromEnvPromise: Promise<GetProxyForUrl> | undefined;
async function getProxyFromEnv(): Promise<GetProxyForUrl> {
  proxyFromEnvPromise ??= loadProxyFromEnv();
  return proxyFromEnvPromise;
}

async function loadProxyFromEnv(): Promise<GetProxyForUrl> {
  const loaded: unknown = await dynamicImport("proxy-from-env");
  if (!isProxyFromEnvModule(loaded))
    throw new Error("proxy-from-env does not export getProxyForUrl");
  return loaded.getProxyForUrl;
}

type WebSocketOptionsInput = { headers?: Record<string, string> | undefined } | string | string[];

interface SocketInitOptions {
  protocols?: string | string[];
  headers?: Record<string, string>;
}

function socketInitOptions(options: WebSocketOptionsInput | undefined): SocketInitOptions {
  if (Array.isArray(options) || isString(options)) return { protocols: options };
  return options?.headers === undefined ? {} : { headers: options.headers };
}

interface BunSocketInitOptions extends SocketInitOptions {
  proxy?: string;
}

interface NativeWebSocketConstructor {
  new (url: string, options?: WebSocketOptionsInput | BunSocketInitOptions): WebSocketLike;
}

function isNativeWebSocketConstructor(value: BoundaryValue): value is NativeWebSocketConstructor {
  return isFunction(value);
}

function nativeWebSocketConstructor(): NativeWebSocketConstructor | undefined {
  const candidate: BoundaryValue = globalThis.WebSocket;
  return isNativeWebSocketConstructor(candidate) ? candidate : undefined;
}

let _cachedWebSocket: WebSocketConstructorLike | null = null;
async function getWebSocketConstructor(
  url: string,
  env?: ProviderEnv,
): Promise<WebSocketConstructorLike | null> {
  if (process.versions.bun) {
    if (!env && _cachedWebSocket) return _cachedWebSocket;
    const BunWebSocket = nativeWebSocketConstructor();
    if (!BunWebSocket) return null;
    const getProxyForUrl = await getProxyFromEnv();
    const WebSocketWithProxy = class extends BunWebSocket {
      constructor(url: string, options?: WebSocketOptionsInput) {
        const proxy = resolveWebSocketProxyForTargetSync(getProxyForUrl, url, env);
        const baseOptions = socketInitOptions(options);
        const socketOptions: BunSocketInitOptions = proxy ? { ...baseOptions, proxy } : baseOptions;
        super(url, socketOptions);
      }
    };
    if (!env) _cachedWebSocket = WebSocketWithProxy;
    return WebSocketWithProxy;
  }
  const getProxyForUrl = await getProxyFromEnv();
  const proxy = resolveWebSocketProxyForTargetSync(getProxyForUrl, url, env);
  if (!proxy) return nativeWebSocketConstructor() ?? null;
  const proxyUrl = proxy;
  const undici = await import("undici");
  const { ProxyAgent, WebSocket: UndiciWebSocket } = undici;
  const WebSocketWithProxy = class extends UndiciWebSocket {
    constructor(socketUrl: string, options?: WebSocketOptionsInput) {
      const baseOptions = socketInitOptions(options);
      const dispatcher = new ProxyAgent(proxyUrl);
      super(socketUrl, { ...baseOptions, dispatcher });
      let dispatcherClosed = false;
      const closeDispatcher = () => {
        if (dispatcherClosed) return;
        dispatcherClosed = true;
        void dispatcher.close();
      };
      this.addEventListener("error", closeDispatcher, { once: true });
      this.addEventListener("close", closeDispatcher, { once: true });
    }
  };
  return WebSocketWithProxy;
}

function proxyTargetUrl(url: string): string {
  return url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}

function scopedProxyEnv(env: ProviderEnv | undefined): Map<string, string> {
  const scoped = new Map<string, string>();
  for (const [key, value] of Object.entries(env ?? {})) {
    const normalized = key.toLowerCase();
    if (PROXY_ENV_KEYS.has(normalized)) scoped.set(normalized, value);
  }
  return scoped;
}

function proxyResolutionEnv(env: ProviderEnv | undefined): ProxyEnvironment {
  const merged: ProxyEnvironment = { ...process.env };
  for (const [key, value] of scopedProxyEnv(env).entries()) {
    delete merged[key.toUpperCase()];
    merged[key] = value;
  }
  return withNpmConfigProxyAliases(merged);
}

function withScopedProxyEnv<T>(env: ProviderEnv | undefined, run: () => T): T {
  const resolved = proxyResolutionEnv(env);
  const previous = new Map<string, string | undefined>();
  for (const key of RESOLVER_PROXY_ENV_KEYS) {
    const value = resolved[key];
    if (process.env[key] === value) continue;
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  try {
    return run();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function resolveWebSocketProxyForTargetSync(
  getProxyForUrl: GetProxyForUrl,
  url: string,
  env?: ProviderEnv,
): string | undefined {
  const proxy = withScopedProxyEnv(env, () => getProxyForUrl(proxyTargetUrl(url)));
  return proxy || undefined;
}

export async function resolveWebSocketProxyForTarget(
  url: string,
  env?: ProviderEnv,
): Promise<string | undefined> {
  return resolveWebSocketProxyForTargetSync(await getProxyFromEnv(), url, env);
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
  return socket.readyState;
}

export function isWebSocketReusable(socket: WebSocketLike): boolean {
  const readyState = getWebSocketReadyState(socket);
  return readyState === undefined || readyState === 1;
}

export function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
  try {
    socket.close(code, reason);
  } catch {}
}

class NestedWebSocketError extends Error {
  code?: string | number | undefined;
}

function nestedWebSocketError(error: Error): Error {
  const wrapped = new NestedWebSocketError(`WebSocket error: ${error.message}`, { cause: error });
  wrapped.name = "WebSocketError";
  if (hasErrorCode(error) && (isString(error.code) || isNumber(error.code)))
    wrapped.code = error.code;
  return wrapped;
}

function webSocketHttpStatus(value: BoundaryValue, seen = new Set<object>()): number | undefined {
  if (!isJsonObject(value) || seen.has(value)) return undefined;
  seen.add(value);
  const record: ErrorRecord = value;
  for (const candidate of [record.status, record.statusCode, record.status_code, record.code]) {
    const parsed = isString(candidate) && /^\d+$/.test(candidate) ? Number(candidate) : candidate;
    if (isNumber(parsed) && Number.isInteger(parsed) && parsed >= 100 && parsed <= 599)
      return parsed;
  }
  return (
    webSocketHttpStatus(record.error, seen) ??
    webSocketHttpStatus(record.cause, seen) ??
    webSocketHttpStatus(record.response, seen)
  );
}

function webSocketCloseCode(value: BoundaryValue, seen = new Set<object>()): number | undefined {
  if (!isJsonObject(value) || seen.has(value)) return undefined;
  seen.add(value);
  const record: ErrorRecord = value;
  for (const candidate of [record.closeCode, record.code]) {
    const parsed = isString(candidate) && /^\d+$/.test(candidate) ? Number(candidate) : candidate;
    if (isNumber(parsed) && Number.isInteger(parsed) && parsed >= 1000 && parsed <= 4999)
      return parsed;
  }
  return webSocketCloseCode(record.error, seen) ?? webSocketCloseCode(record.cause, seen);
}

function webSocketStatus(error: BoundaryValue): number | undefined {
  const structured = webSocketHttpStatus(error);
  if (structured !== undefined) return structured;
  const message = errorMessage(error);
  const match =
    /^(?:WebSocket error:\s*)?(?:Unexpected server response:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+|WebSocket (?:handshake|upgrade)\b[^\n]*?\b)(\d{3})(?:\s+[^\n]*)?$/i.exec(
      message.trim(),
    );
  return match?.[1] ? Number(match[1]) : undefined;
}

export function isWebSocketUpgradeRequiredError(error: BoundaryValue): boolean {
  return webSocketStatus(error) === 426;
}

export function isWebSocketMessageTooBigError(error: BoundaryValue): boolean {
  if (webSocketCloseCode(error) === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) return true;
  const message = errorMessage(error);
  return /(?:\b1009\b|message too big)/i.test(message);
}

export function isPermanentWebSocketError(error: BoundaryValue): boolean {
  const status = webSocketStatus(error);
  return status === 400 || status === 429;
}

export function isWebSocketUnauthorizedError(error: BoundaryValue): boolean {
  return webSocketStatus(error) === 401;
}

export function isWebSocketForbiddenError(error: BoundaryValue): boolean {
  return webSocketStatus(error) === 403;
}

class WebSocketStatusError extends Error {
  status?: number | undefined;
}

export function extractWebSocketError(event: BoundaryValue): Error {
  if (!isErrorEvent(event)) return new Error("WebSocket error");
  if (isString(event.message) && event.message.length > 0) {
    const error = new WebSocketStatusError(event.message);
    error.status = webSocketHttpStatus(event);
    return error;
  }
  const nestedError = event.error;
  if (nestedError instanceof Error && nestedError.message.length > 0) {
    return nestedWebSocketError(nestedError);
  }
  if (
    isErrorEvent(nestedError) &&
    isString(nestedError.message) &&
    nestedError.message.length > 0
  ) {
    return nestedWebSocketError(new Error(nestedError.message));
  }
  return new Error("WebSocket error");
}

export class WebSocketCloseError extends Error {
  readonly code?: number | undefined;
  readonly reason?: string | undefined;

  constructor(
    message: string,
    options?: { code?: number | undefined; reason?: string | undefined },
  ) {
    super(message);
    this.name = "WebSocketCloseError";
    this.code = options?.code;
    this.reason = options?.reason;
  }
}

export function extractWebSocketCloseError(event: BoundaryValue): Error {
  if (!isCloseEvent(event)) return new Error("WebSocket closed");
  const code = isNumber(event.code) ? event.code : undefined;
  const reason = isString(event.reason) ? event.reason : undefined;
  const codeText = code === undefined ? "" : ` ${code}`;
  let reasonText = reason ? ` ${reason}` : "";
  if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
    reasonText = " message too big";
  }
  return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
    code,
    reason: reason === "" ? undefined : reason,
  });
}

export async function connectWebSocket(
  url: string,
  headers: Headers,
  signal: AbortSignal | undefined,
  connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
  env?: ProviderEnv,
): Promise<WebSocketLike> {
  const WebSocketCtor = await getWebSocketConstructor(url, env);
  if (!WebSocketCtor) {
    throw new Error("WebSocket transport is not available in this runtime");
  }

  const wsHeaders = headersToRecord(headers);
  delete wsHeaders["OpenAI-Beta"];

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let socket: WebSocketLike;

    try {
      socket = new WebSocketCtor(url, { headers: wsHeaders });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (event: WebSocketEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(extractWebSocketError(event));
    };
    const onClose = (event: WebSocketEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(extractWebSocketCloseError(event));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      closeWebSocketSilently(socket, 1000, "aborted");
      reject(new Error("Request was aborted"));
    };

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort);
    if (connectTimeoutMs > 0) {
      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        closeWebSocketSilently(socket, 1000, "connect_timeout");
        reject(new Error(`WebSocket connect timeout after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);
    }
    if (signal?.aborted) onAbort();
  });
}
