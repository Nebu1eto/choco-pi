import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { defineTool, formatSize, keyHint, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { arr, bool, compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import type { SyntheticSearchResponse, SyntheticSearchResult } from "../../src/client/index.ts";
import { ensureSyntheticConfig } from "../../src/config-state.ts";
import { hostParams } from "../../src/schema-bridge.ts";
import { SYNTHETIC_WEB_SEARCH_TOOL } from "./activation.ts";

const MAX_INLINE_SEARCH_BYTES = 20_000;
const MAX_INLINE_SEARCH_RESULT_BYTES = 4_000;
const MAX_INLINE_SEARCH_RESULT_LINES = 1_000;

let utilityApiModule: Promise<typeof import("../../src/client/utility-api.ts")> | undefined;
let clientModule: Promise<typeof import("../../src/client/synthetic-client.ts")> | undefined;

function loadClientModules() {
  utilityApiModule ??= import("../../src/client/utility-api.ts");
  clientModule ??= import("../../src/client/synthetic-client.ts");
  return Promise.all([utilityApiModule, clientModule]);
}

export interface WebSearchResultDetails {
  title: string;
  url: string;
  published: string;
  truncated: boolean;
  tempFilePath?: string;
  totalLines: number;
  totalBytes: number;
  excerptBytes: number;
}

interface WebSearchDetails {
  results?: WebSearchResultDetails[];
  query?: string;
}

const WebSearchResultSchema = obj(
  {
    title: str(),
    url: str(),
    published: str(),
    truncated: bool(),
    tempFilePath: opt(str()),
    totalLines: num(),
    totalBytes: num(),
    excerptBytes: num(),
  },
  { open: true },
);
const isWebSearchDetails = compile(
  obj({ results: opt(arr(WebSearchResultSchema)), query: opt(str()) }, { open: true }),
).check;

type RenderedSearchResult = Static<typeof WebSearchResultSchema>;
type ToolResultContent = AgentToolResult<WebSearchDetails>["content"];

function renderSearchFailure(content: ToolResultContent, theme: Theme): Container {
  const container = new Container();
  const textBlock = content.find((c) => c.type === "text");
  const errorMsg = (textBlock?.type === "text" && textBlock.text) || "Search failed";
  container.addChild(new Text(theme.fg("error", errorMsg), 0, 0));
  return container;
}

function collapsedSearchSummary(results: readonly RenderedSearchResult[], theme: Theme): string {
  let text = theme.fg("success", `Found ${results.length} result(s)`);
  if (results.some((r) => r.truncated)) text += theme.fg("warning", " (excerpted)");
  const first = results[0];
  if (first) {
    text += `\n  ${theme.fg("dim", first.title)}`;
    if (results.length > 1) text += theme.fg("dim", ` (+${results.length - 1} more)`);
  }
  return text + theme.fg("muted", ` ${keyHint("app.tools.expand", "to expand")}`);
}

function addExpandedSearchResult(
  container: Container,
  result: RenderedSearchResult,
  theme: Theme,
): void {
  container.addChild(new Text("", 0, 0));
  container.addChild(
    new Text(`${theme.fg("dim", ">")} ${theme.fg("accent", theme.bold(result.title))}`, 0, 0),
  );
  container.addChild(new Text(`  ${theme.fg("dim", result.url)}`, 0, 0));
  if (result.published) {
    container.addChild(new Text(`  ${theme.fg("muted", `Published: ${result.published}`)}`, 0, 0));
  }
  if (!result.truncated) return;
  const excerpt = `Excerpted: ${formatSize(result.excerptBytes)} of ${formatSize(result.totalBytes)}. Full result: ${result.tempFilePath}`;
  container.addChild(new Text(`  ${theme.fg("warning", excerpt)}`, 0, 0));
}

function addSearchResults(
  container: Container,
  results: readonly RenderedSearchResult[],
  expanded: boolean,
  theme: Theme,
): void {
  if (results.length === 0) {
    container.addChild(new Text(theme.fg("muted", "Synthetic: WebSearch: no results"), 0, 0));
    return;
  }
  if (!expanded) {
    container.addChild(new Text(collapsedSearchSummary(results, theme), 0, 0));
    return;
  }
  container.addChild(new Text(theme.fg("success", `Found ${results.length} result(s)`), 0, 0));
  for (const result of results) addExpandedSearchResult(container, result, theme);
}

function searchFooterItems(
  results: readonly RenderedSearchResult[],
  expanded: boolean,
): { label: string; value: string }[] {
  const footerItems = [{ label: "results", value: `${results.length} result(s)` }];
  const truncatedCount = results.filter((r) => r.truncated).length;
  if (truncatedCount > 0) footerItems.push({ label: "excerpted", value: `${truncatedCount}` });
  if (!expanded) footerItems.push({ label: "", value: keyHint("app.tools.expand", "to expand") });
  return footerItems;
}

const SearchParams = obj(
  { query: str({ description: "The search query. Be specific for best results." }) },
  { open: true },
);

type SearchParamsType = Static<typeof SearchParams>;

type WriteSearchResultFile = (path: string, content: string, encoding: "utf8") => Promise<void>;

class TruncatedLine implements Component {
  private readonly line: string;

  constructor(line: string) {
    this.line = line;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    return [truncateToWidth(this.line, width)];
  }
}

function renderToolFooter(theme: Theme, items: readonly { label: string; value: string }[]) {
  const parts = items
    .filter((item) => Boolean(item.value))
    .map((item) => theme.fg("muted", item.label ? `${item.label}: ${item.value}` : item.value));
  return new TruncatedLine(parts.join(" | "));
}

interface FormatWebSearchResultsOptions {
  maxInlineBytes?: number;
  maxInlineBytesPerResult?: number;
  writeResultFile?: WriteSearchResultFile;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let content = "";
  let bytes = 0;

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    content += character;
    bytes += characterBytes;
  }

  return content;
}

export async function formatWebSearchResults(
  results: SyntheticSearchResult[],
  {
    maxInlineBytes = MAX_INLINE_SEARCH_BYTES,
    maxInlineBytesPerResult = MAX_INLINE_SEARCH_RESULT_BYTES,
    writeResultFile = writeFile,
  }: FormatWebSearchResultsOptions = {},
): Promise<{
  content: string;
  resultDetails: WebSearchResultDetails[];
  maxBytesPerResult: number;
}> {
  const maxBytesPerResult =
    results.length === 0
      ? 0
      : Math.min(maxInlineBytesPerResult, Math.floor(maxInlineBytes / results.length));
  let content = `Found ${results.length} result(s):\n\n`;
  const resultDetails: WebSearchResultDetails[] = [];

  for (const result of results) {
    const slug = result.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 40);
    const truncation = truncateHead(result.text, {
      maxLines: MAX_INLINE_SEARCH_RESULT_LINES,
      maxBytes: maxBytesPerResult,
    });

    let inline = truncation.content;
    let tempFilePath: string | undefined;
    let excerptBytes = Buffer.byteLength(inline);

    if (truncation.truncated) {
      if (!inline) {
        inline = truncateUtf8(result.text, maxBytesPerResult);
      }
      excerptBytes = Buffer.byteLength(inline);

      tempFilePath = join(
        tmpdir(),
        `pi-synthetic-search-${slug}-${randomBytes(4).toString("hex")}.md`,
      );
      await writeResultFile(tempFilePath, result.text, "utf8");
      const separator = inline ? "\n\n" : "";
      inline += `${separator}[Content truncated to ${formatSize(excerptBytes)}. Full result saved to: ${tempFilePath}. Use the read tool to inspect it.]`;
    }

    content += `## ${result.title}\n`;
    content += `URL: ${result.url}\n`;
    content += `Published: ${result.published}\n`;
    content += `\n${inline}\n`;
    content += "\n---\n\n";

    resultDetails.push({
      title: result.title,
      url: result.url,
      published: result.published,
      truncated: truncation.truncated,
      tempFilePath,
      totalLines: truncation.totalLines,
      totalBytes: truncation.totalBytes,
      excerptBytes,
    });
  }

  return { content, resultDetails, maxBytesPerResult };
}

export const syntheticWebSearchTool = defineTool({
  name: SYNTHETIC_WEB_SEARCH_TOOL,
  label: "Synthetic: Web Search",
  defaultActive: false,
  description: `Search the web using Synthetic's zero-data-retention API. Returns search results with titles, URLs, content snippets, and publication dates. Use for finding documentation, articles, recent information, or any web content. Results are fresh and not cached by Synthetic. Body excerpts share a 20KB budget, with an equal 4KB maximum per result. Larger results include a bounded excerpt and are saved to temp files for full inspection with the read tool.`,
  promptSnippet: "Search the web using Synthetic's zero-data-retention API",
  promptGuidelines: [
    "Use synthetic_web_search for finding documentation, articles, recent information, or any web content.",
    "Write specific queries with names, dates, versions, or locations for synthetic_web_search.",
    "synthetic_web_search results are fresh and not cached by Synthetic.",
  ],
  parameters: hostParams(SearchParams),

  async execute(_toolCallId, params, signal, onUpdate, ctx) {
    const modelRegistry = ctx.modelRegistry;
    onUpdate?.({
      content: [{ type: "text", text: "Searching..." }],
      details: { query: params.query },
    });

    const config = await ensureSyntheticConfig();
    if (!config.webSearch) {
      throw new Error(
        "Synthetic web search is disabled. Re-enable it in /preferences -> Model -> Providers -> Synthetic (/preferences providers).",
      );
    }

    const [{ resolveSyntheticClientOptions }, { SyntheticClient }] = await loadClientModules();
    const clientOptions = await resolveSyntheticClientOptions(config, () =>
      modelRegistry.getApiKeyForProvider("synthetic"),
    );
    if (!clientOptions) {
      throw new Error(
        "Synthetic web search requires a Synthetic subscription or an unauthenticated proxy. Add credentials to ~/.pi/agent/auth.json, set SYNTHETIC_API_KEY, or disable proxy auth in /preferences -> Model -> Providers -> Synthetic (/preferences providers).",
      );
    }

    let data: SyntheticSearchResponse;
    try {
      const client = new SyntheticClient(clientOptions);
      data = await client.search(params.query, { signal });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Search failed";
      throw new Error(`Synthetic web search: ${message}`);
    }

    const { content, resultDetails } = await formatWebSearchResults(data.results);

    return {
      content: [{ type: "text", text: content }],
      details: {
        results: resultDetails,
        query: params.query,
      },
    };
  },

  renderCall(args: SearchParamsType, theme: Theme, _context) {
    return new Text(
      `${theme.fg("toolTitle", theme.bold("Synthetic: WebSearch:"))} ${theme.fg("accent", `"${args.query}"`)}`,
      0,
      0,
    );
  },

  renderResult(result, options, theme: Theme, context) {
    const { expanded, isPartial } = options;
    if (isPartial) {
      return new Text(theme.fg("muted", "Synthetic: WebSearch: fetching..."), 0, 0);
    }
    const results = isWebSearchDetails(result.details) ? result.details.results : undefined;
    if (context.isError || !results) return renderSearchFailure(result.content, theme);

    const container = new Container();
    addSearchResults(container, results, expanded, theme);
    container.addChild(new Text("", 0, 0));
    container.addChild(renderToolFooter(theme, searchFooterItems(results, expanded)));
    return container;
  },
});

export function registerSyntheticWebSearchTool(pi: ExtensionAPI): void {
  pi.registerTool(syntheticWebSearchTool);
}
