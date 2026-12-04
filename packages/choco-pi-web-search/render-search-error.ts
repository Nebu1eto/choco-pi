export interface CancelledQueryDetail {
  query: string;
  provider: string | null;
  error: string | null;
  resultCount: number;
}

export interface SearchErrorDetails {
  error?: string;
  cancelled?: boolean;
  cancelReason?: string;
  browserConnected?: boolean;
  lastHeartbeatAgeMs?: number | null;
  queryCount?: number;
  cancelledQueries?: CancelledQueryDetail[];
  extraLines?: string[];
}

export interface SearchErrorPlan {
  expanded: string[];
  collapsed: string[];
  expandHint: string | null;
}

interface QueryTally {
  queries: CancelledQueryDetail[];
  queryCount: number;
  done: number;
  errored: number;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "\u2026" : text;
}

function tallyQueries(details: SearchErrorDetails): QueryTally {
  const queries = details.cancelledQueries ?? [];
  const queryCount =
    details.queryCount !== undefined && details.queryCount > 0
      ? details.queryCount
      : queries.length;
  return {
    queries,
    queryCount,
    done: queries.length,
    errored: queries.filter((q) => q.error).length,
  };
}

function browserLabel(connected: boolean | undefined): string {
  if (connected === undefined) return "unknown";
  return connected ? "connected" : "never connected";
}

function heartbeatLine(ageMs: number | null | undefined): string[] {
  if (ageMs === undefined || ageMs === null || !Number.isFinite(ageMs)) return [];
  return [`last heartbeat  : ${Math.round(ageMs / 1000)}s ago`];
}

function queryCountLines(tally: QueryTally): string[] {
  if (tally.queryCount <= 0) return [];
  const lines = [`queries started : ${tally.queryCount}`, `queries done    : ${tally.done}`];
  if (tally.errored > 0) lines.push(`queries errored : ${tally.errored}`);
  return lines;
}

function diagnosticSection(details: SearchErrorDetails, tally: QueryTally): string[] {
  if (details.cancelled !== true && tally.queries.length === 0) return [];
  const diag = [
    ...(details.cancelled ? [`cancel reason   : ${details.cancelReason ?? "unknown"}`] : []),
    `browser         : ${browserLabel(details.browserConnected)}`,
    ...heartbeatLine(details.lastHeartbeatAgeMs),
    ...queryCountLines(tally),
  ];
  return ["Diagnostics:", ...diag.map((line) => `  ${line}`)];
}

function queryResultLine(q: CancelledQueryDetail): string {
  const tag = q.error ? "[err] " : "[ok]  ";
  const provider = q.provider ? ` (${q.provider})` : "";
  const tail = q.error
    ? `\u2014 ${truncate(q.error, 60)}`
    : `\u2014 ${q.resultCount} source${q.resultCount === 1 ? "" : "s"}`;
  return `  ${tag}"${truncate(q.query, 52)}"${provider} ${tail}`;
}

function perQuerySection(queries: CancelledQueryDetail[]): string[] {
  if (queries.length === 0) return [];
  return ["", "Per-query results (gathered before cancel):", ...queries.map(queryResultLine)];
}

function extrasSection(extras: string[]): string[] {
  if (extras.length === 0) return [];
  return ["", "Details:", ...extras.map((e) => `  ${e}`)];
}

function collapsedSummary(
  details: SearchErrorDetails,
  tally: QueryTally,
  extras: string[],
): string[] {
  const parts: string[] = [];
  if (tally.queryCount > 0) parts.push(`${tally.done}/${tally.queryCount} queries completed`);
  if (tally.errored > 0) parts.push(`${tally.errored} errored`);
  if (details.browserConnected === false) parts.push("browser never connected");
  else if (details.cancelReason) parts.push(`reason: ${details.cancelReason}`);
  if (parts.length > 0) return [parts.join("; ") + "."];
  return extras.slice(0, 2).map((e) => truncate(e, 100));
}

function expandHintFor(expanded: string[], collapsed: string[]): string | null {
  const hiddenLines = Math.max(0, expanded.length - (1 + collapsed.length));
  if (hiddenLines === 0) return null;
  return `... (${hiddenLines} more lines, ${expanded.length} total, ctrl+o to expand)`;
}

export function buildSearchErrorPlan(
  details: SearchErrorDetails | undefined | null,
): SearchErrorPlan | null {
  if (!details || (!details.error && !details.cancelled)) {
    return null;
  }

  const headline = details.error ?? "Search cancelled.";
  const tally = tallyQueries(details);
  const extras = details.extraLines ?? [];
  const rich = details.cancelled === true || tally.queries.length > 0 || extras.length > 0;
  if (!rich) {
    return { expanded: [headline], collapsed: [], expandHint: null };
  }

  const expanded = [
    headline,
    "",
    ...diagnosticSection(details, tally),
    ...perQuerySection(tally.queries),
    ...extrasSection(extras),
  ];
  const collapsed = collapsedSummary(details, tally, extras);
  return { expanded, collapsed, expandHint: expandHintFor(expanded, collapsed) };
}
