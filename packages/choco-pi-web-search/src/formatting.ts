import type {
  JsonRecord,
  SearchAction,
  SearchAttemptDiagnostic,
  SearchCapability,
  SearchErrorKind,
  SearchProviderFamily,
  SearchRequest,
  SearchResponse,
} from "./contract.ts";
import type { SearchAdapter } from "./scope.ts";

export function actionFor(request: SearchRequest): SearchAction {
  if (request.action) return request.action;
  if (request.imageQuery) return "image";
  if (request.open || request.url) return "open";
  if (request.click) return "click";
  if (request.find) return "find";
  return "search";
}

export function isValidDomain(domain: string): boolean {
  const bareDomain = domain.startsWith("-") ? domain.slice(1) : domain;
  if (bareDomain.length > 253 || bareDomain.endsWith(".")) return false;
  const labels = bareDomain.split(".");
  if (labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

const CAPABILITY_TRIGGERS: ReadonlyArray<
  readonly [SearchCapability, (request: SearchRequest) => boolean]
> = [
  ["url", (request) => Boolean(request.url)],
  ["lineno", (request) => request.lineno !== undefined],
  ["recencyFilter", (request) => Boolean(request.recencyFilter)],
  ["recencyDays", (request) => request.recencyDays !== undefined],
  ["domainFilter", (request) => Boolean(request.domainFilter)],
  [
    "domainExclusions",
    (request) => request.domainFilter?.some((domain) => domain.startsWith("-")) === true,
  ],
  ["includeContent", (request) => Boolean(request.includeContent)],
  ["country", (request) => Boolean(request.country)],
  ["language", (request) => Boolean(request.language)],
  ["safesearch", (request) => Boolean(request.safesearch)],
  ["offset", (request) => request.offset !== undefined],
  ["exaSearchType", (request) => Boolean(request.exaSearchType)],
  ["answerMode", (request) => Boolean(request.answerMode)],
  ["responseLength", (request) => Boolean(request.responseLength)],
  ["searchContextSize", (request) => Boolean(request.searchContextSize)],
];

export function requiredCapabilities(request: SearchRequest): SearchCapability[] {
  const required = new Set(request.requiredCapabilities ?? []);
  for (const [capability, isRequested] of CAPABILITY_TRIGGERS) {
    if (isRequested(request)) required.add(capability);
  }
  return [...required];
}

export function toolParamName(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export function incompatibility(
  adapter: SearchAdapter,
  request: SearchRequest,
): string | undefined {
  const action = actionFor(request);
  if (!adapter.capabilities.actions.includes(action)) return `action ${action} is unsupported`;
  for (const capability of requiredCapabilities(request)) {
    if (adapter.capabilities.constraints?.[capability] !== true)
      return `${toolParamName(capability)} is unsupported`;
  }
  return undefined;
}

export function normalizeSearchRequest(request: SearchRequest): SearchRequest {
  if (request.exaSearchType === undefined) return request;
  const existingExa = request.providerOptions?.exa;
  if (existingExa?.searchType !== undefined) return request;
  const mergedExa: JsonRecord = {
    ...existingExa,
    searchType: request.exaSearchType,
  };
  const mergedOptions = {
    ...request.providerOptions,
    exa: mergedExa,
  };
  return {
    ...request,
    providerOptions: mergedOptions,
  };
}

export function combineResponses(
  responses: SearchResponse[],
  failures: Array<{ provider: SearchProviderFamily; error: string; kind: SearchErrorKind }>,
  attempts: SearchAttemptDiagnostic[],
): SearchResponse {
  const seen = new Set<string>();
  const results = responses
    .flatMap((response) => response.results)
    .filter((result) => {
      if (seen.has(result.url)) return false;
      seen.add(result.url);
      return true;
    });
  const response: SearchResponse = {
    answer: responses
      .map((response) => response.answer)
      .filter(Boolean)
      .join("\n\n"),
    results,
    inlineContent: responses.flatMap((response) => response.inlineContent ?? []),
    warnings: responses.flatMap((response) => response.warnings ?? []),
    references: responses.flatMap((response) => response.references ?? []),
    provider: "all",
    adapterId: "all",
    transport: "multiple",
    attempts,
    providerResponses: responses,
  };
  if (failures.length > 0) response.providerErrors = failures;
  return response;
}
