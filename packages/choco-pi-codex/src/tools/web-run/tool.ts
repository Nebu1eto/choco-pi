import { isBoundaryArray } from "@choco-pi/code-mode/runtime-values";
import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import type { BoundaryRecord, BoundaryValue } from "@choco-pi/code-mode/tools/boundary";
import { isFunctionValue, isObjectValue, isStringValue } from "@choco-pi/code-mode/tools/boundary";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { BoundaryToolRenderers } from "@choco-pi/code-mode/adapter/code-mode/nested-tool-adapter";
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "@choco-pi/code-mode/schema-bridge";
import { Container, Text } from "@earendil-works/pi-tui";
import { WEB_SEARCH_TOOL_NAME } from "../../adapter/activation/tool-set.ts";
import { supportsNativeWebSearch } from "../../adapter/tool-support.ts";
import { isOpenAIPlatformModel } from "../../adapter/openai-sign-in.ts";
import { renderCodexToolCell } from "@choco-pi/code-mode/tool-rendering/codex-tool-cell";
import { CODEX_TOOLS_ROOT_DIR } from "../codex-binary.ts";

const loadNativeBinary = memoizedImport(() => import("@choco-pi/code-mode/tools/native/binary"));
const loadToolProvider = memoizedImport(() => import("../../adapter/codex-tool-provider.ts"));
const loadWebRunBackend = memoizedImport(() => import("./backend.ts"));

export const WEB_SEARCH_UNSUPPORTED_MESSAGE =
  "web_run requires an OpenAI Responses provider or /login openai (Sign in with ChatGPT)";

const SearchQueryParameters = obj(
  {
    q: str(),
    recency: opt(num({ description: "Recent days" })),
    domains: opt(arr(str(), { description: "Domains" })),
  },
  { open: true },
);

const WEB_SEARCH_PARAMETERS = hostParams(
  obj(
    {
      search_query: opt(arr(SearchQueryParameters)),
      image_query: opt(arr(SearchQueryParameters)),
      open: opt(
        arr(obj({ ref_id: str(), lineno: opt(num()) }, { open: true }), {
          description: "ref_id or URL",
        }),
      ),
      click: opt(arr(obj({ ref_id: str(), id: num() }, { open: true }))),
      find: opt(arr(obj({ ref_id: str(), pattern: str() }, { open: true }))),
      response_length: opt(oneOf(["short", "medium", "long"], { description: "Answer length" })),
      settings: opt(
        obj({ search_context_size: opt(oneOf(["low", "medium", "high"])) }, { open: true }),
      ),
    },
    { open: true },
  ),
);
function createEmptyResultComponent(): Container {
  return new Container();
}

type WebRunOutput = BoundaryRecord;

type WebRunExecutionResult = { text: string; details: WebRunOutput };

function firstString(value: BoundaryValue, key: string): string | undefined {
  if (!value || !isObjectValue(value)) return undefined;
  const field = value[key];
  return isStringValue(field) && field.trim() ? field.trim() : undefined;
}

function webSearchCallDetail(params: BoundaryRecord): string | undefined {
  const search = isBoundaryArray(params.search_query) ? params.search_query[0] : undefined;
  const image = isBoundaryArray(params.image_query) ? params.image_query[0] : undefined;
  const open = isBoundaryArray(params.open) ? params.open[0] : undefined;
  const click = isBoundaryArray(params.click) ? params.click[0] : undefined;
  const find = isBoundaryArray(params.find) ? params.find[0] : undefined;
  const query = firstString(search, "q") ?? firstString(image, "q");
  if (query) return query;
  const opened =
    firstString(open, "url") ?? firstString(open, "ref_id") ?? firstString(click, "ref_id");
  if (opened) return opened;
  const pattern = firstString(find, "pattern");
  if (pattern) return `'${pattern}'`;
  return undefined;
}

export interface WebSearchToolOptions {
  customRustBinariesDir?: string | undefined;
  sessionId?: string | undefined;
  model?: string | (() => string | undefined) | undefined;
  allowConfiguredProvider?: ((model: ExtensionContext["model"]) => boolean) | undefined;
  allowCodexProviderFallback?: boolean | undefined;
  sessionIdOverride?: boolean | undefined;
  isSessionCurrent?: (() => boolean) | undefined;
  customRendering?: boolean | undefined;
  promptSnippet?: boolean | undefined;
}

function supportsExecutableWebSearch(
  model: ExtensionContext["model"],
  options: WebSearchToolOptions,
): boolean {
  return (
    supportsNativeWebSearch(model) ||
    isOpenAIPlatformModel(model) ||
    Boolean(options.allowConfiguredProvider?.(model)) ||
    options.allowCodexProviderFallback === true
  );
}

function resolveWebSearchSessionId(
  contextSessionId: string,
  options: WebSearchToolOptions,
): string | undefined {
  return options.sessionIdOverride === true
    ? options.sessionId
    : contextSessionId || options.sessionId;
}

function configuredWebSearchModel(options: WebSearchToolOptions): string | undefined {
  const configuredModelOption = options.model;
  return isFunctionValue(configuredModelOption) ? configuredModelOption() : configuredModelOption;
}

function assertWebSearchLive(
  signal: AbortSignal | undefined | null,
  isSessionCurrent: () => boolean,
): void {
  if (signal?.aborted) throw new Error("web_run was cancelled");
  if (!isSessionCurrent()) throw new Error("web_run session is no longer current");
}

function configuredWebRunPath(): string | undefined {
  const configured = process.env.PI_CODEX_WEB_RUN_BIN?.trim();
  return configured === undefined || configured === "" ? undefined : configured;
}

export async function executeCodexWebSearch(
  params: BoundaryRecord,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined | null,
  options: WebSearchToolOptions = {},
): Promise<WebRunExecutionResult> {
  const sessionManager = ctx.sessionManager;
  const modelRegistry = ctx.modelRegistry;
  const currentModel = ctx.model;
  const contextSessionId = sessionManager.getSessionId();
  const sessionId = resolveWebSearchSessionId(contextSessionId, options);
  if (!sessionId) throw new Error("web_run requires a session owner id");
  const configuredModel = configuredWebSearchModel(options);
  const configuredProvider = options.allowConfiguredProvider;
  const customRustBinariesDir = options.customRustBinariesDir;
  const isSessionCurrent =
    options.isSessionCurrent ?? (() => sessionManager.getSessionId() === contextSessionId);
  assertWebSearchLive(signal, isSessionCurrent);
  const [
    { getBundledToolBinaryPath },
    { resolveCodexToolProvider },
    { CodexWebRunTransportError, executeConfiguredCodexWebRun },
  ] = await Promise.all([loadNativeBinary(), loadToolProvider(), loadWebRunBackend()]);
  assertWebSearchLive(signal, isSessionCurrent);
  const webRunPath =
    configuredWebRunPath() ??
    getBundledToolBinaryPath("web_run", {}, customRustBinariesDir, CODEX_TOOLS_ROOT_DIR);
  if (!webRunPath)
    throw new CodexWebRunTransportError(
      "missing_binary",
      `web_run binary is not bundled for ${process.platform}-${process.arch}`,
    );
  const provider = await resolveCodexToolProvider(
    { model: currentModel, modelRegistry },
    configuredProvider,
    { capability: "search" },
  );
  assertWebSearchLive(signal, isSessionCurrent);
  const model = provider.route === "configured-responses" ? provider.model : configuredModel;
  const requestParams: BoundaryRecord = { ...params };
  return executeConfiguredCodexWebRun({
    binaryPath: webRunPath,
    params: requestParams,
    provider,
    sessionId,
    model,
    signal,
    isSessionCurrent,
  });
}

type WebSearchToolDefinition = ToolDefinition<typeof WEB_SEARCH_PARAMETERS> & BoundaryToolRenderers;

export function createWebSearchTool(
  name: string = WEB_SEARCH_TOOL_NAME,
  options: WebSearchToolOptions = {},
): WebSearchToolDefinition {
  const toolOptions = {
    sessionId: randomUUID(),
    ...options,
    sessionIdOverride: options.sessionId !== undefined,
  };
  const tool: WebSearchToolDefinition = {
    name,
    label: name,
    description: "Search/open web",
    parameters: WEB_SEARCH_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!supportsExecutableWebSearch(ctx.model, toolOptions))
        throw new Error(WEB_SEARCH_UNSUPPORTED_MESSAGE);
      const output = await executeCodexWebSearch(params, ctx, signal, toolOptions);
      return {
        content: [{ type: "text", text: output.text }],
        details: { webRun: output.details },
      };
    },
  };
  if (toolOptions.promptSnippet !== false) tool.promptSnippet = "Use explicit args";
  if (toolOptions.customRendering !== false) {
    tool.renderCall = (args: BoundaryValue, theme: Theme) =>
      renderCodexToolCell(
        "Searched the web",
        isObjectValue(args) ? webSearchCallDetail(args) : undefined,
        theme,
      );
    tool.renderResult = (result, { expanded }, theme) => {
      if (!expanded) return createEmptyResultComponent();
      const textBlock = result.content.find((item) => item.type === "text");
      return new Text(
        theme.fg("dim", textBlock?.type === "text" ? textBlock.text : "(no output)"),
        0,
        0,
      );
    };
  }
  return tool;
}

export function registerWebSearchTool(
  pi: ExtensionAPI,
  name: string = WEB_SEARCH_TOOL_NAME,
  options: WebSearchToolOptions = {},
): void {
  pi.registerTool(createWebSearchTool(name, options));
}
