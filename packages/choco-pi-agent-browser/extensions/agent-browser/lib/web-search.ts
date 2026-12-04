import { parseJsonValue } from "@choco-pi/shared/json";
import {
  isRuntimeRecord,
  isString,
  type RuntimeRecord,
  type RuntimeValue as HostValue,
} from "@choco-pi/shared/runtime-values";
import { arr, compile, unknown } from "@earendil-works/pi-schema";
import type { AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  getWebSearchCredentialSource,
  hasPotentialCredentialSource,
  resolvePreferredWebSearchCredential,
  resolveWebSearchCredential,
  type AgentBrowserConfigState,
  type WebSearchProvider,
} from "./config.ts";
import { hasRuntimeType, type RuntimeValue } from "./parsing.ts";
import { WEB_SEARCH_PROMPT_GUIDELINE } from "./playbook.ts";
import {
  AGENT_BROWSER_WEB_SEARCH_TOOL_NAME,
  AgentBrowserWebSearchHostParams,
  DEFAULT_SEARCH_RESULT_COUNT,
  MAX_SEARCH_RESULT_COUNT,
  type AgentBrowserWebSearchParamsInput,
  type ExaSearchType,
  type SearchFreshness,
  type WebSearchProviderParam,
  type WebSearchToolDetails,
} from "./web-search-registration.ts";

export {
  AGENT_BROWSER_WEB_SEARCH_TOOL_NAME,
  AgentBrowserWebSearchHostParams,
  AgentBrowserWebSearchParams,
  DEFAULT_SEARCH_RESULT_COUNT,
  EXA_SEARCH_TYPES,
  MAX_SEARCH_RESULT_COUNT,
  WEB_SEARCH_PROVIDER_PARAM_VALUES,
  createAgentBrowserWebSearchParamsSchema,
} from "./web-search-registration.ts";
export type {
  AgentBrowserWebSearchParamsInput,
  ExaSearchType,
  WebSearchProviderParam,
  WebSearchToolDetails,
} from "./web-search-registration.ts";

export const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
export const SEARCH_REQUEST_TIMEOUT_MS = 15_000;
export const EXA_DEEP_SEARCH_REQUEST_TIMEOUT_MS = 45_000;
export const WEB_SEARCH_MIN_REQUEST_INTERVAL_MS = 1_100;

const isSearchRowList = compile(arr(unknown())).check;

export type AgentBrowserSearchErrorKind =
  | "auth"
  | "cancelled"
  | "config"
  | "deadline"
  | "invalid-request"
  | "invalid-response"
  | "network"
  | "quota"
  | "stale-context"
  | "transient";

export class AgentBrowserSearchError extends Error {
  readonly kind: AgentBrowserSearchErrorKind;
  readonly provider?: WebSearchProvider;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(
    message: string,
    options: {
      kind: AgentBrowserSearchErrorKind;
      provider?: WebSearchProvider;
      retryable?: boolean;
      status?: number;
    },
  ) {
    super(message);
    this.name = "AgentBrowserSearchError";
    this.kind = options.kind;
    this.provider = options.provider;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export type AgentBrowserSearchBackendAvailability =
  | { status: "available" }
  | { status: "disabled"; reason: string }
  | { status: "error"; reason: string }
  | { status: "unavailable"; reason: string };

export type AgentBrowserSearchBackendRequest = WebSearchExecutionParams;

export type AgentBrowserSearchBackendResponse = NormalizedProviderResponse & {
  provider: WebSearchProvider;
};

export type AgentBrowserSearchExecutionGuard = {
  generation: number;
  isCurrent: (generation: number) => boolean;
};

export type AgentBrowserSearchBackendDescriptor = {
  capabilities: Readonly<{
    country: boolean;
    freshness: boolean;
    numResults: boolean;
    offset: boolean;
    safesearch: boolean;
    searchLang: boolean;
    searchType: boolean;
  }>;
  family: WebSearchProvider;
  id: `agent-browser.${WebSearchProvider}`;
  priority: number;
  transport: "api";
};

export const AGENT_BROWSER_SEARCH_BACKENDS = {
  brave: {
    capabilities: {
      country: true,
      freshness: true,
      numResults: true,
      offset: true,
      safesearch: true,
      searchLang: true,
      searchType: false,
    },
    family: "brave",
    id: "agent-browser.brave",
    priority: 20,
    transport: "api",
  },
  exa: {
    capabilities: {
      country: true,
      freshness: true,
      numResults: true,
      offset: true,
      safesearch: true,
      searchLang: false,
      searchType: true,
    },
    family: "exa",
    id: "agent-browser.exa",
    priority: 50,
    transport: "api",
  },
} as const satisfies Readonly<Record<WebSearchProvider, AgentBrowserSearchBackendDescriptor>>;

export type BraveWebSearchResult = {
  age?: string;
  description?: string;
  hostname?: string;
  language?: string;
  profileName?: string;
  title?: string;
  url?: string;
};

export type BraveWebSearchResponse = {
  alteredQuery?: string;
  originalQuery?: string;
  results: BraveWebSearchResult[];
};

export type ExaWebSearchResult = {
  author?: string;
  highlights?: string[];
  publishedDate?: string;
  summary?: string;
  text?: string;
  title?: string;
  url?: string;
};

export type ExaWebSearchResponse = {
  requestId?: string;
  results: ExaWebSearchResult[];
  searchType?: string;
};

export type NormalizedSearchResult = {
  title: string;
  url: string;
  description?: string;
  highlights?: string[];
  source?: string;
  age?: string;
  language?: string;
};

type WebSearchExecutionParams = {
  country?: string;
  count: number;
  freshness?: SearchFreshness;
  offset: number;
  query: string;
  safesearch?: "off" | "moderate" | "strict";
  searchLang?: string;
  searchType?: ExaSearchType;
};

type NormalizedProviderResponse = {
  extraDetails?: Pick<WebSearchToolDetails, "requestId" | "searchType">;
  results: NormalizedSearchResult[];
  returnedQuery: string;
};

export interface WebSearchProviderAdapter<Request = unknown, Response = unknown> {
  buildRequest(params: WebSearchExecutionParams): Request;
  fetchJson(request: Request, apiKey: string, signal?: AbortSignal): Promise<Response>;
  normalizeResponse(
    response: Response,
    params: WebSearchExecutionParams,
  ): NormalizedProviderResponse;
  provider: WebSearchProvider;
}

interface HtmlEntityReplacements {
  [name: string]: string;
}

const HTML_ENTITY_REPLACEMENTS: HtmlEntityReplacements = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

const HTML_TAG_NAMES_TO_STRIP = new Set([
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "audio",
  "b",
  "base",
  "blockquote",
  "body",
  "br",
  "button",
  "canvas",
  "code",
  "div",
  "em",
  "embed",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "html",
  "i",
  "iframe",
  "img",
  "input",
  "li",
  "link",
  "main",
  "mark",
  "math",
  "meta",
  "nav",
  "object",
  "ol",
  "option",
  "p",
  "pre",
  "script",
  "section",
  "select",
  "source",
  "span",
  "strong",
  "style",
  "svg",
  "table",
  "tbody",
  "td",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "video",
]);

function parseNumericEntityCodePoint(entity: string): number | undefined {
  const decimalMatch = /^#(\d+)$/.exec(entity);
  if (decimalMatch) return Number.parseInt(decimalMatch[1] ?? "", 10);
  const hexMatch = /^#x([0-9a-f]+)$/i.exec(entity);
  return hexMatch ? Number.parseInt(hexMatch[1] ?? "", 16) : undefined;
}

function decodeHtmlEntity(entity: string): string {
  const named = HTML_ENTITY_REPLACEMENTS[entity.toLowerCase()];
  if (named !== undefined) return named;
  const codePoint = parseNumericEntityCodePoint(entity);
  if (codePoint === undefined || !Number.isFinite(codePoint)) return `&${entity};`;
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return `&${entity};`;
  }
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(/&([a-z][a-z0-9]+|#\d+|#x[0-9a-f]+);/gi, (_match, entity: string) =>
    decodeHtmlEntity(entity),
  );
}

function stripDecodedHtmlTags(value: string): string {
  return value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(
      /<\/?([a-z][a-z0-9-]*)(\s[^>]*)?>/gi,
      (match, tagName: string, attributes: string | undefined) => {
        if (
          attributes ||
          match.startsWith("</") ||
          HTML_TAG_NAMES_TO_STRIP.has(tagName.toLowerCase())
        )
          return " ";
        return match;
      },
    );
}

export function cleanSearchText(value: HostValue, maxLength = 500): string | undefined {
  if (!hasRuntimeType(value, "string")) return undefined;
  const cleaned = stripDecodedHtmlTags(decodeHtmlEntities(value.replace(/<[^>]*>/g, " ")))
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function normalizeSearchUrl(value: HostValue): string | undefined {
  if (!hasRuntimeType(value, "string")) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function getHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function normalizeHighlightList(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const highlights = value
    .map((entry) => cleanSearchText(entry, 320))
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, 3);
  return highlights.length > 0 ? highlights : undefined;
}

export function normalizeBraveSearchResult(
  result: BraveWebSearchResult,
): NormalizedSearchResult | undefined {
  const title = cleanSearchText(result.title, 180);
  const url = normalizeSearchUrl(result.url);
  if (!title || !url) return undefined;
  return {
    title,
    url,
    description: cleanSearchText(result.description, 320),
    source: cleanSearchText(result.profileName, 120) ?? cleanSearchText(result.hostname, 120),
    age: cleanSearchText(result.age, 80),
    language: cleanSearchText(result.language, 40),
  };
}

export function normalizeExaSearchResult(
  result: ExaWebSearchResult,
): NormalizedSearchResult | undefined {
  const title = cleanSearchText(result.title, 180);
  const url = normalizeSearchUrl(result.url);
  if (!title || !url) return undefined;
  const highlights = normalizeHighlightList(result.highlights);
  return {
    title,
    url,
    description:
      cleanSearchText(result.summary, 320) ?? highlights?.[0] ?? cleanSearchText(result.text, 320),
    highlights,
    source: cleanSearchText(result.author, 120) ?? cleanSearchText(getHostname(url), 120),
    age: cleanSearchText(result.publishedDate, 80),
  };
}

function getProviderLabel(provider: WebSearchProvider): string {
  return provider === "exa" ? "Exa" : "Brave";
}

export function formatSearchResults(
  provider: WebSearchProvider,
  query: string,
  results: NormalizedSearchResult[],
): string {
  const providerLabel = getProviderLabel(provider);
  if (results.length === 0) {
    return `No ${providerLabel} web results found for: ${query}`;
  }
  const lines = [`${providerLabel} web search results for: ${query}`, ""];
  results.forEach((result, index) => {
    lines.push(`${index + 1}. ${result.title}`);
    lines.push(`   URL: ${result.url}`);
    if (result.source) lines.push(`   Source: ${result.source}`);
    if (result.age) lines.push(`   Age: ${result.age}`);
    if (result.description) lines.push(`   Summary: ${result.description}`);
    if (result.highlights && result.highlights.length > 1) {
      lines.push("   Highlights:");
      for (const highlight of result.highlights) lines.push(`   - ${highlight}`);
    }
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

export function buildBraveSearchUrl(params: {
  query: string;
  count: number;
  offset: number;
  country?: string;
  searchLang?: string;
  safesearch?: "off" | "moderate" | "strict";
  freshness?: SearchFreshness;
}): URL {
  const url = URL.parse(BRAVE_SEARCH_ENDPOINT);
  if (!url) throw new Error("Brave search endpoint is invalid.");
  url.searchParams.set("q", params.query);
  url.searchParams.set("count", String(params.count));
  url.searchParams.set("offset", String(params.offset));
  if (params.country) url.searchParams.set("country", params.country.toUpperCase());
  if (params.searchLang) url.searchParams.set("search_lang", params.searchLang);
  if (params.safesearch) url.searchParams.set("safesearch", params.safesearch);
  if (params.freshness) url.searchParams.set("freshness", params.freshness);
  return url;
}

const FRESHNESS_DAYS = {
  pd: 1,
  pw: 7,
  pm: 31,
  py: 365,
} satisfies Record<SearchFreshness, number>;

function getStartPublishedDate(
  freshness: SearchFreshness | undefined,
  now: () => Date,
): string | undefined {
  if (!freshness) return undefined;
  const days = FRESHNESS_DAYS[freshness];
  return new Date(now().getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export interface ExaSearchRequestBody {
  contents: { highlights: true };
  moderation?: true;
  numResults: number;
  query: string;
  startPublishedDate?: string;
  type: ExaSearchType;
  userLocation?: string;
}

export function buildExaSearchRequestBody(
  params: {
    query: string;
    count: number;
    offset: number;
    country?: string;
    safesearch?: "off" | "moderate" | "strict";
    freshness?: SearchFreshness;
    searchType?: ExaSearchType;
  },
  now: () => Date = () => new Date(),
): ExaSearchRequestBody {
  const body: ExaSearchRequestBody = {
    query: params.query,
    type: params.searchType ?? "auto",
    numResults: Math.min(params.count + params.offset, 100),
    contents: { highlights: true },
  };
  if (params.country) body.userLocation = params.country.toUpperCase();
  if (params.safesearch && params.safesearch !== "off") body.moderation = true;
  const startPublishedDate = getStartPublishedDate(params.freshness, now);
  if (startPublishedDate) body.startPublishedDate = startPublishedDate;
  return body;
}

function redactSearchSecret(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[REDACTED]") : text;
}

function abortRejection(signal: AbortSignal | undefined): Promise<never> {
  const reason: unknown = signal?.reason ?? new Error("Web search cancelled");
  return new Promise<never>(() => {
    throw reason;
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return abortRejection(signal);
  return new Promise((resolve) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timeout);
      cleanup();
      resolve(abortRejection(signal));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export class WebSearchRequestGate {
  private lastRequestStartedAt = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    now: () => number = Date.now,
    sleep: (ms: number, signal?: AbortSignal) => Promise<void> = sleepWithAbort,
  ) {
    this.now = now;
    this.sleep = sleep;
  }

  run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    const runTask = async () => {
      const elapsedMs =
        this.lastRequestStartedAt === 0
          ? WEB_SEARCH_MIN_REQUEST_INTERVAL_MS
          : this.now() - this.lastRequestStartedAt;
      const waitMs = Math.max(0, WEB_SEARCH_MIN_REQUEST_INTERVAL_MS - elapsedMs);
      if (waitMs > 0) await this.sleep(waitMs, signal);
      if (signal?.aborted) throw signal.reason ?? new Error("Web search cancelled");
      this.lastRequestStartedAt = this.now();
      return task();
    };
    const result = this.tail.then(runTask, runTask);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

function formatSearchHttpError(
  provider: WebSearchProvider,
  status: number,
  statusText: string,
  body: string,
  apiKey: string,
): string {
  const providerLabel = getProviderLabel(provider);
  const errorPreview = cleanSearchText(redactSearchSecret(body, apiKey), 300);
  if (status === 429) {
    const preview = errorPreview
      ? ` Upstream details: ${redactSearchSecret(errorPreview, apiKey)}`
      : "";
    return `${providerLabel} search rate limit exceeded (HTTP 429). Do not issue parallel or repeated agent_browser_web_search calls; use one high-signal query, inspect those results, then wait before retrying or ask the user to adjust their ${providerLabel} API plan/limits.${preview}`;
  }
  return `${providerLabel} search failed with HTTP ${status}: ${errorPreview ? redactSearchSecret(errorPreview, apiKey) : statusText}`;
}

function createSearchHttpError(options: {
  apiKey: string;
  body: string;
  provider: WebSearchProvider;
  status: number;
  statusText: string;
}): AgentBrowserSearchError {
  const { apiKey, body, provider, status, statusText } = options;
  const message = formatSearchHttpError(provider, status, statusText, body, apiKey);
  if (status === 429) {
    return new AgentBrowserSearchError(message, {
      kind: "quota",
      provider,
      retryable: false,
      status,
    });
  }
  if (status === 401 || status === 403) {
    return new AgentBrowserSearchError(message, {
      kind: "auth",
      provider,
      retryable: false,
      status,
    });
  }
  if (status === 408) {
    return new AgentBrowserSearchError(message, {
      kind: "deadline",
      provider,
      retryable: false,
      status,
    });
  }
  if (status >= 500) {
    return new AgentBrowserSearchError(message, {
      kind: "transient",
      provider,
      retryable: true,
      status,
    });
  }
  return new AgentBrowserSearchError(message, {
    kind: "invalid-request",
    provider,
    retryable: false,
    status,
  });
}

function createSearchCancellationError(
  provider: WebSearchProvider,
  message: string,
): AgentBrowserSearchError {
  return new AgentBrowserSearchError(message, {
    kind: "cancelled",
    provider,
    retryable: false,
  });
}

function assertSearchTransportCurrent(options: {
  cancelMessage: string;
  controller: AbortController;
  provider: WebSearchProvider;
  signal?: AbortSignal;
  timeoutMessage: string;
}): void {
  const { cancelMessage, controller, provider, signal, timeoutMessage } = options;
  if (signal?.aborted) throw createSearchCancellationError(provider, cancelMessage);
  if (controller.signal.aborted) {
    throw new AgentBrowserSearchError(timeoutMessage, {
      kind: "deadline",
      provider,
      retryable: false,
    });
  }
}

function createSearchNetworkError(provider: WebSearchProvider): AgentBrowserSearchError {
  return new AgentBrowserSearchError(
    `${getProviderLabel(provider)} search network request failed.`,
    {
      kind: "network",
      provider,
      retryable: true,
    },
  );
}

interface SearchTransport {
  cancelMessage: string;
  controller: AbortController;
  provider: WebSearchProvider;
  signal?: AbortSignal;
  timeoutMessage: string;
}

async function readSearchTransport<Value>(
  transport: SearchTransport,
  read: () => Promise<Value>,
): Promise<Value> {
  let value: Value;
  try {
    value = await read();
  } catch {
    assertSearchTransportCurrent(transport);
    throw createSearchNetworkError(transport.provider);
  }
  assertSearchTransportCurrent(transport);
  return value;
}

function parseSearchJson<T>(
  text: string,
  parse: (value: RuntimeValue) => T,
  invalidJsonMessage: string,
  provider: WebSearchProvider,
): T {
  try {
    const value: RuntimeValue = parseJsonValue(text);
    return parse(value);
  } catch (error) {
    throw new AgentBrowserSearchError(
      `${invalidJsonMessage}: ${error instanceof Error ? error.message : String(error)}`,
      { kind: "invalid-response", provider, retryable: true },
    );
  }
}

interface SearchJsonRequest<T> {
  apiKey: string;
  cancelMessage: string;
  init?: RequestInit;
  invalidJsonMessage: string;
  parse: (value: RuntimeValue) => T;
  provider: WebSearchProvider;
  request: string | URL;
  signal?: AbortSignal;
  timeoutMessage: string;
  timeoutMs: number;
}

async function fetchSearchJson<T>(options: SearchJsonRequest<T>): Promise<T> {
  const { cancelMessage, provider, signal, timeoutMessage } = options;
  if (signal?.aborted) throw createSearchCancellationError(provider, cancelMessage);
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new Error(timeoutMessage));
  }, options.timeoutMs);
  const abort = () => {
    controller.abort(signal?.reason ?? new Error(cancelMessage));
  };
  signal?.addEventListener("abort", abort, { once: true });
  const transport: SearchTransport = {
    cancelMessage,
    controller,
    provider,
    signal,
    timeoutMessage,
  };
  try {
    const response = await readSearchTransport(transport, () =>
      fetch(options.request, { ...options.init, signal: controller.signal }),
    );
    const text = await readSearchTransport(transport, () => response.text());
    if (!response.ok) {
      throw createSearchHttpError({
        apiKey: options.apiKey,
        body: text,
        provider,
        status: response.status,
        statusText: response.statusText,
      });
    }
    return parseSearchJson(text, options.parse, options.invalidJsonMessage, provider);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

function readSearchText(record: RuntimeRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return isString(value) ? value : undefined;
}

function readSearchRows(record: RuntimeRecord | undefined, key: string): RuntimeRecord[] {
  const rows = record?.[key];
  return isSearchRowList(rows) ? rows.filter(isRuntimeRecord) : [];
}

function readSearchSection(record: RuntimeRecord, key: string): RuntimeRecord | undefined {
  const section = record[key];
  return isRuntimeRecord(section) ? section : undefined;
}

function readSearchTextList(record: RuntimeRecord, key: string): string[] | undefined {
  const list = record[key];
  return isSearchRowList(list) ? list.filter(isString) : undefined;
}

function parseBraveSearchResult(row: RuntimeRecord): BraveWebSearchResult {
  return {
    age: readSearchText(row, "age"),
    description: readSearchText(row, "description"),
    hostname: readSearchText(readSearchSection(row, "meta_url"), "hostname"),
    language: readSearchText(row, "language"),
    profileName: readSearchText(readSearchSection(row, "profile"), "name"),
    title: readSearchText(row, "title"),
    url: readSearchText(row, "url"),
  };
}

function parseBraveSearchResponse(value: RuntimeValue): BraveWebSearchResponse {
  if (!isRuntimeRecord(value)) return { results: [] };
  const query = readSearchSection(value, "query");
  return {
    alteredQuery: readSearchText(query, "altered"),
    originalQuery: readSearchText(query, "original"),
    results: readSearchRows(readSearchSection(value, "web"), "results").map(parseBraveSearchResult),
  };
}

function parseExaSearchResult(row: RuntimeRecord): ExaWebSearchResult {
  return {
    author: readSearchText(row, "author"),
    highlights: readSearchTextList(row, "highlights"),
    publishedDate: readSearchText(row, "publishedDate"),
    summary: readSearchText(row, "summary"),
    text: readSearchText(row, "text"),
    title: readSearchText(row, "title"),
    url: readSearchText(row, "url"),
  };
}

function parseExaSearchResponse(value: RuntimeValue): ExaWebSearchResponse {
  if (!isRuntimeRecord(value)) return { results: [] };
  return {
    requestId: readSearchText(value, "requestId"),
    results: readSearchRows(value, "results").map(parseExaSearchResult),
    searchType: readSearchText(value, "searchType"),
  };
}

export async function fetchBraveSearchJson(
  url: URL,
  apiKey: string,
  signal?: AbortSignal,
): Promise<BraveWebSearchResponse> {
  return fetchSearchJson<BraveWebSearchResponse>({
    apiKey,
    cancelMessage: "Brave search cancelled",
    init: {
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": apiKey,
      },
    },
    invalidJsonMessage: "Brave search returned invalid JSON",
    parse: parseBraveSearchResponse,
    provider: "brave",
    request: url,
    signal,
    timeoutMessage: "Brave search timed out",
    timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
  });
}

function getExaRequestTimeoutMs(searchType: ExaSearchType | undefined): number {
  return searchType?.startsWith("deep")
    ? EXA_DEEP_SEARCH_REQUEST_TIMEOUT_MS
    : SEARCH_REQUEST_TIMEOUT_MS;
}

export async function fetchExaSearchJson(
  body: ExaSearchRequestBody,
  apiKey: string,
  signal?: AbortSignal,
  timeoutMs = SEARCH_REQUEST_TIMEOUT_MS,
): Promise<ExaWebSearchResponse> {
  return fetchSearchJson<ExaWebSearchResponse>({
    apiKey,
    cancelMessage: "Exa search cancelled",
    init: {
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      },
      method: "POST",
    },
    invalidJsonMessage: "Exa search returned invalid JSON",
    parse: parseExaSearchResponse,
    provider: "exa",
    request: EXA_SEARCH_ENDPOINT,
    signal,
    timeoutMessage: "Exa search timed out",
    timeoutMs,
  });
}

const BRAVE_WEB_SEARCH_ADAPTER: WebSearchProviderAdapter<URL, BraveWebSearchResponse> = {
  provider: "brave",
  buildRequest(params) {
    return buildBraveSearchUrl({
      query: params.query,
      count: params.count,
      offset: params.offset,
      country: params.country,
      searchLang: params.searchLang,
      safesearch: params.safesearch,
      freshness: params.freshness,
    });
  },
  fetchJson(request, apiKey, signal) {
    return fetchBraveSearchJson(request, apiKey, signal);
  },
  normalizeResponse(response, params) {
    return {
      results: response.results
        .map(normalizeBraveSearchResult)
        .filter((result): result is NormalizedSearchResult => Boolean(result)),
      returnedQuery:
        cleanSearchText(response.alteredQuery, 300) ??
        cleanSearchText(response.originalQuery, 300) ??
        params.query,
    };
  },
};

type ExaSearchRequest = {
  body: ExaSearchRequestBody;
  timeoutMs: number;
};

const EXA_WEB_SEARCH_ADAPTER: WebSearchProviderAdapter<ExaSearchRequest, ExaWebSearchResponse> = {
  provider: "exa",
  buildRequest(params) {
    const searchType = params.searchType ?? "auto";
    return {
      body: buildExaSearchRequestBody({
        query: params.query,
        count: params.count,
        offset: params.offset,
        country: params.country,
        safesearch: params.safesearch,
        freshness: params.freshness,
        searchType,
      }),
      timeoutMs: getExaRequestTimeoutMs(searchType),
    };
  },
  fetchJson(request, apiKey, signal) {
    return fetchExaSearchJson(request.body, apiKey, signal, request.timeoutMs);
  },
  normalizeResponse(response, params) {
    const searchType = params.searchType ?? "auto";
    return {
      extraDetails: {
        requestId: cleanSearchText(response.requestId, 120),
        searchType: cleanSearchText(response.searchType, 80) ?? searchType,
      },
      results: response.results
        .map(normalizeExaSearchResult)
        .filter((result): result is NormalizedSearchResult => Boolean(result))
        .slice(params.offset, params.offset + params.count),
      returnedQuery: params.query,
    };
  },
};

export const WEB_SEARCH_PROVIDER_ADAPTERS = {
  exa: EXA_WEB_SEARCH_ADAPTER,
  brave: BRAVE_WEB_SEARCH_ADAPTER,
} satisfies Readonly<Record<WebSearchProvider, WebSearchProviderAdapter>>;

export function getWebSearchProviderAdapter(provider: WebSearchProvider): WebSearchProviderAdapter {
  return WEB_SEARCH_PROVIDER_ADAPTERS[provider];
}

export function getAgentBrowserSearchBackendAvailability(
  state: AgentBrowserConfigState,
  provider: WebSearchProvider,
  env: NodeJS.ProcessEnv = process.env,
): AgentBrowserSearchBackendAvailability {
  if (state.errors.length > 0) {
    return { status: "error", reason: state.errors.join("; ") };
  }
  if (!state.webSearchEnabled) {
    return { status: "disabled", reason: "Web search is disabled by agent-browser config." };
  }
  const source = getWebSearchCredentialSource(state, provider);
  if (!hasPotentialCredentialSource(source, env)) {
    return {
      status: "unavailable",
      reason: `${getProviderLabel(provider)} credentials are not configured.`,
    };
  }
  return { status: "available" };
}

function assertBackendRequestSupported(
  provider: WebSearchProvider,
  request: AgentBrowserSearchBackendRequest,
): void {
  if (provider === "brave" && request.searchType && request.searchType !== "auto") {
    throw new AgentBrowserSearchError("Brave search does not support the Exa searchType option.", {
      kind: "invalid-request",
      provider,
    });
  }
  if (provider === "exa" && request.searchLang) {
    throw new AgentBrowserSearchError("Exa search does not support the searchLang option.", {
      kind: "invalid-request",
      provider,
    });
  }
}

function assertExecutionCurrent(
  provider: WebSearchProvider,
  signal: AbortSignal | undefined,
  guard: AgentBrowserSearchExecutionGuard | undefined,
): void {
  if (signal?.aborted) {
    throw new AgentBrowserSearchError("Web search cancelled.", {
      kind: "cancelled",
      provider,
    });
  }
  if (guard && !guard.isCurrent(guard.generation)) {
    throw new AgentBrowserSearchError("Web search session is stale.", {
      kind: "stale-context",
      provider,
    });
  }
}

export async function executeAgentBrowserSearchBackend(options: {
  configState: AgentBrowserConfigState;
  env?: NodeJS.ProcessEnv;
  guard?: AgentBrowserSearchExecutionGuard;
  provider: WebSearchProvider;
  request: AgentBrowserSearchBackendRequest;
  requestGate: WebSearchRequestGate;
  signal?: AbortSignal;
}): Promise<AgentBrowserSearchBackendResponse> {
  const { configState, env, guard, provider, request, requestGate, signal } = options;
  assertExecutionCurrent(provider, signal, guard);
  const availability = getAgentBrowserSearchBackendAvailability(configState, provider, env);
  if (availability.status !== "available") {
    const kind = availability.status === "unavailable" ? "auth" : "config";
    throw new AgentBrowserSearchError(availability.reason, { kind, provider });
  }
  assertBackendRequestSupported(provider, request);
  const credential = await resolveWebSearchCredential(configState, provider, { env, signal });
  assertExecutionCurrent(provider, signal, guard);
  if (!credential) {
    throw new AgentBrowserSearchError(
      `${getProviderLabel(provider)} credentials did not resolve.`,
      {
        kind: "auth",
        provider,
      },
    );
  }
  const adapter = getWebSearchProviderAdapter(provider);
  const builtRequest = adapter.buildRequest(request);
  let response: unknown;
  try {
    response = await requestGate.run(signal, () =>
      adapter.fetchJson(builtRequest, credential.value, signal),
    );
  } catch (error) {
    if (signal?.aborted) throw createSearchCancellationError(provider, "Web search cancelled.");
    throw error;
  }
  assertExecutionCurrent(provider, signal, guard);
  return { provider, ...adapter.normalizeResponse(response, request) };
}

function buildMissingCredentialError(provider: WebSearchProviderParam): string {
  if (provider === "brave")
    return "agent_browser_web_search provider brave was requested but no BRAVE_API_KEY/config credential resolved.";
  if (provider === "exa")
    return "agent_browser_web_search provider exa was requested but no EXA_API_KEY/config credential resolved.";
  return "No Exa or Brave web search credential resolved. Configure webSearch.exaApiKey or webSearch.braveApiKey, or load EXA_API_KEY/BRAVE_API_KEY in the runtime environment.";
}

type LoadWebSearchConfigState = (ctx: {
  cwd: string;
  isProjectTrusted?: () => boolean;
}) => Promise<AgentBrowserConfigState>;

interface WebSearchToolRuntime {
  configState: AgentBrowserConfigState;
  loadConfigState?: LoadWebSearchConfigState;
  requestGate: WebSearchRequestGate;
}

const WEB_SEARCH_TOOL_PROMPT_GUIDELINES = [
  WEB_SEARCH_PROMPT_GUIDELINE,
  "agent_browser_web_search chooses Exa or Brave from configured keys; when both are available, Exa is preferred by default unless webSearch.preferredProvider says otherwise. Use provider only when the user/config calls for a specific provider.",
  "Prefer agent_browser_web_search over opening or typing into public search engine result pages with agent_browser when a quick result list is enough; browser-automated search forms are often anti-bot/CAPTCHA-gated, and this tool is the fallback for discovery rather than a CAPTCHA bypass.",
  "Do not issue parallel or repeated agent_browser_web_search calls; use one high-signal query, inspect the results, then only run a focused follow-up if needed. If the provider returns HTTP 429, stop searching and tell the user the API plan/rate limit needs time or a plan change.",
  "After using agent_browser_web_search, cite result URLs in the final answer when web evidence informed the answer.",
];

function buildWebSearchExecutionParams(
  params: AgentBrowserWebSearchParamsInput,
): WebSearchExecutionParams {
  return {
    country: params.country,
    count: Math.min(
      Math.max(params.count ?? DEFAULT_SEARCH_RESULT_COUNT, 1),
      MAX_SEARCH_RESULT_COUNT,
    ),
    freshness: params.freshness,
    offset: Math.max(params.offset ?? 0, 0),
    query: params.query.trim(),
    safesearch: params.safesearch,
    searchLang: params.search_lang,
    searchType: params.search_type ?? "auto",
  };
}

function throwIfWebSearchCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Web search cancelled");
}

function assertWebSearchUsable(configState: AgentBrowserConfigState, query: string): void {
  if (configState.errors.length > 0) {
    throw new Error(`agent_browser_web_search config is invalid: ${configState.errors.join("; ")}`);
  }
  if (!configState.webSearchEnabled) {
    throw new Error("agent_browser_web_search is disabled by pi-agent-browser-native config.");
  }
  if (!query) throw new Error("query must not be blank");
}

function buildWebSearchToolResult(
  provider: WebSearchProvider,
  normalized: NormalizedProviderResponse,
  executionParams: WebSearchExecutionParams,
) {
  const details: WebSearchToolDetails = {
    provider,
    query: executionParams.query,
    returnedQuery: normalized.returnedQuery,
    count: executionParams.count,
    offset: executionParams.offset,
    ...normalized.extraDetails,
    fetchedAt: new Date().toISOString(),
    results: normalized.results,
  };
  return {
    content: [
      {
        type: "text" as const,
        text: formatSearchResults(provider, normalized.returnedQuery, normalized.results),
      },
    ],
    details,
  };
}

async function executeAgentBrowserWebSearch(
  runtime: WebSearchToolRuntime,
  params: AgentBrowserWebSearchParamsInput,
  signal: AbortSignal | undefined,
  context: ExtensionContext | undefined,
) {
  const requestedProvider: WebSearchProviderParam = params.provider ?? "auto";
  const executionParams = buildWebSearchExecutionParams(params);
  const runtimeConfigState =
    context && runtime.loadConfigState
      ? await runtime.loadConfigState(context)
      : runtime.configState;
  throwIfWebSearchCancelled(signal);
  assertWebSearchUsable(runtimeConfigState, executionParams.query);
  const resolved = await resolvePreferredWebSearchCredential(runtimeConfigState, {
    provider: requestedProvider,
    signal,
  });
  throwIfWebSearchCancelled(signal);
  if (!resolved) throw new Error(buildMissingCredentialError(requestedProvider));
  const adapter = getWebSearchProviderAdapter(resolved.provider);
  const request = adapter.buildRequest(executionParams);
  const data = await runtime.requestGate.run(signal, () =>
    adapter.fetchJson(request, resolved.credential.value, signal),
  );
  throwIfWebSearchCancelled(signal);
  const normalized = adapter.normalizeResponse(data, executionParams);
  return buildWebSearchToolResult(adapter.provider, normalized, executionParams);
}

export function createAgentBrowserWebSearchTool(
  configState: AgentBrowserConfigState,
  options: { loadConfigState?: LoadWebSearchConfigState } = {},
) {
  const runtime: WebSearchToolRuntime = {
    configState,
    loadConfigState: options.loadConfigState,
    requestGate: new WebSearchRequestGate(),
  };
  return {
    name: AGENT_BROWSER_WEB_SEARCH_TOOL_NAME,
    label: "Search the web with Agent Browser",
    description: `Search the web with Exa or Brave when configured. Returns up to ${MAX_SEARCH_RESULT_COUNT} concise web results.`,
    promptSnippet: "Search the live web with Exa or Brave for current or external information.",
    promptGuidelines: WEB_SEARCH_TOOL_PROMPT_GUIDELINES,
    parameters: AgentBrowserWebSearchHostParams,
    async execute(
      _toolCallId: string,
      params: AgentBrowserWebSearchParamsInput,
      signal?: AbortSignal,
      _onUpdate?: AgentToolUpdateCallback<WebSearchToolDetails>,
      ctx?: ExtensionContext,
    ) {
      return executeAgentBrowserWebSearch(runtime, params, signal, ctx);
    },
  };
}
