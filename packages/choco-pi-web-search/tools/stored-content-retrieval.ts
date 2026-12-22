import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ExtractedContent } from "../extract.ts";
import { findContent } from "../content-find.ts";
import { getResearchArtifact } from "../source-check.ts";
import type {
  QueryResultData,
  ResultStore,
  StoredResultLookup,
  StoredSearchData,
} from "../storage.ts";
import {
  formatInputValue,
  normalizeFindMode,
  normalizeFindQueries,
  type DetailObject,
} from "../extension-config.ts";
import {
  formatFullResults,
  formatSearchDiagnostics,
  searchDiagnosticDetails,
} from "../search-formatting.ts";

export type FindMode = "exact" | "case-insensitive" | "fuzzy";

export interface GetSearchContentParams {
  response_id: string;
  query?: string;
  query_index?: number;
  url?: string;
  url_index?: number;
  offset?: number;
  limit?: number;
  find_text?: string | string[];
  find_mode?: FindMode;
}

export interface RetrievalContext {
  store: ResultStore;
  params: GetSearchContentParams;
  maxInlineContentChars: number;
  storedContentSources: string;
  getSearchContentToolName: string;
}

type ToolResult = AgentToolResult<DetailObject>;
type FindOutcome = { found: ReturnType<typeof findContent> } | { error: string };
type QuerySelection = { query: QueryResultData } | { combined: true } | { result: ToolResult };
type UrlSelection = { urlData: ExtractedContent; index: number } | { result: ToolResult };
type SliceWindow = { offset: number; limit: number } | { result: ToolResult };

interface SliceTarget {
  subject: string;
  rangeSubject: string;
}

function textResult(text: string, details: DetailObject): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function responseLabel(ctx: RetrievalContext): string {
  return formatInputValue(ctx.params.response_id);
}

function findInText(
  content: string,
  findText: string | string[],
  findMode?: FindMode,
): FindOutcome {
  try {
    return {
      found: findContent(content, normalizeFindQueries(findText), normalizeFindMode(findMode)),
    };
  } catch (cause) {
    return { error: errorMessage(cause) };
  }
}

function findModeLabel(ctx: RetrievalContext): FindMode {
  return ctx.params.find_mode ?? "case-insensitive";
}

export function findOptionError(params: GetSearchContentParams): ToolResult | null {
  if (
    params.find_text !== undefined &&
    (params.offset !== undefined || params.limit !== undefined)
  ) {
    const offset = formatInputValue(params.offset);
    const limit = formatInputValue(params.limit);
    return textResult(
      `find_text cannot be combined with offset or limit. Received offset=${offset}, limit=${limit}; omit offset and limit when using find_text.`,
      { error: "Incompatible find options" },
    );
  }
  if (params.find_mode !== undefined && params.find_text === undefined) {
    return textResult(
      `find_mode ${formatInputValue(params.find_mode)} requires find_text; provide find_text or omit find_mode.`,
      { error: "find_mode requires find_text" },
    );
  }
  return null;
}

export function missingStoredResult(
  ctx: RetrievalContext,
  lookup: Extract<StoredResultLookup, { data: null }>,
): ToolResult {
  return textResult(
    `Error: No stored results for response_id ${responseLabel(ctx)}: ${lookup.message}. Use a response_id returned by ${ctx.storedContentSources}.`,
    {
      error: "Not found",
      responseId: ctx.params.response_id,
      reset: lookup.reset,
      disk: lookup.disk,
    },
  );
}

export function retrieveStoredContent(ctx: RetrievalContext, data: StoredSearchData): ToolResult {
  if (data.type === "research") return retrieveResearch(ctx);
  if (data.type === "search" && data.queries) return retrieveSearch(ctx, data.queries);
  if (data.type === "fetch" && data.urls) return retrieveFetch(ctx, data.urls);
  return textResult(
    `Invalid stored data for response_id ${responseLabel(ctx)}: received type ${formatInputValue(data.type)}. Use a response_id returned by ${ctx.storedContentSources}.`,
    { error: "Invalid data" },
  );
}

function sliceWindow(
  ctx: RetrievalContext,
  target: SliceTarget,
  contentLength: number,
): SliceWindow {
  const offset = ctx.params.offset ?? 0;
  const limit = ctx.params.limit ?? ctx.maxInlineContentChars;
  if (!Number.isInteger(offset) || offset < 0) {
    const text = `Invalid offset: received ${formatInputValue(offset)} for ${target.subject}; offset must be a non-negative integer. Use 0 or a larger integer.`;
    return { result: textResult(text, { error: "Invalid offset", offset }) };
  }
  const maxLimit = ctx.maxInlineContentChars;
  if (!Number.isInteger(limit) || limit <= 0 || limit > maxLimit) {
    const text = `Invalid limit: received ${formatInputValue(limit)} for ${target.subject}; limit must be an integer from 1 to ${maxLimit}. Use a value in that range.`;
    return { result: textResult(text, { error: "Invalid limit", limit, maxLimit }) };
  }
  if (offset > contentLength) {
    const text = `Offset ${offset} is out of range for ${target.rangeSubject}. Received offset ${offset}; valid range is 0-${contentLength}. Use an offset within that range.`;
    return { result: textResult(text, { error: "Offset out of range", offset, contentLength }) };
  }
  return { offset, limit };
}

function retrieveResearch(ctx: RetrievalContext): ToolResult {
  const artifact = getResearchArtifact(ctx.store, ctx.params.response_id);
  if (!artifact) {
    return textResult(
      `Error: stored research artifact for response_id ${responseLabel(ctx)} was not found. Use a response_id returned by ${ctx.storedContentSources}.`,
      { error: "Artifact not found", responseId: ctx.params.response_id },
    );
  }
  const serialized = JSON.stringify(artifact, null, 2);
  const subject = `response_id ${responseLabel(ctx)}`;
  const window = sliceWindow(ctx, { subject, rangeSubject: subject }, serialized.length);
  if ("result" in window) return window.result;
  const { offset, limit } = window;
  const endOffset = Math.min(offset + limit, serialized.length);
  const artifactSlice = serialized.slice(offset, endOffset);
  const hasMore = endOffset < serialized.length;
  return textResult(artifactSlice, {
    responseId: artifact.id,
    type: "research",
    contentLength: serialized.length,
    offset,
    limit,
    returnedChars: artifactSlice.length,
    nextOffset: hasMore ? endOffset : null,
    truncated: hasMore,
  });
}
function selectQuery(ctx: RetrievalContext, queries: QueryResultData[]): QuerySelection {
  const { params } = ctx;
  if (params.query !== undefined) return selectQueryByText(ctx, queries, params.query);
  if (params.query_index !== undefined) return selectQueryByIndex(ctx, queries, params.query_index);
  if (queries.length === 1) return { query: queries[0] };
  if (queries.length === 0) {
    return {
      result: textResult(`No queries were stored for response_id ${responseLabel(ctx)}.`, {
        error: "No queries stored",
      }),
    };
  }
  return { combined: true };
}

function selectQueryByText(
  ctx: RetrievalContext,
  queries: QueryResultData[],
  query: string,
): QuerySelection {
  const queryData = queries.find((entry) => entry.query === query);
  if (queryData) return { query: queryData };
  const available = queries.map((entry) => `"${entry.query}"`).join(", ");
  const received = formatInputValue(query);
  return {
    result: textResult(
      `Query ${received} was not found for response_id ${responseLabel(ctx)}. Received query=${received}. Available queries: ${available || "none"}. Use one of the available queries or query_index.`,
      { error: "Query not found" },
    ),
  };
}

function selectQueryByIndex(
  ctx: RetrievalContext,
  queries: QueryResultData[],
  queryIndex: number,
): QuerySelection {
  const queryData = queries[queryIndex];
  if (queryData) return { query: queryData };
  const available = queries.map((entry, index) => `${index}: "${entry.query}"`).join(", ");
  const received = formatInputValue(queryIndex);
  return {
    result: textResult(
      `Query index ${received} is out of range for response_id ${responseLabel(ctx)}. Received query_index=${received}; valid indexes are 0-${queries.length - 1}. Available queries: ${available || "none"}. Use one of the available indexes.`,
      { error: "Index out of range" },
    ),
  };
}

function retrieveSearch(ctx: RetrievalContext, queries: QueryResultData[]): ToolResult {
  const selection = selectQuery(ctx, queries);
  if ("result" in selection) return selection.result;
  if ("combined" in selection) return combinedQueriesResult(ctx, queries);
  return singleQueryResult(ctx, selection.query);
}

function formatCombinedQueries(queries: QueryResultData[]): string {
  return queries
    .map((entry, index) =>
      entry.error
        ? `## Query ${index}: "${entry.query}"\n\nError: ${entry.error}`
        : formatFullResults(entry),
    )
    .join("\n\n---\n\n");
}

function combinedQueriesResult(ctx: RetrievalContext, queries: QueryResultData[]): ToolResult {
  const combined = formatCombinedQueries(queries);
  const { params } = ctx;
  if (params.find_text !== undefined) {
    return findInCombinedQueries(ctx, combined, queries.length, params.find_text);
  }
  const offset = params.offset ?? 0;
  const limit = params.limit ?? ctx.maxInlineContentChars;
  const slice = combined.slice(offset, offset + limit);
  const truncated = offset + limit < combined.length;
  return textResult(slice, {
    queryCount: queries.length,
    contentLength: combined.length,
    offset,
    limit,
    returnedChars: slice.length,
    nextOffset: truncated ? offset + limit : null,
    truncated,
  });
}

function findInCombinedQueries(
  ctx: RetrievalContext,
  combined: string,
  queryCount: number,
  findText: string | string[],
): ToolResult {
  const outcome = findInText(combined, findText, ctx.params.find_mode);
  if ("error" in outcome) {
    const { error } = outcome;
    return textResult(
      `Unable to find ${formatInputValue(findText)} for response_id ${responseLabel(ctx)}: ${error}. Check find_text and use a supported find_mode.`,
      { error },
    );
  }
  const { text, ...findDetails } = outcome.found;
  return textResult(text, { queryCount, findMode: findModeLabel(ctx), ...findDetails });
}

function queryErrorResult(
  ctx: RetrievalContext,
  queryData: QueryResultData,
  error: string,
): ToolResult {
  const diagnostics = formatSearchDiagnostics(queryData);
  const diagnosticText =
    diagnostics.length > 0 ? `\n\nSearch diagnostics:\n${diagnostics.join("\n")}` : "";
  return textResult(
    `Error retrieving query ${formatInputValue(queryData.query)} from response_id ${responseLabel(ctx)}: ${error}. Check the stored search result and retry with another query or query_index if needed.${diagnosticText}`,
    { error, query: queryData.query, searchDiagnostics: searchDiagnosticDetails(queryData) },
  );
}

function singleQueryResult(ctx: RetrievalContext, queryData: QueryResultData): ToolResult {
  if (queryData.error) return queryErrorResult(ctx, queryData, queryData.error);
  const fullResults = formatFullResults(queryData);
  const summary: DetailObject = {
    query: queryData.query,
    resultCount: queryData.results.length,
    searchDiagnostics: searchDiagnosticDetails(queryData),
  };
  const findText = ctx.params.find_text;
  if (findText === undefined) return textResult(fullResults, summary);
  const outcome = findInText(fullResults, findText, ctx.params.find_mode);
  if ("error" in outcome) {
    const { error } = outcome;
    return textResult(
      `Unable to find ${formatInputValue(findText)} in query ${formatInputValue(queryData.query)} for response_id ${responseLabel(ctx)}: ${error}. Check find_text and use a supported find_mode.`,
      { error, query: queryData.query },
    );
  }
  const { text, ...findDetails } = outcome.found;
  return textResult(text, { ...summary, findMode: findModeLabel(ctx), ...findDetails });
}
function availableUrlList(urls: ExtractedContent[], withIndex: boolean): string {
  const available = urls
    .map((entry, index) => (withIndex ? `${index}: ${entry.url}` : entry.url))
    .join("\n  ");
  return available || "  none";
}

function selectUrl(ctx: RetrievalContext, urls: ExtractedContent[]): UrlSelection {
  const { params } = ctx;
  if (params.url !== undefined) return selectUrlByValue(ctx, urls, params.url);
  if (params.url_index !== undefined) return selectUrlByIndex(ctx, urls, params.url_index);
  return {
    result: textResult(
      `Specify url or url_index for response_id ${responseLabel(ctx)}. Available URLs:\n  ${availableUrlList(urls, true)}`,
      { error: "No URL specified" },
    ),
  };
}

function selectUrlByValue(
  ctx: RetrievalContext,
  urls: ExtractedContent[],
  url: string,
): UrlSelection {
  const index = urls.findIndex((entry) => entry.url === url);
  const urlData = urls[index];
  if (urlData) return { urlData, index };
  const received = formatInputValue(url);
  return {
    result: textResult(
      `URL ${received} was not found for response_id ${responseLabel(ctx)}. Received url=${received}. Available URLs:\n  ${availableUrlList(urls, false)}\nUse one of the available URLs or url_index.`,
      { error: "URL not found" },
    ),
  };
}

function selectUrlByIndex(
  ctx: RetrievalContext,
  urls: ExtractedContent[],
  index: number,
): UrlSelection {
  const urlData = urls[index];
  if (urlData) return { urlData, index };
  const received = formatInputValue(index);
  return {
    result: textResult(
      `URL index ${received} is out of range for response_id ${responseLabel(ctx)}. Received url_index=${received}; valid indexes are 0-${urls.length - 1}. Available URLs:\n  ${availableUrlList(urls, true)}\nUse one of the available indexes.`,
      { error: "Index out of range" },
    ),
  };
}

function retrieveFetch(ctx: RetrievalContext, urls: ExtractedContent[]): ToolResult {
  const selection = selectUrl(ctx, urls);
  if ("result" in selection) return selection.result;
  const { urlData, index } = selection;
  if (urlData.error) {
    return textResult(
      `Error retrieving URL ${formatInputValue(urlData.url)} from response_id ${responseLabel(ctx)}: ${urlData.error}. Check the stored fetch result and retry with another URL or url_index if needed.`,
      { error: urlData.error, url: urlData.url },
    );
  }
  const findText = ctx.params.find_text;
  if (findText !== undefined) return findInFetchedUrl(ctx, urlData, findText);
  return sliceFetchedUrl(ctx, urlData, index);
}

function pageHeading(urlData: ExtractedContent): string {
  return `# ${urlData.title || urlData.url}\n\n`;
}

function findInFetchedUrl(
  ctx: RetrievalContext,
  urlData: ExtractedContent,
  findText: string | string[],
): ToolResult {
  const outcome = findInText(urlData.content, findText, ctx.params.find_mode);
  if ("error" in outcome) {
    const { error } = outcome;
    return textResult(
      `Unable to find ${formatInputValue(findText)} in URL ${formatInputValue(urlData.url)} for response_id ${responseLabel(ctx)}: ${error}. Check find_text and use a supported find_mode.`,
      { error, url: urlData.url },
    );
  }
  const { text, ...findDetails } = outcome.found;
  return textResult(pageHeading(urlData) + text, {
    url: urlData.url,
    title: urlData.title,
    contentLength: urlData.content.length,
    findMode: findModeLabel(ctx),
    ...findDetails,
  });
}

function sliceFooter(
  ctx: RetrievalContext,
  slice: { offset: number; endOffset: number; limit: number; urlIndex: number; length: number },
): string {
  const hasMore = slice.endOffset < slice.length;
  if (!hasMore && slice.offset === 0) return "";
  const shown = `\n\n---\nShowing chars ${slice.offset}-${slice.endOffset} of ${slice.length}.`;
  if (!hasMore) return shown;
  return `${shown} Use ${ctx.getSearchContentToolName}({ response_id: "${ctx.params.response_id}", url_index: ${slice.urlIndex}, offset: ${slice.endOffset}, limit: ${slice.limit} }) for the next slice.`;
}

function sliceFetchedUrl(
  ctx: RetrievalContext,
  urlData: ExtractedContent,
  urlIndex: number,
): ToolResult {
  const length = urlData.content.length;
  const urlLabel = formatInputValue(urlData.url);
  const window = sliceWindow(
    ctx,
    {
      subject: `URL ${urlLabel}`,
      rangeSubject: `URL ${urlLabel} in response_id ${responseLabel(ctx)}`,
    },
    length,
  );
  if ("result" in window) return window.result;
  const { offset, limit } = window;
  const endOffset = Math.min(offset + limit, length);
  const contentSlice = urlData.content.slice(offset, endOffset);
  const hasMore = endOffset < length;
  const footer = sliceFooter(ctx, { offset, endOffset, limit, urlIndex, length });
  return textResult(pageHeading(urlData) + contentSlice + footer, {
    url: urlData.url,
    title: urlData.title,
    contentLength: length,
    offset,
    limit,
    returnedChars: contentSlice.length,
    nextOffset: hasMore ? endOffset : null,
    truncated: hasMore,
  });
}
