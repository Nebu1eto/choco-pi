import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai/compat";
import type { ExtractedContent, ExtractOptions } from "../extract.ts";
import { normalizeFetchContentParams, type NormalizedFetchContentParams } from "../fetch-params.ts";
import { resolveAuthFetchProfile, type AuthFetchProfile } from "../auth-fetch.ts";
import { answerFromPage } from "../page-query.ts";
import { formatMultiUrlFetchSummary, type FetchSummaryRetrieval } from "../fetch-continuation.ts";
import { generateId, type StoredSearchData } from "../storage.ts";
import {
  getMaxInlineContentChars,
  initialContentSlice,
  storeFetchResult,
  stripThumbnails,
  type DetailObject,
  type InitialContentSlice,
  type ToolNames,
} from "../extension-config.ts";
import { fetchAllContent } from "../search-runtime.ts";
import type { SessionRun } from "../session-scope.ts";

type ToolResult = AgentToolResult<DetailObject>;
type FetchOptions = NormalizedFetchContentParams["options"];
type FetchMode = NonNullable<FetchOptions["mode"]>;
type PageAnswerContext = Parameters<typeof answerFromPage>[1];
type StoredFetchData = StoredSearchData & { type: "fetch"; urls: ExtractedContent[] };

export interface FetchToolEnvironment {
  pi: ExtensionAPI;
  toolNames: ToolNames;
  getSearchContentEnabled: boolean;
}

export interface FetchRequest {
  urlList: string[];
  options: FetchOptions;
  mode: FetchMode;
  answerQuestion: string | undefined;
  authFetchProfile: AuthFetchProfile | undefined;
}

interface StoredFetch {
  responseId: string;
  storedContent: boolean;
}

export type PreparedFetch = { request: FetchRequest } | { result: ToolResult };

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function errorResult(text: string, error: string): ToolResult {
  return { content: [{ type: "text", text }], details: { error } };
}

function modeConflict(mode: FetchMode, options: FetchOptions): ToolResult | null {
  if (mode === "answer" && !options.prompt) {
    return errorResult("Error: mode answer requires prompt.", "mode answer requires prompt");
  }
  if (mode === "raw" && (options.forceClone === true || options.prompt || options.answerModel)) {
    return errorResult(
      "Error: mode raw cannot be combined with force_clone, prompt, or answer_model.",
      "Incompatible raw mode options",
    );
  }
  if (mode !== "answer" && options.answerModel) {
    return errorResult(
      "Error: answer_model requires mode answer.",
      "answer_model requires mode answer",
    );
  }
  if (mode === "answer" && options.auth !== undefined) {
    return errorResult(
      "Error: auth cannot be combined with mode answer.",
      "auth cannot be combined with mode answer",
    );
  }
  return null;
}

async function resolveRequestedAuth(
  auth: FetchOptions["auth"],
): Promise<{ profile: AuthFetchProfile | undefined } | { result: ToolResult }> {
  if (auth === undefined) return { profile: undefined };
  try {
    return { profile: await resolveAuthFetchProfile(auth) };
  } catch (cause) {
    const error = errorMessage(cause);
    return { result: errorResult(`Error: ${error}`, error) };
  }
}

export async function prepareFetchRequest(
  params: Parameters<typeof normalizeFetchContentParams>[0],
): Promise<PreparedFetch> {
  let normalized: NormalizedFetchContentParams;
  try {
    normalized = normalizeFetchContentParams(params);
  } catch (cause) {
    const error = errorMessage(cause);
    return { result: errorResult(`Error: ${error}`, error) };
  }
  const { urlList, options } = normalized;
  const mode = options.mode ?? "readable";
  const conflict = modeConflict(mode, options);
  if (conflict) return { result: conflict };
  const auth = await resolveRequestedAuth(options.auth);
  if ("result" in auth) return auth;
  if (urlList.length === 0) {
    return { result: errorResult("Error: No URL provided.", "No URL provided") };
  }
  const answerQuestion = mode === "answer" ? options.prompt : undefined;
  return { request: { urlList, options, mode, answerQuestion, authFetchProfile: auth.profile } };
}

function buildExtractOptions(request: FetchRequest): ExtractOptions {
  const { answerModel: _answerModel, auth: _auth, ...extractionOptions } = request.options;
  let fetchOptions: ExtractOptions;
  if (request.mode === "answer") {
    const { prompt: _prompt, ...rest } = extractionOptions;
    fetchOptions = rest;
  } else {
    fetchOptions = extractionOptions;
  }
  if (request.authFetchProfile) fetchOptions.authFetchProfile = request.authFetchProfile;
  return fetchOptions;
}

async function answerPage(
  result: ExtractedContent,
  question: string,
  answerModel: string | undefined,
  ctx: PageAnswerContext,
  signal: AbortSignal | undefined,
): Promise<ExtractedContent> {
  if (result.error) return result;
  if (result.thumbnail || result.mimeType?.startsWith("image/")) {
    return { ...result, error: "Page answer requires textual fetched content" };
  }
  try {
    const answerOptions: Parameters<typeof answerFromPage>[0] = {
      question,
      pageText: result.content,
      sourceUrl: result.url,
    };
    if (answerModel) answerOptions.model = answerModel;
    const answer = await answerFromPage(answerOptions, ctx, signal);
    return { ...result, content: answer.text };
  } catch (cause) {
    return { ...result, error: `Page answer failed: ${errorMessage(cause)}` };
  }
}

function answerPages(
  fetchResults: ExtractedContent[],
  question: string,
  answerModel: string | undefined,
  ctx: PageAnswerContext,
  signal: AbortSignal | undefined,
): Promise<ExtractedContent[]> {
  return Promise.all(
    fetchResults.map((result) => answerPage(result, question, answerModel, ctx, signal)),
  );
}
function continuationHint(env: FetchToolEnvironment, stored: StoredFetch, offset: number): string {
  if (!stored.storedContent)
    return "Authenticated fetch cache is off; repeat the fetch to read more.";
  if (!env.getSearchContentEnabled) return "Content retrieval is not registered.";
  return `Use ${env.toolNames.getSearchContent}({ response_id: "${stored.responseId}", url_index: 0, offset: ${offset} }) for the next slice.`;
}

function truncationFooter(
  env: FetchToolEnvironment,
  slice: InitialContentSlice,
  fullLength: number,
  stored: StoredFetch,
): string {
  const shown = `\n\n---\nShowing ${slice.endOffset} of ${fullLength} chars, ${slice.shownBytes} of ${slice.totalBytes} bytes, and ${slice.shownLines} of ${slice.totalLines} lines. `;
  return shown + continuationHint(env, stored, slice.endOffset);
}

function singleUrlError(
  request: FetchRequest,
  error: string,
  stored: StoredFetch,
  prompt: string | undefined,
): ToolResult {
  const details: DetailObject = {
    urls: request.urlList,
    urlCount: 1,
    successful: 0,
    error,
    prompt,
  };
  if (stored.storedContent) details.responseId = stored.responseId;
  return { content: [{ type: "text", text: `Error: ${error}` }], details };
}

function singleUrlContent(
  result: ExtractedContent,
  output: string,
): Array<TextContent | ImageContent> {
  const content: Array<TextContent | ImageContent> = [];
  if (result.thumbnail) {
    content.push({
      type: "image",
      data: result.thumbnail.data,
      mimeType: result.thumbnail.mimeType,
    });
  }
  content.push({ type: "text", text: output });
  return content;
}

function singleUrlResult(
  env: FetchToolEnvironment,
  request: FetchRequest,
  result: ExtractedContent,
  stored: StoredFetch,
  prompt: string | undefined,
): ToolResult {
  if (result.error) return singleUrlError(request, result.error, stored, prompt);
  const fullLength = result.content.length;
  const slice = initialContentSlice(result.content, getMaxInlineContentChars());
  const truncated = slice.endOffset < fullLength;
  const footer = truncated ? truncationFooter(env, slice, fullLength, stored) : "";
  const imageCount = result.thumbnail ? 1 : 0;
  const details: DetailObject = {
    urls: request.urlList,
    urlCount: 1,
    successful: 1,
    totalChars: fullLength,
    title: result.title,
    truncated,
    hasImage: imageCount > 0,
    imageCount,
    prompt,
    mode: request.mode,
    mimeType: result.mimeType,
    status: result.status,
    totalBytes: slice.totalBytes,
    totalLines: slice.totalLines,
    shownBytes: slice.shownBytes,
    shownLines: slice.shownLines,
  };
  if (stored.storedContent) details.responseId = stored.responseId;
  return { content: singleUrlContent(result, slice.text + footer), details };
}

function summaryRetrieval(env: FetchToolEnvironment, stored: StoredFetch): FetchSummaryRetrieval {
  if (!stored.storedContent) return { kind: "cache-off" };
  if (!env.getSearchContentEnabled) return { kind: "unregistered" };
  return {
    kind: "stored",
    toolName: env.toolNames.getSearchContent,
    responseId: stored.responseId,
    maxSliceChars: getMaxInlineContentChars(),
  };
}

function multiUrlResult(
  env: FetchToolEnvironment,
  request: FetchRequest,
  presented: ExtractedContent[],
  storedUrls: ExtractedContent[],
  stored: StoredFetch,
): ToolResult {
  const output = formatMultiUrlFetchSummary(
    presented.map((result, index) => ({
      url: result.url,
      title: result.title,
      error: result.error,
      content: storedUrls[index]?.content ?? result.content,
    })),
    summaryRetrieval(env, stored),
  );
  const details: DetailObject = {
    urls: request.urlList,
    urlCount: request.urlList.length,
    successful: presented.filter((result) => !result.error).length,
    totalChars: presented.reduce((sum, result) => sum + result.content.length, 0),
  };
  if (stored.storedContent) details.responseId = stored.responseId;
  return { content: [{ type: "text", text: output }], details };
}

export async function runFetchRequest(
  env: FetchToolEnvironment,
  request: FetchRequest,
  prompt: string | undefined,
  signal: AbortSignal | undefined,
  ctx: PageAnswerContext,
  session: SessionRun,
): Promise<ToolResult> {
  const { scope } = session;
  const fetchResults = await fetchAllContent(
    scope,
    request.urlList,
    signal,
    buildExtractOptions(request),
  );
  session.assertCurrent();
  const question = request.answerQuestion;
  const presented =
    question === undefined
      ? fetchResults
      : await answerPages(fetchResults, question, request.options.answerModel, ctx, signal);
  session.assertCurrent();
  const responseId = generateId();
  const data: StoredFetchData = {
    id: responseId,
    type: "fetch",
    timestamp: Date.now(),
    urls: stripThumbnails(fetchResults),
  };
  const stored: StoredFetch = {
    responseId,
    storedContent: await storeFetchResult(
      env.pi,
      scope.results,
      responseId,
      data,
      request.authFetchProfile,
    ),
  };
  session.assertCurrent();
  if (request.urlList.length === 1) {
    return singleUrlResult(env, request, presented[0], stored, prompt);
  }
  return multiUrlResult(env, request, presented, data.urls, stored);
}
