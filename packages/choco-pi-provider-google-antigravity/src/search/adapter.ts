import {
  registerSearchAdapter,
  SearchError,
  type SearchAdapter,
  type SearchAdapterContext,
  type SearchAdapterResponse,
  type SearchAvailability,
  type SearchErrorKind,
  type SearchErrorOptions,
  type SearchScope,
} from "../../../choco-pi-web-search/index.ts";
import { hasAntigravitySignIn, type AntigravitySignInRegistry } from "../auth/sign-in.ts";
import type { FetchLike } from "../client/http.ts";
import { PROVIDER_ID, SIGN_IN_HINT } from "../config.ts";
import type { AntigravityError, AntigravityErrorKind } from "../errors.ts";

let executeModule: Promise<typeof import("./execute.ts")> | undefined;

function loadExecute(): Promise<typeof import("./execute.ts")> {
  executeModule ??= import("./execute.ts");
  return executeModule;
}

export const GOOGLE_SEARCH_ADAPTER_ID = "google-antigravity.grounding";
export const GOOGLE_SEARCH_TRANSPORT = "v1internal-generate-content";
export const GOOGLE_SEARCH_TIMEOUT_MS = 50_000;

export interface GoogleSearchRegistry extends AntigravitySignInRegistry {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

export interface GoogleSearchAdapterOptions {
  fetch?: FetchLike | undefined;
  endpoints?: readonly string[] | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  getModelIds?: (() => readonly string[]) | undefined;
  getRegistry?: ((context: SearchAdapterContext) => GoogleSearchRegistry | undefined) | undefined;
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

function defaultRegistry(context: SearchAdapterContext): GoogleSearchRegistry | undefined {
  return context.context?.modelRegistry;
}

function unavailable(reason: string): SearchAvailability {
  return {
    status: "unavailable",
    reason,
    transport: GOOGLE_SEARCH_TRANSPORT,
    billing: "subscription",
  };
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

function searchRuntime(options: GoogleSearchAdapterOptions): GoogleSearchRuntime {
  return {
    timeoutMs: options.timeoutMs ?? GOOGLE_SEARCH_TIMEOUT_MS,
    now: options.now ?? Date.now,
    getModelIds: options.getModelIds,
    getRegistry: options.getRegistry ?? defaultRegistry,
    fetch: options.fetch,
    endpoints: options.endpoints,
  };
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

function searchAvailability(
  runtime: GoogleSearchRuntime,
  context: SearchAdapterContext,
): SearchAvailability {
  assertCurrent(context, context.generation);
  const registry = registryFor(runtime, context);
  if (!registry)
    return unavailable("Google search requires a Pi host context with a model registry");
  let configured: boolean;
  try {
    configured = registry.getProviderAuthStatus(PROVIDER_ID).configured;
  } catch {
    return unavailable("Google Antigravity sign-in status could not be read");
  }
  if (!configured) return unavailable(`Google Antigravity is not signed in; ${SIGN_IN_HINT}`);
  if (!hasAntigravitySignIn(registry)) {
    return unavailable(
      `Google is not signed in with Google Antigravity OAuth and a Gemini API key is not used; ${SIGN_IN_HINT}`,
    );
  }
  return { status: "available", transport: GOOGLE_SEARCH_TRANSPORT, billing: "subscription" };
}

export function createGoogleSearchAdapter(options: GoogleSearchAdapterOptions = {}): SearchAdapter {
  const runtime = searchRuntime(options);
  return {
    id: GOOGLE_SEARCH_ADAPTER_ID,
    family: "google",
    transport: GOOGLE_SEARCH_TRANSPORT,
    billing: "subscription",
    explicitOnly: true,
    capabilities: {
      actions: ["search"],
      constraints: {
        numResults: true,
        domainFilter: true,
        domainExclusions: true,
        recencyFilter: true,
        recencyDays: true,
      },
    },
    availability(context): SearchAvailability {
      return searchAvailability(runtime, context);
    },
    async execute(request, context): Promise<SearchAdapterResponse> {
      const { executeGoogleSearch } = await loadExecute();
      return executeGoogleSearch(runtime, request, context);
    },
  };
}

export interface GoogleSearchRegistrationGate {
  sync(registry: AntigravitySignInRegistry | undefined): boolean;
  dispose(): void;
}

export function createGoogleSearchRegistrationGate(
  scope: SearchScope,
  options: GoogleSearchAdapterOptions = {},
): GoogleSearchRegistrationGate {
  let unregister: (() => void) | undefined;
  const dispose = () => {
    unregister?.();
    unregister = undefined;
  };
  return {
    sync(registry) {
      if (!hasAntigravitySignIn(registry)) {
        dispose();
        return false;
      }
      unregister ??= registerSearchAdapter(scope, createGoogleSearchAdapter(options));
      return true;
    },
    dispose,
  };
}
