import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { beginSessionRun, sessionScope } from "./session-scope.ts";
import { deleteResult, getAllResults, type StoredSearchData } from "./storage.ts";
import { isCommandEnabled, type WebSearchConfig } from "./extension-config.ts";
import { nonEmptyString } from "./value-guards.ts";

const MINUTE_MS = 60000;
const DETAIL_LIST_LIMIT = 10;

export function registerWebAccessCommands(pi: ExtensionAPI, initConfig: WebSearchConfig): void {
  if (!isCommandEnabled(initConfig, "search")) return;
  pi.registerCommand("search", {
    description: "Browse stored web search results",
    handler: async (_args, ctx) => {
      await browseStoredResults(ctx);
    },
  });
}

async function browseStoredResults(ctx: ExtensionCommandContext): Promise<void> {
  const session = beginSessionRun(sessionScope(ctx));
  const store = session.scope.results;
  const results = getAllResults(store);
  if (results.length === 0) {
    ctx.ui.notify("No stored search results", "info");
    return;
  }
  const selected = await selectStoredResult(ctx, results);
  if (!selected || !session.isCurrent()) return;
  const action = await ctx.ui.select(`Result ${shortId(selected)}`, ["View details", "Delete"]);
  if (!session.isCurrent()) return;
  if (action === "Delete") {
    await deleteResult(store, selected.id);
    if (!session.isCurrent()) return;
    ctx.ui.notify(`Deleted ${shortId(selected)}`, "info");
    return;
  }
  if (action === "View details") ctx.ui.notify(describeStoredResult(selected), "info");
}

async function selectStoredResult(
  ctx: ExtensionCommandContext,
  results: StoredSearchData[],
): Promise<StoredSearchData | undefined> {
  const choice = await ctx.ui.select("Stored Search Results", results.map(storedResultOption));
  if (!choice) return undefined;
  const match = /^\[([a-z0-9]+)\]/.exec(choice);
  if (!match) return undefined;
  return results.find((result) => result.id.startsWith(match[1]));
}

function shortId(result: StoredSearchData): string {
  return result.id.slice(0, 6);
}

function ageMinutes(result: StoredSearchData): number {
  return Math.floor((Date.now() - result.timestamp) / MINUTE_MS);
}

function fetchedUrlItems(result: StoredSearchData) {
  return result.urls ?? result.urlMetadata;
}

function storedResultOption(result: StoredSearchData): string {
  const age = ageMinutes(result);
  const ageLabel = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
  const prefix = `[${shortId(result)}]`;
  if (result.type === "search" && result.queries) {
    const query = result.queries[0]?.query || "unknown";
    return `${prefix} "${query}" (${result.queries.length} queries) - ${ageLabel}`;
  }
  const urlItems = result.type === "fetch" ? fetchedUrlItems(result) : undefined;
  if (urlItems) return `${prefix} ${urlItems.length} URLs fetched - ${ageLabel}`;
  return `${prefix} ${result.type} - ${ageLabel}`;
}

function describeStoredResult(result: StoredSearchData): string {
  let info = `ID: ${result.id}\nType: ${result.type}\nAge: ${ageMinutes(result)}m\n\n`;
  if (result.summary) info += `Summary:\n${summaryPreview(result.summary)}\n\n`;
  if (result.type === "search" && result.queries) info += describeQueries(result.queries);
  const urlItems = result.type === "fetch" ? fetchedUrlItems(result) : undefined;
  if (urlItems) info += describeUrls(urlItems);
  return info;
}

function summaryPreview(summary: string): string {
  return summary.length > 400 ? `${summary.slice(0, 397)}...` : summary;
}

function remainderLine(total: number): string {
  return total > DETAIL_LIST_LIMIT ? `... and ${total - DETAIL_LIST_LIMIT} more\n` : "";
}

function describeQueries(queries: NonNullable<StoredSearchData["queries"]>): string {
  const lines = queries
    .slice(0, DETAIL_LIST_LIMIT)
    .map((query) => `- "${query.query}" (${query.results.length} results)\n`);
  return `Queries:\n${lines.join("")}${remainderLine(queries.length)}`;
}

function describeUrls(urlItems: NonNullable<ReturnType<typeof fetchedUrlItems>>): string {
  const lines = urlItems.slice(0, DETAIL_LIST_LIMIT).map((item) => {
    const urlDisplay = item.url.length > 50 ? item.url.slice(0, 47) + "..." : item.url;
    const contentLength = "content" in item ? item.content.length : item.contentLength;
    return `- ${urlDisplay} (${nonEmptyString(item.error) ?? `${contentLength} chars`})\n`;
  });
  return `URLs:\n${lines.join("")}${remainderLine(urlItems.length)}`;
}
