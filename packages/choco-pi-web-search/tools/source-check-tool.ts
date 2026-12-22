import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "../schema-bridge.ts";
import { rejectLegacyParamNames } from "../snake-params.ts";
import { isAbortError, isNumberValue, isStringValue } from "../value-guards.ts";
import type { ExtractedContent } from "../extract.ts";
import { search } from "../gemini-search.ts";
import type { SearchResult } from "../search-types.ts";
import {
  buildResearchArtifact,
  storeResearchArtifact,
  withClaimAssessment,
  type ResearchArtifact,
} from "../source-check.ts";
import {
  normalizeRecencyFilter,
  resolveRequestedProvider,
  searchProviderSchema,
  type ToolNames,
} from "../extension-config.ts";
import { formatSourceCheckResult } from "../search-formatting.ts";
import { fetchAllContent, type SearchRuntime } from "../search-runtime.ts";
import { runSessionTool, type SessionRun, type SessionScope } from "../session-scope.ts";

const MAX_SOURCE_QUERIES = 8;
const MAX_RANKED_SOURCES = 20;
const MAX_FETCHED_SOURCES = 5;

const SOURCE_CHECK_PARAMETERS = hostParams(
  obj({
    claim: str({ description: "The assertion to check against web sources." }),
    queries: opt(arr(str(), { description: "Search queries (default: the claim)." })),
    num_results: opt(
      int({
        minimum: 1,
        maximum: 20,
        description: "Results per query (default: 5, max: 20).",
      }),
    ),
    fetch_content: opt(
      bool({ description: "Fetch up to 5 result pages for exact passage extraction." }),
    ),
    recency_filter: opt(
      oneOf(["day", "week", "month", "year"], { description: "Filter by recency." }),
    ),
    domain_filter: opt(arr(str(), { description: "Limit to domains; prefix with - to exclude." })),
    provider: opt(
      searchProviderSchema(
        "Search provider or non-empty list of providers to search simultaneously; all searches every available provider",
      ),
    ),
  }),
);

type RecencyFilter = ReturnType<typeof normalizeRecencyFilter>;
type RequestedProvider = Parameters<typeof resolveRequestedProvider>[0];

interface SourceCheckParams {
  claim: string;
  queries?: string[];
  num_results?: number;
  recency_filter?: Parameters<typeof normalizeRecencyFilter>[0];
  domain_filter?: string[];
  provider?: RequestedProvider;
}

interface SourceCheckRequest {
  claim: string;
  queries: string[];
  numResults: number;
  domainFilter: string[] | undefined;
  recencyFilter: RecencyFilter;
  requestedProvider: RequestedProvider;
}

interface SourceSearchCollection {
  resultsByUrl: Map<string, SearchResult>;
  summaries: string[];
  errors: Array<{ query: string; error: string }>;
  provider: string | undefined;
  backend: string | undefined;
  warnings: Set<string>;
}

type SearchResponse = Awaited<ReturnType<typeof search>>;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function requestedQueries(params: SourceCheckParams, claim: string): string[] {
  const requested = Array.isArray(params.queries)
    ? params.queries
        .filter((query): query is string => isStringValue(query))
        .map((query) => query.trim())
        .filter(Boolean)
    : [];
  return (requested.length > 0 ? requested : [claim]).slice(0, MAX_SOURCE_QUERIES);
}

function resultsPerQuery(numResults: number | undefined): number {
  if (!isNumberValue(numResults) || !Number.isFinite(numResults)) return 5;
  return Math.min(20, Math.max(1, Math.floor(numResults)));
}

function buildSourceCheckRequest(params: SourceCheckParams, claim: string): SourceCheckRequest {
  return {
    claim,
    queries: requestedQueries(params, claim),
    numResults: resultsPerQuery(params.num_results),
    domainFilter: Array.isArray(params.domain_filter)
      ? params.domain_filter.filter((domain): domain is string => isStringValue(domain))
      : undefined,
    recencyFilter: normalizeRecencyFilter(params.recency_filter),
    requestedProvider: params.provider,
  };
}

function recordSourceResponse(
  collected: SourceSearchCollection,
  query: string,
  response: SearchResponse,
): void {
  collected.provider ??= response.provider;
  collected.backend ??= response.transport;
  for (const warning of response.warnings ?? []) collected.warnings.add(warning);
  if (response.answer) collected.summaries.push(`${query}: ${response.answer}`);
  for (const result of response.results) {
    if (!collected.resultsByUrl.has(result.url)) collected.resultsByUrl.set(result.url, result);
  }
}

async function searchSourceQuery(
  request: SourceCheckRequest,
  query: string,
  collected: SourceSearchCollection,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<"continue" | "stop"> {
  try {
    const response = await search(query, {
      provider: resolveRequestedProvider(request.requestedProvider),
      numResults: request.numResults,
      recencyFilter: request.recencyFilter,
      domainFilter: request.domainFilter,
      signal,
      extensionContext: ctx,
    });
    if (signal?.aborted) return "stop";
    recordSourceResponse(collected, query, response);
    return "continue";
  } catch (cause) {
    if (signal?.aborted || isAbortError(cause)) return "stop";
    collected.errors.push({ query, error: errorMessage(cause) });
    return "continue";
  }
}

async function searchSources(
  session: SessionRun,
  request: SourceCheckRequest,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<SourceSearchCollection> {
  const collected: SourceSearchCollection = {
    resultsByUrl: new Map(),
    summaries: [],
    errors: [],
    provider: undefined,
    backend: undefined,
    warnings: new Set(),
  };
  for (const query of request.queries) {
    if (signal?.aborted) break;
    const outcome = await searchSourceQuery(request, query, collected, signal, ctx);
    session.assertCurrent();
    if (outcome === "stop") break;
  }
  return collected;
}

async function fetchSourcePages(
  scope: SessionScope,
  results: SearchResult[],
  signal: AbortSignal | undefined,
): Promise<ExtractedContent[]> {
  const urls = results.slice(0, MAX_FETCHED_SOURCES).map((result) => result.url);
  try {
    return await fetchAllContent(scope, urls, signal);
  } catch (cause) {
    if (signal?.aborted || isAbortError(cause)) throw cause;
    return urls.map((url) => ({ url, title: "", content: "", error: errorMessage(cause) }));
  }
}

function buildSourceArtifact(
  request: SourceCheckRequest,
  collected: SourceSearchCollection,
  results: SearchResult[],
  fetched: ExtractedContent[],
): ResearchArtifact {
  const { summaries } = collected;
  const artifact = withClaimAssessment(
    buildResearchArtifact({
      query: request.claim,
      provider: collected.provider,
      backend: collected.backend,
      warnings: [...collected.warnings],
      summary: summaries.length > 0 ? summaries.join("\n\n") : undefined,
      results,
      fetched,
      recency: request.recencyFilter,
      domainFilter: request.domainFilter,
    }),
    [request.claim],
  );
  if (collected.errors.length > 0) artifact.errors = collected.errors;
  return artifact;
}

export function registerSourceCheckTool(
  pi: ExtensionAPI,
  _runtime: SearchRuntime,
  toolNames: ToolNames,
  getSearchContentEnabled: boolean,
): void {
  pi.registerTool({
    name: toolNames.sourceCheck,
    label: "Check sources",
    description:
      "Check a claim against web sources and return a bounded machine-readable research artifact with exact passage citations.",
    promptSnippet: "Verify a claim with passage-level source citations.",
    parameters: SOURCE_CHECK_PARAMETERS,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      rejectLegacyParamNames(Object.keys(params), [
        "numResults",
        "fetchContent",
        "recencyFilter",
        "domainFilter",
      ]);
      const claim = isStringValue(params.claim) ? params.claim.trim() : "";
      if (!claim) {
        return {
          content: [{ type: "text", text: "Error: 'claim' is required." }],
          details: { error: "Missing claim" },
        };
      }
      const request = buildSourceCheckRequest(params, claim);
      return runSessionTool(ctx, async (session) => {
        const { scope } = session;
        const collected = await searchSources(session, request, signal, ctx);
        const results = [...collected.resultsByUrl.values()]
          .slice(0, MAX_RANKED_SOURCES)
          .map((result, index) => ({ ...result, rank: index + 1 }));
        const fetched =
          params.fetch_content && results.length > 0
            ? await fetchSourcePages(scope, results, signal)
            : [];
        session.assertCurrent();
        const artifact = buildSourceArtifact(request, collected, results, fetched);
        storeResearchArtifact(scope.results, artifact);
        pi.appendEntry("web-search-results", {
          id: artifact.id,
          type: "research",
          timestamp: artifact.timestamp,
          artifact,
        });
        const contentToolName = getSearchContentEnabled ? toolNames.getSearchContent : null;
        return {
          content: [
            { type: "text" as const, text: formatSourceCheckResult(artifact, contentToolName) },
          ],
          details: {
            responseId: artifact.id,
            artifact,
            sourceCount: artifact.sources.length,
            passageCount: artifact.passages.length,
          },
        };
      });
    },
  });
}
