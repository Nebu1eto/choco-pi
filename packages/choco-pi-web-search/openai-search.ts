import { loadWebSearchConfig } from "./config-loader.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isStringArray } from "@choco-pi/shared/value-guards";
import { parseJsonValue } from "@choco-pi/shared/json";
import { isNumberValue, isStringValue, nonEmptyString } from "./value-guards.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { activityMonitor } from "./activity.ts";
import type { SearchOptions, SearchResponse, SearchResult } from "./search-types.ts";
import { hasCredentialSource, redactCredential, resolveCredential } from "./credential-source.ts";
import {
  assertTransportRequestActive,
  classifyHttpFailure,
  SearchTransportError,
} from "./transport-error.ts";
import { getWebSearchConfigLocation } from "./utils.ts";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CONFIG_LOCATION = getWebSearchConfigLocation();
const SEARCH_TIMEOUT_MS = 60_000;

const EXCLUDED_MODEL_SEGMENTS = new Set(["pro", "ultra"]);
const MODEL_PREFERENCE = [
  (id: string) => id.includes("terra"),
  (id: string) => /^gpt-\d+(\.\d+)?$/.test(id),
];
const DEFAULT_SEARCH_PROVIDERS: readonly string[] = ["openai", "openai-codex"];

function pickSearchModel<T extends { id: string }>(models: readonly T[]): T | undefined {
  const candidates = models
    .filter((model) => !model.id.split("-").some((segment) => EXCLUDED_MODEL_SEGMENTS.has(segment)))
    .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
  for (const prefers of MODEL_PREFERENCE) {
    const preferred = candidates.find((model) => prefers(model.id));
    if (preferred) return preferred;
  }
  return candidates[0];
}

type OpenAIJsonScalar = boolean | number | string | null;
type OpenAIJsonValue = OpenAIJsonScalar | OpenAIJsonObject | OpenAIJsonValue[];
interface OpenAIJsonObject {
  [key: string]: OpenAIJsonValue | undefined;
}

interface WebSearchConfig extends OpenAIJsonObject {
  openaiApiKey?: OpenAIJsonValue;
  openaiResponsesUrl?: OpenAIJsonValue;
  openaiSearchModel?: OpenAIJsonValue;
  openaiSearchProviders?: OpenAIJsonValue;
}

type ProviderHeaders = Record<string, string | null>;

export type OpenAITransport = "codex-subscription" | "responses-api";
export type OpenAIBilling = "subscription" | "api";

export interface OpenAIResolvedAuth {
  provider: string;
  providerId: string;
  transport: OpenAITransport;
  billing: OpenAIBilling;
  apiKey: string;
  model: string;
  headers: ProviderHeaders;
  responsesUrl: string;
}

export interface OpenAIAuthRequestSnapshot {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  modelOverride?: string;
  providersOverride?: readonly string[];
}

interface PiAuthResolutionOptions {
  responsesUrl: string;
  providers: readonly string[];
  request: OpenAIAuthRequestSnapshot;
  modelOverride?: string;
}

interface NormalizedDomainFilters {
  allowedDomains?: string[];
  blockedDomains?: string[];
}

interface WebSearchToolFilters {
  allowed_domains?: string[];
  blocked_domains?: string[];
}

interface WebSearchTool {
  type: "web_search";
  filters?: WebSearchToolFilters;
}

function isJsonObject<Value>(value: Value): value is Value & OpenAIJsonObject {
  return value !== null && Object(value) === value && !Array.isArray(value);
}

async function loadConfig(): Promise<WebSearchConfig> {
  try {
    return await loadWebSearchConfig();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new SearchTransportError("OpenAI Responses", "config", message);
  }
}

function normalizeDomain(value: string): string | null {
  let input = value.trim().toLowerCase();
  if (!input) return null;
  if (input.startsWith("-")) input = input.slice(1).trim();
  if (!input) return null;
  try {
    const parsed = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
    input = parsed.hostname;
  } catch {
    input = input.split("/")[0]?.split(":")[0] ?? "";
  }
  input = input.replace(/^\.+|\.+$/g, "");
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(input) ? input : null;
}

function normalizeDomainFilters(
  domainFilter: string[] | undefined,
): NormalizedDomainFilters | null {
  if (!domainFilter?.length) return null;

  const allowedDomains: string[] = [];
  const blockedDomains: string[] = [];
  for (const raw of domainFilter) {
    const domain = normalizeDomain(raw);
    if (!domain) continue;
    const target = raw.trim().startsWith("-") ? blockedDomains : allowedDomains;
    if (!target.includes(domain)) target.push(domain);
  }

  if (allowedDomains.length === 0 && blockedDomains.length === 0) return null;
  const filters: NormalizedDomainFilters = {};
  if (allowedDomains.length > 0) filters.allowedDomains = allowedDomains.slice(0, 100);
  if (blockedDomains.length > 0) filters.blockedDomains = blockedDomains.slice(0, 100);
  return filters;
}

function decodeJwtPayload(token: string): OpenAIJsonObject | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const padded = parts[1]
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    const parsed: OpenAIJsonValue = parseJsonValue(Buffer.from(padded, "base64").toString("utf8"));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isCodexJwt(token: string): boolean {
  const payload = decodeJwtPayload(token);
  return !!payload?.["https://api.openai.com/auth"];
}

function isChatGPTSignInCredential(
  model: { provider: string; baseUrl?: string },
  apiKey: string,
  usingOAuth: boolean | undefined,
): boolean {
  if (model.provider !== "openai" || model.baseUrl !== OPENAI_API_BASE_URL) return false;
  if (apiKey.startsWith("sk-")) return false;
  return usingOAuth ?? isCodexJwt(apiKey);
}

function extractAccountId(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  const auth = payload?.["https://api.openai.com/auth"];
  if (!isJsonObject(auth)) return undefined;
  const id = auth.chatgpt_account_id;
  return isStringValue(id) && id.trim().length > 0 ? id.trim() : undefined;
}

function resolveConfiguredResponsesUrl(value: RuntimeValue): string {
  if (value === undefined) return OPENAI_RESPONSES_URL;
  if (!isStringValue(value) || value.trim().length === 0) {
    throw new Error(`openaiResponsesUrl in ${CONFIG_LOCATION} must be an absolute http(s) URL`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`openaiResponsesUrl in ${CONFIG_LOCATION} must be an absolute http(s) URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`openaiResponsesUrl in ${CONFIG_LOCATION} must use http or https`);
  }
  return url.toString();
}

function resolveConfiguredSearchProviders(value: RuntimeValue): readonly string[] {
  if (value === undefined) return DEFAULT_SEARCH_PROVIDERS;
  if (!isStringArray(value) || value.some((entry) => entry.trim().length === 0)) {
    throw new Error(
      `openaiSearchProviders in ${CONFIG_LOCATION} must be an array of non-empty Pi provider ids`,
    );
  }
  return value.map((entry) => entry.trim());
}

function resolveConfiguredSearchModel(value: RuntimeValue): string | undefined {
  if (value == null) return undefined;
  if (!isStringValue(value) || value.trim().length === 0) {
    throw new Error(`openaiSearchModel in ${CONFIG_LOCATION} must be a non-empty string`);
  }
  return value.trim();
}

function toRequestHeaders(headers: ProviderHeaders) {
  const requestHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== null) requestHeaders[name] = value;
  }
  return requestHeaders;
}

interface PiRegistryAccess {
  models: ReturnType<ExtensionContext["modelRegistry"]["getAll"]>;
  getApiKeyAndHeaders: ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"];
  isUsingOAuth: ExtensionContext["modelRegistry"]["isUsingOAuth"] | undefined;
}

type PiModel = PiRegistryAccess["models"][number];

function assertAuthRequestActive(request: OpenAIAuthRequestSnapshot): void {
  assertTransportRequestActive("OpenAI Responses", request.signal, request.isCurrent);
}

function inspectPiModelRegistry(
  ctx: ExtensionContext,
  request: OpenAIAuthRequestSnapshot,
): PiRegistryAccess {
  try {
    const getAll = ctx.modelRegistry.getAll.bind(ctx.modelRegistry);
    const getApiKeyAndHeaders = ctx.modelRegistry.getApiKeyAndHeaders.bind(ctx.modelRegistry);
    const isUsingOAuth = ctx.modelRegistry.isUsingOAuth?.bind(ctx.modelRegistry);
    return { models: getAll(), getApiKeyAndHeaders, isUsingOAuth };
  } catch (cause) {
    assertAuthRequestActive(request);
    if (cause instanceof SearchTransportError) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new SearchTransportError(
      "OpenAI Responses",
      "config",
      `Failed to inspect the OpenAI model registry: ${message}`,
    );
  }
}

function piResolvedAuth(
  providerId: string,
  preferred: PiModel,
  resolved: { apiKey: string; headers?: ProviderHeaders },
  registry: PiRegistryAccess,
  options: PiAuthResolutionOptions,
): OpenAIResolvedAuth {
  const chatGPTSignIn =
    providerId !== "openai-codex" &&
    isChatGPTSignInCredential(preferred, resolved.apiKey, registry.isUsingOAuth?.(preferred));
  const codexTransport =
    providerId === "openai-codex" || (!chatGPTSignIn && isCodexJwt(resolved.apiKey));
  return {
    provider: providerId,
    providerId,
    transport: codexTransport ? "codex-subscription" : "responses-api",
    billing: codexTransport || chatGPTSignIn ? "subscription" : "api",
    apiKey: resolved.apiKey,
    model: options.modelOverride ?? preferred.id,
    headers: resolved.headers ?? {},
    responsesUrl: options.responsesUrl,
  };
}

async function resolveProviderAuth(
  registry: PiRegistryAccess,
  providerId: string,
  preferred: PiModel,
  options: PiAuthResolutionOptions,
): Promise<OpenAIResolvedAuth | undefined> {
  const { request } = options;
  try {
    assertAuthRequestActive(request);
    const resolved = await registry.getApiKeyAndHeaders(preferred);
    assertAuthRequestActive(request);
    if (!resolved.ok) {
      throw new SearchTransportError(
        "OpenAI Responses",
        "auth",
        `Failed to resolve OpenAI credentials for ${providerId}: ${resolved.error}`,
      );
    }
    if (!resolved.apiKey) return undefined;
    return piResolvedAuth(
      providerId,
      preferred,
      { apiKey: resolved.apiKey, headers: resolved.headers },
      registry,
      options,
    );
  } catch (cause) {
    assertAuthRequestActive(request);
    if (cause instanceof SearchTransportError) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new SearchTransportError(
      "OpenAI Responses",
      "auth",
      `Failed to resolve OpenAI credentials for ${providerId}: ${message}`,
    );
  }
}

async function resolvePiAuth(
  ctx: ExtensionContext,
  options: PiAuthResolutionOptions,
): Promise<OpenAIResolvedAuth | undefined> {
  const registry = inspectPiModelRegistry(ctx, options.request);
  assertAuthRequestActive(options.request);
  for (const provider of options.providers) {
    const preferred = pickSearchModel(
      registry.models.filter((model) => model.provider === provider),
    );
    if (!preferred) continue;
    const resolved = await resolveProviderAuth(registry, provider, preferred, options);
    if (resolved) return resolved;
  }
  return undefined;
}

function normalizeAuthRequest(
  request: AbortSignal | OpenAIAuthRequestSnapshot | undefined,
): OpenAIAuthRequestSnapshot {
  return request instanceof AbortSignal ? { signal: request } : (request ?? {});
}

function requestedSearchProviders(
  request: OpenAIAuthRequestSnapshot,
  config: WebSearchConfig,
): readonly string[] {
  return request.providersOverride && request.providersOverride.length > 0
    ? request.providersOverride
    : resolveConfiguredSearchProviders(config.openaiSearchProviders);
}

async function resolveApiKeyAuth(
  config: WebSearchConfig,
  request: OpenAIAuthRequestSnapshot,
  responsesUrl: string,
  modelOverride: string | undefined,
): Promise<OpenAIResolvedAuth | undefined> {
  const hasSource = hasCredentialSource({
    provider: "OpenAI",
    configuredValue: config.openaiApiKey,
    environmentValue: process.env.OPENAI_API_KEY,
  });
  if (!hasSource) return undefined;
  const apiKey = await resolveCredential({
    provider: "OpenAI",
    configuredValue: config.openaiApiKey,
    environmentValue: process.env.OPENAI_API_KEY,
    signal: request.signal,
  });
  assertAuthRequestActive(request);
  if (!apiKey) return undefined;
  const subscription = isCodexJwt(apiKey);
  return {
    provider: subscription ? "openai-codex" : "openai",
    providerId: subscription ? "openai-codex" : "openai",
    transport: subscription ? "codex-subscription" : "responses-api",
    billing: subscription ? "subscription" : "api",
    apiKey,
    model: modelOverride ?? "gpt-6.1-terra",
    headers: {},
    responsesUrl,
  };
}

export async function resolveOpenAIAuth(
  ctx?: ExtensionContext,
  signalOrRequest?: AbortSignal | OpenAIAuthRequestSnapshot,
): Promise<OpenAIResolvedAuth | undefined> {
  const request = normalizeAuthRequest(signalOrRequest);
  assertAuthRequestActive(request);
  const config = await loadConfig();
  assertAuthRequestActive(request);
  const responsesUrl = resolveConfiguredResponsesUrl(config.openaiResponsesUrl);
  const modelOverride =
    nonEmptyString(request.modelOverride?.trim()) ??
    resolveConfiguredSearchModel(config.openaiSearchModel);
  if (ctx) {
    const resolved = await resolvePiAuth(ctx, {
      responsesUrl,
      providers: requestedSearchProviders(request, config),
      request,
      modelOverride,
    });
    if (resolved) return resolved;
  }

  if (request.providersOverride?.length && !request.providersOverride.includes("openai")) {
    return undefined;
  }
  return resolveApiKeyAuth(config, request, responsesUrl, modelOverride);
}

export async function isOpenAISearchAvailable(ctx?: ExtensionContext): Promise<boolean> {
  const config = await loadConfig();
  const responsesUrl = resolveConfiguredResponsesUrl(config.openaiResponsesUrl);
  const providers = resolveConfiguredSearchProviders(config.openaiSearchProviders);
  if (ctx) {
    const resolved = await resolvePiAuth(ctx, { responsesUrl, providers, request: {} });
    if (resolved) return true;
  }
  return hasCredentialSource({
    provider: "OpenAI",
    configuredValue: config.openaiApiKey,
    environmentValue: process.env.OPENAI_API_KEY,
  });
}

function buildInstructions(options: SearchOptions): string {
  const lines = [
    "Search the web and return a concise answer grounded only in the web results.",
    "Include clickable source citations in the response text when possible.",
  ];

  if (options.recencyFilter) {
    let label: string;
    switch (options.recencyFilter) {
      case "day":
        label = "past 24 hours";
        break;
      case "week":
        label = "past week";
        break;
      case "month":
        label = "past month";
        break;
      case "year":
        label = "past year";
        break;
    }
    lines.push(`Prefer sources from the ${label}.`);
  }

  if (
    isNumberValue(options.numResults) &&
    Number.isFinite(options.numResults) &&
    options.numResults > 0
  ) {
    lines.push(`Prefer around ${Math.min(Math.floor(options.numResults), 20)} distinct sources.`);
  }

  const filters = normalizeDomainFilters(options.domainFilter);
  if (filters?.allowedDomains?.length)
    lines.push(`Only use sources from: ${filters.allowedDomains.join(", ")}.`);
  if (filters?.blockedDomains?.length)
    lines.push(`Do not use sources from: ${filters.blockedDomains.join(", ")}.`);

  return lines.join(" ");
}

function buildWebSearchTool(options: SearchOptions): WebSearchTool {
  const tool: WebSearchTool = { type: "web_search" };
  const filters = normalizeDomainFilters(options.domainFilter);
  if (filters) {
    const toolFilters: WebSearchToolFilters = {};
    if (filters.allowedDomains) toolFilters.allowed_domains = filters.allowedDomains;
    if (filters.blockedDomains) toolFilters.blocked_domains = filters.blockedDomains;
    tool.filters = toolFilters;
  }
  return tool;
}

interface StreamedResponse {
  outputItems: OpenAIJsonValue[];
  completed: OpenAIJsonObject | null;
}

function parseJsonResponseBody(trimmed: string): OpenAIJsonObject {
  try {
    const parsed: OpenAIJsonValue = parseJsonValue(trimmed);
    if (Array.isArray(parsed)) return { output: parsed };
    return isJsonObject(parsed) ? parsed : { output: [] };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`OpenAI API returned invalid JSON: ${message}`);
  }
}

function parseStreamEvent(line: string): OpenAIJsonObject | null {
  if (!line.startsWith("data: ")) return null;
  const data = line.slice(6).trim();
  if (!data || data === "[DONE]") return null;
  try {
    const parsed: OpenAIJsonValue = parseJsonValue(data);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isCompletionEvent(event: OpenAIJsonObject): boolean {
  return event.type === "response.done" || event.type === "response.completed";
}

function collectStreamedResponse(text: string): StreamedResponse {
  const streamed: StreamedResponse = { outputItems: [], completed: null };
  for (const line of text.split("\n")) {
    const event = parseStreamEvent(line);
    if (!event) continue;
    if (event.type === "response.output_item.done" && event.item) {
      streamed.outputItems.push(event.item);
    }
    if (isCompletionEvent(event) && isJsonObject(event.response))
      streamed.completed = event.response;
  }
  return streamed;
}

async function parseOpenAIResponse(response: Response): Promise<OpenAIJsonObject> {
  const text = await response.text();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return parseJsonResponseBody(trimmed);

  const { outputItems, completed } = collectStreamedResponse(text);
  if (completed) {
    const output = Array.isArray(completed.output) ? completed.output : [];
    return output.length > 0 ? completed : { ...completed, output: outputItems };
  }
  if (outputItems.length > 0) return { output: outputItems };
  throw new Error("OpenAI API returned no parseable response output");
}

function cleanSourceUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.searchParams.get("utm_source") === "openai") url.searchParams.delete("utm_source");
    return url.toString();
  } catch {
    return rawUrl.replace(/[?&]utm_source=openai$/, "");
  }
}

function extractSnippetAround(
  text: string,
  start: OpenAIJsonValue | undefined,
  end: OpenAIJsonValue | undefined,
): string {
  if (!isNumberValue(start) || !isNumberValue(end) || !text) return "";
  const before = Math.max(0, start - 100);
  const after = Math.min(text.length, end + 100);
  const snippet = text
    .slice(before, after)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
  return snippet.length > 300 ? `${snippet.slice(0, 297)}...` : snippet;
}

function addResult(
  results: SearchResult[],
  seen: Set<string>,
  url: OpenAIJsonValue | undefined,
  title: OpenAIJsonValue | undefined,
  snippet = "",
): void {
  if (!isStringValue(url) || url.trim().length === 0) return;
  const cleanUrl = cleanSourceUrl(url);
  if (seen.has(cleanUrl)) return;
  seen.add(cleanUrl);
  results.push({
    title: isStringValue(title) && title.trim().length > 0 ? title : cleanUrl,
    url: cleanUrl,
    snippet,
  });
}

function* jsonObjectsIn(group: OpenAIJsonValue | undefined): Generator<OpenAIJsonObject> {
  if (!Array.isArray(group)) return;
  for (const entry of group) {
    if (isJsonObject(entry)) yield entry;
  }
}

function* messageContentParts(output: readonly OpenAIJsonValue[]): Generator<OpenAIJsonObject> {
  for (const item of output) {
    if (isJsonObject(item) && item.type === "message") yield* jsonObjectsIn(item.content);
  }
}

function addCitationResults(
  results: SearchResult[],
  seen: Set<string>,
  part: OpenAIJsonObject,
): void {
  const text = isStringValue(part.text) ? part.text : "";
  if (!Array.isArray(part.annotations)) return;
  for (const annotation of part.annotations) {
    if (!isJsonObject(annotation) || annotation.type !== "url_citation") continue;
    addResult(
      results,
      seen,
      annotation.url,
      annotation.title,
      extractSnippetAround(text, annotation.start_index, annotation.end_index),
    );
  }
}

function* webSearchCallSources(output: readonly OpenAIJsonValue[]): Generator<OpenAIJsonObject> {
  for (const item of output) {
    if (!isJsonObject(item) || item.type !== "web_search_call") continue;
    yield* jsonObjectsIn(isJsonObject(item.action) ? item.action.sources : undefined);
    yield* jsonObjectsIn(item.sources);
    yield* jsonObjectsIn(item.results);
  }
}

function extractSearchResults(
  contentParts: readonly OpenAIJsonObject[],
  output: readonly OpenAIJsonValue[],
  numResults: number | undefined,
): SearchResult[] {
  const results: SearchResult[] = [];
  const seenUrls = new Set<string>();
  for (const part of contentParts) addCitationResults(results, seenUrls, part);
  for (const source of webSearchCallSources(output)) {
    addResult(
      results,
      seenUrls,
      source.url ?? source.source_website_url,
      source.title ?? source.caption,
    );
  }
  if (isNumberValue(numResults) && Number.isFinite(numResults) && numResults > 0) {
    return results.slice(0, Math.min(Math.floor(numResults), 20));
  }
  return results;
}

function extractAnswer(contentParts: readonly OpenAIJsonObject[]): string {
  const texts: string[] = [];
  for (const part of contentParts) {
    if (isStringValue(part.text) && part.text.trim().length > 0) texts.push(part.text);
  }
  return texts.join("\n").trim();
}

export async function searchWithOpenAI(
  query: string,
  options: SearchOptions = {},
  ctx?: ExtensionContext,
): Promise<SearchResponse> {
  const signal = options.signal;
  const auth = await resolveOpenAIAuth(ctx, { signal });
  if (!auth) {
    throw new SearchTransportError(
      "OpenAI Responses",
      "auth",
      "OpenAI web search unavailable. Either:\n" +
        "  1. Use /login to Sign in with ChatGPT (OpenAI) or with a Codex subscription\n" +
        `  2. Set "openaiApiKey" in ${CONFIG_LOCATION}\n` +
        "  3. Set OPENAI_API_KEY environment variable",
    );
  }
  assertTransportRequestActive("OpenAI Responses", signal);
  return searchWithResolvedOpenAIAuth(query, options, auth);
}

function copyResolvedAuth(resolvedAuth: OpenAIResolvedAuth): OpenAIResolvedAuth {
  return {
    provider: resolvedAuth.providerId,
    providerId: resolvedAuth.providerId,
    transport: resolvedAuth.transport,
    billing: resolvedAuth.billing,
    apiKey: resolvedAuth.apiKey,
    model: resolvedAuth.model,
    headers: { ...resolvedAuth.headers },
    responsesUrl: resolvedAuth.responsesUrl,
  };
}

function openAIRequestHeaders(auth: OpenAIResolvedAuth): Record<string, string> {
  const headers = Object.assign(toRequestHeaders(auth.headers), {
    Authorization: `Bearer ${auth.apiKey}`,
    "Content-Type": "application/json",
    "OpenAI-Beta": "responses=experimental",
  });
  if (auth.transport !== "codex-subscription") return headers;
  const accountId = extractAccountId(auth.apiKey);
  if (accountId) headers["chatgpt-account-id"] = accountId;
  headers.originator = "pi";
  return headers;
}

function openAIRequestBody(query: string, options: SearchOptions, model: string) {
  return {
    model,
    instructions: buildInstructions(options),
    input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
    tools: [buildWebSearchTool(options)],
    include: ["web_search_call.action.sources"],
    store: false,
    stream: true,
    tool_choice: "required" as const,
    parallel_tool_calls: true,
  };
}

async function openAIHttpFailure(
  response: Response,
  apiKey: string,
  signal: AbortSignal | undefined,
): Promise<SearchTransportError> {
  const errorText = redactCredential(await response.text(), apiKey);
  assertTransportRequestActive("OpenAI Responses", signal);
  return new SearchTransportError(
    "OpenAI Responses",
    classifyHttpFailure(response.status),
    `OpenAI API error ${response.status}: ${errorText.slice(0, 300)}`,
    { status: response.status, retryable: response.status >= 500 || response.status === 429 },
  );
}

async function requestOpenAISearch(
  options: SearchOptions,
  auth: OpenAIResolvedAuth,
  activityId: string,
  headers: Record<string, string>,
  body: ReturnType<typeof openAIRequestBody>,
): Promise<SearchResponse> {
  const signal = options.signal;
  assertTransportRequestActive("OpenAI Responses", signal);
  const url = auth.transport === "codex-subscription" ? CODEX_RESPONSES_URL : auth.responsesUrl;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), signal])
      : AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  assertTransportRequestActive("OpenAI Responses", signal);

  if (!response.ok) {
    activityMonitor.logError(activityId, `HTTP ${response.status}`);
    throw await openAIHttpFailure(response, auth.apiKey, signal);
  }

  const parsed = await parseOpenAIResponse(response);
  assertTransportRequestActive("OpenAI Responses", signal);
  const output = Array.isArray(parsed.output) ? parsed.output : [];
  const contentParts = Array.from(messageContentParts(output));
  const answer = extractAnswer(contentParts);
  const results = extractSearchResults(contentParts, output, options.numResults);
  if (!answer && results.length === 0) {
    throw new SearchTransportError(
      "OpenAI Responses",
      "response",
      "OpenAI web_search returned no answer or sources",
    );
  }
  activityMonitor.logComplete(activityId, response.status);
  return { answer, results };
}

function openAISearchFailure(
  cause: unknown,
  signal: AbortSignal | undefined,
  apiKey: string,
  activityId: string,
): SearchTransportError {
  if (signal?.aborted) {
    activityMonitor.logComplete(activityId, 0);
    return new SearchTransportError(
      "OpenAI Responses",
      "cancelled",
      "OpenAI Responses request was cancelled",
    );
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const redactedMessage = redactCredential(message, apiKey);
  activityMonitor.logError(activityId, redactedMessage);
  if (cause instanceof SearchTransportError && redactedMessage === message) return cause;
  return new SearchTransportError(
    "OpenAI Responses",
    cause instanceof SearchTransportError ? cause.kind : "network",
    redactedMessage,
    cause instanceof SearchTransportError
      ? { status: cause.status, retryable: cause.retryable }
      : { retryable: true },
  );
}

export async function searchWithResolvedOpenAIAuth(
  query: string,
  options: SearchOptions,
  resolvedAuth: OpenAIResolvedAuth,
): Promise<SearchResponse> {
  const auth = copyResolvedAuth(resolvedAuth);
  assertTransportRequestActive("OpenAI Responses", options.signal);
  const activityId = activityMonitor.logStart({ type: "api", query });
  const headers = openAIRequestHeaders(auth);
  const body = openAIRequestBody(query, options, auth.model);
  try {
    return await requestOpenAISearch(options, auth, activityId, headers, body);
  } catch (cause) {
    throw openAISearchFailure(cause, options.signal, auth.apiKey, activityId);
  }
}
