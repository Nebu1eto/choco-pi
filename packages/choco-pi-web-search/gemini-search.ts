import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { arr, compile, oneOf, unknown } from "@earendil-works/pi-schema";
import {
  getCachedWebSearchConfig,
  isConfigObject,
  type ConfigObject,
  type ConfigValue,
} from "./config-loader.ts";
import { isAbortError, isBooleanValue, isNumberValue, isStringValue } from "./value-guards.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_ATTEMPT_DEADLINE_MS,
  DEFAULT_TOTAL_DEADLINE_MS,
  formatSearchRouteTarget,
  isValidSearchProviderFamily,
  parseSearchRouteTarget,
  resolveSearchScope,
  search as searchCore,
  searchProviderFamilies,
  searchProviderSelections,
  type SearchAttemptDiagnostic,
  type SearchBilling,
  type SearchProviderFamily,
  type SearchProviderName,
  type SearchProviderSelection,
  type SearchCapability,
  type SearchErrorKind,
  type JsonRecord,
  type SearchRequest,
  type SearchResponse as CoreSearchResponse,
  type SearchRouteTarget,
  type SearchRouting,
} from "./index.ts";
import { CredentialResolutionError } from "./credential-source.ts";
import { isExaAvailable, searchWithExa } from "./exa.ts";
import { isKagiAvailable, searchWithKagi } from "./kagi.ts";
import { isOpenAISearchAvailable, searchWithOpenAI } from "./openai-search.ts";
import type { SearchOptions, SearchResponse } from "./search-types.ts";
import { getWebSearchConfigLocation } from "./utils.ts";

export const RESOLVED_SEARCH_PROVIDERS = searchProviderFamilies;
export const SEARCH_PROVIDERS = searchProviderSelections;

export type ResolvedSearchProvider = SearchProviderFamily;
export type SearchProvider = SearchProviderName;
export type { SearchProviderSelection };
export type SearchProviderErrorKind =
  | "transient"
  | "quota"
  | "network"
  | "credential"
  | "config"
  | "auth"
  | "invalid-request"
  | "invalid-response"
  | "aborted"
  | "unknown";

export interface SearchRoutingConfig {
  providers: ResolvedSearchProvider[];
  targets?: SearchRouteTarget[];
  fallbackOn?: Array<
    Extract<SearchProviderErrorKind, "transient" | "quota" | "network" | "invalid-response">
  >;
  configuredPriority?: boolean;
}

export class SearchProviderError extends Error {
  readonly provider: ResolvedSearchProvider;
  readonly kind: SearchProviderErrorKind;
  readonly status?: number;
  readonly causeError: unknown;

  constructor(
    provider: ResolvedSearchProvider,
    kind: SearchProviderErrorKind,
    message: string,
    status: number | undefined,
    cause: unknown,
  ) {
    super(`${provider} search failed (${kind}): ${message}`);
    this.name = "SearchProviderError";
    this.provider = provider;
    this.kind = kind;
    this.status = status;
    this.causeError = cause;
  }
}

export interface ProviderSearchResponse extends SearchResponse {
  provider: SearchProviderFamily;
  adapterId?: string;
  transport?: string;
  billing?: SearchBilling;
  warnings?: string[];
  attempts?: readonly SearchAttemptDiagnostic[];
}

export interface ProviderSearchFailure {
  provider: SearchProviderFamily;
  error: string;
  kind?: SearchErrorKind;
}

export interface AttributedSearchResponse extends SearchResponse {
  provider: ResolvedSearchProvider | "all";
  providerResponses?: ProviderSearchResponse[];
  providerErrors?: ProviderSearchFailure[];
  adapterId?: string;
  transport?: string;
  billing?: SearchBilling;
  warnings?: string[];
  attempts?: readonly SearchAttemptDiagnostic[];
}

const CONFIG_LOCATION = getWebSearchConfigLocation();
const ALL_SEARCH_PROVIDERS: ResolvedSearchProvider[] = [...RESOLVED_SEARCH_PROVIDERS];
const VALID_ROUTING_KINDS = ["transient", "quota", "network", "invalid-response"] as const;
const isNonEmptyList = compile(arr(unknown(), { minItems: 1 })).check;
const isFallbackKindList = compile(arr(oneOf(VALID_ROUTING_KINDS), { minItems: 1 })).check;
const MIN_ATTEMPT_TIMEOUT_MS = 1_000;
const MAX_ATTEMPT_TIMEOUT_MS = 120_000;
const MIN_TOTAL_TIMEOUT_MS = 5_000;
const MAX_TOTAL_TIMEOUT_MS = 360_000;

type SearchConfig = {
  searchProvider: SearchProviderSelection;
  searchProviderConfigured: boolean;
  searchRouting?: SearchRoutingConfig;
  allowBilledApiFallback: boolean;
  attemptTimeoutMs?: number;
  totalTimeoutMs?: number;
};

function isResolvedSearchProvider(value: string): value is ResolvedSearchProvider {
  return RESOLVED_SEARCH_PROVIDERS.some((provider) => provider === value);
}

function isSearchProvider(value: string): value is SearchProvider {
  return SEARCH_PROVIDERS.some((provider) => provider === value);
}

type RoutingFallbackKind = NonNullable<SearchRoutingConfig["fallbackOn"]>[number];

function isFallbackKind(value: string): value is RoutingFallbackKind {
  return VALID_ROUTING_KINDS.some((kind) => kind === value);
}

function conflictingConfiguration(detail: string): Error {
  return new Error(`Conflicting search configuration in ${CONFIG_LOCATION}: ${detail}`);
}

function hasConfiguredValue(raw: ConfigObject, key: string): boolean {
  return Object.hasOwn(raw, key) && raw[key] !== undefined;
}

function priorityRouting(raw: ConfigObject): SearchRoutingConfig | undefined {
  const targets = normalizePriorityTargets(raw.priority, `priority in ${CONFIG_LOCATION}`);
  if (targets.length === 0) return undefined;
  return {
    providers: targets.map((target) => target.family),
    targets,
    configuredPriority: true,
  };
}

function configuredSearchRouting(
  raw: ConfigObject,
  searchProviderConfigured: boolean,
): SearchRoutingConfig | undefined {
  const hasPriority = hasConfiguredValue(raw, "priority");
  const hasSearchRouting = hasConfiguredValue(raw, "searchRouting");
  if (hasPriority && hasSearchRouting) {
    throw conflictingConfiguration("use priority or searchRouting, not both");
  }
  if (hasPriority) return priorityRouting(raw);
  if (!hasSearchRouting) return undefined;
  if (searchProviderConfigured) {
    throw conflictingConfiguration("use searchProvider/provider or searchRouting, not both");
  }
  return normalizeSearchRouting(raw.searchRouting);
}

function getSearchConfig(): SearchConfig {
  const raw = getCachedWebSearchConfig();

  const searchProviderConfigured =
    Object.hasOwn(raw, "searchProvider") || Object.hasOwn(raw, "provider");
  if (Object.hasOwn(raw, "searchProvider") && Object.hasOwn(raw, "provider")) {
    throw conflictingConfiguration("both searchProvider and provider are present");
  }
  const providerValue = raw.searchProvider ?? raw.provider;
  const config: SearchConfig = {
    searchProvider: normalizeConfiguredSearchProvider(providerValue),
    searchProviderConfigured,
    allowBilledApiFallback:
      raw.allowBilledApiFallback === undefined
        ? false
        : normalizeBoolean(
            raw.allowBilledApiFallback,
            `allowBilledApiFallback in ${CONFIG_LOCATION}`,
          ),
  };
  const searchRouting = configuredSearchRouting(raw, searchProviderConfigured);
  if (searchRouting) config.searchRouting = searchRouting;
  if (raw.attemptTimeoutMs !== undefined) {
    config.attemptTimeoutMs = normalizeTimeoutMs(
      raw.attemptTimeoutMs,
      `attemptTimeoutMs in ${CONFIG_LOCATION}`,
      MIN_ATTEMPT_TIMEOUT_MS,
      MAX_ATTEMPT_TIMEOUT_MS,
    );
  }
  if (raw.totalTimeoutMs !== undefined) {
    config.totalTimeoutMs = normalizeTimeoutMs(
      raw.totalTimeoutMs,
      `totalTimeoutMs in ${CONFIG_LOCATION}`,
      MIN_TOTAL_TIMEOUT_MS,
      MAX_TOTAL_TIMEOUT_MS,
    );
  }
  return config;
}

function normalizeTimeoutMs(value: RuntimeValue, label: string, min: number, max: number): number {
  if (!isNumberValue(value) || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a number between ${min} and ${max}`);
  }
  return Math.floor(value);
}

export function normalizePriorityTargets(
  value: RuntimeValue,
  label = "priority",
): SearchRouteTarget[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  const targets: SearchRouteTarget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isStringValue(entry)) {
      throw new Error(`${label} contains an invalid entry: ${String(entry)}`);
    }
    const parsed = parseSearchRouteTarget(entry);
    if (!parsed) {
      throw new Error(`${label} contains an invalid provider or model: ${entry}`);
    }
    const key = formatSearchRouteTarget(parsed).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(parsed);
  }
  return targets;
}

function normalizeConfiguredSearchProvider(value: RuntimeValue): SearchProviderSelection {
  if (isStringValue(value)) {
    const normalized = value.trim().toLowerCase();
    if (!isSearchProvider(normalized)) {
      throw new Error(`Invalid provider in ${CONFIG_LOCATION}: ${value}`);
    }
  }
  return normalizeSearchProviderSelection(value, `provider in ${CONFIG_LOCATION}`);
}

function normalizeBoolean(value: RuntimeValue, label: string): boolean {
  if (!isBooleanValue(value)) throw new Error(`${label} must be a boolean`);
  return value;
}

function namesRouteTarget(entry: RuntimeValue): boolean {
  return (
    isStringValue(entry) && (entry.includes("/") || entry.trim().toLowerCase() === "openai-codex")
  );
}

function normalizeFallbackKinds(
  value: RuntimeValue,
): NonNullable<SearchRoutingConfig["fallbackOn"]> {
  if (!isNonEmptyList(value)) {
    throw new Error(`searchRouting.fallbackOn in ${CONFIG_LOCATION} must be a non-empty array`);
  }
  if (!isFallbackKindList(value)) {
    throw new Error(
      `searchRouting.fallbackOn in ${CONFIG_LOCATION} may only contain transient, quota, network, or invalid-response`,
    );
  }
  return [...new Set(value)];
}

function normalizeSearchRouting(value: ConfigValue | undefined): SearchRoutingConfig {
  if (!isConfigObject(value)) {
    throw new Error(`searchRouting in ${CONFIG_LOCATION} must be an object`);
  }
  const configured = value.providers;
  if (!isNonEmptyList(configured)) {
    throw new Error(`searchRouting.providers in ${CONFIG_LOCATION} must be a non-empty array`);
  }
  const label = `searchRouting.providers in ${CONFIG_LOCATION}`;
  const targets = configured.some(namesRouteTarget)
    ? normalizePriorityTargets(configured, label)
    : undefined;
  const providers = targets
    ? targets.map((target) => target.family)
    : normalizeProviderFamilyList(configured, label, isValidSearchProviderFamily);
  const result: SearchRoutingConfig =
    value.fallbackOn === undefined
      ? { providers, configuredPriority: true }
      : { providers, fallbackOn: normalizeFallbackKinds(value.fallbackOn) };
  if (targets) result.targets = targets;
  return result;
}

export function getConfiguredSearchRouting(): SearchRouting | undefined {
  const config = getSearchConfig();
  if (config.searchProviderConfigured && config.searchProvider !== "auto") return undefined;
  if (!config.searchRouting) return undefined;
  const routing: SearchRouting = { providers: config.searchRouting.providers };
  if (config.searchRouting.targets) routing.targets = config.searchRouting.targets;
  if (config.searchRouting.fallbackOn) routing.fallbackOn = config.searchRouting.fallbackOn;
  if (config.searchRouting.configuredPriority === true) routing.configuredPriority = true;
  return routing;
}

export interface SearchDeadlines {
  attemptDeadlineMs: number;
  totalDeadlineMs: number;
}

export function getConfiguredSearchDeadlines(): SearchDeadlines {
  const config = getSearchConfig();
  const attemptDeadlineMs = config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_DEADLINE_MS;
  const totalDeadlineMs = Math.max(
    config.totalTimeoutMs ?? DEFAULT_TOTAL_DEADLINE_MS,
    attemptDeadlineMs,
  );
  return { attemptDeadlineMs, totalDeadlineMs };
}

function normalizeResolvedProviderList(
  value: RuntimeValue,
  label: string,
): ResolvedSearchProvider[] {
  return normalizeProviderFamilyList(value, label, isResolvedSearchProvider);
}

function normalizeProviderFamilyList(
  value: RuntimeValue,
  label: string,
  isAccepted: (candidate: string) => boolean,
): ResolvedSearchProvider[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error(`${label} must be a non-empty array`);
  const providers: ResolvedSearchProvider[] = [];
  for (const provider of value) {
    const normalized = isStringValue(provider) ? provider.trim().toLowerCase() : "";
    if (!isAccepted(normalized)) {
      throw new Error(`${label} contains an invalid provider: ${String(provider)}`);
    }
    if (providers.includes(normalized)) {
      throw new Error(`${label} must not contain duplicates: ${normalized}`);
    }
    providers.push(normalized);
  }
  return providers;
}

export function normalizeSearchProviderSelection(
  value: RuntimeValue,
  label = "provider",
): SearchProviderSelection {
  if (Array.isArray(value)) return normalizeResolvedProviderList(value, label);
  const normalized = isStringValue(value) ? value.trim().toLowerCase() : "";
  return isSearchProvider(normalized) ? normalized : "auto";
}

export interface FullSearchOptions extends SearchOptions {
  provider?: SearchProviderSelection;
  includeContent?: boolean;
  extensionContext?: ExtensionContext;
  allowBilledApiFallback?: boolean;
  recencyDays?: number;
  country?: string;
  language?: string;
  safesearch?: "off" | "moderate" | "strict";
  offset?: number;
  exaSearchType?: "auto" | "fast" | "instant" | "deep-lite" | "deep" | "deep-reasoning";
  answerMode?: "answer" | "results" | "both";
  responseLength?: "short" | "medium" | "long";
  searchContextSize?: "low" | "medium" | "high";
  requiredCapabilities?: SearchCapability[];
  providerOptions?: Readonly<Record<string, JsonRecord>>;
}

function fromCoreResponse(response: CoreSearchResponse): AttributedSearchResponse {
  const providerResponses = response.providerResponses?.flatMap((entry) =>
    entry.provider === "all"
      ? []
      : [
          {
            answer: entry.answer,
            results: entry.results,
            inlineContent: entry.inlineContent,
            provider: entry.provider,
            adapterId: entry.adapterId,
            transport: entry.transport,
            billing: entry.billing,
            warnings: entry.warnings,
            attempts: entry.attempts,
            references: entry.references,
          },
        ],
  );
  const mapped: AttributedSearchResponse = {
    answer: response.answer,
    results: response.results,
    provider: response.provider,
    adapterId: response.adapterId,
    transport: response.transport,
    billing: response.billing,
    attempts: response.attempts,
  };
  if (response.inlineContent) mapped.inlineContent = response.inlineContent;
  if (response.references?.length) mapped.references = response.references;
  if (response.warnings?.length) mapped.warnings = response.warnings;
  if (providerResponses) mapped.providerResponses = providerResponses;
  if (response.providerErrors)
    mapped.providerErrors = response.providerErrors.map(({ provider, error, kind }) => ({
      provider,
      error,
      kind,
    }));
  return mapped;
}

function coreRouting(config: SearchConfig): SearchRouting | undefined {
  if (config.searchProviderConfigured && config.searchProvider !== "auto") return undefined;
  if (!config.searchRouting) return undefined;
  const routing: SearchRouting = { providers: config.searchRouting.providers };
  if (config.searchRouting.targets) routing.targets = config.searchRouting.targets;
  if (config.searchRouting.fallbackOn) routing.fallbackOn = config.searchRouting.fallbackOn;
  if (config.searchRouting.configuredPriority === true) routing.configuredPriority = true;
  return routing;
}

function copyResultScopeOptions(request: SearchRequest, options: FullSearchOptions): void {
  if (options.numResults !== undefined) request.numResults = options.numResults;
  if (options.recencyFilter) request.recencyFilter = options.recencyFilter;
  if (options.recencyDays !== undefined) request.recencyDays = options.recencyDays;
  if (options.domainFilter) request.domainFilter = options.domainFilter;
  if (options.includeContent !== undefined) request.includeContent = options.includeContent;
  if (options.country) request.country = options.country;
  if (options.language) request.language = options.language;
  if (options.safesearch) request.safesearch = options.safesearch;
  if (options.offset !== undefined) request.offset = options.offset;
}

function copyProviderTuningOptions(request: SearchRequest, options: FullSearchOptions): void {
  if (options.exaSearchType) request.exaSearchType = options.exaSearchType;
  if (options.answerMode) request.answerMode = options.answerMode;
  if (options.responseLength) request.responseLength = options.responseLength;
  if (options.searchContextSize) request.searchContextSize = options.searchContextSize;
  if (options.requiredCapabilities) request.requiredCapabilities = options.requiredCapabilities;
  if (options.providerOptions) request.providerOptions = options.providerOptions;
}

async function searchWithCore(
  query: string,
  options: FullSearchOptions,
  config: SearchConfig,
  provider: SearchProviderSelection,
): Promise<AttributedSearchResponse | undefined> {
  const context = options.extensionContext;
  if (!context || !resolveSearchScope(context)) return undefined;
  const routing = coreRouting(config);
  const request: SearchRequest = { query };
  if (!(routing && provider === "auto")) request.provider = provider;
  copyResultScopeOptions(request, options);
  copyProviderTuningOptions(request, options);
  const attemptDeadlineMs = config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_DEADLINE_MS;
  const totalDeadlineMs = Math.max(
    config.totalTimeoutMs ?? DEFAULT_TOTAL_DEADLINE_MS,
    attemptDeadlineMs,
  );
  const response = await searchCore(request, {
    context,
    signal: options.signal,
    routing,
    allowBilledApiFallback: options.allowBilledApiFallback ?? config.allowBilledApiFallback,
    attemptDeadlineMs,
    totalDeadlineMs,
  });
  return fromCoreResponse(response);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function shouldTryOpenAIInAuto(options: SearchOptions): boolean {
  if (options.recencyFilter) return false;
  return true;
}

async function tryOpenAIInAuto(
  query: string,
  options: FullSearchOptions,
  fallbackErrors: string[],
): Promise<AttributedSearchResponse | null> {
  if (!shouldTryOpenAIInAuto(options)) return null;
  try {
    if (await isOpenAISearchAvailable(options.extensionContext)) {
      const result = await searchWithOpenAI(query, options, options.extensionContext);
      return { ...result, provider: "openai" };
    }
  } catch (err) {
    if (isAbortError(err)) throw err;
    fallbackErrors.push(`OpenAI: ${errorMessage(err)}`);
  }
  return null;
}

function providerErrorStatus(message: string): number | undefined {
  const match = /\b(?:error|status|http)\s+(\d{3})\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

interface ProviderErrorEvidence {
  cause: unknown;
  lower: string;
  status: number | undefined;
}

const PROVIDER_ERROR_RULES: ReadonlyArray<
  readonly [(evidence: ProviderErrorEvidence) => boolean, SearchProviderErrorKind]
> = [
  [
    ({ cause, lower }) =>
      cause instanceof CredentialResolutionError ||
      /(?:api )?key (?:not found|missing)|credential resolution/.test(lower),
    "credential",
  ],
  [({ cause }) => isAbortError(cause), "aborted"],
  [({ status }) => status === 401 || status === 403, "auth"],
  [({ status }) => status === 400 || status === 422, "invalid-request"],
  [({ status }) => status === 402 || status === 429, "quota"],
  [
    ({ status }) => status !== undefined && (status === 408 || status === 425 || status >= 500),
    "transient",
  ],
  [({ lower }) => /rate limit|quota|too many requests/.test(lower), "quota"],
  [({ lower }) => /unauthorized|forbidden|permission denied/.test(lower), "auth"],
  [({ lower }) => /bad request|invalid request/.test(lower), "invalid-request"],
  [
    ({ lower }) =>
      /invalid json|no parseable response|no parseable results|invalid response|returned empty response/.test(
        lower,
      ),
    "invalid-response",
  ],
  [({ lower }) => /temporar|service unavailable|server error/.test(lower), "transient"],
  [
    ({ cause, lower }) =>
      cause instanceof TypeError ||
      /fetch failed|network|econnreset|econnrefused|enotfound|etimedout|timed out|socket/.test(
        lower,
      ),
    "network",
  ],
  [
    ({ lower }) =>
      /invalid or missing|invalid config|failed to parse|must be an? |configuration/.test(lower),
    "config",
  ],
];

function classifyProviderError(
  provider: ResolvedSearchProvider,
  cause: unknown,
): SearchProviderError {
  if (cause instanceof SearchProviderError) return cause;
  const message = errorMessage(cause);
  const evidence: ProviderErrorEvidence = {
    cause,
    lower: message.toLowerCase(),
    status: providerErrorStatus(message),
  };
  const kind = PROVIDER_ERROR_RULES.find(([matches]) => matches(evidence))?.[1] ?? "unknown";
  return new SearchProviderError(provider, kind, message, evidence.status, cause);
}

async function searchWithResolvedProvider(
  provider: ResolvedSearchProvider,
  query: string,
  options: FullSearchOptions,
): Promise<ProviderSearchResponse> {
  if (provider === "openai")
    return { ...(await searchWithOpenAI(query, options, options.extensionContext)), provider };
  if (provider === "kagi") return { ...(await searchWithKagi(query, options)), provider };
  if (provider === "exa") {
    const result = await searchWithExa(query, options);
    if (result) return { ...result, provider };
    throw new Error("Exa search returned no results.");
  }
  throw new Error(
    `${provider} search requires an integrated choco-pi-web-search session and adapter`,
  );
}

async function isResolvedProviderAvailable(
  provider: ResolvedSearchProvider,
  options: FullSearchOptions,
): Promise<boolean> {
  if (provider === "openai") return isOpenAISearchAvailable(options.extensionContext);
  if (provider === "kagi") return isKagiAvailable();
  if (provider === "exa") return isExaAvailable();
  return false;
}

function providerLabel(provider: ResolvedSearchProvider): string {
  switch (provider) {
    case "openai":
      return "OpenAI";
    case "kagi":
      return "Kagi";
    case "exa":
      return "Exa";
    case "synthetic":
      return "Synthetic";
    case "brave":
      return "Brave";
    case "google":
      return "Google";
    case "xai":
      return "xAI";
    default:
      return provider;
  }
}

interface ProviderSearchOutcomes {
  successes: ProviderSearchResponse[];
  failures: ProviderSearchFailure[];
}

async function availableProviders(options: FullSearchOptions): Promise<ResolvedSearchProvider[]> {
  const availability = await Promise.all(
    ALL_SEARCH_PROVIDERS.map(async (provider) => ({
      provider,
      available: await isResolvedProviderAvailable(provider, options),
    })),
  );
  return availability.filter((entry) => entry.available).map((entry) => entry.provider);
}

async function searchEachProvider(
  providers: ResolvedSearchProvider[],
  query: string,
  options: FullSearchOptions,
): Promise<ProviderSearchOutcomes> {
  const settled = await Promise.allSettled(
    providers.map((provider) => searchWithResolvedProvider(provider, query, options)),
  );
  if (options.signal?.aborted) throw new Error("Aborted");
  const outcomes: ProviderSearchOutcomes = { successes: [], failures: [] };
  for (const [index, outcome] of settled.entries()) {
    const provider = providers[index];
    if (!provider) continue;
    if (outcome.status === "fulfilled") outcomes.successes.push(outcome.value);
    else outcomes.failures.push({ provider, error: errorMessage(outcome.reason) });
  }
  return outcomes;
}

function uniqueByUrl<Item extends { url: string }>(items: Item[]): Item[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}

function combinedProviderAnswer(outcomes: ProviderSearchOutcomes): string {
  const sections = outcomes.successes.map(
    (response) =>
      `## ${providerLabel(response.provider)}\n\n${response.answer || "(No answer text returned.)"}`,
  );
  if (outcomes.failures.length > 0) {
    const errors = outcomes.failures
      .map(({ provider, error }) => `- **${providerLabel(provider)}:** ${error}`)
      .join("\n");
    sections.push(`## Provider errors\n\n${errors}`);
  }
  return sections.join("\n\n");
}

async function searchWithProviders(
  query: string,
  options: FullSearchOptions,
  selectedProviders?: ResolvedSearchProvider[],
): Promise<AttributedSearchResponse> {
  const providers = selectedProviders ?? (await availableProviders(options));
  if (providers.length === 0)
    throw new Error('No configured search provider available for provider "all".');

  const outcomes = await searchEachProvider(providers, query, options);
  const { successes, failures } = outcomes;
  if (successes.length === 0) {
    const label = selectedProviders ? "Selected-provider" : "All-provider";
    const details = failures
      .map(({ provider, error }) => `${providerLabel(provider)}: ${error}`)
      .join("\n  - ");
    throw new Error(`${label} search failed:\n  - ${details}`);
  }

  const inlineContent = uniqueByUrl(successes.flatMap((response) => response.inlineContent ?? []));
  const response: AttributedSearchResponse = {
    provider: "all",
    answer: combinedProviderAnswer(outcomes),
    results: uniqueByUrl(successes.flatMap((success) => success.results)),
    providerResponses: successes,
  };
  if (failures.length > 0) response.providerErrors = failures;
  if (inlineContent.length > 0) response.inlineContent = inlineContent;
  return response;
}

async function searchWithConfiguredRouting(
  query: string,
  options: FullSearchOptions,
  routing: SearchRoutingConfig,
): Promise<AttributedSearchResponse> {
  const diagnostics: string[] = [];
  const fallbackOn = routing.fallbackOn ?? ["transient", "quota", "network", "invalid-response"];
  const configuredPriority = routing.configuredPriority === true;
  for (const provider of routing.providers) {
    if (!(await isResolvedProviderAvailable(provider, options))) {
      diagnostics.push(`${provider}: unavailable`);
      continue;
    }
    try {
      return await searchWithResolvedProvider(provider, query, options);
    } catch (err) {
      const classified = classifyProviderError(provider, err);
      diagnostics.push(`${provider} [${classified.kind}]: ${errorMessage(err)}`);
      if (
        configuredPriority &&
        (classified.kind === "auth" ||
          classified.kind === "quota" ||
          isFallbackKind(classified.kind))
      ) {
        continue;
      }
      if (!isFallbackKind(classified.kind) || !fallbackOn.includes(classified.kind))
        throw classified;
    }
  }
  throw new Error(`Configured search routing exhausted:\n  - ${diagnostics.join("\n  - ")}`);
}

async function tryExaInAuto(
  query: string,
  options: FullSearchOptions,
  fallbackErrors: string[],
): Promise<AttributedSearchResponse | null> {
  if (!isExaAvailable()) return null;
  try {
    const result = await searchWithExa(query, options);
    return result ? { ...result, provider: "exa" } : null;
  } catch (cause) {
    if (cause instanceof CredentialResolutionError || isAbortError(cause)) throw cause;
    fallbackErrors.push(`Exa: ${errorMessage(cause)}`);
    return null;
  }
}

async function tryKagiInAuto(
  query: string,
  options: FullSearchOptions,
  fallbackErrors: string[],
): Promise<AttributedSearchResponse | null> {
  if (!isKagiAvailable()) return null;
  try {
    return { ...(await searchWithKagi(query, options)), provider: "kagi" };
  } catch (cause) {
    if (isAbortError(cause)) throw cause;
    fallbackErrors.push(`Kagi: ${errorMessage(cause)}`);
    return null;
  }
}

async function searchWithAutoFallbacks(
  query: string,
  options: FullSearchOptions,
): Promise<AttributedSearchResponse> {
  const fallbackErrors: string[] = [];
  const attempts = [tryOpenAIInAuto, tryExaInAuto, tryKagiInAuto];
  for (const attempt of attempts) {
    const result = await attempt(query, options, fallbackErrors);
    if (result) return result;
  }
  if (fallbackErrors.length > 0)
    throw new Error(`Auto provider search failed:\n  - ${fallbackErrors.join("\n  - ")}`);
  throw new Error(
    "No search provider available. Either:\n" +
      "  1. Use /login to sign in with a Codex subscription for OpenAI web search\n" +
      `  2. Set openaiApiKey, exaApiKey, or kagiApiKey in ${CONFIG_LOCATION}\n` +
      "  3. Set OPENAI_API_KEY, EXA_API_KEY, or KAGI_API_KEY env vars",
  );
}

export async function search(
  query: string,
  options: FullSearchOptions = {},
): Promise<AttributedSearchResponse> {
  const config = getSearchConfig();
  const provider =
    options.provider === undefined || options.provider === "auto"
      ? config.searchProvider
      : options.provider;
  const coreResponse = await searchWithCore(query, options, config, provider);
  if (coreResponse) return coreResponse;
  if (Array.isArray(provider))
    return searchWithProviders(query, options, normalizeResolvedProviderList(provider, "provider"));
  if (provider === "all") return searchWithProviders(query, options);
  if (provider !== "auto") return searchWithResolvedProvider(provider, query, options);
  if (!config.searchProviderConfigured && config.searchRouting)
    return searchWithConfiguredRouting(query, options, config.searchRouting);
  return searchWithAutoFallbacks(query, options);
}
