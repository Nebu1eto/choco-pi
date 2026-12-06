import type {
  SearchAdapterContext,
  SearchAdapterResponse,
  SearchError,
} from "../../../choco-pi-web-search/index.ts";
import { parseAntigravityApiKey } from "../auth/credential.ts";
import { getActiveCatalog } from "../catalog/group.ts";
import { postV1Internal } from "../client/http.ts";
import { PROVIDER_ID, SIGN_IN_HINT } from "../config.ts";
import { AntigravityError } from "../errors.ts";
import {
  assertCurrent,
  GOOGLE_SEARCH_ADAPTER_ID,
  registryFor,
  searchError,
  searchErrorFromAntigravity,
  type GoogleSearchRegistry,
  type GoogleSearchRequest,
  type GoogleSearchRuntime,
} from "./adapter.ts";
import {
  buildGoogleSearchTool,
  buildGroundingRequest,
  searchQueries,
  selectWebSearchModel,
} from "./request.ts";
import {
  groundingResponseValidator,
  isGroundingFailure,
  normalizeGrounding,
  type GroundingFailure,
  type GroundingResponse,
  type NormalizedGrounding,
} from "./response.ts";

const DEFAULT_RESULT_LIMIT = 20;

async function resolveCredential(
  registry: GoogleSearchRegistry,
  context: SearchAdapterContext,
  generation: number,
): Promise<{ token: string; projectId: string }> {
  let apiKey: string | undefined;
  try {
    apiKey = await registry.getApiKeyForProvider(PROVIDER_ID);
  } catch (cause) {
    assertCurrent(context, generation);
    throw searchError(
      "auth",
      `Google Antigravity credentials could not be resolved; ${SIGN_IN_HINT}`,
      {
        cause,
      },
    );
  }
  assertCurrent(context, generation);
  if (!apiKey) {
    throw searchError("auth", `Google Antigravity is not signed in; ${SIGN_IN_HINT}`);
  }
  try {
    return parseAntigravityApiKey(apiKey);
  } catch (cause) {
    if (cause instanceof AntigravityError) throw searchErrorFromAntigravity(cause);
    throw searchError("auth", `Google Antigravity credential is malformed; ${SIGN_IN_HINT}`);
  }
}

function requireRegistry(
  runtime: GoogleSearchRuntime,
  context: SearchAdapterContext,
): GoogleSearchRegistry {
  const registry = registryFor(runtime, context);
  if (!registry) {
    throw searchError("config", "Google search requires a Pi host context with a model registry");
  }
  return registry;
}

function searchModel(runtime: GoogleSearchRuntime, context: SearchAdapterContext): string {
  const requestedModel = context.targetModel?.trim();
  if (requestedModel && requestedModel.length > 0) return requestedModel;
  const modelIds = runtime.getModelIds
    ? runtime.getModelIds()
    : getActiveCatalog().webSearchModelIds;
  return selectWebSearchModel(modelIds);
}

interface GroundingCall {
  body: ReturnType<typeof buildGroundingRequest>;
  token: string;
  generation: number;
}

async function postGrounding(
  runtime: GoogleSearchRuntime,
  context: SearchAdapterContext,
  call: GroundingCall,
): Promise<GroundingResponse> {
  try {
    return await postV1Internal("generateContent", call.body, {
      token: call.token,
      validator: groundingResponseValidator,
      signal: context.signal,
      timeoutMs: runtime.timeoutMs,
      fetch: runtime.fetch,
      endpoints: runtime.endpoints,
    });
  } catch (cause) {
    assertCurrent(context, call.generation);
    if (cause instanceof AntigravityError) throw searchErrorFromAntigravity(cause);
    throw searchError("invalid-response", "Google search failed unexpectedly", {
      cause,
      retryable: true,
    });
  }
}

function groundingFailureError(failure: GroundingFailure): SearchError {
  if (failure.kind === "blocked") {
    return searchError("invalid-response", `Google search was blocked (${failure.reason})`, {
      retryable: false,
    });
  }
  const finish = failure.finishReason ? ` (finish reason ${failure.finishReason})` : "";
  return searchError("invalid-response", `Google search returned no answer or sources${finish}`, {
    retryable: true,
  });
}

function groundingWarnings(normalized: NormalizedGrounding, limit: number): string[] {
  const warnings: string[] = [];
  if (normalized.ungrounded) {
    warnings.push(
      "Google returned an answer without grounding metadata; it may not reflect a web search.",
    );
  }
  if (normalized.finishReason === "MAX_TOKENS") {
    warnings.push("Google search answer hit the output limit and may be truncated.");
  }
  if (normalized.results.length > limit) {
    warnings.push(`Google returned ${normalized.results.length} sources; limited to ${limit}.`);
  }
  return warnings;
}

function groundedSearchResponse(
  normalized: NormalizedGrounding,
  model: string,
  limit: number,
): SearchAdapterResponse {
  const response: SearchAdapterResponse = {
    answer: normalized.answer,
    results: normalized.results.slice(0, limit),
    native: {
      backend: GOOGLE_SEARCH_ADAPTER_ID,
      providerFamily: "google",
      model,
      webSearchQueries: normalized.webSearchQueries,
      citations: normalized.citations.map((citation) => ({
        text: citation.text,
        sources: [...citation.sources],
      })),
    },
  };
  const warnings = groundingWarnings(normalized, limit);
  if (warnings.length > 0) response.warnings = warnings;
  return response;
}

export async function executeGoogleSearch(
  runtime: GoogleSearchRuntime,
  request: GoogleSearchRequest,
  context: SearchAdapterContext,
): Promise<SearchAdapterResponse> {
  const generation = context.generation;
  assertCurrent(context, generation);
  const queries = searchQueries(request);
  if (queries.length === 0) throw searchError("invalid-request", "Google search requires a query");
  const registry = requireRegistry(runtime, context);
  const credential = await resolveCredential(registry, context, generation);
  const startedAt = runtime.now();
  const model = searchModel(runtime, context);
  const body = buildGroundingRequest({
    projectId: credential.projectId,
    model,
    queries,
    tool: buildGoogleSearchTool(request, startedAt),
    now: startedAt,
  });
  const raw = await postGrounding(runtime, context, { body, token: credential.token, generation });
  assertCurrent(context, generation);
  const normalized = normalizeGrounding(raw);
  if (isGroundingFailure(normalized)) throw groundingFailureError(normalized);
  return groundedSearchResponse(normalized, model, request.numResults ?? DEFAULT_RESULT_LIMIT);
}
