import { SyntheticClient, SyntheticSearchClientError } from "../../src/client/synthetic-client.ts";
import type { SyntheticUtilityApiConfig } from "../../src/client/types.ts";
import { resolveSyntheticClientOptions } from "../../src/client/utility-api.ts";
import { detectBillingMode } from "../../src/utils/quotas.ts";

export const SYNTHETIC_SEARCH_ADAPTER_ID = "synthetic.search" as const;
export const SYNTHETIC_SEARCH_PROVIDER_FAMILY = "synthetic" as const;

export interface SyntheticSearchBackendConfig extends SyntheticUtilityApiConfig {
  eligibilityRevision?: number;
  webSearch: boolean;
}

export type SyntheticSearchEntitlement = "subscription" | "pay-as-you-go";

export type SyntheticSearchFailureKind =
  | "aborted"
  | "stale"
  | "disabled"
  | "unconfigured"
  | "ineligible"
  | "auth"
  | "quota"
  | "network"
  | "request";

export interface SyntheticSearchFailure {
  kind: SyntheticSearchFailureKind;
  message: string;
  retryable: boolean;
}

export type SyntheticSearchAvailability =
  | { status: "disabled"; reason: string }
  | { status: "unconfigured"; reason: string }
  | { status: "ineligible"; reason: string }
  | { status: "error"; error: SyntheticSearchFailure }
  | { status: "available" };

export interface SyntheticNormalizedSearchResult {
  title: string;
  url: string;
  text: string;
  published: string;
}

export type SyntheticSearchExecution =
  | {
      ok: true;
      backend: {
        adapterId: typeof SYNTHETIC_SEARCH_ADAPTER_ID;
        providerFamily: typeof SYNTHETIC_SEARCH_PROVIDER_FAMILY;
        transport: "synthetic-v2-search";
      };
      results: SyntheticNormalizedSearchResult[];
    }
  | { ok: false; error: SyntheticSearchFailure };

interface SyntheticSearchClient {
  quotas(options: { signal?: AbortSignal }): ReturnType<SyntheticClient["quotas"]>;
  search(query: string, options: { signal?: AbortSignal }): ReturnType<SyntheticClient["search"]>;
}

export interface SyntheticSearchBackendDependencies {
  loadConfig: () => Promise<SyntheticSearchBackendConfig>;
  getApiKey: () => Promise<string | undefined>;
  createClient?: (options: {
    apiKey?: string;
    proxyUrl?: string;
    requiresAuth?: boolean;
  }) => SyntheticSearchClient;
}

export interface SyntheticSearchBackend {
  readonly adapterId: typeof SYNTHETIC_SEARCH_ADAPTER_ID;
  readonly providerFamily: typeof SYNTHETIC_SEARCH_PROVIDER_FAMILY;
  resolveAvailability(signal?: AbortSignal): Promise<SyntheticSearchAvailability>;
  search(query: string, signal?: AbortSignal): Promise<SyntheticSearchExecution>;
  invalidate(): void;
}

interface ResolvedConnection {
  cacheKey: EligibilityCacheKey;
  client: SyntheticSearchClient;
}

interface EligibilityCacheKey {
  apiKey: string | undefined;
  eligibilityRevision: number | undefined;
  proxyUrl: string | undefined;
  requiresAuth: boolean | undefined;
}

interface EligibilityCacheEntry {
  key: EligibilityCacheKey;
  availability: Extract<SyntheticSearchAvailability, { status: "available" | "ineligible" }>;
}

const ABORTED_FAILURE: SyntheticSearchFailure = {
  kind: "aborted",
  message: "Synthetic web search was cancelled.",
  retryable: false,
};

const STALE_FAILURE: SyntheticSearchFailure = {
  kind: "stale",
  message: "Synthetic web search belongs to an inactive session.",
  retryable: false,
};

function isAbortError(error: Error): boolean {
  return error.name === "AbortError";
}

function quotaFailure(
  kind: "cancelled" | "timeout" | "config" | "http" | "network",
  status: number | undefined,
): SyntheticSearchFailure {
  if (kind === "cancelled") return ABORTED_FAILURE;
  if (kind === "timeout" || kind === "network") {
    return {
      kind: "network",
      message: "Synthetic subscription eligibility could not be reached.",
      retryable: true,
    };
  }
  if (status === 401 || status === 403 || kind === "config") {
    return {
      kind: "auth",
      message: "Synthetic credentials were rejected.",
      retryable: false,
    };
  }
  if (status === 402 || status === 429) {
    return {
      kind: "quota",
      message: "Synthetic quota prevents web search.",
      retryable: status === 429,
    };
  }
  return {
    kind: "request",
    message: "Synthetic subscription eligibility could not be established.",
    retryable: true,
  };
}

function cacheKeysEqual(left: EligibilityCacheKey, right: EligibilityCacheKey): boolean {
  return (
    left.apiKey === right.apiKey &&
    left.eligibilityRevision === right.eligibilityRevision &&
    left.proxyUrl === right.proxyUrl &&
    left.requiresAuth === right.requiresAuth
  );
}

type ClientOptions = NonNullable<Awaited<ReturnType<typeof resolveSyntheticClientOptions>>>;
type ConnectionOutcome = ResolvedConnection | SyntheticSearchAvailability | SyntheticSearchFailure;
type UnavailableStatus = Exclude<SyntheticSearchAvailability, { status: "available" }>;

const CONNECTION_FAILED: SyntheticSearchFailure = {
  kind: "request",
  message: "Synthetic web search connection could not be established.",
  retryable: true,
};

const SEARCH_FAILED: SyntheticSearchFailure = {
  kind: "request",
  message: "Synthetic web search request failed.",
  retryable: true,
};

function unavailableFailure(availability: UnavailableStatus): SyntheticSearchFailure {
  if (availability.status === "error") return availability.error;
  return { kind: availability.status, message: availability.reason, retryable: false };
}

function eligibilityFromQuotas(
  quotas: Parameters<typeof detectBillingMode>[0],
): EligibilityCacheEntry["availability"] {
  const entitlement: SyntheticSearchEntitlement = detectBillingMode(quotas);
  if (entitlement === "subscription") return { status: "available" };
  return {
    status: "ineligible",
    reason: "Synthetic web search requires an eligible subscription; PAYG is not auto-enabled.",
  };
}

class SyntheticSearchSession {
  private readonly dependencies: SyntheticSearchBackendDependencies;
  private generation = 0;
  private controller = new AbortController();
  private eligibilityCache: EligibilityCacheEntry | undefined;

  constructor(dependencies: SyntheticSearchBackendDependencies) {
    this.dependencies = dependencies;
  }

  private isCurrent(owner: number): boolean {
    return owner === this.generation;
  }

  private failureForSignal(owner: number, signal: AbortSignal): SyntheticSearchFailure | undefined {
    if (!this.isCurrent(owner)) return STALE_FAILURE;
    if (signal.aborted) return ABORTED_FAILURE;
    return undefined;
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.controller.signal, signal]) : this.controller.signal;
  }

  private async loadConfig(
    owner: number,
    signal: AbortSignal,
  ): Promise<SyntheticSearchBackendConfig | SyntheticSearchFailure> {
    const loadConfig = this.dependencies.loadConfig;
    try {
      const config = await loadConfig();
      return this.failureForSignal(owner, signal) ?? config;
    } catch {
      return (
        this.failureForSignal(owner, signal) ?? {
          kind: "request",
          message: "Synthetic web search configuration could not be loaded.",
          retryable: true,
        }
      );
    }
  }

  private async clientOptions(
    config: SyntheticSearchBackendConfig,
    owner: number,
    signal: AbortSignal,
  ): Promise<ClientOptions | SyntheticSearchAvailability | SyntheticSearchFailure> {
    const getApiKey = this.dependencies.getApiKey;
    let options: Awaited<ReturnType<typeof resolveSyntheticClientOptions>>;
    try {
      options = await resolveSyntheticClientOptions(config, getApiKey);
    } catch {
      return (
        this.failureForSignal(owner, signal) ?? {
          kind: "auth",
          message: "Synthetic credentials could not be resolved.",
          retryable: true,
        }
      );
    }
    const interrupted = this.failureForSignal(owner, signal);
    if (interrupted) return interrupted;
    if (options) return options;
    return {
      status: "unconfigured",
      reason: "Synthetic web search requires Synthetic credentials or an unauthenticated proxy.",
    };
  }

  private async resolveConnection(owner: number, signal: AbortSignal): Promise<ConnectionOutcome> {
    if (signal.aborted) return ABORTED_FAILURE;
    const config = await this.loadConfig(owner, signal);
    if ("kind" in config) return config;
    if (!config.webSearch) {
      return { status: "disabled", reason: "Synthetic web search is disabled by configuration." };
    }
    const options = await this.clientOptions(config, owner, signal);
    if ("kind" in options || "status" in options) return options;
    const createClient = this.dependencies.createClient ?? ((value) => new SyntheticClient(value));
    return {
      cacheKey: {
        apiKey: options.apiKey,
        eligibilityRevision: config.eligibilityRevision,
        proxyUrl: options.proxyUrl,
        requiresAuth: options.requiresAuth,
      },
      client: createClient(options),
    };
  }

  private async availabilityForConnection(
    connection: ResolvedConnection,
    owner: number,
    signal: AbortSignal,
  ): Promise<SyntheticSearchAvailability> {
    const cached = this.eligibilityCache;
    if (cached && cacheKeysEqual(cached.key, connection.cacheKey)) return cached.availability;
    const quotaResult = await connection.client.quotas({ signal });
    const interrupted = this.failureForSignal(owner, signal);
    if (interrupted) return { status: "error", error: interrupted };
    if (!quotaResult.success) {
      return {
        status: "error",
        error: quotaFailure(quotaResult.error.kind, quotaResult.error.status),
      };
    }
    const availability = eligibilityFromQuotas(quotaResult.data.quotas);
    this.eligibilityCache = { key: connection.cacheKey, availability };
    return availability;
  }

  async resolveAvailability(externalSignal?: AbortSignal): Promise<SyntheticSearchAvailability> {
    const owner = this.generation;
    const signal = this.requestSignal(externalSignal);
    const connection = await this.resolveConnection(owner, signal);
    if ("kind" in connection) return { status: "error", error: connection };
    if ("status" in connection) return connection;
    return this.availabilityForConnection(connection, owner, signal);
  }

  private searchErrorFailure(
    error: Error | undefined,
    owner: number,
    signal: AbortSignal,
  ): SyntheticSearchFailure {
    if (!this.isCurrent(owner)) return STALE_FAILURE;
    if (signal.aborted || (error !== undefined && isAbortError(error))) return ABORTED_FAILURE;
    if (error instanceof SyntheticSearchClientError) {
      return { kind: error.kind, message: error.message, retryable: error.retryable };
    }
    return SEARCH_FAILED;
  }

  private async runSearch(
    connection: ResolvedConnection,
    query: string,
    owner: number,
    signal: AbortSignal,
  ): Promise<SyntheticSearchExecution> {
    try {
      const response = await connection.client.search(query, { signal });
      const interrupted = this.failureForSignal(owner, signal);
      if (interrupted) return { ok: false, error: interrupted };
      return {
        ok: true,
        backend: {
          adapterId: SYNTHETIC_SEARCH_ADAPTER_ID,
          providerFamily: SYNTHETIC_SEARCH_PROVIDER_FAMILY,
          transport: "synthetic-v2-search",
        },
        results: response.results,
      };
    } catch (error: unknown) {
      const failure = error instanceof Error ? error : undefined;
      return { ok: false, error: this.searchErrorFailure(failure, owner, signal) };
    }
  }

  async search(query: string, externalSignal?: AbortSignal): Promise<SyntheticSearchExecution> {
    const owner = this.generation;
    const signal = this.requestSignal(externalSignal);
    if (signal.aborted) return { ok: false, error: ABORTED_FAILURE };
    const connection = await this.resolveConnection(owner, signal);
    if ("kind" in connection) return { ok: false, error: connection };
    if ("status" in connection) {
      if (connection.status === "available") return { ok: false, error: CONNECTION_FAILED };
      return { ok: false, error: unavailableFailure(connection) };
    }
    const availability = await this.availabilityForConnection(connection, owner, signal);
    if (availability.status !== "available") {
      return { ok: false, error: unavailableFailure(availability) };
    }
    return this.runSearch(connection, query, owner, signal);
  }

  invalidate(): void {
    this.generation++;
    this.controller.abort();
    this.controller = new AbortController();
    this.eligibilityCache = undefined;
  }
}

export function createSyntheticSearchBackend(
  dependencies: SyntheticSearchBackendDependencies,
): SyntheticSearchBackend {
  const session = new SyntheticSearchSession(dependencies);
  return {
    adapterId: SYNTHETIC_SEARCH_ADAPTER_ID,
    providerFamily: SYNTHETIC_SEARCH_PROVIDER_FAMILY,
    resolveAvailability: (signal) => session.resolveAvailability(signal),
    search: (query, signal) => session.search(query, signal),
    invalidate: () => {
      session.invalidate();
    },
  };
}
