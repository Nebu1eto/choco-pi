import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { hostParamsAs } from "../schema-bridge.ts";
import { toCanonicalSearchParams } from "../snake-params.ts";
import {
  normalizeQueryList,
  requestedQueries,
  webSearchParams,
  type DetailObject,
  type ExtensionTheme,
  type ToolNames,
  type WebSearchParams,
} from "../extension-config.ts";
import type { SearchRuntime } from "../search-runtime.ts";
import type { SearchToolEnvironment } from "./web-search-execution.ts";
import { renderWebSearchResult } from "./web-search-rendering.ts";
import { truncateDisplay } from "./result-details.ts";

let webSearchExecution: Promise<typeof import("./web-search-execution.ts")> | undefined;

function loadWebSearchExecution(): Promise<typeof import("./web-search-execution.ts")> {
  webSearchExecution ??= import("./web-search-execution.ts");
  return webSearchExecution;
}

function renderWebSearchCall(args: WebSearchParams, theme: ExtensionTheme): Component {
  const queryList = normalizeQueryList(requestedQueries(args));
  const title = theme.fg("toolTitle", theme.bold("search "));
  if (queryList.length === 0) return new Text(title + theme.fg("error", "(no query)"), 0, 0);
  if (queryList.length === 1) {
    return new Text(title + theme.fg("accent", `"${truncateDisplay(queryList[0], 60)}"`), 0, 0);
  }
  const lines = [title + theme.fg("accent", `${queryList.length} queries`)];
  for (const query of queryList.slice(0, 5)) {
    lines.push(theme.fg("muted", `  "${truncateDisplay(query, 50)}"`));
  }
  if (queryList.length > 5) lines.push(theme.fg("muted", `  ... and ${queryList.length - 5} more`));
  return new Text(lines.join("\n"), 0, 0);
}

export function registerWebSearchTool(
  pi: ExtensionAPI,
  runtime: SearchRuntime,
  toolNames: ToolNames,
  getSearchContentEnabled: boolean,
): void {
  const env: SearchToolEnvironment = { pi, runtime, getSearchContentEnabled };
  pi.registerTool({
    name: toolNames.webSearch,
    label: "Search the web",
    description:
      "Search the web and return a concise cited summary. Full raw results are stored and retrievable via get_search_content.",
    promptSnippet: "Search the web and synthesize cited results.",
    parameters: hostParamsAs<WebSearchParams>(webSearchParams),

    async execute(
      _callId,
      rawParams,
      signal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<DetailObject>> {
      const params = toCanonicalSearchParams(rawParams);
      const execution = await loadWebSearchExecution();
      if (execution.isDirectSearchAction(params)) {
        return execution.runDirectSearchAction(env, params, signal, ctx);
      }
      return execution.runQuerySearch(env, params, signal, onUpdate, ctx);
    },

    renderCall: renderWebSearchCall,

    renderResult(result, { expanded, isPartial }, theme) {
      return renderWebSearchResult(result, { expanded, isPartial }, theme);
    },
  });
}
