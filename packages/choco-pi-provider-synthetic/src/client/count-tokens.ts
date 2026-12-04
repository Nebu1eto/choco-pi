import { compile, int, obj } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import { DEFAULT_SYNTHETIC_API_BASE_URL, syntheticUtilityApiUrl } from "./utility-api.ts";
import { authHeaders, combineWithTimeout, isTimeoutReason, parseErrorMessage } from "./utils.ts";

export const DEFAULT_COUNT_TOKENS_TIMEOUT_MS = 3000;
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_ERROR_MESSAGE_CHARS = 500;

export const CountTokensResponseSchema = obj(
  { input_tokens: int({ minimum: 0, maximum: Number.MAX_VALUE }) },
  { open: true },
);

const isCountTokensResponse = compile(CountTokensResponseSchema).check;

export type CountTokensResponse = Static<typeof CountTokensResponseSchema>;

export type CountTokensErrorCode =
  | "auth"
  | "quota"
  | "rate-limit"
  | "timeout"
  | "aborted"
  | "malformed"
  | "http"
  | "network";

export type CountTokensResult =
  | { ok: true; inputTokens: number }
  | { ok: false; code: CountTokensErrorCode; status?: number; message: string };

export interface CountSyntheticTokensOptions {
  apiKey: string;
  model: string;
  system: string;
  promptText: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const COMPAT_SUFFIX = /\/(?:openai|anthropic)(?:\/v1)?$/;

export function resolveSyntheticAnthropicBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim();
  const raw = trimmed === undefined || trimmed === "" ? DEFAULT_SYNTHETIC_API_BASE_URL : trimmed;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError(`countSyntheticTokens: invalid baseUrl ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("countSyntheticTokens: baseUrl must use http or https");
  }
  const root = `${url.origin}${url.pathname}`.replace(/\/+$/, "").replace(COMPAT_SUFFIX, "");
  return `${root}/anthropic/v1`;
}

function truncate(message: string): string {
  return message.length > MAX_ERROR_MESSAGE_CHARS
    ? `${message.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : message;
}

function errorCodeForStatus(status: number): CountTokensErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate-limit";
  return "http";
}

function requireValidTimeout(options: CountSyntheticTokensOptions): number {
  if (!options.apiKey?.trim()) {
    throw new TypeError("countSyntheticTokens: apiKey is required");
  }
  if (!options.model?.trim()) {
    throw new TypeError("countSyntheticTokens: model is required");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_COUNT_TOKENS_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("countSyntheticTokens: timeoutMs must be a positive finite number");
  }
  return timeoutMs;
}

function cancelled(): CountTokensResult {
  return { ok: false, code: "aborted", message: "Request cancelled" };
}

interface CountSignals {
  readonly caller: AbortSignal | undefined;
  readonly combined: AbortSignal;
  readonly timeoutMs: number;
}

function transportFailure(signals: CountSignals, networkMessage: string): CountTokensResult {
  if (signals.caller?.aborted) return cancelled();
  const reason: unknown = signals.combined.reason;
  if (signals.combined.aborted && isTimeoutReason(reason)) {
    return {
      ok: false,
      code: "timeout",
      message: `Request timed out after ${signals.timeoutMs}ms`,
    };
  }
  return { ok: false, code: "network", message: truncate(networkMessage) };
}

function countRequestInit(options: CountSyntheticTokensOptions, signal: AbortSignal): RequestInit {
  const { apiKey, model, system, promptText } = options;
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
      "x-api-key": apiKey,
      ...authHeaders(apiKey),
    },
    body: JSON.stringify({
      model,
      system,
      messages: [{ role: "user", content: [{ type: "text", text: promptText }] }],
    }),
    signal,
  };
}

async function httpFailure(response: Response, signals: CountSignals): Promise<CountTokensResult> {
  const message = await parseErrorMessage(response);
  if (signals.caller?.aborted || signals.combined.aborted) {
    return transportFailure(signals, "Request aborted");
  }
  return {
    ok: false,
    code: errorCodeForStatus(response.status),
    status: response.status,
    message: truncate(message || `HTTP ${response.status}`),
  };
}

function malformed(status: number, message: string): CountTokensResult {
  return { ok: false, code: "malformed", status, message };
}

function parseCountBody(text: string, status: number): CountTokensResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return malformed(status, "Synthetic count_tokens returned non-JSON body");
  }
  if (!isCountTokensResponse(data)) {
    return malformed(
      status,
      "Synthetic count_tokens response is missing a non-negative integer input_tokens",
    );
  }
  return { ok: true, inputTokens: data.input_tokens };
}

export async function countSyntheticTokens(
  options: CountSyntheticTokensOptions,
): Promise<CountTokensResult> {
  const timeoutMs = requireValidTimeout(options);
  const url = syntheticUtilityApiUrl(
    resolveSyntheticAnthropicBaseUrl(options.baseUrl),
    "/messages/count_tokens",
  );
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const caller = options.signal;
  if (caller?.aborted) return cancelled();
  const signals: CountSignals = {
    caller,
    combined: combineWithTimeout(caller, timeoutMs),
    timeoutMs,
  };

  let response: Response;
  try {
    response = await fetchImpl(url, countRequestInit(options, signals.combined));
  } catch (err: unknown) {
    return transportFailure(signals, err instanceof Error ? err.message : "Network request failed");
  }
  if (!response.ok) return httpFailure(response, signals);

  let text: string;
  try {
    text = await response.text();
  } catch (err: unknown) {
    return transportFailure(
      signals,
      err instanceof Error ? err.message : "Failed to read response body",
    );
  }
  return parseCountBody(text, response.status);
}
