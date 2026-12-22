import type { AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { AgentBrowserConfigState } from "./config.ts";
import { WEB_SEARCH_PROMPT_GUIDELINE } from "./playbook.ts";
import {
  AGENT_BROWSER_WEB_SEARCH_TOOL_NAME,
  AgentBrowserWebSearchHostParams,
  MAX_SEARCH_RESULT_COUNT,
  type AgentBrowserWebSearchParamsInput,
  type WebSearchToolDetails,
} from "./web-search-contract.ts";
import type { createAgentBrowserWebSearchTool as createRuntimeWebSearchTool } from "./web-search.ts";

type RuntimeWebSearchTool = ReturnType<typeof createRuntimeWebSearchTool>;

export function createDeferredAgentBrowserWebSearchTool(
  configState: AgentBrowserConfigState,
  options: {
    loadConfigState?: (ctx: {
      cwd: string;
      isProjectTrusted?: () => boolean;
    }) => Promise<AgentBrowserConfigState>;
  } = {},
) {
  let runtimeToolPromise: Promise<RuntimeWebSearchTool> | undefined;
  const getRuntimeTool = (): Promise<RuntimeWebSearchTool> => {
    runtimeToolPromise ??= import("./web-search.ts").then(({ createAgentBrowserWebSearchTool }) =>
      createAgentBrowserWebSearchTool(configState, options),
    );
    return runtimeToolPromise;
  };
  return {
    name: AGENT_BROWSER_WEB_SEARCH_TOOL_NAME,
    label: "Search the web with Agent Browser",
    description: `Search the web with Exa or Brave when configured. Returns up to ${MAX_SEARCH_RESULT_COUNT} concise web results.`,
    promptSnippet: "Search the live web with Exa or Brave for current or external information.",
    promptGuidelines: [
      WEB_SEARCH_PROMPT_GUIDELINE,
      "agent_browser_web_search chooses Exa or Brave from configured keys; when both are available, Exa is preferred by default unless webSearch.preferredProvider says otherwise. Use provider only when the user/config calls for a specific provider.",
      "Prefer agent_browser_web_search over opening or typing into public search engine result pages with agent_browser when a quick result list is enough; browser-automated search forms are often anti-bot/CAPTCHA-gated, and this tool is the fallback for discovery rather than a CAPTCHA bypass.",
      "Do not issue parallel or repeated agent_browser_web_search calls; use one high-signal query, inspect the results, then only run a focused follow-up if needed. If the provider returns HTTP 429, stop searching and tell the user the API plan/rate limit needs time or a plan change.",
      "After using agent_browser_web_search, cite result URLs in the final answer when web evidence informed the answer.",
    ],
    parameters: AgentBrowserWebSearchHostParams,
    async execute(
      toolCallId: string,
      params: AgentBrowserWebSearchParamsInput,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<WebSearchToolDetails>,
      ctx?: ExtensionContext,
    ) {
      const runtimeTool = await getRuntimeTool();
      return runtimeTool.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}
