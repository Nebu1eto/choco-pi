import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../../parsing.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../../results/categories.ts";
import { formatAsStringConversion } from "../../../results/text.ts";
import { redactSensitiveText, type CompatibilityWorkaround } from "../../../runtime.ts";
import { buildSessionDetailFields, runSessionCommandData } from "../session-state.ts";

import type { AgentBrowserToolResult } from "../types.ts";

type SessionCommandData = Awaited<ReturnType<typeof runSessionCommandData>>;

interface FilteredNetworkRequestsData {
  data: RuntimeRecord<RuntimeValue>;
  matchedRows: number;
  rows: RuntimeValue[];
  totalRows: number;
}

interface NetworkRequestsPageFilterRequest {
  cleanArgs: string[];
  mode: "origin" | "url";
}

function parseNetworkRequestsPageFilterRequest(
  commandTokens: string[],
): NetworkRequestsPageFilterRequest | undefined {
  if (commandTokens[0] !== "network" || commandTokens[1] !== "requests") return undefined;
  const cleanArgs: string[] = [];
  let mode: NetworkRequestsPageFilterRequest["mode"] | undefined;
  for (const token of commandTokens) {
    if (token === "--current-page" || token === "--current-origin") {
      mode = "origin";
      continue;
    }
    if (token === "--current-url") {
      mode = "url";
      continue;
    }
    cleanArgs.push(token);
  }
  if (!mode) return undefined;
  return { cleanArgs, mode };
}

function extractCurrentUrl(data: SessionCommandData): string | undefined {
  if (hasRuntimeType(data, "string")) return data;
  if (!isRecord(data)) return undefined;
  const candidates = [data.url, data.currentUrl, data.href, data.result];
  for (const candidate of candidates)
    if (hasRuntimeType(candidate, "string") && candidate.length > 0) return candidate;
  return undefined;
}

function getRequestUrl(row: RuntimeValue): string | undefined {
  if (!isRecord(row)) return undefined;
  const candidate = row.url ?? row.requestUrl ?? row.href;
  return hasRuntimeType(candidate, "string") ? candidate : undefined;
}

function requestMatchesCurrentPage(
  row: RuntimeValue,
  currentUrl: string,
  mode: NetworkRequestsPageFilterRequest["mode"],
): boolean {
  const requestUrl = getRequestUrl(row);
  if (!requestUrl) return false;
  try {
    const current = new URL(currentUrl);
    const request = new URL(requestUrl, current);
    if (mode === "origin") return current.origin === request.origin;
    const currentComparable = `${current.origin}${current.pathname}`;
    const requestComparable = `${request.origin}${request.pathname}`;
    return requestComparable === currentComparable;
  } catch {
    return mode === "url" ? requestUrl === currentUrl : requestUrl.startsWith(currentUrl);
  }
}

const REQUEST_ROW_KEYS = ["requests", "items", "entries"] as const;

function findRequestRowsKey(
  data: RuntimeRecord<RuntimeValue>,
): (typeof REQUEST_ROW_KEYS)[number] | undefined {
  return REQUEST_ROW_KEYS.find((key) => isRuntimeArray(data[key]));
}

function filterNetworkRequestsData(
  data: SessionCommandData,
  currentUrl: string,
  request: NetworkRequestsPageFilterRequest,
): FilteredNetworkRequestsData | undefined {
  if (!isRecord(data)) return undefined;
  const key = findRequestRowsKey(data);
  const requestRows = key ? data[key] : undefined;
  if (!key || !isRuntimeArray(requestRows)) return undefined;
  const rows = requestRows.filter((row) =>
    requestMatchesCurrentPage(row, currentUrl, request.mode),
  );
  return {
    data: { ...data, [key]: rows },
    matchedRows: rows.length,
    rows,
    totalRows: requestRows.length,
  };
}

function firstStringValue(...values: RuntimeValue[]): string | undefined {
  return values.find((value): value is string => hasRuntimeType(value, "string"));
}

function formatNetworkRequestRow(row: RuntimeValue): string {
  if (!isRecord(row)) return redactSensitiveText(formatAsStringConversion(row));
  const status = row.status ?? row.statusCode ?? row.responseStatus ?? "?";
  const method = firstStringValue(row.method, row.requestMethod) ?? "?";
  const requestId = firstStringValue(row.id, row.requestId);
  const id = requestId === undefined ? "" : ` id=${requestId}`;
  const url = getRequestUrl(row) ?? "(no url)";
  return redactSensitiveText(`- ${formatAsStringConversion(status)} ${method}${id} ${url}`);
}

interface NetworkRequestsPageFilterOptions {
  commandTokens: string[];
  compatibilityWorkaround?: CompatibilityWorkaround;
  cwd: string;
  effectiveArgs: string[];
  managedSessionRestoreDisabled: () => boolean;
  redactedArgs: string[];
  sessionMode: "auto" | "fresh";
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
  usedImplicitSession: boolean;
}

function buildNetworkPageFilterText(
  summary: string,
  currentUrl: string,
  filtered: FilteredNetworkRequestsData,
): string {
  const preview = filtered.rows.slice(0, 12).map(formatNetworkRequestRow);
  const omitted =
    filtered.rows.length > preview.length
      ? [`- …${filtered.rows.length - preview.length} more matching rows omitted`]
      : [];
  return [
    redactSensitiveText(summary),
    `Current page: ${redactSensitiveText(currentUrl)}`,
    ...preview,
    ...omitted,
  ].join("\n");
}

function buildNetworkPageFilterResult(
  options: NetworkRequestsPageFilterOptions & { sessionName: string },
  request: NetworkRequestsPageFilterRequest,
  currentUrl: string,
  filtered: FilteredNetworkRequestsData,
): AgentBrowserToolResult {
  const summary = `Network requests filtered to current ${request.mode === "origin" ? "origin" : "URL"}: ${filtered.matchedRows}/${filtered.totalRows} rows matched.`;
  return {
    content: [{ type: "text", text: buildNetworkPageFilterText(summary, currentUrl, filtered) }],
    details: {
      args: options.redactedArgs,
      command: "network",
      compatibilityWorkaround: options.compatibilityWorkaround,
      data: filtered.data,
      effectiveArgs: options.effectiveArgs,
      networkRequestsPageFilter: {
        cleanArgs: request.cleanArgs,
        currentUrl: redactSensitiveText(currentUrl),
        matchedRows: filtered.matchedRows,
        mode: request.mode,
        totalRows: filtered.totalRows,
      },
      sessionMode: options.sessionMode,
      ...buildAgentBrowserResultCategoryDetails({
        args: options.effectiveArgs,
        command: "network",
        succeeded: true,
      }),
      ...buildSessionDetailFields(
        options.sessionName,
        options.usedImplicitSession,
        options.namespace,
        options.managedSessionRestoreDisabled(),
      ),
      summary,
    },
    isError: false,
  };
}

export async function tryNetworkRequestsPageFilter(
  options: NetworkRequestsPageFilterOptions,
): Promise<AgentBrowserToolResult | undefined> {
  const request = parseNetworkRequestsPageFilterRequest(options.commandTokens);
  const { sessionName } = options;
  if (!request || !sessionName) return undefined;
  const sessionCommand = {
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName,
    signal: options.signal,
  };
  const currentUrl = extractCurrentUrl(
    await runSessionCommandData({ ...sessionCommand, args: ["get", "url"] }),
  );
  if (!currentUrl) return undefined;
  const networkData = await runSessionCommandData({ ...sessionCommand, args: request.cleanArgs });
  const filtered = filterNetworkRequestsData(networkData, currentUrl, request);
  if (!filtered) return undefined;
  return buildNetworkPageFilterResult({ ...options, sessionName }, request, currentUrl, filtered);
}
