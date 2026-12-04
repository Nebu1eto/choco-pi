import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import {
  arr,
  compile,
  lit,
  num,
  obj,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import {
  registerSearchAdapter,
  SearchError,
  type JsonValue,
  type SearchAdapter,
  type SearchAdapterContext,
  type SearchAdapterResponse,
  type SearchAvailability,
  type SearchBilling,
  type SearchErrorKind,
  type SearchErrorOptions,
  type SearchRequest,
  type SearchResult,
  type SearchScope,
} from "../../../packages/choco-pi-web-search/index.ts";

export const XAI_SEARCH_ADAPTER_ID = "xai.responses";
export const XAI_SEARCH_TRANSPORT = "responses";
export const XAI_PROVIDER_ID = "xai";
export const XAI_DEFAULT_BASE_URL = "https://api.x.ai/v1";
export const XAI_SEARCH_MODEL = "grok-4.3";
export const XAI_SEARCH_TIMEOUT_MS = 60_000;
const XAI_MAX_DOMAINS = 5;
const XAI_DEFAULT_RESULT_LIMIT = 20;
const XAI_MAX_OUTPUT_TOKENS = 8192;
const MAX_ERROR_BODY_CHARS = 300;

export type XaiResolvedAuth =
  | { ok: true; apiKey?: string; headers?: ProviderHeaders; baseUrl?: string }
  | { ok: false; error: string };

export interface XaiModelRegistry {
  getProviderAuthStatus(provider: string): { configured: boolean };
  find(provider: string, modelId: string): Model<Api> | undefined;
  getAll(): Model<Api>[];
  getApiKeyAndHeaders(model: Model<Api>): Promise<XaiResolvedAuth>;
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
  isUsingOAuth(model: Model<Api>): boolean;
}

export type XaiFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface XaiSearchAdapterOptions {
  fetch?: XaiFetch;
  timeoutMs?: number;
  getRegistry?: (context: SearchAdapterContext) => XaiModelRegistry | undefined;
}

interface XaiAttemptSnapshot {
  model: Model<Api> | undefined;
  billing: SearchBilling;
}

const AnnotationSchema = obj(
  {
    type: lit("url_citation"),
    url: str({ minLength: 1 }),
    title: opt(str()),
    start_index: opt(num()),
    end_index: opt(num()),
  },
  { open: true },
);
const OutputTextSchema = obj(
  {
    type: str(),
    text: str(),
    annotations: opt(arr(unknown())),
  },
  { open: true },
);
const MessageItemSchema = obj(
  {
    type: lit("message"),
    content: arr(unknown()),
  },
  { open: true },
);
const SourceSchema = obj(
  {
    url: str({ minLength: 1 }),
    title: opt(str()),
  },
  { open: true },
);
const WebSearchCallSchema = obj(
  {
    type: lit("web_search_call"),
    action: opt(obj({ sources: opt(arr(unknown())) }, { open: true })),
  },
  { open: true },
);
const XaiResponseSchema = obj(
  {
    id: opt(str()),
    status: opt(str()),
    output: arr(obj({ type: str() }, { open: true })),
    citations: opt(arr(unknown())),
  },
  { open: true },
);
const CitationUrlSchema = str({ minLength: 1 });
const isXaiResponse = compile(XaiResponseSchema).check;
const isMessageItem = compile(MessageItemSchema).check;
const isOutputText = compile(OutputTextSchema).check;
const isAnnotation = compile(AnnotationSchema).check;
const isWebSearchCall = compile(WebSearchCallSchema).check;
const isSource = compile(SourceSchema).check;
const isCitationUrl = compile(CitationUrlSchema).check;

function errorOptions(extra: SearchErrorOptions = {}): SearchErrorOptions {
  return {
    family: "xai",
    adapterId: XAI_SEARCH_ADAPTER_ID,
    transport: XAI_SEARCH_TRANSPORT,
    ...extra,
  };
}

function xaiError(
  kind: SearchErrorKind,
  message: string,
  extra: SearchErrorOptions = {},
): SearchError {
  return new SearchError(kind, message, errorOptions(extra));
}

function isCurrent(context: SearchAdapterContext, generation: number): boolean {
  return context.session.active && context.session.generation === generation;
}

function assertCurrent(context: SearchAdapterContext, generation: number): void {
  if (!isCurrent(context, generation)) {
    throw xaiError("stale-context", "xAI search session changed while the request was running");
  }
  if (context.signal.aborted) throw xaiError("cancelled", "xAI search was cancelled");
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

function defaultRegistry(context: SearchAdapterContext): XaiModelRegistry | undefined {
  return context.context?.modelRegistry;
}

function preferredModelId(modelId: string | undefined): string {
  const trimmed = modelId?.trim();
  return trimmed === undefined || trimmed === "" ? XAI_SEARCH_MODEL : trimmed;
}

function findSearchModel(registry: XaiModelRegistry, modelId?: string): Model<Api> | undefined {
  const preferredId = preferredModelId(modelId);
  return (
    registry.find(XAI_PROVIDER_ID, preferredId) ??
    registry.find(XAI_PROVIDER_ID, XAI_SEARCH_MODEL) ??
    registry.getAll().find((model) => model.provider === XAI_PROVIDER_ID)
  );
}

function billingFor(registry: XaiModelRegistry, model: Model<Api> | undefined): SearchBilling {
  if (!model) return "unknown";
  return registry.isUsingOAuth(model) ? "subscription" : "api";
}

function queriesFor(request: SearchRequest): string[] {
  if (request.queries?.length) return request.queries;
  if (request.query) return [request.query];
  throw xaiError("invalid-request", "xAI search requires a query");
}

interface XaiDomainFilters {
  allowed_domains?: string[];
  excluded_domains?: string[];
}

export function buildXaiDomainFilters(
  domainFilter: readonly string[] | undefined,
): XaiDomainFilters | undefined {
  if (!domainFilter?.length) return undefined;
  const allowed: string[] = [];
  const excluded: string[] = [];
  for (const raw of domainFilter) {
    const negative = raw.startsWith("-");
    const domain = (negative ? raw.slice(1) : raw).toLowerCase();
    const target = negative ? excluded : allowed;
    if (!target.includes(domain)) target.push(domain);
  }
  if (allowed.length > 0 && excluded.length > 0) {
    throw xaiError(
      "capability",
      "xAI web search cannot combine allowed and excluded domains in one request",
      { retryable: true },
    );
  }
  const list = allowed.length > 0 ? allowed : excluded;
  if (list.length > XAI_MAX_DOMAINS) {
    throw xaiError(
      "capability",
      `xAI web search accepts at most ${XAI_MAX_DOMAINS} domains per filter`,
      { retryable: true },
    );
  }
  return allowed.length > 0 ? { allowed_domains: allowed } : { excluded_domains: excluded };
}

function instructionsFor(request: SearchRequest): string {
  const lines = [
    "Search the web and answer concisely, grounded only in the web results.",
    "Cite sources inline.",
  ];
  if (request.numResults !== undefined) {
    lines.push(
      `Prefer around ${Math.min(request.numResults, XAI_DEFAULT_RESULT_LIMIT)} distinct sources.`,
    );
  }
  return lines.join(" ");
}

export function buildXaiRequestBody(query: string, request: SearchRequest, modelId?: string) {
  const filters = buildXaiDomainFilters(request.domainFilter);
  const tool = filters ? { type: "web_search", filters } : { type: "web_search" };
  return {
    model: preferredModelId(modelId),
    input: [
      { role: "system", content: instructionsFor(request) },
      { role: "user", content: query },
    ],
    tools: [tool],
    store: false,
    stream: false,
    max_output_tokens: XAI_MAX_OUTPUT_TOKENS,
  };
}

function responsesUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (cause) {
    throw xaiError("config", "xAI provider base URL is not a valid absolute URL", { cause });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw xaiError("config", "xAI provider base URL must use http or https");
  }
  return `${parsed.toString().replace(/\/+$/, "")}/responses`;
}

function requestHeaders(apiKey: string, headers: ProviderHeaders | undefined): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value !== null) result.set(name, value);
  }
  result.set("Authorization", `Bearer ${apiKey}`);
  result.set("Content-Type", "application/json");
  return result;
}

interface XaiHttpFailure {
  kind: SearchErrorKind;
  retryable: boolean;
}

function httpErrorKind(status: number): XaiHttpFailure {
  let failure: XaiHttpFailure = { kind: "invalid-request", retryable: false };
  if (status === 401 || status === 403) failure = { kind: "auth", retryable: false };
  else if (status === 429) failure = { kind: "quota", retryable: true };
  else if (status === 408 || status >= 500) failure = { kind: "transient", retryable: true };
  return failure;
}

function displayTitle(title: string | undefined, url: string): string {
  if (title?.trim() && !/^\d+$/.test(title.trim())) return title.trim();
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function snippetAround(text: string, start: number | undefined, end: number | undefined): string {
  if (start === undefined || end === undefined || !text) return "";
  const snippet = text
    .slice(Math.max(0, start - 150), Math.min(text.length, end + 50))
    .replace(/\[\[(\d+)\]\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return snippet.length > 300 ? `${snippet.slice(0, 297)}...` : snippet;
}

interface ParsedXaiResponse {
  id: string | undefined;
  status: string | undefined;
  answer: string;
  results: SearchResult[];
}

type XaiResponse = Static<typeof XaiResponseSchema>;

type ResultCollector = { results: SearchResult[]; seen: Set<string> };

function addResult(
  collector: ResultCollector,
  url: string,
  title: string | undefined,
  snippet: string,
): void {
  if (collector.seen.has(url)) return;
  collector.seen.add(url);
  collector.results.push({ title: displayTitle(title, url), url, snippet });
}

function readXaiResponse(text: string, status: number | undefined): XaiResponse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw xaiError("invalid-response", "xAI Responses API returned invalid JSON", {
      status,
      retryable: true,
    });
  }
  if (!isXaiResponse(value)) {
    throw xaiError("invalid-response", "xAI Responses API returned an unexpected payload", {
      status,
      retryable: true,
    });
  }
  return value;
}

function collectMessage(
  item: Static<typeof MessageItemSchema>,
  answers: string[],
  collector: ResultCollector,
): void {
  for (const part of item.content) {
    if (!isOutputText(part)) continue;
    if (part.text.trim()) answers.push(part.text);
    for (const annotation of part.annotations ?? []) {
      if (!isAnnotation(annotation)) continue;
      addResult(
        collector,
        annotation.url,
        annotation.title,
        snippetAround(part.text, annotation.start_index, annotation.end_index),
      );
    }
  }
}

function collectSearchCall(
  item: Static<typeof WebSearchCallSchema>,
  collector: ResultCollector,
): void {
  for (const source of item.action?.sources ?? []) {
    if (isSource(source)) addResult(collector, source.url, source.title, "");
  }
}

export function parseXaiResponse(text: string, status?: number): ParsedXaiResponse {
  const value = readXaiResponse(text, status);
  const collector: ResultCollector = { results: [], seen: new Set() };
  const answers: string[] = [];
  for (const item of value.output) {
    if (isMessageItem(item)) collectMessage(item, answers, collector);
    else if (isWebSearchCall(item)) collectSearchCall(item, collector);
  }
  for (const citation of value.citations ?? []) {
    if (isCitationUrl(citation) && citation.trim())
      addResult(collector, citation.trim(), undefined, "");
  }
  return {
    id: value.id,
    status: value.status,
    answer: answers.join("\n").trim(),
    results: collector.results,
  };
}

interface XaiCallAuth {
  apiKey: string;
  headers: ProviderHeaders | undefined;
  url: string;
}

async function resolveCallAuth(
  registry: XaiModelRegistry,
  model: Model<Api> | undefined,
  context: SearchAdapterContext,
  generation: number,
): Promise<XaiCallAuth> {
  let resolved: XaiResolvedAuth;
  try {
    if (model) {
      resolved = await registry.getApiKeyAndHeaders(model);
    } else {
      const apiKey = await registry.getApiKeyForProvider(XAI_PROVIDER_ID);
      resolved = apiKey ? { ok: true, apiKey } : { ok: false, error: "no credential" };
    }
  } catch (cause) {
    assertCurrent(context, generation);
    throw xaiError("auth", "Failed to resolve xAI credentials from the Pi model registry", {
      cause,
    });
  }
  assertCurrent(context, generation);
  if (!resolved.ok || !resolved.apiKey) {
    throw xaiError(
      "auth",
      "xAI credentials could not be resolved; run /login for xAI or set XAI_API_KEY",
    );
  }
  const baseUrl = resolved.baseUrl ?? model?.baseUrl ?? XAI_DEFAULT_BASE_URL;
  return {
    apiKey: resolved.apiKey,
    headers: resolved.headers,
    url: responsesUrl(baseUrl),
  };
}

async function callXai(
  fetchImpl: XaiFetch,
  auth: XaiCallAuth,
  query: string,
  request: SearchRequest,
  context: SearchAdapterContext,
  generation: number,
  timeoutMs: number,
): Promise<ParsedXaiResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const body = JSON.stringify(buildXaiRequestBody(query, request, context.targetModel));
  let response: Response;
  try {
    response = await fetchImpl(auth.url, {
      method: "POST",
      headers: requestHeaders(auth.apiKey, auth.headers),
      body,
      signal: AbortSignal.any([context.signal, timeout]),
    });
  } catch (cause) {
    assertCurrent(context, generation);
    if (timeout.aborted) {
      throw xaiError("deadline", `xAI search timed out after ${timeoutMs}ms`, {
        deadlineKind: "attempt",
        retryable: true,
      });
    }
    const message = cause instanceof Error ? redact(cause.message, auth.apiKey) : "request failed";
    throw xaiError("network", `xAI request failed: ${message}`, {
      retryable: true,
    });
  }
  assertCurrent(context, generation);
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    assertCurrent(context, generation);
    if (timeout.aborted) {
      throw xaiError("deadline", `xAI search timed out after ${timeoutMs}ms`, {
        deadlineKind: "attempt",
        retryable: true,
      });
    }
    const message = cause instanceof Error ? redact(cause.message, auth.apiKey) : "read failed";
    throw xaiError("network", `xAI response could not be read: ${message}`, {
      retryable: true,
    });
  }
  assertCurrent(context, generation);
  if (!response.ok) {
    const { kind, retryable } = httpErrorKind(response.status);
    const detail = redact(text, auth.apiKey)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_ERROR_BODY_CHARS);
    throw xaiError(
      kind,
      `xAI Responses API error ${response.status}${detail ? `: ${detail}` : ""}`,
      {
        status: response.status,
        retryable,
      },
    );
  }
  const result = parseXaiResponse(text, response.status);
  if (result.status === "failed") {
    throw xaiError("transient", "xAI Responses API reported a failed response", {
      status: response.status,
      retryable: true,
    });
  }
  if (!result.answer && result.results.length === 0) {
    throw xaiError("invalid-response", "xAI web search returned no answer or citations", {
      status: response.status,
      retryable: true,
    });
  }
  return result;
}

type XaiAdapterRuntime = {
  fetchImpl: XaiFetch;
  timeoutMs: number;
  getRegistry: NonNullable<XaiSearchAdapterOptions["getRegistry"]>;
  snapshots: WeakMap<SearchAdapterContext, XaiAttemptSnapshot>;
};

type XaiSearchTotals = {
  answers: string[];
  results: SearchResult[];
  seen: Set<string>;
  responseIds: JsonValue[];
  warnings: string[];
};

function unavailable(reason: string): SearchAvailability {
  return { status: "unavailable", reason, transport: XAI_SEARCH_TRANSPORT };
}

function registryFor(
  runtime: XaiAdapterRuntime,
  context: SearchAdapterContext,
  generation: number,
): XaiModelRegistry | undefined {
  try {
    return runtime.getRegistry(context);
  } catch (cause) {
    assertCurrent(context, generation);
    throw xaiError("config", "Pi model registry is unavailable for xAI search", { cause });
  }
}

function xaiAvailability(
  runtime: XaiAdapterRuntime,
  context: SearchAdapterContext,
): SearchAvailability {
  const generation = context.generation;
  assertCurrent(context, generation);
  const registry = registryFor(runtime, context, generation);
  if (!registry) return unavailable("xAI search requires a Pi host context with a model registry");
  let configured: boolean;
  let model: Model<Api> | undefined;
  let billing: SearchBilling;
  try {
    configured = registry.getProviderAuthStatus(XAI_PROVIDER_ID).configured;
    model = configured ? findSearchModel(registry, context.targetModel) : undefined;
    billing = configured ? billingFor(registry, model) : "api";
  } catch (cause) {
    assertCurrent(context, generation);
    const message = cause instanceof Error ? cause.message : "registry lookup failed";
    return unavailable(`xAI provider status could not be read: ${message}`);
  }
  if (!configured) {
    return unavailable("xAI provider is not configured; run /login for xAI or set XAI_API_KEY");
  }
  runtime.snapshots.set(context, { model, billing });
  return { status: "available", transport: XAI_SEARCH_TRANSPORT, billing };
}

function absorbParsed(
  totals: XaiSearchTotals,
  parsed: ParsedXaiResponse,
  query: string,
  multiQuery: boolean,
): void {
  if (parsed.id) totals.responseIds.push(parsed.id);
  if (parsed.status === "incomplete") {
    totals.warnings.push("xAI returned an incomplete response; the answer may be truncated.");
  }
  if (parsed.answer)
    totals.answers.push(multiQuery ? `## ${query}\n\n${parsed.answer}` : parsed.answer);
  for (const result of parsed.results) {
    if (totals.seen.has(result.url)) continue;
    totals.seen.add(result.url);
    totals.results.push(result);
  }
}

function searchResponse(totals: XaiSearchTotals, request: SearchRequest): SearchAdapterResponse {
  const limit = request.numResults ?? XAI_DEFAULT_RESULT_LIMIT;
  if (totals.results.length > limit) {
    totals.warnings.push(`xAI returned ${totals.results.length} sources; limited to ${limit}.`);
  }
  const response: SearchAdapterResponse = {
    answer: totals.answers.join("\n\n"),
    results: totals.results.slice(0, limit),
    native: {
      backend: XAI_SEARCH_ADAPTER_ID,
      model: XAI_SEARCH_MODEL,
      responseIds: totals.responseIds,
    },
  };
  if (totals.warnings.length > 0) response.warnings = totals.warnings;
  return response;
}

async function executeXaiSearch(
  runtime: XaiAdapterRuntime,
  request: SearchRequest,
  context: SearchAdapterContext,
): Promise<SearchAdapterResponse> {
  const generation = context.generation;
  assertCurrent(context, generation);
  const queries = queriesFor(request);
  buildXaiDomainFilters(request.domainFilter);
  const registry = registryFor(runtime, context, generation);
  if (!registry) {
    throw xaiError("config", "xAI search requires a Pi host context with a model registry");
  }
  const snapshot = runtime.snapshots.get(context) ?? {
    model: findSearchModel(registry, context.targetModel),
    billing: "unknown",
  };
  const auth = await resolveCallAuth(registry, snapshot.model, context, generation);
  const totals: XaiSearchTotals = {
    answers: [],
    results: [],
    seen: new Set(),
    responseIds: [],
    warnings: [],
  };
  for (const query of queries) {
    const parsed = await callXai(
      runtime.fetchImpl,
      auth,
      query,
      request,
      context,
      generation,
      runtime.timeoutMs,
    );
    absorbParsed(totals, parsed, query, queries.length > 1);
  }
  return searchResponse(totals, request);
}

export function createXaiSearchAdapter(options: XaiSearchAdapterOptions = {}): SearchAdapter {
  const runtime: XaiAdapterRuntime = {
    fetchImpl: options.fetch ?? ((url, init) => fetch(url, init)),
    timeoutMs: options.timeoutMs ?? XAI_SEARCH_TIMEOUT_MS,
    getRegistry: options.getRegistry ?? defaultRegistry,
    snapshots: new WeakMap(),
  };
  return {
    id: XAI_SEARCH_ADAPTER_ID,
    family: "xai",
    transport: XAI_SEARCH_TRANSPORT,
    billing: "api",
    explicitOnly: true,
    capabilities: {
      actions: ["search"],
      constraints: {
        numResults: true,
        domainFilter: true,
        domainExclusions: true,
      },
    },
    availability: (context) => xaiAvailability(runtime, context),
    execute: (request, context) => executeXaiSearch(runtime, request, context),
  };
}

export function registerXaiSearchAdapter(
  scope: SearchScope,
  options: XaiSearchAdapterOptions = {},
): () => void {
  return registerSearchAdapter(scope, createXaiSearchAdapter(options));
}

export interface XaiRegistrationGate {
  sync(registry: Pick<XaiModelRegistry, "getProviderAuthStatus"> | undefined): boolean;
  dispose(): void;
}

export function createXaiRegistrationGate(
  scope: SearchScope,
  options: XaiSearchAdapterOptions = {},
): XaiRegistrationGate {
  let unregister: (() => void) | undefined;
  const dispose = () => {
    unregister?.();
    unregister = undefined;
  };
  return {
    sync(registry) {
      let configured = false;
      try {
        configured = registry?.getProviderAuthStatus(XAI_PROVIDER_ID).configured === true;
      } catch {
        configured = false;
      }
      if (!configured) {
        dispose();
        return false;
      }
      unregister ??= registerXaiSearchAdapter(scope, options);
      return true;
    },
    dispose,
  };
}
