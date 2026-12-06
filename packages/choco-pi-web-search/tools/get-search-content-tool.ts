import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { arr, int, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { hostParams } from "../schema-bridge.ts";
import { rejectLegacyParamNames } from "../snake-params.ts";
import { nonEmptyString } from "../value-guards.ts";
import { resolveStoredResult } from "../storage.ts";
import { buildSearchErrorPlan } from "../render-search-error.ts";
import {
  getMaxInlineContentChars,
  type DetailObject,
  type ExtensionTheme,
  type ToolNames,
  type WebSearchConfig,
} from "../extension-config.ts";
import { renderSearchErrorPlan } from "../search-formatting.ts";
import type { GetSearchContentParams, RetrievalContext } from "./stored-content-retrieval.ts";
import {
  detailNumber,
  detailString,
  firstTextContent,
  truncateDisplay,
  truncatePreview,
} from "./result-details.ts";

let storedContentRetrieval: Promise<typeof import("./stored-content-retrieval.ts")> | undefined;

function loadStoredContentRetrieval(): Promise<typeof import("./stored-content-retrieval.ts")> {
  storedContentRetrieval ??= import("./stored-content-retrieval.ts");
  return storedContentRetrieval;
}

const FIND_TEXT_SCHEMA = str({ minLength: 1, maxLength: 500 });

function getSearchContentParameters(
  storedContentSources: string,
  searchQueryDescription: string,
  maxInlineContentChars: number,
) {
  return hostParams(
    obj({
      response_id: str({ description: `The response_id from ${storedContentSources}` }),
      query: opt(str({ description: searchQueryDescription })),
      query_index: opt(int({ minimum: 0, description: "Get content for query at index" })),
      url: opt(str({ description: "Get content for this URL" })),
      url_index: opt(int({ minimum: 0, description: "Get content for URL at index" })),
      offset: opt(
        int({
          minimum: 0,
          description: "Slice offset; cannot be combined with find_text.",
        }),
      ),
      limit: opt(
        int({
          minimum: 1,
          maximum: maxInlineContentChars,
          description: "Slice length; cannot be combined with find_text.",
        }),
      ),
      find_text: opt(
        union([FIND_TEXT_SCHEMA, arr(FIND_TEXT_SCHEMA, { minItems: 1, maxItems: 10 })], {
          description:
            "Text or texts to find in the selected stored content. Cannot be combined with offset or limit.",
        }),
      ),
      find_mode: opt(
        oneOf(["exact", "case-insensitive", "fuzzy"], {
          description:
            "Matching mode for find_text (default: case-insensitive). Requires find_text.",
        }),
      ),
    }),
  );
}

function describeCallTarget(args: GetSearchContentParams): string {
  const { query, query_index, url, url_index, offset, find_text } = args;
  let target = "";
  if (query) target = `query="${query}"`;
  else if (query_index !== undefined) target = `query_index=${query_index}`;
  else if (url) target = truncateDisplay(url, 30);
  else if (url_index !== undefined) target = `url_index=${url_index}`;
  if (offset !== undefined) target += target ? ` @ ${offset}` : `offset=${offset}`;
  if (find_text !== undefined) {
    const queries = Array.isArray(find_text) ? find_text : [find_text];
    target += `${target ? " · " : ""}find ${queries.length}`;
  }
  return target;
}

function renderGetSearchContentCall(
  args: GetSearchContentParams,
  theme: ExtensionTheme,
): Component {
  return new Text(
    theme.fg("toolTitle", theme.bold("get_content ")) +
      theme.fg("accent", describeCallTarget(args) || args.response_id.slice(0, 8)),
    0,
    0,
  );
}

function renderRetrievalError(
  details: DetailObject,
  error: string,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const extras: string[] = [];
  const query = detailString(details, "query");
  const url = detailString(details, "url");
  const title = detailString(details, "title");
  if (query) extras.push(`query: ${query}`);
  if (url) extras.push(`url: ${url}`);
  else if (title) extras.push(`resource: ${title}`);
  const plan = buildSearchErrorPlan({ error, extraLines: extras });
  if (plan) return renderSearchErrorPlan(plan, expanded, theme);
  return new Text(theme.fg("error", `Error: ${error}`), 0, 0);
}

function matchStatusLine(details: DetailObject, matchCount: number, theme: ExtensionTheme): string {
  const label =
    nonEmptyString(detailString(details, "title")) ??
    nonEmptyString(detailString(details, "query")) ??
    "Content";
  const returnedMatches = detailNumber(details, "returnedMatches") ?? 0;
  return (
    theme.fg("success", label) +
    theme.fg("muted", ` (${matchCount} matches, ${returnedMatches} shown)`)
  );
}

function sliceStatusLine(details: DetailObject, theme: ExtensionTheme): string {
  const start = detailNumber(details, "offset") ?? 0;
  const contentLength = detailNumber(details, "contentLength");
  const returned = detailNumber(details, "returnedChars") ?? contentLength ?? 0;
  const end = start + returned;
  const slice = details.nextOffset !== undefined || start > 0 ? `, showing ${start}-${end}` : "";
  return (
    theme.fg("success", nonEmptyString(detailString(details, "title")) ?? "Content") +
    theme.fg("muted", ` (${contentLength ?? 0} chars${slice})`)
  );
}

function retrievalStatusLine(details: DetailObject, theme: ExtensionTheme): string {
  const matchCount = detailNumber(details, "matchCount");
  if (matchCount !== undefined) return matchStatusLine(details, matchCount, theme);
  const query = detailString(details, "query");
  if (!query) return sliceStatusLine(details, theme);
  const resultCount = String(detailNumber(details, "resultCount"));
  return theme.fg("success", `"${query}"`) + theme.fg("muted", ` (${resultCount} results)`);
}

function renderGetSearchContentResult(
  result: AgentToolResult<DetailObject>,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const details: DetailObject = result.details ?? {};
  const error = detailString(details, "error");
  if (error) return renderRetrievalError(details, error, expanded, theme);
  const statusLine = retrievalStatusLine(details, theme);
  if (!expanded) return new Text(statusLine, 0, 0);
  const preview = truncatePreview(firstTextContent(result), 500);
  return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
}

export function registerGetSearchContentTool(
  pi: ExtensionAPI,
  initConfig: WebSearchConfig,
  toolNames: ToolNames,
  storedContentSources: string,
  searchQueryDescription: string,
): void {
  const maxInlineContentChars = getMaxInlineContentChars(initConfig);
  pi.registerTool({
    name: toolNames.getSearchContent,
    label: "Get search content",
    description: `Retrieve bounded content slices or find matching passages in a previous ${storedContentSources} call.`,
    promptSnippet: "Retrieve slices or matching passages from stored content.",
    parameters: getSearchContentParameters(
      storedContentSources,
      searchQueryDescription,
      maxInlineContentChars,
    ),

    async execute(_toolCallId, params): Promise<AgentToolResult<DetailObject>> {
      rejectLegacyParamNames(Object.keys(params), [
        "responseId",
        "queryIndex",
        "urlIndex",
        "findText",
        "findMode",
      ]);
      const { findOptionError, missingStoredResult, retrieveStoredContent } =
        await loadStoredContentRetrieval();
      const optionError = findOptionError(params);
      if (optionError) return optionError;
      const ctx: RetrievalContext = {
        params,
        maxInlineContentChars,
        storedContentSources,
        getSearchContentToolName: toolNames.getSearchContent,
      };
      const lookup = await resolveStoredResult(params.response_id);
      if (!lookup.data) return missingStoredResult(ctx, lookup);
      return retrieveStoredContent(ctx, lookup.data);
    },

    renderCall: renderGetSearchContentCall,

    renderResult(result, { expanded }, theme) {
      return renderGetSearchContentResult(result, expanded, theme);
    },
  });
}
