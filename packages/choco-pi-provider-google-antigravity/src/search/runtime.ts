import {
  SearchError,
  type SearchAdapter,
  type SearchAdapterContext,
  type SearchErrorKind,
  type SearchErrorOptions,
} from "../../../choco-pi-web-search/index.ts";
import type { AntigravitySignInRegistry } from "../auth/sign-in.ts";
import type { FetchLike } from "../client/http.ts";
import type { AntigravityError, AntigravityErrorKind } from "../errors.ts";

export const GOOGLE_SEARCH_ADAPTER_ID = "google-antigravity.grounding";
export const GOOGLE_SEARCH_TRANSPORT = "v1internal-generate-content";

export interface GoogleSearchRegistry extends AntigravitySignInRegistry {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

export type GoogleSearchRequest = Parameters<SearchAdapter["execute"]>[0];

export interface GoogleSearchRuntime {
  timeoutMs: number;
  now: () => number;
  getModelIds: (() => readonly string[]) | undefined;
  getRegistry: (context: SearchAdapterContext) => GoogleSearchRegistry | undefined;
  fetch: FetchLike | undefined;
  endpoints: readonly string[] | undefined;
}

function errorOptions(extra: SearchErrorOptions = {}): SearchErrorOptions {
  return {
    family: "google",
    adapterId: GOOGLE_SEARCH_ADAPTER_ID,
    transport: GOOGLE_SEARCH_TRANSPORT,
    billing: "subscription",
    ...extra,
  };
}

export function searchError(
  kind: SearchErrorKind,
  message: string,
  extra: SearchErrorOptions = {},
): SearchError {
  return new SearchError(kind, message, errorOptions(extra));
}

interface MappedKind {
  kind: SearchErrorKind;
  retryable: boolean;
}

const ERROR_KIND_MAP = {
  quota_exhausted: { kind: "quota", retryable: false },
  credits_exhausted: { kind: "quota", retryable: false },
  rate_limited: { kind: "quota", retryable: true },
  capacity: { kind: "transient", retryable: true },
  server: { kind: "transient", retryable: true },
  network: { kind: "network", retryable: true },
  auth: { kind: "auth", retryable: false },
  permission: { kind: "entitlement", retryable: false },
  validation_required: { kind: "entitlement", retryable: false },
  unsupported_client: { kind: "entitlement", retryable: false },
  model_unavailable: { kind: "entitlement", retryable: false },
  invalid_request: { kind: "invalid-request", retryable: false },
  context_overflow: { kind: "invalid-request", retryable: false },
  malformed_response: { kind: "invalid-response", retryable: true },
} as const satisfies Record<AntigravityErrorKind, MappedKind>;

export function searchErrorFromAntigravity(error: AntigravityError): SearchError {
  const mapped: MappedKind = ERROR_KIND_MAP[error.kind];
  const extra: SearchErrorOptions = { retryable: mapped.retryable, cause: error };
  if (error.status !== undefined) extra.status = error.status;
  return searchError(mapped.kind, error.message, extra);
}

function isCurrent(context: SearchAdapterContext, generation: number): boolean {
  return context.session.active && context.session.generation === generation;
}

export function assertCurrent(context: SearchAdapterContext, generation: number): void {
  if (!isCurrent(context, generation)) {
    throw searchError(
      "stale-context",
      "Google search session changed while the request was running",
    );
  }
  if (context.signal.aborted) throw searchError("cancelled", "Google search was cancelled");
}

export function registryFor(
  runtime: GoogleSearchRuntime,
  context: SearchAdapterContext,
): GoogleSearchRegistry | undefined {
  try {
    return runtime.getRegistry(context);
  } catch (cause) {
    throw searchError("config", "Pi model registry is unavailable for Google search", { cause });
  }
}
