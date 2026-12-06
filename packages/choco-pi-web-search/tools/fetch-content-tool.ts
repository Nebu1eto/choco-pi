import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { arr, bool, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { hostParams } from "../schema-bridge.ts";
import { rejectLegacyParamNames } from "../snake-params.ts";
import { nonEmptyString } from "../value-guards.ts";
import { normalizeFetchContentParams, type FetchContentParams } from "../fetch-params.ts";
import { buildSearchErrorPlan } from "../render-search-error.ts";
import type { DetailObject, ExtensionTheme, ToolNames } from "../extension-config.ts";
import { renderSearchErrorPlan } from "../search-formatting.ts";
import {
  detailBoolean,
  detailNumber,
  detailString,
  detailStringList,
  firstTextContent,
  truncateDisplay,
  truncatePreview,
} from "./result-details.ts";

let fetchContentExecution: Promise<typeof import("./fetch-content-execution.ts")> | undefined;

function loadFetchContentExecution(): Promise<typeof import("./fetch-content-execution.ts")> {
  fetchContentExecution ??= import("./fetch-content-execution.ts");
  return fetchContentExecution;
}

const FETCH_CONTENT_PARAMETERS = hostParams(
  obj({
    url: opt(str({ description: "Single URL to fetch" })),
    urls: opt(arr(str(), { description: "Multiple URLs (parallel)" })),
    force_clone: opt(
      bool({
        description: "Force cloning large GitHub repositories that exceed the size threshold",
      }),
    ),
    prompt: opt(
      str({
        description: "Page-local question required by mode answer.",
      }),
    ),
    mode: opt(
      oneOf(["readable", "raw", "answer"], {
        description: "Output readable, raw, or source-grounded answer content.",
      }),
    ),
    answer_model: opt(
      str({
        description: "Provider/model override for answer mode.",
      }),
    ),
    auth: opt(
      union([str(), bool()], {
        description: "Authentication profile name, or true for the sole profile.",
      }),
    ),
  }),
);

function fetchCallUrlLines(urlList: string[], title: string, theme: ExtensionTheme): string[] {
  if (urlList.length === 1) return [title + theme.fg("accent", truncateDisplay(urlList[0], 60))];
  const lines = [title + theme.fg("accent", `${urlList.length} URLs`)];
  for (const url of urlList.slice(0, 5))
    lines.push(theme.fg("muted", "  " + truncateDisplay(url, 60)));
  if (urlList.length > 5) lines.push(theme.fg("muted", `  ... and ${urlList.length - 5} more`));
  return lines;
}

function fetchCallOptionLines(
  options: ReturnType<typeof normalizeFetchContentParams>["options"],
  theme: ExtensionTheme,
): string[] {
  const { prompt, mode, answerModel, auth } = options;
  const lines: string[] = [];
  if (mode && mode !== "readable")
    lines.push(theme.fg("dim", "  mode: ") + theme.fg("warning", mode));
  if (prompt) {
    const display = truncateDisplay(prompt, 250);
    lines.push(theme.fg("dim", "  prompt: ") + theme.fg("muted", `"${display}"`));
  }
  if (answerModel) {
    lines.push(theme.fg("dim", "  answer model: ") + theme.fg("warning", answerModel));
  }
  if (auth !== undefined) {
    lines.push(theme.fg("dim", "  auth: ") + theme.fg("warning", auth === true ? "true" : auth));
  }
  return lines;
}

function renderFetchCall(args: FetchContentParams, theme: ExtensionTheme): Component {
  const { urlList, options } = normalizeFetchContentParams(args);
  const title = theme.fg("toolTitle", theme.bold("fetch "));
  if (urlList.length === 0) return new Text(title + theme.fg("error", "(no URL)"), 0, 0);
  const lines = [
    ...fetchCallUrlLines(urlList, title, theme),
    ...fetchCallOptionLines(options, theme),
  ];
  return new Text(lines.join("\n"), 0, 0);
}

function renderFetchProgress(details: DetailObject, theme: ExtensionTheme): Component {
  const filled = Math.floor((detailNumber(details, "progress") ?? 0) * 10);
  const bar = "\u2588".repeat(filled) + "\u2591".repeat(10 - filled);
  const phase = nonEmptyString(detailString(details, "phase")) ?? "fetching";
  return new Text(theme.fg("accent", `[${bar}] ${phase}`), 0, 0);
}

function fetchErrorExtras(details: DetailObject): string[] {
  const extras: string[] = [];
  const urlCount = detailNumber(details, "urlCount");
  const successful = detailNumber(details, "successful");
  if (urlCount !== undefined || successful !== undefined) {
    extras.push(`urls: ${successful ?? 0}/${urlCount ?? 0} succeeded`);
  }
  const responseId = detailString(details, "responseId");
  if (responseId) extras.push(`response id: ${responseId}`);
  const urls = detailStringList(details, "urls") ?? [];
  for (const url of urls.slice(0, 8)) extras.push(`  \u25b8 ${url}`);
  if (urls.length > 8) extras.push(`  ... and ${urls.length - 8} more`);
  return extras;
}

function renderFetchError(
  details: DetailObject,
  error: string,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const plan = buildSearchErrorPlan({ error, extraLines: fetchErrorExtras(details) });
  if (plan) return renderSearchErrorPlan(plan, expanded, theme);
  return new Text(theme.fg("error", `Error: ${error}`), 0, 0);
}

function imageBadge(imageCount: number, theme: ExtensionTheme): string {
  if (imageCount > 1) return theme.fg("accent", ` [${imageCount} images]`);
  if (imageCount === 1) return theme.fg("accent", " [image]");
  return "";
}

function singleFetchStatusLine(details: DetailObject, theme: ExtensionTheme): string {
  const title = nonEmptyString(detailString(details, "title")) ?? "Untitled";
  const imageCount =
    detailNumber(details, "imageCount") ?? (detailBoolean(details, "hasImage") ? 1 : 0);
  const truncated = detailBoolean(details, "truncated") ? theme.fg("warning", " [truncated]") : "";
  return (
    theme.fg("success", title) +
    theme.fg("muted", ` (${detailNumber(details, "totalChars") ?? 0} chars)`) +
    imageBadge(imageCount, theme) +
    truncated
  );
}

function renderSingleFetch(
  result: AgentToolResult<DetailObject>,
  details: DetailObject,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const statusLine = singleFetchStatusLine(details, theme);
  const textContent = firstTextContent(result);
  if (!expanded) {
    return new Text(statusLine + "\n" + theme.fg("dim", truncatePreview(textContent, 200)), 0, 0);
  }
  const lines = [statusLine];
  const prompt = detailString(details, "prompt");
  if (prompt) lines.push(theme.fg("dim", `  prompt: "${truncateDisplay(prompt, 250)}"`));
  lines.push(theme.fg("dim", truncatePreview(textContent, 500)));
  return new Text(lines.join("\n"), 0, 0);
}

function renderMultiFetch(
  result: AgentToolResult<DetailObject>,
  details: DetailObject,
  expanded: boolean,
  theme: ExtensionTheme,
  getSearchContentEnabled: boolean,
): Component {
  const successful = detailNumber(details, "successful");
  const urlCount = detailNumber(details, "urlCount");
  const countColor = (successful ?? 0) > 0 ? "success" : "error";
  const statusLine =
    theme.fg(countColor, `${String(successful)}/${String(urlCount)} URLs`) +
    theme.fg("muted", getSearchContentEnabled ? " (content stored)" : " (content fetched)");
  if (!expanded) return new Text(statusLine, 0, 0);
  const preview = truncatePreview(firstTextContent(result), 500);
  return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
}

function renderFetchResult(
  result: AgentToolResult<DetailObject>,
  options: { expanded: boolean; isPartial: boolean },
  theme: ExtensionTheme,
  getSearchContentEnabled: boolean,
): Component {
  const details: DetailObject = result.details ?? {};
  if (options.isPartial) return renderFetchProgress(details, theme);
  const error = detailString(details, "error");
  if (error) return renderFetchError(details, error, options.expanded, theme);
  if (detailNumber(details, "urlCount") === 1) {
    return renderSingleFetch(result, details, options.expanded, theme);
  }
  return renderMultiFetch(result, details, options.expanded, theme, getSearchContentEnabled);
}

export function registerFetchContentTool(
  pi: ExtensionAPI,
  toolNames: ToolNames,
  getSearchContentEnabled: boolean,
): void {
  const env = { pi, toolNames, getSearchContentEnabled };
  pi.registerTool({
    name: toolNames.fetchContent,
    label: "Fetch content",
    description: `Fetch readable, raw, or question-focused URL content; long or multi-URL output is stored and its footer gives the exact ${toolNames.getSearchContent} response_id/url_index/offset call to continue.`,
    promptSnippet: "Fetch readable or raw content from URLs.",
    parameters: FETCH_CONTENT_PARAMETERS,

    async execute(
      _toolCallId,
      params,
      signal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<DetailObject>> {
      rejectLegacyParamNames(Object.keys(params), ["forceClone", "answerModel"]);
      const { prepareFetchRequest, runFetchRequest } = await loadFetchContentExecution();
      const prepared = await prepareFetchRequest(params);
      if ("result" in prepared) return prepared.result;
      const { request } = prepared;
      onUpdate?.({
        content: [{ type: "text", text: `Fetching ${request.urlList.length} URL(s)...` }],
        details: { phase: "fetch", progress: 0 },
      });
      return runFetchRequest(env, request, params.prompt, signal, ctx);
    },

    renderCall: renderFetchCall,

    renderResult(result, { expanded, isPartial }, theme) {
      return renderFetchResult(result, { expanded, isPartial }, theme, getSearchContentEnabled);
    },
  });
}
