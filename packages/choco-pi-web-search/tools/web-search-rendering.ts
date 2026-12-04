import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { nonEmptyString } from "../value-guards.ts";
import {
  buildSearchErrorPlan,
  type CancelledQueryDetail,
  type SearchErrorDetails,
} from "../render-search-error.ts";
import { isDetailObject, type DetailObject, type ExtensionTheme } from "../extension-config.ts";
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

interface SummaryDetail {
  text: string;
  model: string | undefined;
  durationMs: number | undefined;
  tokenEstimate: number | undefined;
  fallbackUsed: boolean | undefined;
  fallbackReason: string | undefined;
}

function renderSearchProgress(details: DetailObject, theme: ExtensionTheme): Component {
  const phase = detailString(details, "phase");
  if (phase === "generating-summary") {
    return new Text(theme.fg("accent", "summarizing search results..."), 0, 0);
  }
  const filled = Math.floor((detailNumber(details, "progress") ?? 0) * 10);
  const bar = "\u2588".repeat(filled) + "\u2591".repeat(10 - filled);
  const display = truncateDisplay(detailString(details, "currentQuery") ?? "", 40);
  const label = display || (nonEmptyString(phase) ?? "searching");
  return new Text(theme.fg("accent", `[${bar}] ${label}`), 0, 0);
}

function cancelledQueryFrom(value: DetailObject): CancelledQueryDetail | null {
  const query = detailString(value, "query");
  const resultCount = detailNumber(value, "resultCount");
  if (query === undefined || resultCount === undefined) return null;
  return {
    query,
    provider: detailString(value, "provider") ?? null,
    error: detailString(value, "error") ?? null,
    resultCount,
  };
}

function cancelledQueriesFrom(details: DetailObject): CancelledQueryDetail[] | undefined {
  const value = details.cancelledQueries;
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const parsed = isDetailObject(entry) ? cancelledQueryFrom(entry) : null;
    return parsed ? [parsed] : [];
  });
}

function searchErrorDetails(details: DetailObject): SearchErrorDetails {
  const parsed: SearchErrorDetails = {
    error: detailString(details, "error"),
    cancelled: detailBoolean(details, "cancelled"),
    cancelReason: detailString(details, "cancelReason"),
    browserConnected: detailBoolean(details, "browserConnected"),
    queryCount: detailNumber(details, "queryCount"),
    cancelledQueries: cancelledQueriesFrom(details),
    extraLines: detailStringList(details, "extraLines"),
  };
  const heartbeat = details.lastHeartbeatAgeMs;
  parsed.lastHeartbeatAgeMs =
    heartbeat === null ? null : detailNumber(details, "lastHeartbeatAgeMs");
  return parsed;
}

function renderSearchFailure(
  details: DetailObject,
  error: string,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const plan = buildSearchErrorPlan(searchErrorDetails(details));
  if (plan) return renderSearchErrorPlan(plan, expanded, theme);
  return new Text(theme.fg("error", `Error: ${error}`), 0, 0);
}

function searchStatusLine(
  details: DetailObject,
  fetchUrls: string[] | undefined,
  theme: ExtensionTheme,
): string {
  const queryCount = detailNumber(details, "queryCount");
  const successfulQueries = detailNumber(details, "successfulQueries");
  const queryInfo =
    queryCount === 1 ? "" : `${String(successfulQueries)}/${String(queryCount)} queries, `;
  const totalResults = detailNumber(details, "totalResults") ?? 0;
  const statusLine = theme.fg("success", `${queryInfo}${totalResults} sources`);
  if (!detailString(details, "fetchId")) return statusLine;
  if (fetchUrls) return statusLine + theme.fg("muted", ` (fetching ${fetchUrls.length} URLs)`);
  return statusLine + theme.fg("muted", " (content ready)");
}

function summaryFrom(details: DetailObject): SummaryDetail | undefined {
  const summary = details.summary;
  if (!isDetailObject(summary)) return undefined;
  const text = detailString(summary, "text");
  if (text === undefined) return undefined;
  return {
    text,
    model: detailString(summary, "model"),
    durationMs: detailNumber(summary, "durationMs"),
    tokenEstimate: detailNumber(summary, "tokenEstimate"),
    fallbackUsed: detailBoolean(summary, "fallbackUsed"),
    fallbackReason: detailString(summary, "fallbackReason"),
  };
}

function summaryLines(summary: SummaryDetail, theme: ExtensionTheme): string[] {
  const metaParts = [
    summary.model ? `model=${summary.model}` : "model=deterministic",
    `duration=${String(summary.durationMs)}ms`,
    `tokens~${String(summary.tokenEstimate)}`,
    summary.fallbackUsed ? "fallback=true" : "fallback=false",
  ];
  if (summary.fallbackReason) metaParts.push(`reason=${summary.fallbackReason}`);
  return [
    "",
    theme.fg("accent", "── Summary " + "─".repeat(44)),
    "",
    ...summary.text.split("\n").map((line) => `  ${line}`),
    "",
    theme.fg("dim", "  " + metaParts.filter(Boolean).join(" · ")),
  ];
}

function contentPreviewLines(
  result: AgentToolResult<DetailObject>,
  theme: ExtensionTheme,
): string[] {
  const preview = truncatePreview(firstTextContent(result), 500);
  return preview.split("\n").map((line) => theme.fg("dim", line));
}

function fetchUrlLines(fetchUrls: string[] | undefined, theme: ExtensionTheme): string[] {
  if (!fetchUrls || fetchUrls.length === 0) return [];
  const lines = [theme.fg("muted", "Fetching:")];
  for (const url of fetchUrls.slice(0, 5))
    lines.push(theme.fg("dim", "  " + truncateDisplay(url, 60)));
  if (fetchUrls.length > 5) lines.push(theme.fg("dim", `  ... and ${fetchUrls.length - 5} more`));
  return lines;
}

function isPreviewableLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    Boolean(trimmed) &&
    !trimmed.startsWith("[") &&
    !trimmed.startsWith("#") &&
    !trimmed.startsWith("---")
  );
}

function collapsedPreview(
  summary: SummaryDetail | undefined,
  result: AgentToolResult<DetailObject>,
): string {
  const summaryPreview = summary?.text.trim() ?? "";
  if (summaryPreview) return summaryPreview;
  const firstContentLine = firstTextContent(result).split("\n").find(isPreviewableLine);
  return (firstContentLine?.trim() ?? "").replace(/\*\*/g, "");
}

function renderCollapsedSearch(
  statusLine: string,
  preview: string,
  totalLines: number,
  theme: ExtensionTheme,
): Component {
  const box = new Box(1, 0);
  box.addChild(new Text(statusLine, 0, 0));
  let collapsedLines = 1;
  if (preview) {
    box.addChild(new Text(theme.fg("dim", truncateDisplay(preview, 120)), 0, 0));
    collapsedLines++;
  }
  const moreLines = Math.max(0, totalLines - collapsedLines);
  if (moreLines > 0) {
    const hint = `\n... (${moreLines} more lines, ${totalLines} total, ctrl+o to expand)`;
    box.addChild(new Text(theme.fg("muted", hint), 0, 0));
  }
  return box;
}

function renderSearchSuccess(
  result: AgentToolResult<DetailObject>,
  details: DetailObject,
  expanded: boolean,
  theme: ExtensionTheme,
): Component {
  const fetchUrls = detailStringList(details, "fetchUrls");
  const statusLine = searchStatusLine(details, fetchUrls, theme);
  const summary = summaryFrom(details);
  const body = summary?.text ? summaryLines(summary, theme) : contentPreviewLines(result, theme);
  const lines = [statusLine, ...body, ...fetchUrlLines(fetchUrls, theme)];
  if (expanded) return new Text(lines.join("\n"), 0, 0);
  return renderCollapsedSearch(statusLine, collapsedPreview(summary, result), lines.length, theme);
}

export function renderWebSearchResult(
  result: AgentToolResult<DetailObject>,
  options: { expanded: boolean; isPartial: boolean },
  theme: ExtensionTheme,
): Component {
  const details: DetailObject = result.details ?? {};
  if (options.isPartial) return renderSearchProgress(details, theme);
  const error = detailString(details, "error");
  if (error) return renderSearchFailure(details, error, options.expanded, theme);
  return renderSearchSuccess(result, details, options.expanded, theme);
}
