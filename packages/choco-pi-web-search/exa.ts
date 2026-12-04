import {
  arr,
  compile,
  nullable,
  obj,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { getCachedWebSearchConfig, loadWebSearchConfig } from "./config-loader.ts";
import { isNumberValue, isStringValue, nonEmptyString } from "./value-guards.ts";
import { activityMonitor } from "./activity.ts";
import type { ExtractedContent } from "./extract.ts";
import type { SearchOptions, SearchResponse } from "./search-types.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { classifyHttpFailure, SearchTransportError } from "./transport-error.ts";
import {
  fetchWithCredentialRedirects,
  getWebSearchConfigLocation,
  resolveApiBaseUrl,
} from "./utils.ts";

const EXA_API_BASE_URL = "https://api.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const CONFIG_LOCATION = getWebSearchConfigLocation();
const EXA_MCP_ADVANCED_TOOL = "web_search_advanced_exa";
const EXA_MCP_BASIC_TOOL = "web_search_exa";

const exaOptionalText = opt(nullable(str()));
const exaResultListSchema = opt(
  nullable(
    arr(
      nullable(
        obj(
          {
            title: exaOptionalText,
            url: exaOptionalText,
            text: opt(unknown()),
            highlights: opt(unknown()),
          },
          { open: true },
        ),
      ),
    ),
  ),
);
const exaAnswerResponseSchema = obj(
  { answer: exaOptionalText, citations: exaResultListSchema },
  { open: true },
);
const exaSearchResponseSchema = obj({ results: exaResultListSchema }, { open: true });
const exaMcpContentSchema = nullable(
  arr(obj({ type: opt(unknown()), text: opt(unknown()) }, { open: true })),
);
const exaMcpRpcResponseSchema = obj(
  {
    result: opt(
      nullable(obj({ content: opt(exaMcpContentSchema), isError: opt(unknown()) }, { open: true })),
    ),
    error: opt(nullable(obj({ code: opt(unknown()), message: exaOptionalText }, { open: true }))),
  },
  { open: true },
);
const isExaAnswerResponse = compile(exaAnswerResponseSchema).check;
const isExaSearchResponse = compile(exaSearchResponseSchema).check;
const isExaMcpRpcResponse = compile(exaMcpRpcResponseSchema).check;

type ExaSearchResponse = Static<typeof exaSearchResponseSchema>;
type ExaMcpRpcResponse = Static<typeof exaMcpRpcResponseSchema>;
type ExaMcpContent = Static<typeof exaMcpContentSchema>;

export type ExaSearchResult = SearchResponse | null;

export interface ExaSearchOptions extends SearchOptions {
  includeContent?: boolean;
  exaSearchType?: "auto" | "fast" | "instant" | "deep-lite" | "deep" | "deep-reasoning";
  answerMode?: "answer" | "results" | "both";
}

export const EXA_API_SEARCH_CAPABILITIES = {
  answer: true,
  results: true,
  inlineContent: true,
  numResults: "hard",
  domainFilter: "hard",
  domainExclusions: "hard",
  recencyFilter: "hard",
  modes: ["answer", "search"],
} as const;

export const EXA_MCP_SEARCH_CAPABILITIES = {
  answer: true,
  results: true,
  inlineContent: true,
  numResults: "hard",
  domainFilter: "hard",
  domainExclusions: "hard",
  recencyFilter: "hard",
  modes: ["mcp-basic", "mcp-advanced"],
} as const;

type McpParsedResult = { title: string; url: string; content: string };
type ExaMcpBasicArguments = { query: string; numResults: number };
interface ExaDomainFilter {
  includeDomains?: string[];
  excludeDomains?: string[];
}
interface ExaSearchArguments extends ExaDomainFilter {
  query: string;
  type: Exclude<ExaSearchOptions["exaSearchType"], undefined>;
  numResults: number;
  startPublishedDate?: string;
  enableHighlights?: boolean;
  textMaxCharacters?: number;
}
type ExaMcpArguments = ExaMcpBasicArguments | ExaSearchArguments;

export async function resolveExaApiKey(signal?: AbortSignal): Promise<string | null> {
  const config = await loadWebSearchConfig();
  return resolveCredential({
    provider: "Exa",
    configuredValue: config.exaApiKey,
    environmentValue: process.env.EXA_API_KEY,
    signal,
  });
}

function getApiBaseUrl(): string {
  return resolveApiBaseUrl({
    configKey: "exaBaseUrl",
    configuredValue: getCachedWebSearchConfig().exaBaseUrl,
    defaultValue: EXA_API_BASE_URL,
    environmentKey: "EXA_BASE_URL",
    environmentValue: process.env.EXA_BASE_URL,
  });
}

function exaApiHeaders(apiKey: string) {
  return {
    "x-api-key": apiKey,
    "Content-Type": "application/json",
    "x-exa-integration": "pi-web-access",
  };
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(60000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function recencyToStartDate(filter: string): string {
  const now = new Date();
  let days = 0;
  switch (filter) {
    case "day":
      days = 1;
      break;
    case "week":
      days = 7;
      break;
    case "month":
      days = 30;
      break;
    case "year":
      days = 365;
      break;
  }
  return new Date(now.getTime() - days * 86400000).toISOString();
}

function mapDomainFilter(domainFilter: string[] | undefined): ExaDomainFilter {
  if (!domainFilter?.length) return {};
  const includeDomains = domainFilter
    .filter((d) => !d.startsWith("-") && d.trim().length > 0)
    .map((d) => d.trim());
  const excludeDomains = domainFilter
    .filter((d) => d.startsWith("-"))
    .map((d) => d.slice(1).trim())
    .filter(Boolean);
  const mapped: ExaDomainFilter = {};
  if (includeDomains.length) mapped.includeDomains = includeDomains;
  if (excludeDomains.length) mapped.excludeDomains = excludeDomains;
  return mapped;
}

function exaSearchArgs(query: string, options: ExaSearchOptions): ExaSearchArguments {
  const startDate = options.recencyFilter ? recencyToStartDate(options.recencyFilter) : null;
  const args: ExaSearchArguments = {
    query,
    type: options.exaSearchType ?? "auto",
    numResults: options.numResults ?? 5,
    ...mapDomainFilter(options.domainFilter),
  };
  if (startDate) args.startPublishedDate = startDate;
  return args;
}

function normalizeHighlights(value: RuntimeValue): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => isStringValue(item) && item.trim().length > 0);
}

type ExaSearchResultItem = NonNullable<NonNullable<ExaSearchResponse["results"]>[number]>;

function searchResultExcerpt(item: ExaSearchResultItem): string {
  const highlights = normalizeHighlights(item.highlights);
  if (highlights.length > 0) return highlights.join(" ");
  return isStringValue(item.text) ? item.text.trim().slice(0, 1000) : "";
}

function buildAnswerFromSearchResults(results: ExaSearchResponse["results"]): string {
  if (!results?.length) return "";
  const parts: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (!item?.url) continue;
    const content = searchResultExcerpt(item);
    if (!content) continue;
    const sourceTitle = nonEmptyString(item.title) ?? `Source ${i + 1}`;
    parts.push(`${content}\nSource: ${sourceTitle} (${item.url})`);
  }
  return parts.join("\n\n");
}

function mapResults(results: ExaSearchResponse["results"]): SearchResponse["results"] {
  if (!Array.isArray(results)) return [];
  const mapped: SearchResponse["results"] = [];
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (!item?.url) continue;
    mapped.push({
      title: nonEmptyString(item.title) ?? `Source ${i + 1}`,
      url: item.url,
      snippet: "",
    });
  }
  return mapped;
}

function mapInlineContent(results: ExaSearchResponse["results"]): ExtractedContent[] {
  if (!results?.length) return [];
  return results
    .filter(
      (r): r is NonNullable<ExaSearchResponse["results"]>[number] & { url: string; text: string } =>
        !!r?.url && isStringValue(r.text) && r.text.length > 0,
    )
    .map((r) => ({
      url: r.url,
      title: r.title ?? "",
      content: r.text,
      error: null,
    }));
}

function toSearchResponse(
  answer: string,
  results: SearchResponse["results"],
  inlineContent: ExtractedContent[] | null,
): SearchResponse {
  const response: SearchResponse = { answer, results };
  if (inlineContent?.length) response.inlineContent = inlineContent;
  return response;
}

async function postExaMcp(
  toolName: string,
  args: ExaMcpArguments,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(`${EXA_MCP_URL}?tools=${toolName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-exa-source": "pi-web-access",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
        },
      }),
      signal: requestSignal(signal),
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new SearchTransportError("Exa MCP", "cancelled", "Exa MCP request was cancelled");
    }
    throw new SearchTransportError(
      "Exa MCP",
      "network",
      err instanceof Error ? err.message : String(err),
      { retryable: true },
    );
  }
}

async function assertExaMcpResponseOk(response: Response): Promise<void> {
  if (response.ok) return;
  const errorText = await response.text();
  if (response.status === 429) {
    throw new SearchTransportError(
      "Exa MCP",
      "quota",
      `Exa MCP rate limit reached (429). Add "exaApiKey" to ${CONFIG_LOCATION} for unthrottled Exa search: ${errorText.slice(0, 200)}`,
      { status: response.status, retryable: true },
    );
  }
  throw new SearchTransportError(
    "Exa MCP",
    classifyHttpFailure(response.status),
    `Exa MCP error ${response.status}: ${errorText.slice(0, 300)}`,
    { status: response.status, retryable: response.status >= 500 },
  );
}

function parseExaMcpCandidate(payload: string): ExaMcpRpcResponse | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isExaMcpRpcResponse(candidate)) return null;
  return candidate.result || candidate.error ? candidate : null;
}

function parseExaMcpRpcResponse(body: string): ExaMcpRpcResponse | null {
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    const candidate = parseExaMcpCandidate(payload);
    if (candidate) return candidate;
  }
  return parseExaMcpCandidate(body);
}

function findExaMcpText(
  content: ExaMcpContent | undefined,
  requireVisibleText: boolean,
): string | undefined {
  for (const item of content ?? []) {
    if (item.type !== "text" || !isStringValue(item.text)) continue;
    if (requireVisibleText && item.text.trim().length === 0) continue;
    return item.text;
  }
  return undefined;
}

function extractExaMcpText(parsed: ExaMcpRpcResponse): string {
  if (parsed.error) {
    const code = isNumberValue(parsed.error.code) ? ` ${parsed.error.code}` : "";
    const message = nonEmptyString(parsed.error.message) ?? "Unknown error";
    throw new SearchTransportError("Exa MCP", "request", `Exa MCP error${code}: ${message}`);
  }
  if (parsed.result?.isError) {
    const message = findExaMcpText(parsed.result.content, false)?.trim();
    throw new SearchTransportError(
      "Exa MCP",
      "request",
      nonEmptyString(message) ?? "Exa MCP returned an error",
    );
  }
  const text = findExaMcpText(parsed.result?.content, true);
  if (!text) {
    throw new SearchTransportError("Exa MCP", "response", "Exa MCP returned empty content");
  }
  return text;
}

export async function callExaMcp(
  toolName: string,
  args: ExaMcpArguments,
  signal?: AbortSignal,
): Promise<string> {
  const response = await postExaMcp(toolName, args, signal);
  await assertExaMcpResponseOk(response);
  const parsed = parseExaMcpRpcResponse(await response.text());
  if (!parsed) {
    throw new SearchTransportError("Exa MCP", "response", "Exa MCP returned an empty response");
  }
  return extractExaMcpText(parsed);
}

function parseMcpResults(text: string): McpParsedResult[] | null {
  const blocks = text.split(/(?=^Title: )/m).filter((block) => block.trim().length > 0);
  const parsed = blocks
    .map((block) => {
      const title = /^Title: (.+)/m.exec(block)?.[1]?.trim() ?? "";
      const url = /^URL: (.+)/m.exec(block)?.[1]?.trim() ?? "";
      let content = "";
      const textStart = block.indexOf("\nText: ");
      if (textStart >= 0) {
        content = block.slice(textStart + 7).trim();
      } else {
        const hlMatch = /\nHighlights:\s*\n/.exec(block);
        if (hlMatch?.index != null) {
          content = block.slice(hlMatch.index + hlMatch[0].length).trim();
        }
      }
      content = content.replace(/\n---\s*$/, "").trim();
      return { title, url, content };
    })
    .filter((result) => result.url.length > 0);
  return parsed.length > 0 ? parsed : null;
}

function buildAnswerFromMcpResults(results: McpParsedResult[]): string {
  if (results.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const snippet = result.content.replace(/\s+/g, " ").trim().slice(0, 500);
    if (!snippet) continue;
    const sourceTitle = result.title || `Source ${i + 1}`;
    parts.push(`${snippet}\nSource: ${sourceTitle} (${result.url})`);
  }
  return parts.join("\n\n");
}

function mapMcpInlineContent(results: McpParsedResult[]): ExtractedContent[] {
  return results
    .filter((result) => result.content.length > 0)
    .map((result) => ({
      url: result.url,
      title: result.title,
      content: result.content,
      error: null,
    }));
}

function buildMcpQuery(query: string, options: ExaSearchOptions): string {
  const parts = [query];
  if (options.domainFilter?.length) {
    for (const d of options.domainFilter) {
      parts.push(d.startsWith("-") ? `-site:${d.slice(1)}` : `site:${d}`);
    }
  }
  if (options.recencyFilter) {
    const now = new Date();
    switch (options.recencyFilter) {
      case "day":
        parts.push("past 24 hours");
        break;
      case "week":
        parts.push("past week");
        break;
      case "month":
        parts.push(`${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`);
        break;
      case "year":
        parts.push(String(now.getFullYear()));
        break;
    }
  }
  return parts.join(" ");
}

function isAbortMessage(message: string): boolean {
  return message.toLowerCase().includes("abort");
}

function parseJsonMcpResults(text: string): ExaSearchResponse["results"] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isExaSearchResponse(parsed)) return null;
  const results = parsed.results;
  return Array.isArray(results) && results.length > 0 ? results : null;
}

async function searchWithExaMcpTool(
  tool: string,
  args: ExaMcpArguments,
  options: ExaSearchOptions,
): Promise<SearchResponse | null> {
  const text = await callExaMcp(tool, args, options.signal);

  const jsonResults = parseJsonMcpResults(text);
  if (jsonResults) {
    return toSearchResponse(
      buildAnswerFromSearchResults(jsonResults),
      mapResults(jsonResults),
      options.includeContent ? mapInlineContent(jsonResults) : null,
    );
  }

  const textResults = parseMcpResults(text);
  if (!textResults) return null;

  return toSearchResponse(
    buildAnswerFromMcpResults(textResults),
    mapResults(textResults),
    options.includeContent ? mapMcpInlineContent(textResults) : null,
  );
}

async function searchWithFilteredExaMcp(
  query: string,
  options: ExaSearchOptions,
  basicArgs: ExaMcpBasicArguments,
): Promise<SearchResponse | null> {
  try {
    return await searchWithExaMcpTool(
      EXA_MCP_ADVANCED_TOOL,
      {
        ...exaSearchArgs(query, options),
        enableHighlights: true,
        textMaxCharacters: options.includeContent ? 50000 : 3000,
      },
      options,
    );
  } catch (err) {
    if (err instanceof SearchTransportError && err.kind === "cancelled") throw err;
    if (options.recencyFilter || options.domainFilter?.length || options.exaSearchType) throw err;
    return searchWithExaMcpTool(EXA_MCP_BASIC_TOOL, basicArgs, options);
  }
}

export async function searchWithExaMcp(
  query: string,
  options: ExaSearchOptions = {},
): Promise<SearchResponse | null> {
  const activityId = activityMonitor.logStart({ type: "api", query });
  const basicArgs = { query: buildMcpQuery(query, options), numResults: options.numResults ?? 5 };
  const filtered =
    !!options.includeContent ||
    !!options.recencyFilter ||
    !!options.domainFilter?.length ||
    !!options.exaSearchType;

  try {
    const response = filtered
      ? await searchWithFilteredExaMcp(query, options, basicArgs)
      : await searchWithExaMcpTool(EXA_MCP_BASIC_TOOL, basicArgs, options);
    activityMonitor.logComplete(activityId, 200);
    return response;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isAbortMessage(message)) {
      activityMonitor.logComplete(activityId, 0);
    } else {
      activityMonitor.logError(activityId, message);
    }
    throw err;
  }
}

export function isExaAvailable(): boolean {
  return true;
}

export async function searchWithExa(
  query: string,
  options: ExaSearchOptions = {},
): Promise<ExaSearchResult> {
  const apiKey = await resolveExaApiKey(options.signal);
  if (!apiKey) {
    return searchWithExaMcp(query, options);
  }
  return searchWithExaApi(query, options, apiKey);
}

function usesExaSearchEndpoint(options: ExaSearchOptions): boolean {
  return (
    options.answerMode === "results" ||
    options.answerMode === "both" ||
    !!options.exaSearchType ||
    !!options.includeContent ||
    !!options.recencyFilter ||
    !!options.domainFilter?.length ||
    !!(options.numResults && options.numResults !== 5)
  );
}

interface ExaApiRequest {
  apiKey: string;
  body: string;
  signal?: AbortSignal;
  url: string;
}

interface ExaApiReply {
  body: unknown;
  status: number;
}

async function postExaApi(request: ExaApiRequest): Promise<ExaApiReply> {
  const response = await fetchWithCredentialRedirects(
    request.url,
    {
      method: "POST",
      headers: exaApiHeaders(request.apiKey),
      body: request.body,
      signal: requestSignal(request.signal),
    },
    ["x-api-key"],
  );
  if (!response.ok) {
    const errorText = redactCredential(await response.text(), request.apiKey);
    throw new SearchTransportError(
      "Exa API",
      classifyHttpFailure(response.status),
      `Exa API error ${response.status}: ${errorText.slice(0, 300)}`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 },
    );
  }
  const body: unknown = await response.json();
  return { body, status: response.status };
}

function invalidExaApiResponse(endpoint: string): SearchTransportError {
  return new SearchTransportError(
    "Exa API",
    "response",
    `Exa API returned an invalid ${endpoint} response`,
  );
}

interface ExaApiCall {
  activityId: string;
  apiBaseUrl: string;
  apiKey: string;
  options: ExaSearchOptions;
  query: string;
}

async function requestExaAnswer(call: ExaApiCall): Promise<SearchResponse> {
  const reply = await postExaApi({
    apiKey: call.apiKey,
    body: JSON.stringify({ query: call.query }),
    signal: call.options.signal,
    url: `${call.apiBaseUrl}/answer`,
  });
  if (!isExaAnswerResponse(reply.body)) throw invalidExaApiResponse("/answer");
  activityMonitor.logComplete(call.activityId, reply.status);
  return {
    answer: reply.body.answer ?? "",
    results: mapResults(reply.body.citations),
  };
}

async function requestExaSearch(call: ExaApiCall): Promise<SearchResponse> {
  const { options } = call;
  const reply = await postExaApi({
    apiKey: call.apiKey,
    body: JSON.stringify({
      ...exaSearchArgs(call.query, options),
      contents: options.includeContent ? { text: true, highlights: true } : { highlights: true },
    }),
    signal: options.signal,
    url: `${call.apiBaseUrl}/search`,
  });
  if (!isExaSearchResponse(reply.body)) throw invalidExaApiResponse("/search");
  activityMonitor.logComplete(call.activityId, reply.status);
  const results = reply.body.results;
  return toSearchResponse(
    buildAnswerFromSearchResults(results),
    mapResults(results),
    options.includeContent ? mapInlineContent(results) : null,
  );
}

function toExaApiTransportError(
  cause: unknown,
  apiKey: string,
  activityId: string,
  signal?: AbortSignal,
): SearchTransportError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const redactedMessage = redactCredential(message, apiKey);
  if (signal?.aborted) {
    activityMonitor.logComplete(activityId, 0);
    return new SearchTransportError("Exa API", "cancelled", "Exa API request was cancelled");
  }
  activityMonitor.logError(activityId, redactedMessage);
  if (!(cause instanceof SearchTransportError)) {
    return new SearchTransportError("Exa API", "network", redactedMessage, { retryable: true });
  }
  if (redactedMessage === message) return cause;
  return new SearchTransportError("Exa API", cause.kind, redactedMessage, {
    status: cause.status,
    retryable: cause.retryable,
  });
}

export async function searchWithExaApi(
  query: string,
  options: ExaSearchOptions,
  resolvedApiKey: string,
): Promise<SearchResponse> {
  const apiBaseUrl = getApiBaseUrl();
  const activityId = activityMonitor.logStart({ type: "api", query });
  const call: ExaApiCall = { activityId, apiBaseUrl, apiKey: resolvedApiKey, options, query };
  try {
    if (usesExaSearchEndpoint(options)) return await requestExaSearch(call);
    return await requestExaAnswer(call);
  } catch (cause: unknown) {
    throw toExaApiTransportError(cause, resolvedApiKey, activityId, options.signal);
  }
}
