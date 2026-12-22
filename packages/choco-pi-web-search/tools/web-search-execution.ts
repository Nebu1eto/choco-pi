import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import pLimit from "p-limit";
import { hasCanonicalSearch, isSearchError, search as unifiedSearch } from "../index.ts";
import type { toCanonicalSearchParams } from "../snake-params.ts";
import { isAbortError } from "../value-guards.ts";
import type { ExtractedContent } from "../extract.ts";
import {
  getConfiguredSearchDeadlines,
  getConfiguredSearchRouting,
  search,
} from "../gemini-search.ts";
import {
  generateSummaryDraft,
  type SummaryGenerationContext,
  type SummaryMeta,
} from "../summary-review.ts";
import type { QueryResultData } from "../storage.ts";
import {
  getSummaryGenerationDeadlineMs,
  isSummaryEnabled,
  loadConfigForExtensionInit,
  normalizeQueryList,
  normalizeRecencyFilter,
  resolveRequestedProvider,
  toProviderLabel,
  type DetailObject,
  type WebSearchParams,
} from "../extension-config.ts";
import {
  canonicalRequestForQuery,
  formatOwnedReferences,
  formatSearchDiagnostics,
  searchOptionsForCanonicalRequest,
} from "../search-formatting.ts";
import type { SearchRuntime } from "../search-runtime.ts";
import { runSessionTool, type SessionRun } from "../session-scope.ts";

const MAX_CONCURRENT_QUERIES = 3;

type ToolResult = AgentToolResult<DetailObject>;
type CanonicalSearchParams = ReturnType<typeof toCanonicalSearchParams>;
type CanonicalRequest = ReturnType<typeof canonicalRequestForQuery>;
type UnifiedSearchResponse = Awaited<ReturnType<typeof unifiedSearch>>;
type SearchResponse = Awaited<ReturnType<typeof search>>;
type RequestedProvider = ReturnType<typeof resolveRequestedProvider>;
type ProgressUpdate = ((update: ToolResult) => void) | undefined;

export interface SearchToolEnvironment {
  pi: ExtensionAPI;
  runtime: SearchRuntime;
  getSearchContentEnabled: boolean;
}

interface QueryOutcome {
  result: QueryResultData;
  inlineContent: ExtractedContent[];
}

interface QueryRun {
  env: SearchToolEnvironment;
  session: SessionRun;
  queryList: string[];
  canonicalRequest: CanonicalRequest;
  resolvedProvider: RequestedProvider;
  signal: AbortSignal | undefined;
  onUpdate: ProgressUpdate;
  ctx: ExtensionContext;
  completed: number;
}

interface SummaryOutcome {
  shouldSummarize: boolean;
  approvedSummary?: string;
  summaryMeta?: SummaryMeta;
}

function errorResult(text: string, error: string): ToolResult {
  return { content: [{ type: "text", text }], details: { error } };
}

export function isDirectSearchAction(params: CanonicalSearchParams): boolean {
  return (
    (params.action !== undefined && params.action !== "search") ||
    params.imageQuery !== undefined ||
    params.url !== undefined ||
    params.open === true ||
    params.click !== undefined ||
    params.find !== undefined ||
    params.reference !== undefined
  );
}

export function requestedQueries(params: Pick<WebSearchParams, "query" | "queries">): unknown[] {
  if (Array.isArray(params.queries)) return params.queries;
  return params.query === undefined ? [] : [params.query];
}

function directActionText(
  request: CanonicalRequest,
  response: UnifiedSearchResponse,
  references: ReturnType<SearchRuntime["publishReferences"]>,
): string {
  const resultLines = response.results.map(
    (result) => `- [${result.title}](${result.url})${result.snippet ? ` — ${result.snippet}` : ""}`,
  );
  const diagnosticLines = formatSearchDiagnostics({
    query: request.query ?? request.imageQuery ?? request.url ?? "direct action",
    answer: response.answer,
    results: response.results,
    error: null,
    provider: response.provider,
    backend: response.transport,
    adapterId: response.adapterId,
    transport: response.transport,
    billing: response.billing,
    warnings: response.warnings,
    attempts: response.attempts,
    providerErrors: response.providerErrors,
  });
  const diagnostics =
    diagnosticLines.length > 0 ? ["**Search diagnostics:**", ...diagnosticLines] : [];
  return [response.answer, ...resultLines, ...formatOwnedReferences(references), ...diagnostics]
    .filter(Boolean)
    .join("\n\n");
}

export async function runDirectSearchAction(
  env: SearchToolEnvironment,
  params: CanonicalSearchParams,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext | undefined,
): Promise<ToolResult> {
  if (!hasCanonicalSearch(env.pi.events)) {
    return errorResult(
      "Error: This search action requires unified search core.",
      "Direct search action requires unified search core",
    );
  }
  if (!ctx) {
    return errorResult(
      "Error: This search action requires a live session.",
      "Missing extension context",
    );
  }
  return runSessionTool(ctx, (session) => executeDirectAction(env, session, params, signal, ctx));
}

async function executeDirectAction(
  env: SearchToolEnvironment,
  session: SessionRun,
  params: CanonicalSearchParams,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<ToolResult> {
  const request = canonicalRequestForQuery(params);
  env.runtime.resolveCoreReference(request);
  const config = loadConfigForExtensionInit();
  const deadlines = getConfiguredSearchDeadlines();
  const response = await unifiedSearch(request, {
    context: ctx,
    signal,
    routing: getConfiguredSearchRouting(),
    allowBilledApiFallback: config.allowBilledApiFallback === true,
    attemptDeadlineMs: deadlines.attemptDeadlineMs,
    totalDeadlineMs: deadlines.totalDeadlineMs,
  });
  session.assertCurrent();
  const references = env.runtime.publishReferences(response.references);
  return {
    content: [{ type: "text", text: directActionText(request, response, references) }],
    details: {
      provider: response.provider,
      adapterId: response.adapterId,
      transport: response.transport,
      billing: response.billing,
      warnings: response.warnings,
      attempts: response.attempts.map((attempt) => ({ ...attempt })),
      providerErrors: response.providerErrors?.map((failure) => ({ ...failure })),
      references: references?.map((reference) => ({ ...reference })),
    },
  };
}
function successfulQueryResult(query: string, response: SearchResponse): QueryResultData {
  return {
    query,
    answer: response.answer,
    results: response.results,
    error: null,
    provider: response.provider,
    backend: response.transport,
    adapterId: response.adapterId,
    transport: response.transport,
    billing: response.billing,
    warnings: response.warnings,
    attempts: response.attempts,
    providerErrors: response.providerErrors,
    references: response.references,
  };
}

function failedQueryResult(
  query: string,
  cause: unknown,
  resolvedProvider: RequestedProvider,
): QueryResultData {
  const message = cause instanceof Error ? cause.message : String(cause);
  const diagnostic = isSearchError(cause) ? cause : undefined;
  return {
    query,
    answer: "",
    results: [],
    error: message,
    provider: diagnostic?.family ?? toProviderLabel(resolvedProvider),
    adapterId: diagnostic?.adapterId,
    transport: diagnostic?.transport,
    backend: diagnostic?.transport,
    billing: diagnostic?.billing,
    attempts: diagnostic?.attempts,
  };
}

function reportQuerySearched(run: QueryRun, query: string): void {
  run.onUpdate?.({
    content: [
      { type: "text", text: `Searched ${run.completed}/${run.queryList.length}: "${query}"` },
    ],
    details: {
      phase: "search",
      progress: run.completed / run.queryList.length,
      currentQuery: query,
    },
  });
}

async function searchQuery(run: QueryRun, query: string): Promise<QueryOutcome> {
  if (run.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  run.session.assertCurrent();
  try {
    const options = searchOptionsForCanonicalRequest(
      run.canonicalRequest,
      run.resolvedProvider,
      run.signal,
      run.ctx,
    );
    const found = await search(query, options);
    run.session.assertCurrent();
    const response = run.env.runtime.publishAttributedReferences(found);
    run.completed += 1;
    reportQuerySearched(run, query);
    return {
      result: successfulQueryResult(query, response),
      inlineContent: response.inlineContent ?? [],
    };
  } catch (cause) {
    run.session.assertCurrent();
    if (run.signal?.aborted || isAbortError(cause)) throw cause;
    run.completed += 1;
    return { result: failedQueryResult(query, cause, run.resolvedProvider), inlineContent: [] };
  }
}

function collectQueryOutcomes(outcomes: QueryOutcome[]) {
  const results: QueryResultData[] = [];
  const urls: string[] = [];
  const inlineContent: ExtractedContent[] = [];
  for (const outcome of outcomes) {
    results.push(outcome.result);
    for (const entry of outcome.result.results) {
      if (!urls.includes(entry.url)) urls.push(entry.url);
    }
    for (const content of outcome.inlineContent) inlineContent.push(content);
  }
  return { results, urls, inlineContent };
}

function summaryContextFor(ctx: ExtensionContext): SummaryGenerationContext {
  return {
    model: ctx.model,
    modelRegistry: ctx.modelRegistry,
    cwd: ctx.cwd,
    isProjectTrusted: () => ctx.isProjectTrusted(),
  };
}

async function summarizeSearchResults(
  run: QueryRun,
  results: QueryResultData[],
  requestedSummary: boolean | undefined,
): Promise<SummaryOutcome> {
  const config = loadConfigForExtensionInit();
  const hasSuccessfulQuery = results.some((entry) => entry.error === null);
  const { ctx } = run;
  const shouldSummarize = hasSuccessfulQuery && (requestedSummary ?? isSummaryEnabled(config));
  if (!shouldSummarize) return { shouldSummarize };
  run.onUpdate?.({
    content: [{ type: "text", text: "Summarizing search results..." }],
    details: { phase: "generating-summary", progress: 1 },
  });
  const summaryContext = summaryContextFor(ctx);
  const summaryModelChoices = await run.env.runtime.loadSummaryModelChoices(summaryContext);
  run.session.assertCurrent();
  const generated = await generateSummaryDraft(
    results,
    summaryContext,
    run.signal,
    summaryModelChoices.defaultSummaryModel ?? undefined,
    undefined,
    undefined,
    getSummaryGenerationDeadlineMs(),
  );
  return { shouldSummarize, approvedSummary: generated.summary, summaryMeta: generated.meta };
}

function reportSearchStarted(onUpdate: ProgressUpdate, queryList: string[]): void {
  const text =
    queryList.length === 1
      ? `Searching: "${queryList[0]}"...`
      : `Searching ${queryList.length} queries...`;
  onUpdate?.({
    content: [{ type: "text", text }],
    details: { phase: "search", progress: 0, currentQuery: queryList[0] },
  });
}

export async function runQuerySearch(
  env: SearchToolEnvironment,
  params: CanonicalSearchParams,
  signal: AbortSignal | undefined,
  onUpdate: ProgressUpdate,
  ctx: ExtensionContext,
): Promise<ToolResult> {
  const queryList = normalizeQueryList(requestedQueries(params));
  const recencyFilter = normalizeRecencyFilter(params.recencyFilter);
  const canonicalRequest = canonicalRequestForQuery(params);
  if (recencyFilter !== undefined) canonicalRequest.recencyFilter = recencyFilter;
  if (queryList.length === 0) {
    return errorResult(
      "Error: No query provided. Use 'query' or 'queries' parameter.",
      "No query provided",
    );
  }
  return runSessionTool(ctx, (session) =>
    executeQuerySearch(
      {
        env,
        session,
        queryList,
        canonicalRequest,
        resolvedProvider: resolveRequestedProvider(params.provider),
        signal,
        onUpdate,
        ctx,
        completed: 0,
      },
      params,
    ),
  );
}

async function executeQuerySearch(
  run: QueryRun,
  params: CanonicalSearchParams,
): Promise<ToolResult> {
  const { env, queryList, session } = run;
  const limit = pLimit(MAX_CONCURRENT_QUERIES);
  reportSearchStarted(run.onUpdate, queryList);
  const outcomes = await Promise.all(
    queryList.map((query) => limit(() => searchQuery(run, query))),
  );
  const { results, urls, inlineContent } = collectQueryOutcomes(outcomes);
  session.assertCurrent();
  const summary = await summarizeSearchResults(run, results, params.summary);
  return env.runtime.buildSearchReturn(session, {
    queryList,
    results,
    urls,
    includeContent: params.includeContent ?? false,
    inlineContent: inlineContent.length > 0 ? inlineContent : undefined,
    workflow: summary.shouldSummarize ? "auto-summary" : undefined,
    approvedSummary: summary.approvedSummary,
    summaryMeta: summary.summaryMeta,
    getSearchContentEnabled: env.getSearchContentEnabled,
  });
}
