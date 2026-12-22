import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { DEFAULT_WEB_SEARCH_PROVIDER, WEB_SEARCH_PROVIDERS } from "./config.ts";
import { fullDescription, stringEnum, type SchemaDescribe } from "./json-schema.ts";
import { hostParams } from "./schema-bridge.ts";

export const AGENT_BROWSER_WEB_SEARCH_TOOL_NAME = "agent_browser_web_search";
export const DEFAULT_SEARCH_RESULT_COUNT = 5;
export const MAX_SEARCH_RESULT_COUNT = 10;
const EXA_SEARCH_TYPES = [
  "auto",
  "fast",
  "instant",
  "deep-lite",
  "deep",
  "deep-reasoning",
] as const;
export type ExaSearchType = (typeof EXA_SEARCH_TYPES)[number];
const WEB_SEARCH_PROVIDER_PARAM_VALUES = ["auto", ...WEB_SEARCH_PROVIDERS] as const;
export type WebSearchProviderParam = (typeof WEB_SEARCH_PROVIDER_PARAM_VALUES)[number];

export type SearchFreshness = "pd" | "pw" | "pm" | "py";

export type WebSearchToolDetails = {
  provider: "brave" | "exa";
  query: string;
  returnedQuery: string;
  count: number;
  offset: number;
  fetchedAt: string;
  results: Array<{
    title: string;
    url: string;
    description?: string;
    highlights?: string[];
    source?: string;
    age?: string;
    language?: string;
  }>;
  searchType?: string;
  requestId?: string;
};

export type AgentBrowserWebSearchParamsInput = {
  country?: string;
  count?: number;
  freshness?: SearchFreshness;
  offset?: number;
  provider?: WebSearchProviderParam;
  query: string;
  safesearch?: "off" | "moderate" | "strict";
  search_lang?: string;
  search_type?: ExaSearchType;
};

export function createAgentBrowserWebSearchParamsSchema(
  describe: SchemaDescribe = fullDescription,
) {
  return obj({
    query: str({
      minLength: 1,
      ...describe("Search query to run with the configured Exa or Brave web search provider."),
    }),
    provider: opt(
      stringEnum(WEB_SEARCH_PROVIDER_PARAM_VALUES, {
        ...describe(
          `Optional provider override. auto uses configured keys and preferredProvider; when both Exa and Brave are available, the default preferred provider is ${DEFAULT_WEB_SEARCH_PROVIDER}.`,
        ),
      }),
    ),
    search_type: opt(
      stringEnum(EXA_SEARCH_TYPES, {
        ...describe(
          "Optional Exa search type. Defaults to auto; ignored by Brave. Use deep/deep-reasoning only for harder research because they are slower.",
        ),
      }),
    ),
    count: opt(
      int({
        minimum: 1,
        maximum: MAX_SEARCH_RESULT_COUNT,
        ...describe(
          `Number of web results to return. Defaults to ${DEFAULT_SEARCH_RESULT_COUNT}; max ${MAX_SEARCH_RESULT_COUNT}.`,
        ),
      }),
    ),
    offset: opt(
      int({
        minimum: 0,
        maximum: 9,
        ...describe("Zero-based result offset for pagination. Defaults to 0."),
      }),
    ),
    country: opt(
      str({
        pattern: "^[A-Za-z]{2}$",
        ...describe("Optional 2-letter country code, such as US or GB."),
      }),
    ),
    search_lang: opt(
      str({
        minLength: 2,
        maxLength: 8,
        ...describe("Optional Brave search language code, such as en or en-US."),
      }),
    ),
    safesearch: opt(
      stringEnum(["off", "moderate", "strict"] as const, {
        ...describe(
          "Optional search safety setting. Brave forwards this as safesearch; Exa maps moderate/strict to moderation=true.",
        ),
      }),
    ),
    freshness: opt(
      stringEnum(["pd", "pw", "pm", "py"] as const, {
        ...describe(
          "Optional freshness window: pd=past day, pw=past week, pm=past month, py=past year.",
        ),
      }),
    ),
  });
}

export const AgentBrowserWebSearchParams = createAgentBrowserWebSearchParamsSchema();

export const AgentBrowserWebSearchHostParams = hostParams(AgentBrowserWebSearchParams);
