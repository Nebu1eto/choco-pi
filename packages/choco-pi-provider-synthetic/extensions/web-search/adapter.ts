import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type SearchAdapter,
  type SearchAdapterContext,
  SearchError,
  type SearchErrorKind,
  type SearchRequest,
} from "../../../choco-pi-web-search/index.ts";
import type { ResolvedSyntheticConfig } from "../../src/config.ts";
import {
  createSyntheticSearchBackend,
  SYNTHETIC_SEARCH_ADAPTER_ID,
  type SyntheticSearchAvailability,
  type SyntheticSearchExecution,
  type SyntheticSearchFailure,
} from "./backend.ts";

const MAX_TOTAL_SNIPPET_BYTES = 20_000;
const MAX_RESULT_SNIPPET_BYTES = 4_000;

export interface SyntheticSearchAdapterDependencies {
  getConfig: () => ResolvedSyntheticConfig;
  getConfigRevision: () => number;
}

function getApiKey(context: ExtensionContext | undefined): Promise<string | undefined> {
  return context
    ? context.modelRegistry.getApiKeyForProvider("synthetic")
    : Promise.resolve(undefined);
}

function coreErrorKind(failure: SyntheticSearchFailure): SearchErrorKind {
  switch (failure.kind) {
    case "aborted":
      return "cancelled";
    case "stale":
      return "stale-context";
    case "disabled":
    case "unconfigured":
      return "config";
    case "ineligible":
      return "entitlement";
    case "auth":
    case "quota":
    case "network":
      return failure.kind;
    case "request":
      return failure.retryable ? "transient" : "invalid-response";
    default: {
      const unhandled: never = failure.kind;
      return unhandled;
    }
  }
}

function throwCoreError(failure: SyntheticSearchFailure): never {
  throw new SearchError(coreErrorKind(failure), failure.message, {
    family: "synthetic",
    adapterId: SYNTHETIC_SEARCH_ADAPTER_ID,
    retryable: failure.retryable,
  });
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function queryFor(request: SearchRequest): string {
  if (request.query) return request.query;
  const queries = request.queries;
  if (queries?.length) return queries.join("\n");
  throw new SearchError("invalid-request", "Synthetic search requires a query", {
    family: "synthetic",
    adapterId: SYNTHETIC_SEARCH_ADAPTER_ID,
  });
}

type SearchBackend = ReturnType<typeof createSyntheticSearchBackend>;
type SearchSuccess = Extract<SyntheticSearchExecution, { ok: true }>;

function adapterAvailability(availability: SyntheticSearchAvailability) {
  if (availability.status === "error") throwCoreError(availability.error);
  if (availability.status === "available") {
    return {
      status: "available",
      transport: "synthetic-v2-search",
      billing: "subscription",
    } as const;
  }
  return {
    status: availability.status === "disabled" ? "disabled" : "unavailable",
    reason: availability.reason,
    transport: "synthetic-v2-search",
    billing: "subscription",
  } as const;
}

function snippetBudget(resultCount: number): number {
  if (resultCount === 0) return 0;
  return Math.min(MAX_RESULT_SNIPPET_BYTES, Math.floor(MAX_TOTAL_SNIPPET_BYTES / resultCount));
}

function searchWarnings(total: number, selected: number, excerpted: number): string[] {
  const warnings: string[] = [];
  if (selected < total) {
    warnings.push(`Synthetic returned ${total} results; limited to ${selected} by numResults.`);
  }
  if (excerpted > 0) {
    warnings.push(
      `${excerpted} Synthetic result snippet(s) were excerpted to the shared 20KB response budget.`,
    );
  }
  return warnings;
}

function adapterResponse(request: SearchRequest, execution: SearchSuccess) {
  const resultLimit = request.numResults ?? execution.results.length;
  const selected = execution.results.slice(0, resultLimit);
  const maxSnippetBytes = snippetBudget(selected.length);
  let excerpted = 0;
  const results = selected.map((result) => {
    const snippet = truncateUtf8(result.text, maxSnippetBytes);
    if (snippet !== result.text) excerpted++;
    return { title: result.title, url: result.url, snippet };
  });
  return {
    answer: "",
    results,
    warnings: searchWarnings(execution.results.length, selected.length, excerpted),
    native: {
      backend: SYNTHETIC_SEARCH_ADAPTER_ID,
      providerFamily: "synthetic",
      published: selected.map((result) => result.published),
    },
  };
}

export function createSyntheticSearchAdapter(
  dependencies: SyntheticSearchAdapterDependencies,
): SearchAdapter {
  const contextBackends = new WeakMap<ExtensionContext, SearchBackend>();
  let contextlessBackend: SearchBackend | undefined;

  function createBackend(context: ExtensionContext | undefined): SearchBackend {
    return createSyntheticSearchBackend({
      loadConfig: () =>
        Promise.resolve({
          ...dependencies.getConfig(),
          eligibilityRevision: dependencies.getConfigRevision(),
        }),
      getApiKey: async () => getApiKey(context),
    });
  }

  function backendFor(context: ExtensionContext | undefined): SearchBackend {
    if (!context) {
      contextlessBackend ??= createBackend(undefined);
      return contextlessBackend;
    }
    const existing = contextBackends.get(context);
    if (existing) return existing;
    const backend = createBackend(context);
    contextBackends.set(context, backend);
    return backend;
  }

  return {
    id: SYNTHETIC_SEARCH_ADAPTER_ID,
    family: "synthetic",
    transport: "synthetic-v2-search",
    billing: "subscription",
    capabilities: {
      actions: ["search"],
      constraints: { numResults: true },
    },
    async availability(context: SearchAdapterContext) {
      const backend = backendFor(context.context);
      return adapterAvailability(await backend.resolveAvailability(context.signal));
    },
    async execute(request, context) {
      const backend = backendFor(context.context);
      const execution = await backend.search(queryFor(request), context.signal);
      if (!execution.ok) throwCoreError(execution.error);
      return adapterResponse(request, execution);
    },
  };
}
