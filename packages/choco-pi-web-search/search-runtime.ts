import { randomUUID } from "node:crypto";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { SearchReference, SearchRequest as UnifiedSearchRequest } from "./index.ts";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import { clearCloneCache } from "./github-extract.ts";
import {
  endSessionScope,
  hasOtherActiveScope,
  sessionScope,
  type SessionScope,
} from "./session-scope.ts";
import type { AttributedSearchResponse } from "./gemini-search.ts";
import {
  clearResults,
  generateId,
  restoreFromSession,
  storeFetchedContentResult,
  storeResult,
  type QueryResultData,
  type ResultsResetReason,
  type StoredSearchData,
} from "./storage.ts";
import { activityMonitor } from "./activity.ts";
import type { SummaryGenerationContext, SummaryMeta } from "./summary-review.ts";
import {
  findModelWithProviderRouting,
  loadEnabledModelPatterns,
  modelMatchesEnabledPatterns,
  splitThinkingSuffix,
} from "./summary-model-scope.ts";
import { isStringValue } from "./value-guards.ts";
import {
  getConfiguredSummaryModel,
  stripThumbnails,
  type DetailObject,
  type SummaryWorkflow,
  type ToolNames,
} from "./extension-config.ts";
import {
  formatSearchDiagnostics,
  formatSearchSummary,
  hasFullInlineCoverage,
  searchDiagnosticDetails,
  updateWidget,
} from "./search-formatting.ts";

let extractModulePromise: Promise<typeof import("./extract.ts")> | undefined;
export async function fetchAllContent(
  scope: SessionScope,
  urls: string[],
  signal?: AbortSignal,
  options?: ExtractOptions,
): Promise<ExtractedContent[]> {
  const extractModule = await (extractModulePromise ??= import("./extract.ts"));
  return extractModule.fetchAllContent(urls, signal, { ...options, cloneStore: scope.clones });
}

function abortPendingFetches(scope: SessionScope): void {
  for (const controller of scope.pendingFetches.values()) {
    controller.abort();
  }
  scope.pendingFetches.clear();
}

function unsubscribeWidget(scope: SessionScope): void {
  scope.widgetUnsubscribe?.();
  scope.widgetUnsubscribe = null;
}

function subscribeWidget(scope: SessionScope, ctx: ExtensionContext): void {
  scope.widgetUnsubscribe = activityMonitor.onUpdate(() => {
    updateWidget(ctx);
  });
  updateWidget(ctx);
}

function clearUnsharedActivity(scope: SessionScope): void {
  if (!hasOtherActiveScope(scope)) activityMonitor.clear();
}

export function handleSessionChange(ctx: ExtensionContext, reason: ResultsResetReason): void {
  const scope = sessionScope(ctx);
  abortPendingFetches(scope);
  void clearCloneCache(scope.clones);
  scope.active = true;
  restoreFromSession(scope.results, ctx, reason);
  unsubscribeWidget(scope);
  clearUnsharedActivity(scope);
  if (scope.widgetVisible) subscribeWidget(scope, ctx);
}

export function toggleActivityWidget(ctx: ExtensionContext): void {
  const scope = sessionScope(ctx);
  scope.widgetVisible = !scope.widgetVisible;
  if (scope.widgetVisible) {
    subscribeWidget(scope, ctx);
  } else {
    unsubscribeWidget(scope);
    ctx.ui.setWidget("web-activity", undefined);
  }
}

export function shutdownSessionState(ctx: ExtensionContext): Promise<void> {
  const scope = sessionScope(ctx);
  endSessionScope(scope);
  abortPendingFetches(scope);
  clearResults(scope.results, "shutdown");
  unsubscribeWidget(scope);
  clearUnsharedActivity(scope);
  scope.widgetVisible = false;
  return clearCloneCache(scope.clones);
}

export interface SearchReturnOptions {
  queryList: string[];
  results: QueryResultData[];
  urls: string[];
  includeContent: boolean;
  inlineContent?: ExtractedContent[];
  workflow?: SummaryWorkflow;
  approvedSummary?: string;
  summaryMeta?: SummaryMeta;
  getSearchContentEnabled?: boolean;
}

export interface SummaryModelChoices {
  summaryModels: Array<{ value: string; label: string }>;
  defaultSummaryModel: string | null;
}

interface PublishedReferenceIds {
  core: Map<string, string>;
  published: Map<string, string>;
}

function publishReferences(
  ids: PublishedReferenceIds,
  references: SearchReference[] | undefined,
): SearchReference[] | undefined {
  if (!references?.length) return undefined;
  return references.map((reference) => {
    let publicId = ids.published.get(reference.id);
    if (!publicId) {
      publicId = `webref:${randomUUID()}`;
      ids.published.set(reference.id, publicId);
      ids.core.set(publicId, reference.id);
    }
    return { ...reference, id: publicId };
  });
}

function publishAttributedReferences(
  ids: PublishedReferenceIds,
  response: AttributedSearchResponse,
): AttributedSearchResponse {
  const published = { ...response, references: publishReferences(ids, response.references) };
  if (response.providerResponses) {
    published.providerResponses = response.providerResponses.map((providerResponse) => ({
      ...providerResponse,
      references: publishReferences(ids, providerResponse.references),
    }));
  }
  return published;
}

function resolveCoreReference(ids: PublishedReferenceIds, request: UnifiedSearchRequest): void {
  if (!request.reference) return;
  const coreId = ids.core.get(request.reference.id);
  if (!coreId) throw new Error("Search reference does not belong to this live session");
  request.reference = { id: coreId };
}

function contentAvailabilityNote(ok: number, total: number): string {
  if (ok === total) return "Full page content now available.";
  if (ok > 0) return "Partial page content now available.";
  return "No page content was fetched. Stored fetch diagnostics are available.";
}

function isAbortFailure(cause: unknown, message: string): boolean {
  return (
    (cause instanceof Error && cause.name === "AbortError") ||
    message.toLowerCase().includes("abort")
  );
}

function startBackgroundFetch(
  pi: ExtensionAPI,
  scope: SessionScope,
  urls: string[],
): string | null {
  if (urls.length === 0) return null;
  const fetchId = generateId();
  const controller = new AbortController();
  scope.pendingFetches.set(fetchId, controller);
  const isCurrentFetch = () => scope.active && scope.pendingFetches.has(fetchId);
  fetchAllContent(scope, urls, controller.signal)
    .then(async (fetched) => {
      if (!isCurrentFetch()) return;
      const data = {
        id: fetchId,
        type: "fetch",
        timestamp: Date.now(),
        urls: stripThumbnails(fetched),
      } satisfies StoredSearchData & { type: "fetch"; urls: ExtractedContent[] };
      const sessionData = await storeFetchedContentResult(scope.results, fetchId, data);
      if (!sessionData || !isCurrentFetch()) return;
      pi.appendEntry("web-search-results", sessionData);
      const ok = fetched.filter((f) => !f.error).length;
      pi.sendMessage(
        {
          customType: "web-search-content-ready",
          content: `Content fetched for ${ok}/${fetched.length} URLs [${fetchId}]. ${contentAvailabilityNote(ok, fetched.length)}`,
          display: true,
        },
        { triggerTurn: true },
      );
    })
    .catch((cause: unknown) => {
      if (!isCurrentFetch()) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (isAbortFailure(cause, message)) return;
      pi.sendMessage(
        {
          customType: "web-search-error",
          content: `Content fetch failed [${fetchId}]: ${message}`,
          display: true,
        },
        { triggerTurn: false },
      );
    })
    .finally(() => {
      scope.pendingFetches.delete(fetchId);
    });
  return fetchId;
}

function storeAndPublishSearch(
  pi: ExtensionAPI,
  scope: SessionScope,
  results: QueryResultData[],
  summary?: string,
  summaryMeta?: SummaryMeta,
): string {
  const id = generateId();
  const data: StoredSearchData = {
    id,
    type: "search",
    timestamp: Date.now(),
    queries: results,
  };
  if (summary !== undefined && summary.length > 0) data.summary = summary;
  if (summaryMeta !== undefined) data.summaryMeta = summaryMeta;
  storeResult(scope.results, id, data);
  pi.appendEntry("web-search-results", data);
  return id;
}

const PREFERRED_SUMMARY_DEFAULTS = [
  { provider: "anthropic", id: "claude-haiku-5-5" },
  { provider: "openai", id: "gpt-6-luna" },
  { provider: "openai-codex", id: "gpt-6-luna" },
  { provider: "synthetic", id: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" },
  { provider: "anthropic", id: "claude-haiku-4-5" },
  { provider: "openai", id: "gpt-5.6-luna" },
  { provider: "openai", id: "gpt-6.1-terra" },
  { provider: "openai-codex", id: "gpt-5.6-luna" },
  { provider: "openai-codex", id: "gpt-6.1-terra" },
  { provider: "google", id: "gemini-3.6-flash" },
  { provider: "openai", id: "gpt-5-mini" },
  { provider: "deepseek", id: "deepseek-v4-flash" },
];

interface SummaryModelCatalog {
  summaryModels: Array<{ value: string; label: string }>;
  seen: Set<string>;
  availableValues: Set<string>;
  enabledModelPatterns: string[] | null;
  scopeLoaded: boolean;
}

function addSummaryModel(catalog: SummaryModelCatalog, value: string): void {
  if (catalog.seen.has(value)) return;
  catalog.seen.add(value);
  catalog.summaryModels.push({ value, label: value });
}

function loadScopedSummaryModels(summaryContext: SummaryGenerationContext): SummaryModelCatalog {
  const catalog: SummaryModelCatalog = {
    summaryModels: [],
    seen: new Set(),
    availableValues: new Set(),
    enabledModelPatterns: null,
    scopeLoaded: true,
  };
  try {
    const enabledModelPatterns = loadEnabledModelPatterns(summaryContext);
    catalog.enabledModelPatterns = enabledModelPatterns;
    for (const model of summaryContext.modelRegistry.getAvailable()) {
      if (!modelMatchesEnabledPatterns(model, enabledModelPatterns)) continue;
      const value = `${model.provider}/${model.id}`;
      catalog.availableValues.add(value);
      addSummaryModel(catalog, value);
    }
  } catch (cause) {
    catalog.scopeLoaded = false;
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(`Failed to load summary models: ${message}`);
  }
  return catalog;
}

function addCurrentSummaryModel(
  catalog: SummaryModelCatalog,
  summaryContext: SummaryGenerationContext,
): void {
  const current = summaryContext.model;
  if (!catalog.scopeLoaded || !current) return;
  const value = `${current.provider}/${current.id}`;
  if (catalog.seen.has(value)) return;
  if (!modelMatchesEnabledPatterns(current, catalog.enabledModelPatterns)) return;
  addSummaryModel(catalog, value);
}

function resolveAvailableModelValue(
  catalog: SummaryModelCatalog,
  summaryContext: SummaryGenerationContext,
  selector: string,
): string | null {
  const parsed = splitThinkingSuffix(selector);
  const slashIndex = parsed.value.indexOf("/");
  if (slashIndex <= 0 || slashIndex >= parsed.value.length - 1) return null;
  const model = findModelWithProviderRouting(
    summaryContext.modelRegistry,
    parsed.value.slice(0, slashIndex),
    parsed.value.slice(slashIndex + 1),
  );
  if (!model) return null;
  const value = `${model.provider}/${model.id}`;
  if (!catalog.availableValues.has(value)) return null;
  if (selector !== value) addSummaryModel(catalog, selector);
  return selector;
}

function configuredDefaultSummaryModel(
  catalog: SummaryModelCatalog,
  summaryContext: SummaryGenerationContext,
  configured: string,
): string | null {
  if (configured.length === 0) return null;
  if (catalog.availableValues.has(configured)) return configured;
  return resolveAvailableModelValue(catalog, summaryContext, configured);
}

function preferredDefaultSummaryModel(
  catalog: SummaryModelCatalog,
  summaryContext: SummaryGenerationContext,
): string | null {
  for (const preferred of PREFERRED_SUMMARY_DEFAULTS) {
    const model = findModelWithProviderRouting(
      summaryContext.modelRegistry,
      preferred.provider,
      preferred.id,
    );
    const value = model ? `${model.provider}/${model.id}` : null;
    if (value && catalog.availableValues.has(value)) return value;
  }
  return null;
}

function buildSummaryModelChoices(summaryContext: SummaryGenerationContext): SummaryModelChoices {
  const catalog = loadScopedSummaryModels(summaryContext);
  addCurrentSummaryModel(catalog, summaryContext);
  const configuredSummaryModel = getConfiguredSummaryModel() ?? "";
  if (!catalog.scopeLoaded)
    return { summaryModels: catalog.summaryModels, defaultSummaryModel: null };
  const defaultSummaryModel =
    configuredDefaultSummaryModel(catalog, summaryContext, configuredSummaryModel) ??
    preferredDefaultSummaryModel(catalog, summaryContext);
  return { summaryModels: catalog.summaryModels, defaultSummaryModel };
}

function loadSummaryModelChoices(
  summaryContext: SummaryGenerationContext,
): Promise<SummaryModelChoices> {
  return new Promise((resolve) => {
    resolve(buildSummaryModelChoices(summaryContext));
  });
}

function queryResultText(queryData: QueryResultData, multipleQueries: boolean): string {
  const heading = multipleQueries ? `## Query: "${queryData.query}"\n\n` : "";
  if (!queryData.error) return heading + formatSearchSummary(queryData) + "\n\n";
  const diagnostics = formatSearchDiagnostics(queryData);
  const diagnosticText =
    diagnostics.length > 0 ? `\n**Search diagnostics:**\n${diagnostics.join("\n")}\n` : "";
  return `${heading}Error: ${queryData.error}\n${diagnosticText}\n`;
}

interface ContentAttachment {
  text: string;
  fetchId: string | null;
  hasInlineReady: boolean;
}

async function attachFetchedContent(
  pi: ExtensionAPI,
  scope: SessionScope,
  opts: SearchReturnOptions,
): Promise<ContentAttachment> {
  const hasInlineReady = hasFullInlineCoverage(opts.urls, opts.inlineContent);
  if (hasInlineReady && opts.inlineContent) {
    const fetchId = generateId();
    const data = {
      id: fetchId,
      type: "fetch",
      timestamp: Date.now(),
      urls: opts.inlineContent,
    } satisfies StoredSearchData & { type: "fetch"; urls: ExtractedContent[] };
    const sessionData = await storeFetchedContentResult(scope.results, fetchId, data);
    if (sessionData) pi.appendEntry("web-search-results", sessionData);
    const text = `\n\n---\nFull content for ${opts.inlineContent.length} sources available [${fetchId}].`;
    return { text, fetchId, hasInlineReady };
  }
  if (!opts.includeContent) return { text: "", fetchId: null, hasInlineReady };
  const fetchId = startBackgroundFetch(pi, scope, opts.urls);
  const text = fetchId
    ? `\n\n---\nContent fetching in background [${fetchId}]. Will notify when ready.`
    : "";
  return { text, fetchId, hasInlineReady };
}

function storedResultsHint(toolNames: ToolNames, searchId: string, resultCount: number): string {
  const queryHint =
    resultCount > 1
      ? `query_index=0..${resultCount - 1} or find_text="..."`
      : `query_index=0 or find_text="..."`;
  return `\n\n---\nFull raw search results stored [response_id: ${searchId}]. Call ${toolNames.getSearchContent}({ response_id: "${searchId}" }) (${queryHint}) if the summary is not enough.`;
}

function approvedSummaryDetails(
  text: string,
  workflow: SummaryWorkflow,
  summaryMeta: SummaryMeta | undefined,
): DetailObject {
  return {
    text,
    workflow,
    model: summaryMeta?.model ?? null,
    durationMs: summaryMeta?.durationMs ?? 0,
    tokenEstimate: summaryMeta?.tokenEstimate ?? 0,
    fallbackUsed: summaryMeta?.fallbackUsed === true,
    fallbackReason: summaryMeta?.fallbackReason,
    phase: summaryMeta?.phase,
    edited: summaryMeta?.edited === true,
  };
}

async function buildSearchReturn(
  pi: ExtensionAPI,
  toolNames: ToolNames,
  scope: SessionScope,
  opts: SearchReturnOptions,
): Promise<AgentToolResult<DetailObject>> {
  const approvedSummary = isStringValue(opts.approvedSummary) ? opts.approvedSummary.trim() : "";
  const hasApprovedSummary = approvedSummary.length > 0;
  const searchId = storeAndPublishSearch(
    pi,
    scope,
    opts.results,
    hasApprovedSummary ? approvedSummary : undefined,
    hasApprovedSummary ? opts.summaryMeta : undefined,
  );
  const multipleQueries = opts.queryList.length > 1;
  let output = hasApprovedSummary
    ? approvedSummary
    : opts.results.map((queryData) => queryResultText(queryData, multipleQueries)).join("");
  const attachment = await attachFetchedContent(pi, scope, opts);
  output += attachment.text;
  if (hasApprovedSummary && opts.getSearchContentEnabled !== false) {
    output += storedResultsHint(toolNames, searchId, opts.results.length);
  }

  const isBackgroundFetch = attachment.fetchId !== null && !attachment.hasInlineReady;
  const details: DetailObject = {};
  Object.assign(details, {
    queries: opts.queryList,
    queryCount: opts.queryList.length,
    successfulQueries: opts.results.filter((r) => !r.error).length,
    totalResults: opts.results.reduce((sum, r) => sum + r.results.length, 0),
    includeContent: opts.includeContent,
    fetchId: attachment.fetchId,
    fetchUrls: isBackgroundFetch ? opts.urls : undefined,
    searchId,
    searchDiagnostics: opts.results.map(searchDiagnosticDetails),
  });
  if (opts.workflow && hasApprovedSummary) {
    details.summary = approvedSummaryDetails(approvedSummary, opts.workflow, opts.summaryMeta);
  }
  return {
    content: [{ type: "text", text: output.trim() }],
    details,
  };
}

export function createSearchRuntime(pi: ExtensionAPI, toolNames: ToolNames) {
  const ids: PublishedReferenceIds = { core: new Map(), published: new Map() };
  return {
    clearPublishedReferences(): void {
      ids.core.clear();
      ids.published.clear();
    },
    publishReferences: (references: SearchReference[] | undefined) =>
      publishReferences(ids, references),
    publishAttributedReferences: (response: AttributedSearchResponse) =>
      publishAttributedReferences(ids, response),
    resolveCoreReference(request: UnifiedSearchRequest): void {
      resolveCoreReference(ids, request);
    },
    loadSummaryModelChoices,
    buildSearchReturn: (scope: SessionScope, opts: SearchReturnOptions) =>
      buildSearchReturn(pi, toolNames, scope, opts),
  };
}

export type SearchRuntime = ReturnType<typeof createSearchRuntime>;
