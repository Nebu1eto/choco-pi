import type { Validator } from "@earendil-works/pi-schema";
import { ANTIGRAVITY_ENDPOINTS, buildAntigravityUserAgent } from "../config.ts";
import {
  AntigravityError,
  antigravityErrorFromHttp,
  antigravityMalformedResponse,
  antigravityNetworkError,
  parseRpcErrorBody,
  antigravityErrorFromRpc,
} from "../errors.ts";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const DEFAULT_V1INTERNAL_TIMEOUT_MS = 15_000;

const FALLBACK_STATUSES: ReadonlySet<number> = new Set([404, 500, 502, 503, 504]);

export type ResponseObserver = (response: Response) => void | Promise<void>;

export interface PostV1InternalOptions<T> {
  token: string;
  validator: Validator<T>;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  fetch?: FetchLike | undefined;
  endpoints?: readonly string[] | undefined;
  userAgent?: string | undefined;
  headers?: Headers | undefined;
  onResponse?: ResponseObserver | undefined;
}

export function v1InternalUrl(endpoint: string, method: string, query?: string): string {
  const base = `${endpoint.replace(/\/+$/u, "")}/v1internal:${method}`;
  return query ? `${base}?${query}` : base;
}

export type AntigravityRequestHeaders = {
  Authorization: string;
  "Content-Type": "application/json";
  "User-Agent": string;
};

export function antigravityHeaders(token: string, userAgent?: string): AntigravityRequestHeaders {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": userAgent ?? buildAntigravityUserAgent(),
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

async function notifyResponse(
  response: Response,
  onResponse: ResponseObserver | undefined,
): Promise<void> {
  if (!onResponse) return;
  try {
    await onResponse(response);
  } catch (error) {
    response.body?.cancel().catch(() => undefined);
    throw error;
  }
}

async function attempt<T>(
  url: string,
  body: string,
  options: PostV1InternalOptions<T>,
  timeoutMs: number,
): Promise<T> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const failure = (cause: unknown): Error => {
    if (options.signal?.aborted) return abortReason(options.signal);
    if (timeout.aborted) {
      return antigravityNetworkError(`request timed out after ${timeoutMs}ms`, cause);
    }
    return antigravityNetworkError(cause instanceof Error ? cause.message : "fetch failed", cause);
  };
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: options.headers ?? antigravityHeaders(options.token, options.userAgent),
      body,
      signal,
    });
  } catch (cause) {
    throw failure(cause);
  }
  await notifyResponse(response, options.onResponse);
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    throw failure(cause);
  }
  if (!response.ok) {
    throw antigravityErrorFromHttp(response.status, text, response.headers.get("retry-after"));
  }
  return parseValidatedBody(text, options.validator);
}

function parseValidatedBody<T>(text: string, validator: PostV1InternalOptions<T>["validator"]): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw antigravityMalformedResponse("response body is not JSON");
  }
  const rpc = parseRpcErrorBody(text);
  if (rpc && (rpc.code !== undefined || rpc.status !== undefined)) {
    throw antigravityErrorFromRpc(rpc);
  }
  if (validator.check(value)) return value;
  if (rpc) throw antigravityErrorFromRpc(rpc);
  throw antigravityMalformedResponse("response body does not match the expected schema");
}

export async function postV1Internal<T>(
  method: string,
  body: JsonValue,
  options: PostV1InternalOptions<T>,
): Promise<T> {
  return postV1InternalText(method, JSON.stringify(body), options);
}

/** Posts an already serialized JSON body to a v1internal method with endpoint fallback. */
export async function postV1InternalText<T>(
  method: string,
  payload: string,
  options: PostV1InternalOptions<T>,
): Promise<T> {
  const endpoints = options.endpoints ?? ANTIGRAVITY_ENDPOINTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_V1INTERNAL_TIMEOUT_MS;
  let last: AntigravityError | undefined;
  for (const endpoint of endpoints) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    try {
      return await attempt(v1InternalUrl(endpoint, method), payload, options, timeoutMs);
    } catch (error) {
      if (!(error instanceof AntigravityError)) throw error;
      last = error;
      const fallback =
        error.kind === "network" ||
        (error.status !== undefined && FALLBACK_STATUSES.has(error.status));
      if (!fallback) throw error;
    }
  }
  throw last ?? antigravityNetworkError("no Cloud Code Assist endpoint configured");
}
