import { Readability } from "@mozilla/readability";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import pLimit from "p-limit";
import { activityMonitor } from "./activity.ts";
import { getCachedWebSearchConfig, isConfigObject, type ConfigValue } from "./config-loader.ts";
import {
  getWebAccessScope,
  type ContentExtractor,
  type ContentExtractorContext,
  type FetchTransport,
  type WebAccessScope,
} from "./fetch-registry.ts";
import { isAbortError, isStringValue, nonEmptyString } from "./value-guards.ts";
import { extractRSCContent } from "./rsc-extract.ts";
import { extractPDFToMarkdown, isPDF, loadPDFConfig } from "./pdf-extract.ts";
import { extractGitHub, type CloneStore } from "./github-extract.ts";
import { CredentialResolutionError } from "./credential-source.ts";
import { extractWithKagi, isKagiExtractAvailable } from "./kagi.ts";
import {
  appendDeclaredWebLinks,
  discoverDeclaredWebLinks,
  type DeclaredWebLink,
} from "./declared-web-links.ts";
import {
  fetchRemoteUrl,
  loadFetchContentDomainPolicy,
  loadFreshFetchPolicy,
  loadSsrfConfig,
  validateRemoteUrl,
  type DomainPolicy,
  type Lookup,
  type SsrfConfig,
} from "./ssrf-protection.ts";
import { getWebSearchConfigLocation } from "./utils.ts";
import { isImageEnabled } from "./feature-config.ts";
import { assertAuthFetchUrl, authFetchRedirectGuard, type AuthFetchProfile } from "./auth-fetch.ts";
import { getBrowserCookiesForHosts, getLastBrowserCookieDiagnostic } from "./chrome-cookies.ts";
import { sanitizeInlineDataUris } from "./data-uri-sanitize.ts";
import { discardResponse } from "./pinned-http.ts";

const DEFAULT_TIMEOUT_MS = 30000;
const CONCURRENT_LIMIT = 3;

const NON_RECOVERABLE_ERRORS = [
  "Unsupported content type",
  "Response too large",
  "PDF extraction is disabled",
  "Image fetching is disabled",
];
const MIN_USEFUL_CONTENT = 500;
const SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const WEB_SEARCH_CONFIG_LOCATION = getWebSearchConfigLocation();
type FetchRouting = { providers: string[]; allowRemoteHostedProviders: boolean };
interface RemoteValidationOptions {
  allowRanges: string[];
  trustEnvProxy: boolean;
  domainPolicy: DomainPolicy;
  lookup?: Lookup;
}
interface AuthRemoteValidationConfig {
  ssrf: SsrfConfig;
  domainPolicy: DomainPolicy;
  lookup?: Lookup;
  fetch?: typeof fetch;
}
interface AuthenticatedRequestInit extends RequestInit {
  headers: Record<string, string>;
}
const DEFAULT_BUILTIN_FETCH_ORDER = ["http", "kagi"] as const;

export { loadSsrfConfig } from "./ssrf-protection.ts";
export {
  createWebAccessScope,
  getWebAccessScope,
  registerContentExtractor,
  registerFetchTransport,
  WEB_ACCESS_SCOPE_SYMBOL,
  WebAccessScope,
  type ContentExtractor,
  type ContentExtractorContext,
  type ContentExtractorStage,
  type FetchTransport,
  type FetchTransportContext,
  type FetchTransportResult,
} from "./fetch-registry.ts";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isConfigParseError(cause: unknown): boolean {
  return errorMessage(cause).startsWith("Failed to parse ");
}

function primitiveString(value: ConfigValue | undefined): string | null {
  return isStringValue(value) ? value : null;
}

function remoteValidationOptions(
  ssrf: SsrfConfig,
  domainPolicy: DomainPolicy,
  lookup?: Lookup,
): RemoteValidationOptions {
  const validation: RemoteValidationOptions = {
    allowRanges: ssrf.allowRanges,
    trustEnvProxy: ssrf.trustEnvProxy,
    domainPolicy,
  };
  if (lookup) validation.lookup = lookup;
  return validation;
}

function isRedirectPolicyError(message: string): boolean {
  return (
    message.startsWith("Authenticated fetch refused cross-origin redirect") ||
    message.startsWith("Blocked internal ") ||
    message.startsWith("Blocked hostname by fetch_content domain policy") ||
    message.startsWith("Hostname not allowed by fetch_content domain policy") ||
    message.startsWith("Too many redirects fetching ") ||
    message === "Only HTTP and HTTPS URLs can be fetched remotely" ||
    message === "URL must include a hostname" ||
    message.startsWith("Failed to resolve ")
  );
}

function imageGateError(): string | null {
  try {
    return isImageEnabled() ? null : "Image fetching is disabled by image.enabled";
  } catch (err) {
    return errorMessage(err);
  }
}

async function resolveAuthCookieHeader(
  url: string | URL,
  profile: AuthFetchProfile,
): Promise<string> {
  const parsed = assertAuthFetchUrl(profile, url.toString());
  const result = await getBrowserCookiesForHosts({
    hosts: [parsed.hostname],
    profile: profile.chromeProfile,
    requestUrl: parsed,
  });
  if (result?.cookieHeader) return result.cookieHeader;
  if (!result) {
    const diagnostic = getLastBrowserCookieDiagnostic();
    throw new Error(
      `Authenticated fetch profile ${profile.name} could not read browser cookies${diagnostic ? `: ${diagnostic}` : ""}`,
    );
  }
  throw new Error(`Authenticated fetch profile ${profile.name} could not build a cookie header`);
}

export async function fetchAuthenticatedRemoteUrl(
  url: string,
  init: AuthenticatedRequestInit,
  validationOptions: AuthRemoteValidationConfig,
  profile: AuthFetchProfile,
  cookieProvider: typeof resolveAuthCookieHeader = resolveAuthCookieHeader,
): Promise<Response> {
  const validation = remoteValidationOptions(
    validationOptions.ssrf,
    validationOptions.domainPolicy,
    validationOptions.lookup,
  );
  const authProfile = { ...profile, hosts: [...profile.hosts] };
  const signal = init.signal;
  return fetchRemoteUrl(url, init, {
    ...validation,
    fetch: validationOptions.fetch,
    async prepareRequest(current, requestInit) {
      const cookieHeader = await cookieProvider(current, authProfile);
      signal?.throwIfAborted();
      const headers = new Headers(requestInit.headers);
      headers.set("cookie", cookieHeader);
      return { ...requestInit, headers };
    },
    onRedirect({ from, to, init: nextInit }) {
      authFetchRedirectGuard(authProfile, from, to);
      return nextInit;
    },
  });
}

function defaultFetchOrder(scope: WebAccessScope): string[] {
  const builtin = new Set<string>(DEFAULT_BUILTIN_FETCH_ORDER);
  const custom = scope
    .listFetchTransports()
    .map((transport) => transport.id)
    .filter((id) => !builtin.has(id));
  return [...DEFAULT_BUILTIN_FETCH_ORDER.filter((id) => scope.getFetchTransport(id)), ...custom];
}

function parseFetchProviders(providersValue: ConfigValue, scope: WebAccessScope): string[] {
  if (!Array.isArray(providersValue) || providersValue.length === 0) {
    throw new Error(
      `fetchRouting.providers in ${WEB_SEARCH_CONFIG_LOCATION} must be a non-empty array`,
    );
  }
  const providers: string[] = [];
  for (const provider of providersValue) {
    const normalized = primitiveString(provider)?.trim().toLowerCase() ?? "";
    if (!normalized || !scope.getFetchTransport(normalized)) {
      throw new Error(
        `fetchRouting.providers in ${WEB_SEARCH_CONFIG_LOCATION} contains an invalid provider: ${primitiveString(provider) ?? JSON.stringify(provider)}`,
      );
    }
    if (providers.includes(normalized)) {
      throw new Error(
        `fetchRouting.providers in ${WEB_SEARCH_CONFIG_LOCATION} must not contain duplicates: ${normalized}`,
      );
    }
    providers.push(normalized);
  }
  return providers;
}

function parseAllowRemoteHostedProviders(value: ConfigValue | undefined): boolean {
  if (value !== undefined && value !== true && value !== false) {
    throw new Error(
      `fetchRouting.allowRemoteHostedProviders in ${WEB_SEARCH_CONFIG_LOCATION} must be a boolean`,
    );
  }
  return value === true;
}

function loadFetchRouting(scope: WebAccessScope): FetchRouting {
  const raw = getCachedWebSearchConfig();
  const defaultOrder = defaultFetchOrder(scope);

  if (!Object.hasOwn(raw, "fetchRouting")) {
    return { providers: defaultOrder, allowRemoteHostedProviders: false };
  }
  const routing = raw.fetchRouting;
  if (!isConfigObject(routing)) {
    throw new Error(`fetchRouting in ${WEB_SEARCH_CONFIG_LOCATION} must be an object`);
  }
  const providersValue = routing.providers;
  const providers =
    providersValue === undefined ? defaultOrder : parseFetchProviders(providersValue, scope);
  return {
    providers,
    allowRemoteHostedProviders: parseAllowRemoteHostedProviders(routing.allowRemoteHostedProviders),
  };
}

function abortedResult(url: string): ExtractedContent {
  return { url, title: "", content: "", error: "Aborted" };
}

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

const fetchLimit = pLimit(CONCURRENT_LIMIT);

export interface ExtractedContent {
  url: string;
  title: string;
  content: string;
  error: string | null;
  thumbnail?: { data: string; mimeType: string };
  mimeType?: string;
  status?: number;
}

type HttpExtractedContent = ExtractedContent & { declaredLinks?: DeclaredWebLink[] };

export interface ExtractOptions {
  timeoutMs?: number;
  forceClone?: boolean;
  mode?: "readable" | "raw" | "answer";
  answerModel?: string;
  authFetchProfile?: AuthFetchProfile;
  lookup?: Lookup;
  fetch?: typeof fetch;
  scope?: WebAccessScope;
  cloneStore?: CloneStore;
}

function failedResult(url: string, error: string): ExtractedContent {
  return { url, title: "", content: "", error };
}

function pdfFailureMessage(cause: unknown, message: string): string {
  if (message.startsWith("PDF exceeds configured pdf.maxSizeMB limit")) return message;
  if (cause instanceof CredentialResolutionError || isConfigParseError(cause)) return message;
  return `PDF extraction failed: ${message}`;
}

async function extractPdfResponse(ctx: ContentExtractorContext): Promise<ExtractedContent | null> {
  const response = ctx.response;
  if (!response) return null;
  const pdfConfig = loadPDFConfig();
  if (!pdfConfig.enabled) {
    if (ctx.activityId !== undefined) activityMonitor.logComplete(ctx.activityId, response.status);
    return {
      url: ctx.url,
      title: "",
      content: "",
      error: "PDF extraction is disabled by pdf.enabled",
      mimeType: ctx.mimeType,
      status: response.status,
    };
  }
  try {
    const buffer = await readPDFResponseBuffer(response, pdfConfig.maxSizeMB);
    if (ctx.signal?.aborted) return abortedResult(ctx.url);
    const result = await extractPDFToMarkdown(buffer, ctx.url, { signal: ctx.signal });
    if (ctx.activityId !== undefined) activityMonitor.logComplete(ctx.activityId, response.status);
    return {
      url: ctx.url,
      title: result.title,
      content: `PDF extracted and saved to: ${result.outputPath}\n\nPages: ${result.pages}\nCharacters: ${result.chars}`,
      error: null,
    };
  } catch (err) {
    const message = errorMessage(err);
    if (ctx.activityId !== undefined) activityMonitor.logError(ctx.activityId, message);
    return failedResult(ctx.url, pdfFailureMessage(err, message));
  }
}

function createBuiltinExtractors(): ContentExtractor[] {
  return [
    {
      id: "github",
      priority: 10,
      stage: "pre-fetch",
      match: () => true,
      extract: (ctx) =>
        ctx.options?.cloneStore
          ? extractGitHub(ctx.url, ctx.options.cloneStore, ctx.signal, ctx.options.forceClone)
          : Promise.resolve(null),
    },
    {
      id: "pdf",
      priority: 10,
      stage: "response",
      match: (ctx) => isPDF(ctx.url, ctx.contentType ?? ""),
      extract: extractPdfResponse,
    },
    {
      id: "readability",
      priority: 50,
      stage: "response",
      match: (ctx) => Boolean(ctx.html),
      extract: (ctx) =>
        new Promise((resolve) => {
          resolve(extractReadabilityResponse(ctx));
        }),
    },
    {
      id: "rsc",
      priority: 60,
      stage: "response",
      match: (ctx) => Boolean(ctx.html),
      extract: (ctx) =>
        new Promise((resolve) => {
          resolve(extractRscResponse(ctx));
        }),
    },
  ];
}

function extractReadabilityResponse(ctx: ContentExtractorContext): ExtractedContent | null {
  const text = ctx.html;
  if (!text) return null;
  const declaredLinks = ctx.declaredLinks ?? [];
  const { document } = parseHTML(text);
  const documentTitle = ctx.documentTitle ?? document.title?.trim() ?? "";
  const reader = new Readability(document);
  const article = reader.parse();
  if (!article) return null;
  const articleContent =
    Object.prototype.toString.call(article.content) === "[object String]" &&
    Object(article.content) !== article.content
      ? String(article.content)
      : null;
  if (articleContent === null) {
    throw new Error("Readability returned invalid article content");
  }
  const markdown = turndown.turndown(articleContent);
  if (markdown.length < MIN_USEFUL_CONTENT) return null;
  if (ctx.activityId !== undefined && ctx.response) {
    activityMonitor.logComplete(ctx.activityId, ctx.response.status);
  }
  return {
    url: ctx.url,
    title: nonEmptyString(article.title) ?? documentTitle,
    content: appendDeclaredWebLinks(markdown, declaredLinks),
    error: null,
  };
}

function extractRscResponse(ctx: ContentExtractorContext): ExtractedContent | null {
  const text = ctx.html;
  if (!text) return null;
  const declaredLinks = ctx.declaredLinks ?? [];
  const rscResult = extractRSCContent(text);
  if (!rscResult || rscResult.content.length < MIN_USEFUL_CONTENT) return null;
  if (ctx.activityId !== undefined && ctx.response) {
    activityMonitor.logComplete(ctx.activityId, ctx.response.status);
  }
  return {
    url: ctx.url,
    title: rscResult.title,
    content: appendDeclaredWebLinks(rscResult.content, declaredLinks),
    error: null,
  };
}

function createBuiltinTransports(): FetchTransport[] {
  return [
    {
      id: "http",
      hosted: false,
      available: () => true,
      fetch: async (ctx) => {
        const { declaredLinks: discoveredLinks = [], ...result } = await extractViaHttp(
          ctx.url,
          ctx.signal,
          ctx.options,
          ctx.scope,
        );
        const nonRecoverable = Boolean(
          result.error &&
          (NON_RECOVERABLE_ERRORS.some((prefix) => result.error!.startsWith(prefix)) ||
            isRedirectPolicyError(result.error) ||
            isConfigParseError(result.error)),
        );
        return { content: result, declaredLinks: discoveredLinks, nonRecoverable };
      },
    },
    {
      id: "kagi",
      hosted: true,
      available: () => isKagiExtractAvailable(),
      fetch: async (ctx) => {
        const ssrf = loadSsrfConfig();
        const kagiOptions: Parameters<typeof extractWithKagi>[2] = {
          timeoutMs: ctx.options?.timeoutMs,
          ssrf,
        };
        if (ctx.options?.lookup) kagiOptions.lookup = ctx.options.lookup;
        const result = await extractWithKagi(ctx.url, ctx.signal, kagiOptions);
        if (!result) return null;
        return {
          content: {
            ...result,
            content: appendDeclaredWebLinks(result.content, ctx.declaredLinks),
          },
        };
      },
    },
  ];
}

const BUILTIN_FETCH_ENTRY = Symbol.for("choco-pi:web-access/builtin-fetch-entry/v1");

function brandBuiltin<Entry extends object>(entry: Entry): Entry {
  Object.defineProperty(entry, BUILTIN_FETCH_ENTRY, { value: true });
  return entry;
}

function isReplaceableBuiltin(existing: ContentExtractor | FetchTransport | undefined): boolean {
  return existing === undefined || Object.hasOwn(existing, BUILTIN_FETCH_ENTRY);
}

function installBuiltinFetchRegistry(scope: WebAccessScope, replace: boolean): WebAccessScope {
  for (const extractor of createBuiltinExtractors()) {
    const existing = scope.extractors.get(extractor.id);
    if (existing === undefined) scope.registerContentExtractor(brandBuiltin(extractor));
    else if (replace && isReplaceableBuiltin(existing)) {
      scope.extractors.set(extractor.id, brandBuiltin(extractor));
    }
  }
  for (const transport of createBuiltinTransports()) {
    const existing = scope.transports.get(transport.id);
    if (existing === undefined) scope.registerFetchTransport(brandBuiltin(transport));
    else if (replace && isReplaceableBuiltin(existing)) {
      scope.transports.set(transport.id, brandBuiltin(transport));
    }
  }
  return scope;
}

export function ensureBuiltinFetchRegistry(
  scope: WebAccessScope = getWebAccessScope(),
): WebAccessScope {
  return installBuiltinFetchRegistry(scope, false);
}

installBuiltinFetchRegistry(getWebAccessScope(), true);

interface ExtractRequest {
  url: string;
  remoteUrl: URL | null;
  signal: AbortSignal | undefined;
  options: ExtractOptions | undefined;
  scope: WebAccessScope;
}

interface TransportAttempt {
  request: ExtractRequest;
  httpResult: ExtractedContent | null;
  declaredLinks: DeclaredWebLink[];
  errors: Array<{ id: string; message: string }>;
}

const REMOTE_HOSTED_PROVIDERS_DISABLED =
  "Remote hosted fetch providers are disabled unless fetchRouting.allowRemoteHostedProviders is true";

function parseRemoteUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

async function remoteUrlRejection(
  url: string,
  remoteUrl: URL,
  options: ExtractOptions | undefined,
): Promise<ExtractedContent | null> {
  try {
    const { ssrf, domainPolicy } = await loadFreshFetchPolicy();
    await validateRemoteUrl(
      remoteUrl,
      remoteValidationOptions(ssrf, domainPolicy, options?.lookup),
    );
    return null;
  } catch (err) {
    return failedResult(url, errorMessage(err));
  }
}

async function extractAuthenticated(request: ExtractRequest): Promise<ExtractedContent> {
  try {
    return await extractViaHttp(request.url, request.signal, request.options, request.scope);
  } catch (err) {
    return failedResult(request.url, errorMessage(err));
  }
}

function unparseableUrlResult(url: string, remoteUrl: URL | null): ExtractedContent | null {
  if (remoteUrl) return null;
  try {
    new URL(url);
    return null;
  } catch (err) {
    return failedResult(url, errorMessage(err));
  }
}

async function tryPreFetchExtractor(
  extractor: ContentExtractor,
  ctx: ContentExtractorContext,
  request: ExtractRequest,
): Promise<ExtractedContent | null> {
  try {
    const extracted = await extractor.extract(ctx);
    if (extracted) return extracted;
    return request.signal?.aborted ? abortedResult(request.url) : null;
  } catch (err) {
    if (isAbortError(err)) return abortedResult(request.url);
    return isConfigParseError(err) ? failedResult(request.url, errorMessage(err)) : null;
  }
}

async function runPreFetchExtractors(request: ExtractRequest): Promise<ExtractedContent | null> {
  const ctx: ContentExtractorContext = { url: request.url, stage: "pre-fetch" };
  if (request.remoteUrl) ctx.parsedUrl = request.remoteUrl;
  if (request.signal) ctx.signal = request.signal;
  if (request.options) ctx.options = request.options;
  for (const extractor of request.scope.listContentExtractors("pre-fetch")) {
    if (!extractor.match(ctx)) continue;
    const extracted = await tryPreFetchExtractor(extractor, ctx, request);
    if (extracted) return extracted;
  }
  return null;
}

function routableProviders(routing: FetchRouting, request: ExtractRequest): string[] {
  if (!request.remoteUrl || routing.allowRemoteHostedProviders) return routing.providers;
  return routing.providers.filter((provider) => !request.scope.getFetchTransport(provider)?.hosted);
}

async function runTransport(
  attempt: TransportAttempt,
  transport: FetchTransport,
): Promise<ExtractedContent | null> {
  const { url, remoteUrl, signal, options, scope } = attempt.request;
  const transportResult = await transport.fetch({
    url,
    remoteUrl,
    signal,
    options,
    declaredLinks: attempt.declaredLinks,
    scope,
  });
  if (signal?.aborted) return abortedResult(url);
  if (!transportResult) return null;
  if (transport.id === "http") {
    attempt.httpResult = transportResult.content;
    attempt.declaredLinks = transportResult.declaredLinks ?? [];
  }
  if (!transportResult.content.error || transportResult.nonRecoverable) {
    return transportResult.content;
  }
  return null;
}

function parseErrorResult(attempt: TransportAttempt, message: string): ExtractedContent {
  return attempt.httpResult
    ? { ...attempt.httpResult, error: message }
    : failedResult(attempt.request.url, message);
}

async function attemptProvider(
  attempt: TransportAttempt,
  provider: string,
  transport: FetchTransport,
): Promise<ExtractedContent | null> {
  try {
    if (!(await transport.available())) return null;
    return await runTransport(attempt, transport);
  } catch (err) {
    if (isAbortError(err)) return abortedResult(attempt.request.url);
    const message = errorMessage(err);
    attempt.errors.push({ id: provider, message });
    return isConfigParseError(err) ? parseErrorResult(attempt, message) : null;
  }
}

async function runProviders(
  attempt: TransportAttempt,
  providerOrder: string[],
): Promise<ExtractedContent | null> {
  const { url, signal, scope } = attempt.request;
  for (const provider of providerOrder) {
    if (signal?.aborted) return abortedResult(url);
    const transport = scope.getFetchTransport(provider);
    if (!transport) continue;
    const result = await attemptProvider(attempt, provider, transport);
    if (result) return result;
  }
  return null;
}

async function runHttpGate(
  attempt: TransportAttempt,
  providerOrder: string[],
): Promise<ExtractedContent | null> {
  if (!attempt.request.remoteUrl || providerOrder[0] === "http") return null;
  const httpTransport = attempt.request.scope.getFetchTransport("http");
  return httpTransport ? runTransport(attempt, httpTransport) : null;
}

function fallbackGuidanceResult(attempt: TransportAttempt): ExtractedContent {
  const { httpResult, errors } = attempt;
  if (httpResult && attempt.declaredLinks.length > 0) return { ...httpResult, error: null };
  const kagiError = errors.find((entry) => entry.id === "kagi")?.message ?? null;
  const otherErrors = errors
    .filter((entry) => entry.id !== "kagi")
    .map((entry) => `${entry.id} fallback failed: ${entry.message}`);
  const guidance = [
    httpResult?.error ?? "No fetch_content provider returned content",
    ...(kagiError ? [`Kagi fallback failed: ${kagiError}`] : []),
    ...otherErrors,
    "",
    "Fallback options:",
    `  • Set kagiApiKey in ${WEB_SEARCH_CONFIG_LOCATION} or KAGI_API_KEY`,
    "  • Use web_search to find content about this topic",
  ].join("\n");
  const base = httpResult ?? { url: attempt.request.url, title: "", content: "", error: null };
  return { ...base, error: guidance };
}

async function fetchThroughTransports(request: ExtractRequest): Promise<ExtractedContent> {
  let fetchRouting: FetchRouting;
  try {
    fetchRouting = loadFetchRouting(request.scope);
  } catch (err) {
    return failedResult(request.url, errorMessage(err));
  }
  const providerOrder = routableProviders(fetchRouting, request);
  if (providerOrder.length === 0)
    return failedResult(request.url, REMOTE_HOSTED_PROVIDERS_DISABLED);
  const attempt: TransportAttempt = { request, httpResult: null, declaredLinks: [], errors: [] };
  const gated = await runHttpGate(attempt, providerOrder);
  if (gated) return gated;
  const routed = await runProviders(attempt, providerOrder);
  if (routed) return routed;
  if (request.signal?.aborted) return abortedResult(request.url);
  return fallbackGuidanceResult(attempt);
}

export async function extractContent(
  url: string,
  signal?: AbortSignal,
  options?: ExtractOptions,
): Promise<ExtractedContent> {
  if (signal?.aborted) return abortedResult(url);
  const scope = ensureBuiltinFetchRegistry(options?.scope ?? getWebAccessScope());
  const remoteUrl = parseRemoteUrl(url);
  if (remoteUrl) {
    const rejection = await remoteUrlRejection(url, remoteUrl, options);
    if (rejection) return rejection;
  }
  const request: ExtractRequest = { url, remoteUrl, signal, options, scope };
  if (options?.authFetchProfile) return extractAuthenticated(request);
  if (options?.mode === "raw") return extractViaHttp(url, signal, options, scope);
  const unparseable = unparseableUrlResult(url, remoteUrl);
  if (unparseable) return unparseable;
  const preFetched = await runPreFetchExtractors(request);
  if (preFetched) return preFetched;
  if (signal?.aborted) return abortedResult(url);
  return fetchThroughTransports(request);
}

function isLikelyJSRendered(html: string): boolean {
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (!bodyMatch) return false;

  const bodyHtml = bodyMatch[1];

  const textContent = bodyHtml
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const scriptCount = (html.match(/<script/gi) ?? []).length;

  return textContent.length < 500 && scriptCount > 3;
}

export async function readPDFResponseBuffer(
  response: Response,
  maxSizeMB: number,
): Promise<ArrayBuffer> {
  const maxBytes = maxSizeMB * 1024 * 1024;
  return readResponseBufferWithLimit(response, maxBytes, () => pdfSizeLimitError(maxSizeMB));
}

async function readTextResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
  const buffer = await readResponseBufferWithLimit(response, maxBytes, () =>
    responseSizeLimitError(maxBytes),
  );
  const charset = response.headers
    .get("content-type")
    ?.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

function isTextContentType(contentType: string): boolean {
  const mimeType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/ld+json" ||
    mimeType === "application/xml" ||
    mimeType === "application/xhtml+xml" ||
    mimeType === "application/javascript" ||
    mimeType === "application/x-javascript" ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml")
  );
}

async function readResponseBufferWithLimit(
  response: Response,
  maxBytes: number,
  buildError: () => Error,
): Promise<ArrayBuffer> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw buildError();
    return buffer;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw buildError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

function pdfSizeLimitError(maxSizeMB: number): Error {
  return new Error(`PDF exceeds configured pdf.maxSizeMB limit (${maxSizeMB} MB)`);
}

function responseSizeLimitError(maxBytes: number): Error {
  return new Error(`Response too large (${Math.round(maxBytes / 1024 / 1024)}MB)`);
}

interface HttpFetchRequest {
  url: string;
  signal: AbortSignal | undefined;
  options: ExtractOptions | undefined;
  scope: WebAccessScope;
  activityId: string;
}

interface HttpResponseInfo {
  response: Response;
  contentType: string;
  mimeType: string;
  isPDFContent: boolean;
  pdfConfig: ReturnType<typeof loadPDFConfig> | null;
  maxResponseSize: number;
}

const BROWSER_REQUEST_HEADERS = {
  "User-Agent": "choco-pi-web-access/0.24.1",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};

const UNSUPPORTED_BINARY_MARKERS = [
  "application/octet-stream",
  "image/",
  "audio/",
  "video/",
  "application/zip",
];

function requestRemoteResponse(
  url: string,
  abortSignal: AbortSignal,
  options: ExtractOptions | undefined,
): Promise<Response> {
  const ssrf = loadSsrfConfig();
  const domainPolicy = loadFetchContentDomainPolicy();
  const requestInit = { signal: abortSignal, headers: { ...BROWSER_REQUEST_HEADERS } };
  const authProfile = options?.authFetchProfile;
  if (!authProfile) {
    const validation = remoteValidationOptions(ssrf, domainPolicy, options?.lookup);
    return fetchRemoteUrl(url, requestInit, { ...validation, fetch: options?.fetch });
  }
  const authValidation: AuthRemoteValidationConfig = { ssrf, domainPolicy };
  if (options.lookup) authValidation.lookup = options.lookup;
  authValidation.fetch = options.fetch;
  return fetchAuthenticatedRemoteUrl(url, requestInit, authValidation, authProfile);
}

function describeResponse(url: string, response: Response): HttpResponseInfo {
  const contentType = response.headers.get("content-type") ?? "";
  const mimeType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const isPDFContent = isPDF(url, contentType);
  const pdfConfig = isPDFContent ? loadPDFConfig() : null;
  const maxResponseSize = (pdfConfig?.maxSizeMB ?? 5) * 1024 * 1024;
  return { response, contentType, mimeType, isPDFContent, pdfConfig, maxResponseSize };
}

function completeActivity(request: HttpFetchRequest, status: number): void {
  activityMonitor.logComplete(request.activityId, status);
}

function rejectByPolicyOrDeclaredSize(
  request: HttpFetchRequest,
  info: HttpResponseInfo,
): HttpExtractedContent | null {
  const { response, pdfConfig, mimeType } = info;
  if (pdfConfig && !pdfConfig.enabled) {
    completeActivity(request, response.status);
    return {
      ...failedResult(request.url, "PDF extraction is disabled by pdf.enabled"),
      mimeType,
      status: response.status,
    };
  }
  const contentLengthHeader = response.headers.get("content-length");
  if (!contentLengthHeader) return null;
  const contentLength = Number.parseInt(contentLengthHeader, 10);
  if (!Number.isFinite(contentLength) || contentLength <= info.maxResponseSize) return null;
  completeActivity(request, response.status);
  const error = pdfConfig
    ? pdfSizeLimitError(pdfConfig.maxSizeMB).message
    : `Response too large (${Math.round(contentLength / 1024 / 1024)}MB)`;
  return failedResult(request.url, error);
}

async function readRawResponse(
  request: HttpFetchRequest,
  info: HttpResponseInfo,
): Promise<HttpExtractedContent> {
  const { response, contentType, mimeType } = info;
  if (!isTextContentType(contentType)) {
    completeActivity(request, response.status);
    return {
      ...failedResult(
        request.url,
        `Unsupported content type in raw mode: ${mimeType || "missing"}`,
      ),
      mimeType,
      status: response.status,
    };
  }
  const text = await readTextResponseWithLimit(response, info.maxResponseSize);
  completeActivity(request, response.status);
  return {
    url: request.url,
    title: extractTextTitle(text, request.url),
    content: text,
    error: null,
    mimeType,
    status: response.status,
  };
}

async function readImageResponse(
  request: HttpFetchRequest,
  info: HttpResponseInfo,
): Promise<HttpExtractedContent> {
  const { url } = request;
  const { response, mimeType, maxResponseSize } = info;
  const disabled = imageGateError();
  if (disabled) {
    completeActivity(request, response.status);
    return { ...failedResult(url, disabled), mimeType, status: response.status };
  }
  try {
    const buffer = await readResponseBufferWithLimit(response, maxResponseSize, () =>
      responseSizeLimitError(maxResponseSize),
    );
    const resized = await resizeImage(new Uint8Array(buffer), mimeType, {
      maxWidth: 2000,
      maxHeight: 2000,
    });
    completeActivity(request, response.status);
    if (!resized) {
      return {
        ...failedResult(url, `Could not decode image: ${mimeType}`),
        mimeType,
        status: response.status,
      };
    }
    const title = nonEmptyString(new URL(response.url || url).pathname.split("/").pop()) ?? url;
    return {
      url,
      title,
      content: `Image fetched (${resized.width}×${resized.height}, ${resized.mimeType})`,
      error: null,
      thumbnail: { data: resized.data, mimeType: resized.mimeType },
      mimeType: resized.mimeType,
      status: response.status,
    };
  } catch (err) {
    const message = errorMessage(err);
    activityMonitor.logError(request.activityId, message);
    return { ...failedResult(url, message), mimeType, status: response.status };
  }
}

function responseExtractorContext(
  request: HttpFetchRequest,
  info: HttpResponseInfo,
): ContentExtractorContext {
  const ctx: ContentExtractorContext = {
    url: request.url,
    stage: "response",
    response: info.response,
    contentType: info.contentType,
    mimeType: info.mimeType,
    maxResponseSize: info.maxResponseSize,
    activityId: request.activityId,
  };
  if (request.signal) ctx.signal = request.signal;
  if (request.options) ctx.options = request.options;
  return ctx;
}

async function runResponseExtractors(
  scope: WebAccessScope,
  ctx: ContentExtractorContext,
): Promise<ExtractedContent | null> {
  for (const extractor of scope.listContentExtractors("response")) {
    if (!extractor.match(ctx)) continue;
    const extracted = await extractor.extract(ctx);
    if (extracted) return extracted;
  }
  return null;
}

function isUnsupportedBinary(contentType: string): boolean {
  return UNSUPPORTED_BINARY_MARKERS.some((marker) => contentType.includes(marker));
}

function unreadableHtmlError(jsRendered: boolean, hasArticle: boolean): string {
  if (jsRendered) return "Page appears to be JavaScript-rendered (content loads dynamically)";
  if (hasArticle) return "Extracted content appears incomplete";
  return "Could not extract readable content from HTML structure";
}

async function extractHtmlResponse(
  request: HttpFetchRequest,
  info: HttpResponseInfo,
  text: string,
): Promise<HttpExtractedContent> {
  const { url } = request;
  const { response } = info;
  const { document } = parseHTML(text);
  const documentTitle = document.title?.trim() ?? "";
  const declaredLinks = discoverDeclaredWebLinks(
    document,
    response.headers.get("link"),
    response.url || url,
  );
  const htmlCtx = responseExtractorContext(request, info);
  htmlCtx.html = text;
  htmlCtx.documentTitle = documentTitle;
  htmlCtx.declaredLinks = declaredLinks;
  const extracted = await runResponseExtractors(request.scope, htmlCtx);
  if (extracted) return { ...extracted, declaredLinks };

  completeActivity(request, response.status);
  const jsRendered = isLikelyJSRendered(text);
  const article = new Readability(document).parse();
  const articleContent = article?.content;
  const partialMarkdown = isStringValue(articleContent) ? turndown.turndown(articleContent) : "";
  return {
    url,
    title: nonEmptyString(article?.title) ?? documentTitle,
    content: appendDeclaredWebLinks(partialMarkdown, declaredLinks),
    error: unreadableHtmlError(jsRendered, Boolean(article)),
    declaredLinks,
  };
}

async function extractHttpResponse(
  request: HttpFetchRequest,
  response: Response,
): Promise<HttpExtractedContent> {
  const { url, options, scope } = request;
  if (!response.ok && options?.mode !== "raw") {
    completeActivity(request, response.status);
    return {
      ...failedResult(url, `HTTP ${response.status}: ${response.statusText}`),
      status: response.status,
    };
  }
  const info = describeResponse(url, response);
  const rejection = rejectByPolicyOrDeclaredSize(request, info);
  if (rejection) return rejection;
  if (options?.mode === "raw") return readRawResponse(request, info);
  if (SUPPORTED_IMAGE_TYPES.has(info.mimeType)) return readImageResponse(request, info);

  const { contentType } = info;
  const isHTML = contentType.includes("text/html") || contentType.includes("application/xhtml+xml");
  if (info.isPDFContent || !isHTML) {
    const extracted = await runResponseExtractors(scope, responseExtractorContext(request, info));
    if (extracted) return extracted;
  }
  if (isUnsupportedBinary(contentType)) {
    completeActivity(request, response.status);
    return failedResult(url, `Unsupported content type: ${contentType.split(";")[0]}`);
  }
  const text = await readTextResponseWithLimit(response, info.maxResponseSize);
  if (isHTML) return extractHtmlResponse(request, info, text);
  completeActivity(request, response.status);
  return { url, title: extractTextTitle(text, url), content: text, error: null };
}

function reportHttpFailure(request: HttpFetchRequest, cause: unknown): HttpExtractedContent {
  const message = errorMessage(cause);
  if (message.toLowerCase().includes("abort")) {
    activityMonitor.logComplete(request.activityId, 0);
  } else {
    activityMonitor.logError(request.activityId, message);
  }
  return failedResult(request.url, message);
}

async function extractViaHttp(
  url: string,
  signal?: AbortSignal,
  options?: ExtractOptions,
  scope: WebAccessScope = ensureBuiltinFetchRegistry(),
): Promise<HttpExtractedContent> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const activityId = activityMonitor.logStart({ type: "fetch", url });
  const request: HttpFetchRequest = { url, signal, options, scope, activityId };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  const onAbort = () => {
    controller.abort();
  };
  signal?.addEventListener("abort", onAbort);
  let response: Response | undefined;

  try {
    response = await requestRemoteResponse(url, controller.signal, options);
    return await extractHttpResponse(request, response);
  } catch (err) {
    return reportHttpFailure(request, err);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
    if (response?.body && !response.bodyUsed) await discardResponse(response);
  }
}

export function extractHeadingTitle(text: string): string | null {
  const match = /^#{1,2}\s+(.+)/m.exec(text);
  if (!match) return null;
  const cleaned = match[1].replace(/\*+/g, "").trim();
  return cleaned || null;
}

function extractTextTitle(text: string, url: string): string {
  const heading = extractHeadingTitle(text);
  if (heading) return heading;
  try {
    return nonEmptyString(new URL(url).pathname.split("/").pop()) ?? url;
  } catch {
    return url;
  }
}

export async function fetchAllContent(
  urls: string[],
  signal?: AbortSignal,
  options?: ExtractOptions,
): Promise<ExtractedContent[]> {
  const results = await Promise.all(
    urls.map((url) => fetchLimit(() => extractContent(url, signal, options))),
  );
  if (options?.mode === "raw") return results;
  return results.map((result, index) => {
    if (!result.content) return result;
    const sanitized = sanitizeInlineDataUris(result.content, `urls[${index}].content`);
    return sanitized.omissions.length > 0 ? { ...result, content: sanitized.text } : result;
  });
}
