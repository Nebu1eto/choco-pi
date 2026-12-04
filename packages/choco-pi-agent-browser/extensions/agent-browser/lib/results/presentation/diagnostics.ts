import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  parseJsonForRedaction,
  type RuntimeRecord,
} from "../../parsing.ts";
import {
  isSensitiveFieldName,
  redactSensitiveText,
  redactSensitiveValue,
  type CommandInfo,
} from "../../runtime.ts";
import type {
  AgentBrowserNextAction,
  AgentBrowserResultRecord,
  AgentBrowserResultValue,
  NetworkRouteDiagnostic,
} from "../contracts.ts";
import { parseAgentBrowserResultValue } from "../runtime-guards.ts";
import {
  classifyNetworkRequestFailure,
  isApiLikeNetworkRequest,
  isNetworkArtifactNoiseRequest,
  summarizeNetworkFailures,
} from "../network.ts";
import { withOptionalSessionArgs } from "../next-actions.ts";
import { stringifyUnknown, truncateText } from "../text.ts";
import {
  firstLine,
  formatCount,
  getArrayField,
  getStringField,
  parseJsonPreviewString,
  redactModelFacingText,
  redactModelFacingTextIfSensitive,
  stringifyModelFacing,
} from "./common.ts";
import {
  filterCallerOwnedSessionListItems,
  filterCallerOwnedStateListItems,
  filterManagedSessionListRows,
  filterManagedStateListRows,
} from "./managed-list-filter.ts";

const DIAGNOSTIC_REQUEST_PREVIEW_LIMIT = 40;

const DIAGNOSTIC_LOG_PREVIEW_LIMIT = 80;

const NETWORK_BODY_PREVIEW_MAX_CHARS = 280;

const NETWORK_ERROR_PREVIEW_MAX_CHARS = 220;

const NETWORK_NEXT_ACTION_LIMIT = 6;

const NETWORK_FILTER_MAX_CHARS = 160;

const STORAGE_VALUE_PREVIEW_MAX_CHARS = 160;

const STORAGE_SECRET_KEY_PATTERN =
  /(?:access(?:_|-)?token|account|api(?:_|-)?key|auth(?:orization)?|bearer|client(?:_|-)?secret|cookie|credential|csrf|email|id(?:_|-)?token|jwt|pass(?:word)?|private(?:_|-)?key|profile|refresh(?:_|-)?token|secret|session|sid|sig(?:nature)?|token|user(?:name)?|x(?:_|-)?api(?:_|-)?key|xsrf)/i;

const STORAGE_BENIGN_KEY_PATTERN =
  /^(?:color(?:scheme)?|debug|dev|experiment|feature(?:flag)?|flag|language|layout|locale|mode|onboarding|sort|tab|theme|timezone|tour|variant|view)$/i;

const STORAGE_TOKEN_VALUE_PATTERN =
  /(?:\bBearer\s+[A-Za-z0-9._~-]+|\bBasic\s+[A-Za-z0-9+/=]+|^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$|(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_~+/=-]{32,})/;

const STORAGE_SECRET_VALUE_WORD_PATTERN =
  /(?:secret|token|password|passwd|bearer|credential|authorization|cookie|session[-_ ]?id)/i;

const STORAGE_EMAIL_VALUE_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const STORAGE_IDENTITY_VALUE_PATTERN =
  /(?:^|[\s:=/_-])(?:account|profile|session|sid|user(?:id|name)?)(?:[\s:=/_-]|$)/i;

const NETWORK_FILTER_SENSITIVE_SEGMENT_TERMS = [
  "apikey",
  "api-key",
  "api_key",
  "authentication",
  "authorization",
  "bearer",
  "credential",
  "credentials",
  "jwt",
  "passwd",
  "password",
  "reset",
  "secret",
  "session",
  "token",
] as const;

const NETWORK_FILTER_OPAQUE_SEGMENT_PATTERN =
  /^(?:[A-Fa-f0-9]{16,}|(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{16,})$/;

const NETWORK_PREVIEW_FIELD_CANDIDATES = {
  request: ["postData"] as const,
  response: ["responseBody"] as const,
  error: ["error", "failureText", "errorText"] as const,
};

const AUTH_SHOW_SAFE_FIELDS = [
  "name",
  "profile",
  "url",
  "username",
  "createdAt",
  "updatedAt",
] as const;

function getTrimmedStringField<Value>(
  data: Record<string, Value>,
  key: string,
): string | undefined {
  const value = data[key];
  return hasRuntimeType(value, "string") && value.trim().length > 0 ? value.trim() : undefined;
}

function getTabSelector<Value>(
  tab: Record<string, Value>,
  label: string | undefined,
  index: number,
): string {
  const tabId = getTrimmedStringField(tab, "tabId");
  if (tabId) return tabId;
  if (label) return label;
  return hasRuntimeType(tab.index, "number") ? String(tab.index) : String(index);
}

function formatTabLine(tab: RuntimeValue, index: number): string {
  if (!isRecord(tab)) return `${index}: <invalid tab>`;
  const marker = tab.active === true ? "*" : "-";
  const title = hasRuntimeType(tab.title, "string") ? tab.title : "(untitled)";
  const url = hasRuntimeType(tab.url, "string") ? tab.url : "(no url)";
  const label = getTrimmedStringField(tab, "label");
  const tabSelector = getTabSelector(tab, label, index);
  const labelText = label && label !== tabSelector ? ` label=${redactModelFacingText(label)}` : "";
  const targetId = getTrimmedStringField(tab, "targetId");
  const targetText =
    targetId && targetId !== tabSelector ? ` target=${redactModelFacingText(targetId)}` : "";
  return `${marker} [${tabSelector}]${labelText}${targetText} ${title} — ${url}`;
}

export function getTabSummary<Value>(data: Record<string, Value>): string | undefined {
  const tabs = isRuntimeArray(data.tabs) ? data.tabs : undefined;
  if (!tabs) return undefined;
  return tabs.map(formatTabLine).join("\n");
}

export function getStreamSummary<Value>(data: Record<string, Value>): string | undefined {
  if (data.alreadyEnabled === true) {
    const lines = ["Stream already enabled (idempotent no-op)."];
    if (hasRuntimeType(data.port, "number")) {
      lines.push(`Port: ${data.port}`);
      lines.push(`WebSocket URL: ${getStreamWebSocketUrl(data.port)}`);
    }
    lines.push(
      "Run stream status for current connection details or stream disable when streaming is no longer needed.",
    );
    return lines.join("\n");
  }
  if (!hasRuntimeType(data.enabled, "boolean") || !hasRuntimeType(data.connected, "boolean")) {
    return undefined;
  }

  const lines = [
    `Enabled: ${data.enabled}`,
    `Connected: ${data.connected}`,
    `Screencasting: ${data.screencasting === true}`,
  ];
  if (hasRuntimeType(data.port, "number")) {
    lines.push(`Port: ${data.port}`);
    lines.push(`WebSocket URL: ${getStreamWebSocketUrl(data.port)}`);
    lines.push(`Frame format: JSON messages with base64 JPEG frame data`);
  }
  return lines.join("\n");
}

function getStreamWebSocketUrl(port: number): string {
  return `ws://127.0.0.1:${port}`;
}

export function enrichStreamStatusData<Value>(commandInfo: CommandInfo, data: Value) {
  if (
    commandInfo.command !== "stream" ||
    commandInfo.subcommand !== "status" ||
    !isRecord(data) ||
    !hasRuntimeType(data.port, "number")
  ) {
    return data;
  }
  return {
    ...data,
    frameFormat: "JSON messages with base64 JPEG frame data",
    wsUrl: getStreamWebSocketUrl(data.port),
  };
}

function isClearDiagnosticCommand(commandInfo: CommandInfo): boolean {
  return (
    commandInfo.subcommand === "--clear" || commandInfo.commandTokens?.includes("--clear") === true
  );
}

type DiagnosticSummarizer = <Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
) => string | undefined;

function summarizeSession<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const sessions = getArrayField(data, "sessions");
  if (sessions) return `Sessions: ${filterCallerOwnedSessionListItems(sessions).length}`;
  const session = getStringField(data, "session");
  return session ? `Session: ${session}` : undefined;
}

function summarizeProfiles<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const profiles = getArrayField(data, "profiles");
  return profiles ? `Chrome profiles: ${profiles.length}` : undefined;
}

function summarizeAuth<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const profiles = getArrayField(data, "profiles");
  if (profiles) return `Auth profiles: ${profiles.length}`;
  const name =
    getStringField(data, "name") ?? getStringField(data, "profile") ?? commandInfo.subcommand;
  if (!name) return undefined;
  if (commandInfo.subcommand === "show") return `Auth profile: ${name}`;
  if (["save", "login", "delete"].includes(commandInfo.subcommand ?? ""))
    return `Auth ${commandInfo.subcommand}: ${name}`;
  return undefined;
}

function isClearedResult<Value>(data: Record<string, Value>): boolean {
  return data.cleared === true || data.clear === true;
}

function summarizeCookies<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const cookies = getArrayField(data, "cookies");
  if (cookies) return `Cookies: ${cookies.length}`;
  const name = getStringField(data, "name");
  if (name) return name;
  if (data.set === true) return "Cookie set";
  return isClearedResult(data) ? "Cookies cleared" : undefined;
}

function summarizeStorage<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const entries = getArrayField(data, "entries") ?? getArrayField(data, "items");
  if (entries) return `Storage entries: ${entries.length}`;
  const key = getStringField(data, "key");
  const setsValue =
    commandInfo.subcommand === "set" || data.set === true || Object.hasOwn(data, "value");
  if (key && setsValue) return `Storage set: ${key}`;
  return isClearedResult(data) ? "Storage cleared" : undefined;
}

function summarizeDialog<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  if (hasRuntimeType(data.open, "boolean")) return data.open ? "Dialog open" : "No dialog open";
  if (data.accepted === true) return "Dialog accepted";
  return data.dismissed === true ? "Dialog dismissed" : undefined;
}

function summarizeFrame<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const frame =
    getStringField(data, "frame") ??
    getStringField(data, "name") ??
    getStringField(data, "selector") ??
    commandInfo.subcommand;
  return frame ? `Frame: ${frame}` : undefined;
}

function summarizeState<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const states = getArrayField(data, "states") ?? getArrayField(data, "files");
  if (states) {
    const visibleStates =
      commandInfo.subcommand === "list" ? filterCallerOwnedStateListItems(states) : states;
    return `States: ${visibleStates.length}`;
  }
  if (commandInfo.subcommand === "load") return undefined;
  const stateName =
    getStringField(data, "name") ??
    getStringField(data, "file") ??
    getStringField(data, "filename") ??
    getStringField(data, "path") ??
    commandInfo.subcommand;
  return stateName ? `State ${commandInfo.subcommand ?? "result"}: ${stateName}` : undefined;
}

function summarizeNetworkRoute<Value>(
  data: Record<string, Value>,
  field: "routed" | "unrouted",
): string | undefined {
  return (
    getStringField(data, field) ?? getStringField(data, "url") ?? getStringField(data, "pattern")
  );
}

function summarizeNetwork<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const { subcommand } = commandInfo;
  if (subcommand === "requests") {
    const requests = getArrayField(data, "requests");
    if (!requests) return undefined;
    return isClearDiagnosticCommand(commandInfo)
      ? `Network requests reset: ${requests.length} cleared`
      : `Network requests: ${requests.length}`;
  }
  if (subcommand === "route") {
    const routed = summarizeNetworkRoute(data, "routed");
    return routed
      ? `Network route: ${redactModelFacingTextIfSensitive(routed)}`
      : "Network route configured";
  }
  if (subcommand === "unroute") {
    const unrouted = summarizeNetworkRoute(data, "unrouted");
    return unrouted
      ? `Network unroute: ${redactModelFacingTextIfSensitive(unrouted)}`
      : "Network route removed";
  }
  if (subcommand !== "har") return undefined;
  const state = getStringField(data, "state") ?? getStringField(data, "status") ?? subcommand;
  return `Network HAR: ${state}`;
}

function summarizeDiff(commandInfo: CommandInfo): string | undefined {
  if (commandInfo.subcommand === "snapshot") return "Snapshot diff completed";
  return commandInfo.subcommand === "url" ? "URL diff completed" : undefined;
}

function summarizeRecordingTool<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const state =
    getStringField(data, "state") ?? getStringField(data, "status") ?? commandInfo.subcommand;
  if (!state) return undefined;
  return `${commandInfo.command === "trace" ? "Trace" : "Profiler"}: ${state}`;
}

function summarizeStream<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  if (commandInfo.subcommand === "disable") return "Stream disabled";
  if (commandInfo.subcommand !== "enable") return undefined;
  if (data.alreadyEnabled === true) return "Stream already enabled";
  const port = hasRuntimeType(data.port, "number") ? ` on port ${data.port}` : "";
  return `Stream enabled${port}`;
}

function summarizeClearableList<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
  field: string,
  labels: { cleared: string; listed: string },
): string | undefined {
  const items = getArrayField(data, field);
  if (!items) return undefined;
  return isClearDiagnosticCommand(commandInfo)
    ? `${labels.cleared}: ${items.length} cleared`
    : `${labels.listed}: ${items.length}`;
}

function summarizeDashboard<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  if (hasRuntimeType(data.port, "number")) return `Dashboard running on port ${data.port}`;
  if (data.stopped === true) return "Dashboard stopped";
  if (data.stopped !== false) return undefined;
  const reason = getStringField(data, "reason");
  return reason ? `Dashboard not stopped: ${reason}` : "Dashboard not stopped";
}

function summarizeDoctor<Value>(
  _commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  const status = getStringField(data, "status") ?? getStringField(data, "result");
  if (status) return `Doctor: ${status}`;
  const checks =
    getArrayField(data, "checks") ??
    getArrayField(data, "issues") ??
    getArrayField(data, "problems");
  return checks ? `Doctor: ${formatCount(checks.length, "item")}` : undefined;
}

const DIAGNOSTIC_SUMMARIZERS = new Map<string, DiagnosticSummarizer>([
  ["session", summarizeSession],
  ["profiles", summarizeProfiles],
  ["auth", summarizeAuth],
  ["cookies", summarizeCookies],
  ["storage", summarizeStorage],
  ["dialog", summarizeDialog],
  ["frame", summarizeFrame],
  ["state", summarizeState],
  ["network", summarizeNetwork],
  ["diff", summarizeDiff],
  ["trace", summarizeRecordingTool],
  ["profiler", summarizeRecordingTool],
  ["highlight", () => "Element highlighted"],
  ["inspect", () => "DevTools inspect opened"],
  ["clipboard", (commandInfo) => `Clipboard ${commandInfo.subcommand ?? "completed"}`],
  ["stream", summarizeStream],
  ["chat", () => "Chat response"],
  [
    "console",
    (commandInfo, data) =>
      summarizeClearableList(commandInfo, data, "messages", {
        cleared: "Console reset",
        listed: "Console messages",
      }),
  ],
  [
    "errors",
    (commandInfo, data) =>
      summarizeClearableList(commandInfo, data, "errors", {
        cleared: "Page errors reset",
        listed: "Page errors",
      }),
  ],
  ["dashboard", summarizeDashboard],
  ["doctor", summarizeDoctor],
]);

export function formatDiagnosticSummary<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  return DIAGNOSTIC_SUMMARIZERS.get(commandInfo.command ?? "")?.(commandInfo, data);
}

function formatSessionText<Value>(data: Record<string, Value>): string | undefined {
  const sessions = getArrayField(data, "sessions");
  if (sessions) {
    const visibleSessions = filterCallerOwnedSessionListItems(sessions);
    if (visibleSessions.length === 0)
      return sessions.length === 0 ? "No active sessions." : "No caller-owned active sessions.";
    return visibleSessions
      .map((item, index) => {
        if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
        const name = redactModelFacingText(
          getStringField(item, "name") ??
            getStringField(item, "session") ??
            getStringField(item, "id") ??
            `(session ${index + 1})`,
        );
        const active = item.active === true;
        const url = getStringField(item, "url");
        const title = getStringField(item, "title");
        const label = getStringField(item, "label");
        const tabCount = hasRuntimeType(item.tabCount, "number")
          ? `${item.tabCount} tab${item.tabCount === 1 ? "" : "s"}`
          : undefined;
        const metadata = [
          `active=${active ? "true" : "false"}`,
          label ? `label=${redactModelFacingText(label)}` : undefined,
          title ? `title=${redactModelFacingTextIfSensitive(title)}` : undefined,
          url ? `url=${redactModelFacingTextIfSensitive(url)}` : undefined,
          tabCount,
        ]
          .filter(Boolean)
          .join("; ");
        return `${index + 1}. name=${name}${active ? " *active*" : ""}; ${metadata}`;
      })
      .join("\n");
  }
  const session = getStringField(data, "session");
  return session ? `Current session: ${redactModelFacingText(session)}` : undefined;
}

export function formatProfilesText(profiles: RuntimeValue[], label: string): string {
  if (profiles.length === 0) return `No ${label}.`;
  return profiles
    .map((item, index) => {
      if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
      const name = redactModelFacingText(
        getStringField(item, "name") ?? getStringField(item, "profile") ?? `(unnamed ${index + 1})`,
      );
      const directory = getStringField(item, "directory") ?? getStringField(item, "path");
      return directory
        ? `${index + 1}. ${name} (${redactModelFacingText(directory)})`
        : `${index + 1}. ${name}`;
    })
    .join("\n");
}

function formatAuthShowText<Value>(data: Record<string, Value>): string | undefined {
  const lines = AUTH_SHOW_SAFE_FIELDS.flatMap((key) => {
    const value = data[key];
    return hasRuntimeType(value, "string") && value.trim().length > 0
      ? [`${key}: ${redactModelFacingText(value.trim())}`]
      : [];
  });
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function getPreviewCandidate<Value>(
  item: Record<string, Value>,
  keys: readonly string[],
): Value | undefined {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function formatNetworkPreviewValue(value: RuntimeValue, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const previewValue = hasRuntimeType(value, "string") ? parseJsonPreviewString(value) : value;
  const redacted = redactSensitiveValue(previewValue);
  const raw = hasRuntimeType(redacted, "string") ? redacted : stringifyUnknown(redacted);
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  return truncateText(redactSensitiveText(normalized), maxChars);
}

function appendNetworkPreview(
  lines: string[],
  label: string,
  value: RuntimeValue,
  maxChars: number,
): void {
  const preview = formatNetworkPreviewValue(value, maxChars);
  if (!preview) return;
  lines.push(`   ${label}: ${preview}`);
}

function formatNetworkRequestLine<Value>(item: Record<string, Value>, index: number): string[] {
  const method = getStringField(item, "method") ?? "GET";
  const status = hasRuntimeType(item.status, "number") ? String(item.status) : "pending";
  const type = getStringField(item, "resourceType") ?? getStringField(item, "mimeType");
  const url = getStringField(item, "url") ?? "(no url)";
  const requestId = getStringField(item, "requestId") ?? getStringField(item, "id");
  const idText = requestId ? ` [${redactSensitiveText(requestId)}]` : "";
  const failureClassification = classifyNetworkRequestFailure(item);
  const impactText = failureClassification
    ? ` [${failureClassification.impact}: ${failureClassification.reason}]`
    : "";
  const lines = [
    `${index + 1}. ${status} ${method} ${truncateText(redactSensitiveText(url), 180)}${type ? ` (${type})` : ""}${idText}${impactText}`,
  ];
  appendNetworkPreview(
    lines,
    "Payload",
    getPreviewCandidate(item, NETWORK_PREVIEW_FIELD_CANDIDATES.request),
    NETWORK_BODY_PREVIEW_MAX_CHARS,
  );
  appendNetworkPreview(
    lines,
    "Response",
    getPreviewCandidate(item, NETWORK_PREVIEW_FIELD_CANDIDATES.response),
    NETWORK_BODY_PREVIEW_MAX_CHARS,
  );
  appendNetworkPreview(
    lines,
    "Error",
    getPreviewCandidate(item, NETWORK_PREVIEW_FIELD_CANDIDATES.error),
    NETWORK_ERROR_PREVIEW_MAX_CHARS,
  );
  return lines;
}

function formatClearedNetworkRequestsText(requestCount: number): string {
  return requestCount === 0
    ? "Network request buffer cleared; no prior request rows were returned. This reset output is not evidence of current-page network activity."
    : `Network request buffer cleared; upstream returned ${requestCount} cleared/stale row${requestCount === 1 ? "" : "s"}. Treat these as reset output, not current-page request failures.`;
}

interface IndexedNetworkRequest {
  index: number;
  item: AgentBrowserResultValue;
}

function isArtifactNoiseRow(indexed: IndexedNetworkRequest): boolean {
  return isRecord(indexed.item) && isNetworkArtifactNoiseRequest(indexed.item);
}

function getFailureRank(indexed: IndexedNetworkRequest): number {
  const classification = isRecord(indexed.item)
    ? classifyNetworkRequestFailure(indexed.item)
    : undefined;
  return classification?.impact === "actionable" ? 0 : 1;
}

function prioritizeFailedRequests(
  previewRequests: IndexedNetworkRequest[],
): IndexedNetworkRequest[] {
  const failedRequests: IndexedNetworkRequest[] = [];
  const normalRequests: IndexedNetworkRequest[] = [];
  for (const indexed of previewRequests) {
    if (isRecord(indexed.item) && classifyNetworkRequestFailure(indexed.item))
      failedRequests.push(indexed);
    else normalRequests.push(indexed);
  }
  failedRequests.sort(
    (left, right) => getFailureRank(left) - getFailureRank(right) || left.index - right.index,
  );
  return [...failedRequests, ...normalRequests];
}

function formatNetworkRequestPreview(requests: AgentBrowserResultValue[]): string {
  const shown = [
    "Scope: upstream session aggregate unless the upstream command output says it was cleared or filtered for this page; do not attribute old requests to the current page without URL/time evidence.",
  ];
  const indexedRequests = requests.map((item, index) => ({ index, item }));
  const artifactNoiseCount = indexedRequests.filter(isArtifactNoiseRow).length;
  const previewRequests = indexedRequests.filter((indexed) => !isArtifactNoiseRow(indexed));
  const networkFailureSummary = summarizeNetworkFailures(
    previewRequests.map((indexed) => indexed.item),
  );
  if (networkFailureSummary.totalCount > 0) {
    shown.push(
      `Network failure summary: ${networkFailureSummary.actionableCount} actionable, ${networkFailureSummary.benignCount} benign low-impact (${networkFailureSummary.totalCount} total).`,
    );
  }
  if (artifactNoiseCount > 0) {
    shown.push(
      `Diagnostic noise hidden from preview: ${artifactNoiseCount} data:image/artifact request row${artifactNoiseCount === 1 ? "" : "s"}; raw rows remain in details.data.requests.`,
    );
  }
  const prioritizedRequests = prioritizeFailedRequests(previewRequests);
  shown.push(
    ...prioritizedRequests.slice(0, DIAGNOSTIC_REQUEST_PREVIEW_LIMIT).flatMap(({ item, index }) => {
      if (!isRecord(item)) return [`${index + 1}. ${stringifyModelFacing(item)}`];
      return formatNetworkRequestLine(item, index);
    }),
  );
  const omittedPreviewCount = Math.max(
    0,
    prioritizedRequests.length - DIAGNOSTIC_REQUEST_PREVIEW_LIMIT,
  );
  if (omittedPreviewCount > 0) {
    shown.push(
      `... (${omittedPreviewCount} additional non-noise requests omitted from preview; failed requests are shown first when present)`,
    );
  }
  return shown.join("\n");
}

function formatNetworkRequestsText<Value>(
  data: Record<string, Value>,
  commandInfo: CommandInfo,
): string | undefined {
  const requests = getArrayField(data, "requests");
  const clearsRequests = isClearDiagnosticCommand(commandInfo);
  if (clearsRequests && data.cleared === true && !requests)
    return "Network request buffer cleared.";
  if (!requests) return undefined;
  if (clearsRequests) return formatClearedNetworkRequestsText(requests.length);
  if (requests.length === 0)
    return "No network requests captured. Scope: upstream session aggregate unless the upstream command output says it was cleared or filtered for this page.";
  return formatNetworkRequestPreview(requests);
}

function formatNetworkRequestText<Value>(data: Record<string, Value>): string | undefined {
  if (
    !getStringField(data, "url") &&
    !getStringField(data, "requestId") &&
    !getStringField(data, "id")
  ) {
    return undefined;
  }
  return formatNetworkRequestLine(data, 0).join("\n");
}

interface NetworkRequestActionCandidate<Value> {
  filter?: string;
  item: Record<string, Value>;
  kind: "actionable" | "api" | "benign" | "request";
  requestId: string;
}

function getSafeNetworkActionValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || redactSensitiveText(trimmed) !== trimmed) return undefined;
  return trimmed;
}

function getNetworkRequestId<Value>(item: Record<string, Value>): string | undefined {
  return getSafeNetworkActionValue(getStringField(item, "requestId") ?? getStringField(item, "id"));
}

function isSensitiveNetworkPathSegment(segment: string): boolean {
  const normalized = segment.toLowerCase();
  return (
    normalized === "auth" ||
    NETWORK_FILTER_SENSITIVE_SEGMENT_TERMS.some((term) => normalized.includes(term))
  );
}

function pathFilterMayExposeSensitiveSegment(filter: string): boolean {
  const decoded = (() => {
    try {
      return decodeURIComponent(filter);
    } catch {
      return filter;
    }
  })();
  return decoded
    .split("/")
    .some(
      (segment) =>
        isSensitiveNetworkPathSegment(segment) ||
        NETWORK_FILTER_OPAQUE_SEGMENT_PATTERN.test(segment),
    );
}

function getNetworkRequestPathFilter<Value>(item: Record<string, Value>): string | undefined {
  const url = getStringField(item, "url");
  if (!url) return undefined;
  let filter: string | undefined;
  try {
    filter = new URL(url).pathname;
  } catch {
    filter = url.split(/[?#]/, 1)[0];
  }
  filter = filter?.trim();
  if (
    !filter ||
    filter === "/" ||
    filter.length > NETWORK_FILTER_MAX_CHARS ||
    pathFilterMayExposeSensitiveSegment(filter)
  )
    return undefined;
  return getSafeNetworkActionValue(filter);
}

function getNetworkRequestActionCandidate<Value>(
  item: Record<string, Value>,
): NetworkRequestActionCandidate<Value> | undefined {
  if (isNetworkArtifactNoiseRequest(item)) return undefined;
  const requestId = getNetworkRequestId(item);
  if (!requestId) return undefined;
  const classification = classifyNetworkRequestFailure(item);
  const kind = getNetworkRequestActionKind(item, classification?.impact);
  return { filter: getNetworkRequestPathFilter(item), item, kind, requestId };
}

function getNetworkRequestActionKind<Value>(
  item: Record<string, Value>,
  impact: string | undefined,
): NetworkRequestActionCandidate<Value>["kind"] {
  if (impact === "actionable") return "actionable";
  if (impact === "benign") return "benign";
  return isApiLikeNetworkRequest(item) ? "api" : "request";
}

function chooseNetworkRequestActionCandidate<Value>(
  candidates: NetworkRequestActionCandidate<Value>[],
): NetworkRequestActionCandidate<Value> | undefined {
  return (
    candidates.find((candidate) => candidate.kind === "actionable") ??
    candidates.find((candidate) => candidate.kind === "api") ??
    candidates.find((candidate) => candidate.kind === "benign") ??
    candidates[0]
  );
}

function formatNetworkRequestActionDescriptor<Value>(
  candidate: NetworkRequestActionCandidate<Value>,
): string {
  const method = getStringField(candidate.item, "method") ?? "GET";
  const status = hasRuntimeType(candidate.item.status, "number")
    ? String(candidate.item.status)
    : "pending";
  const target = candidate.filter ? ` ${candidate.filter}` : "";
  return `${status} ${method}${target} [${candidate.requestId}]`;
}

function getNetworkRequestDetailActionId<Value>(
  candidate: NetworkRequestActionCandidate<Value>,
): string {
  if (candidate.kind === "actionable") return "inspect-actionable-network-request";
  if (candidate.kind === "benign") return "inspect-benign-network-request";
  return "inspect-network-request";
}

export function formatNetworkRouteDiagnosticsText(
  diagnostics: NetworkRouteDiagnostic[] | undefined,
): string | undefined {
  if (!diagnostics || diagnostics.length === 0) return undefined;
  const lines = ["Network route diagnostics:"];
  for (const diagnostic of diagnostics) {
    const target = diagnostic.requestId
      ? `[${diagnostic.requestId}] ${diagnostic.requestUrl ?? "request"}`
      : (diagnostic.requestUrl ?? "request");
    lines.push(
      `- ${diagnostic.reason}: ${target} matched route ${diagnostic.routePattern} (${diagnostic.mode}).`,
    );
  }
  lines.push(
    "If this route is intended as a mock, inspect the request/headers and treat failed, pending, or CORS-looking rows as unfulfilled until a mocked response is observed.",
  );
  return lines.join("\n");
}

export function buildNetworkRouteDiagnosticsNextActions(
  diagnostics: NetworkRouteDiagnostic[] | undefined,
  sessionName: string | undefined,
): AgentBrowserNextAction[] | undefined {
  const diagnostic = diagnostics?.find((item) => item.requestId) ?? diagnostics?.[0];
  if (!diagnostic) return undefined;
  const actions: AgentBrowserNextAction[] = [];
  if (diagnostic.requestId) {
    actions.push({
      id: "inspect-routed-network-request",
      params: {
        args: withOptionalSessionArgs(sessionName, ["network", "request", diagnostic.requestId]),
      },
      reason: `Inspect the routed request ${diagnostic.requestId} before assuming the route mock fulfilled normally.`,
      safety:
        "Read-only request diagnostic; look for failed status, pending state, CORS/preflight errors, response body, and headers.",
      tool: "agent_browser",
    });
  }
  actions.push({
    id: "start-network-har-capture-for-route-mock",
    params: { args: withOptionalSessionArgs(sessionName, ["network", "har", "start"]) },
    reason:
      "Capture a HAR before reproducing the route mock so pending/CORS behavior has request and response headers.",
    safety:
      "HARs can contain URLs and headers; stop to an explicit path and avoid sharing sensitive captures.",
    tool: "agent_browser",
  });
  return actions;
}

function buildNetworkSourceLookupAction<Value>(
  selected: NetworkRequestActionCandidate<Value>,
  sessionName: string | undefined,
  descriptor: string,
): AgentBrowserNextAction {
  const networkSourceLookup: NonNullable<
    AgentBrowserNextAction["params"]
  >["network_source_lookup"] = { request_id: selected.requestId };
  if (sessionName) networkSourceLookup.session = sessionName;
  return {
    id: "trace-actionable-network-source",
    params: { network_source_lookup: networkSourceLookup },
    reason: `Look for local source candidates related to ${descriptor}.`,
    safety:
      "Read-only experimental helper; it reports bounded candidates and may miss bundled or dynamic call sites.",
    tool: "agent_browser",
  };
}

function buildNetworkPathFilterAction(
  filter: string,
  sessionName: string | undefined,
): AgentBrowserNextAction {
  return {
    id: "filter-network-requests-by-path",
    params: {
      args: withOptionalSessionArgs(sessionName, ["network", "requests", "--filter", filter]),
    },
    reason: `List captured requests matching ${filter}.`,
    safety:
      "Read-only request-list filter; absence from a compact preview is not proof the request did not happen.",
    tool: "agent_browser",
  };
}

function buildNetworkReproActions(sessionName: string | undefined): AgentBrowserNextAction[] {
  return [
    {
      id: "clear-network-requests-before-repro",
      params: { args: withOptionalSessionArgs(sessionName, ["network", "requests", "--clear"]) },
      reason:
        "Clear the aggregate request buffer before reproducing the current-page network behavior.",
      safety:
        "This mutates only diagnostic buffers for the session; capture or inspect needed old rows first.",
      tool: "agent_browser",
    },
    {
      id: "start-network-har-capture",
      params: { args: withOptionalSessionArgs(sessionName, ["network", "har", "start"]) },
      reason: "Start HAR capture before reproducing the network behavior again.",
      safety:
        "HARs can contain URLs and headers; stop to an explicit path, inspect metadata, and avoid sharing sensitive captures.",
      tool: "agent_browser",
    },
  ];
}

function selectNetworkRequestActionCandidate(
  data: RuntimeValue,
): NetworkRequestActionCandidate<RuntimeValue> | undefined {
  if (!isRecord(data)) return undefined;
  const requests = getArrayField(data, "requests");
  if (!requests) return undefined;
  const candidates = requests.flatMap((item) => {
    if (!isRecord(item)) return [];
    const candidate = getNetworkRequestActionCandidate(item);
    return candidate ? [candidate] : [];
  });
  return chooseNetworkRequestActionCandidate(candidates);
}

export function buildNetworkRequestsNextActions(
  data: RuntimeValue,
  sessionName: string | undefined,
  routeDiagnostics?: NetworkRouteDiagnostic[],
): AgentBrowserNextAction[] | undefined {
  const selected = selectNetworkRequestActionCandidate(data);
  if (!selected) return undefined;
  const descriptor = formatNetworkRequestActionDescriptor(selected);
  const actions: AgentBrowserNextAction[] = [
    {
      id: getNetworkRequestDetailActionId(selected),
      params: {
        args: withOptionalSessionArgs(sessionName, ["network", "request", selected.requestId]),
      },
      reason: `Inspect full request details for ${descriptor}.`,
      safety:
        "Read-only network diagnostic; request inspection must not replace the active page/ref context.",
      tool: "agent_browser",
    },
  ];
  if (selected.kind === "actionable") {
    actions.push(buildNetworkSourceLookupAction(selected, sessionName, descriptor));
  }
  if (selected.filter) actions.push(buildNetworkPathFilterAction(selected.filter, sessionName));
  actions.push(...buildNetworkReproActions(sessionName));
  return [
    ...(buildNetworkRouteDiagnosticsNextActions(routeDiagnostics, sessionName) ?? []),
    ...actions,
  ].slice(0, NETWORK_NEXT_ACTION_LIMIT);
}

export function buildStreamNextActions(
  commandInfo: CommandInfo,
  data: RuntimeValue,
  sessionName: string | undefined,
): AgentBrowserNextAction[] | undefined {
  if (
    commandInfo.command !== "stream" ||
    commandInfo.subcommand !== "enable" ||
    !isRecord(data) ||
    data.alreadyEnabled !== true
  )
    return undefined;
  return [
    {
      id: "check-stream-status-after-noop",
      params: { args: withOptionalSessionArgs(sessionName, ["stream", "status"]) },
      reason: "Read current stream port and connection details after the idempotent enable no-op.",
      safety: "Read-only stream diagnostic.",
      tool: "agent_browser",
    },
    {
      id: "disable-existing-stream-when-done",
      params: { args: withOptionalSessionArgs(sessionName, ["stream", "disable"]) },
      reason: "Disable the existing stream when it is no longer needed.",
      safety: "Only run when no other workflow is relying on the current stream.",
      tool: "agent_browser",
    },
  ];
}

function formatConsoleText<Value>(
  data: Record<string, Value>,
  commandInfo: CommandInfo,
): string | undefined {
  const messages = getArrayField(data, "messages");
  if (isClearDiagnosticCommand(commandInfo) && data.cleared === true && !messages)
    return "Console buffer cleared.";
  if (!messages) return undefined;
  if (isClearDiagnosticCommand(commandInfo)) {
    return messages.length === 0
      ? "Console buffer cleared; no prior message rows were returned. This reset output is not evidence of current-page console activity."
      : `Console buffer cleared; upstream returned ${messages.length} cleared/stale message row${messages.length === 1 ? "" : "s"}. Treat these as reset output, not current-page console errors.`;
  }
  if (messages.length === 0)
    return "No console messages. Scope: upstream session aggregate unless the upstream command output says it was cleared or filtered for this page.";
  const shown = [
    "Scope: upstream session aggregate unless the upstream command output says it was cleared or filtered for this page; do not attribute old messages to the current page without URL/time evidence.",
  ];
  shown.push(
    ...messages.slice(0, DIAGNOSTIC_LOG_PREVIEW_LIMIT).map((item, index) => {
      if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
      const type = redactModelFacingText(getStringField(item, "type") ?? "message");
      const text = getStringField(item, "text") ?? stringifyModelFacing(item);
      return `${index + 1}. [${type}] ${firstLine(redactModelFacingText(text).replace(/\s+/g, " ").trim(), 220)}`;
    }),
  );
  const previewedMessageCount = Math.min(messages.length, DIAGNOSTIC_LOG_PREVIEW_LIMIT);
  if (messages.length > previewedMessageCount) {
    shown.push(
      `... (${messages.length - previewedMessageCount} additional console messages omitted from preview)`,
    );
  }
  return shown.join("\n");
}

function getCountField(
  counts: RuntimeRecord<RuntimeValue> | undefined,
  key: string,
): number | undefined {
  const value = counts?.[key];
  return hasRuntimeType(value, "number") ? value : undefined;
}

function formatA11yCountLine(
  counts: RuntimeRecord<RuntimeValue> | undefined,
  violationCount: number,
  incompleteCount: number,
): string {
  const countParts = [
    `${violationCount} violation${violationCount === 1 ? "" : "s"}`,
    `${incompleteCount} incomplete`,
  ];
  const passCount = getCountField(counts, "passes");
  const inapplicableCount = getCountField(counts, "inapplicable");
  if (passCount !== undefined) countParts.push(`${passCount} passes`);
  if (inapplicableCount !== undefined) countParts.push(`${inapplicableCount} inapplicable`);
  return `A11y audit: ${countParts.join(", ")}.`;
}

function formatA11yViolationLine(item: AgentBrowserResultValue, index: number): string {
  if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
  const id = redactModelFacingText(getStringField(item, "id") ?? "rule");
  const impact = redactModelFacingText(getStringField(item, "impact") ?? "unknown");
  const help = firstLine(
    redactModelFacingText(getStringField(item, "help") ?? "")
      .replace(/\s+/g, " ")
      .trim(),
    160,
  );
  const nodeCount = hasRuntimeType(item.nodeCount, "number")
    ? item.nodeCount
    : getArrayField(item, "nodes")?.length;
  const nodePart = hasRuntimeType(nodeCount, "number")
    ? `, ${nodeCount} node${nodeCount === 1 ? "" : "s"}`
    : "";
  return `${index + 1}. [${impact}] ${id}${nodePart}${help ? ` — ${help}` : ""}`;
}

function formatA11yHeaderLines<Value>(data: Record<string, Value>): string[] {
  const lines: string[] = [];
  const axeVersion = getStringField(data, "axeVersion");
  if (axeVersion) lines.push(`axe-core ${redactModelFacingText(axeVersion)}`);
  const url = getStringField(data, "url");
  if (url) lines.push(`URL: ${redactModelFacingText(url)}`);
  return lines;
}

function formatA11yText<Value>(data: Record<string, Value>): string | undefined {
  const counts = isRecord(data.counts) ? data.counts : undefined;
  const violations = getArrayField(data, "violations") ?? [];
  const incomplete = getArrayField(data, "incomplete") ?? [];
  if (!counts && violations.length === 0 && incomplete.length === 0) return undefined;
  const lines = formatA11yHeaderLines(data);
  const violationCount = getCountField(counts, "violations") ?? violations.length;
  const incompleteCount = getCountField(counts, "incomplete") ?? incomplete.length;
  lines.push(formatA11yCountLine(counts, violationCount, incompleteCount));
  const previewLimit = Math.min(10, DIAGNOSTIC_LOG_PREVIEW_LIMIT);
  const preview = violations.slice(0, previewLimit).map(formatA11yViolationLine);
  lines.push(...preview);
  if (violations.length > preview.length) {
    lines.push(
      `... (${violations.length - preview.length} additional violations omitted from preview)`,
    );
  }
  if (incompleteCount > 0) {
    lines.push(
      `${incompleteCount} incomplete check${incompleteCount === 1 ? "" : "s"} need manual review (see details.data.incomplete).`,
    );
  }
  return lines.join("\n");
}

function formatErrorsText<Value>(
  data: Record<string, Value>,
  commandInfo: CommandInfo,
): string | undefined {
  const errors = getArrayField(data, "errors");
  if (!errors) return undefined;
  if (isClearDiagnosticCommand(commandInfo)) {
    return errors.length === 0
      ? "Page error buffer cleared; no prior error rows were returned. This reset output is not evidence of current-page errors."
      : `Page error buffer cleared; upstream returned ${errors.length} cleared/stale error row${errors.length === 1 ? "" : "s"}. Treat these as reset output, not current-page errors.`;
  }
  if (errors.length === 0) return "No page errors.";
  const shown = errors.slice(0, DIAGNOSTIC_LOG_PREVIEW_LIMIT).map((item, index) => {
    if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
    const text = getStringField(item, "text") ?? stringifyModelFacing(item);
    const location = [
      getStringField(item, "url"),
      hasRuntimeType(item.line, "number") ? `line ${item.line}` : undefined,
      hasRuntimeType(item.column, "number") ? `column ${item.column}` : undefined,
    ]
      .filter(Boolean)
      .map((item) => redactModelFacingText(String(item)))
      .join(":");
    const safeText = firstLine(redactModelFacingText(text), 220);
    return location ? `${index + 1}. ${safeText} (${location})` : `${index + 1}. ${safeText}`;
  });
  if (errors.length > shown.length) {
    shown.push(`... (${errors.length - shown.length} additional errors omitted from preview)`);
  }
  return shown.join("\n");
}

function formatDashboardText<Value>(data: Record<string, Value>): string | undefined {
  const lines: string[] = [];
  if (hasRuntimeType(data.port, "number")) lines.push(`Port: ${data.port}`);
  if (hasRuntimeType(data.pid, "number")) lines.push(`PID: ${data.pid}`);
  if (hasRuntimeType(data.stopped, "boolean")) lines.push(`Stopped: ${data.stopped}`);
  const reason = getStringField(data, "reason");
  if (reason) lines.push(`Reason: ${redactModelFacingText(reason)}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatChatText<Value>(data: Record<string, Value>): string | undefined {
  const response =
    getStringField(data, "response") ??
    getStringField(data, "message") ??
    getStringField(data, "text") ??
    getStringField(data, "result");
  if (response) return redactModelFacingText(response);
  const model = getStringField(data, "model");
  const provider = getStringField(data, "provider");
  const lines = [
    model ? `Model: ${redactModelFacingText(model)}` : undefined,
    provider ? `Provider: ${redactModelFacingText(provider)}` : undefined,
  ].filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

const DOCTOR_CHECK_PREVIEW_LIMIT = 30;

function formatDoctorSummaryLine<Value>(data: Record<string, Value>): string | undefined {
  const summary = isRecord(data.summary) ? data.summary : undefined;
  if (!summary) return undefined;
  const parts = ["pass", "warn", "fail"].flatMap((key) =>
    hasRuntimeType(summary[key], "number") ? [`${key}:${summary[key]}`] : [],
  );
  return parts.length > 0 ? `Summary: ${parts.join(", ")}` : undefined;
}

function getDoctorCheckMessage<Value>(item: Record<string, Value>): string {
  return (
    getStringField(item, "message") ??
    getStringField(item, "name") ??
    getStringField(item, "title") ??
    getStringField(item, "check") ??
    stringifyModelFacing(item)
  );
}

function formatDoctorCheckLines(item: AgentBrowserResultValue, index: number): string[] {
  if (!isRecord(item)) return [`${index + 1}. ${stringifyModelFacing(item)}`];
  const checkStatus = getStringField(item, "status") ?? "info";
  const label = [getStringField(item, "category"), getStringField(item, "id")]
    .filter(Boolean)
    .join("/");
  const labelText = label ? ` ${redactModelFacingText(label)}:` : "";
  const lines = [
    `${index + 1}. [${redactModelFacingText(checkStatus)}]${labelText} ${firstLine(redactModelFacingText(getDoctorCheckMessage(item)), 220)}`,
  ];
  const fix = getStringField(item, "fix");
  if (fix) lines.push(`   fix: ${redactModelFacingText(fix)}`);
  return lines;
}

function formatDoctorChecks(checks: AgentBrowserResultValue[]): string[] {
  const lines = [`Checks: ${checks.length}`];
  lines.push(...checks.slice(0, DOCTOR_CHECK_PREVIEW_LIMIT).flatMap(formatDoctorCheckLines));
  if (checks.length > DOCTOR_CHECK_PREVIEW_LIMIT)
    lines.push(
      `... (${checks.length - DOCTOR_CHECK_PREVIEW_LIMIT} additional checks omitted from preview)`,
    );
  return lines;
}

function formatUnrecognizedDoctorFields<Value>(data: Record<string, Value>): string | undefined {
  const keys = Object.keys(data).filter((key) => key !== "success");
  if (keys.length === 0) return undefined;
  return `Doctor diagnostics returned unrecognized fields: ${keys.map(redactModelFacingText).join(", ")}. See details.data for structured diagnostics.`;
}

function formatDoctorText<Value>(data: Record<string, Value>): string | undefined {
  const lines: string[] = [];
  const status = getStringField(data, "status") ?? getStringField(data, "result");
  if (status) lines.push(`Status: ${redactModelFacingText(status)}`);
  const summaryLine = formatDoctorSummaryLine(data);
  if (summaryLine) lines.push(summaryLine);
  const checks = getArrayField(data, "checks");
  if (checks) lines.push(...formatDoctorChecks(checks));
  for (const key of ["issues", "problems"] as const) {
    const items = getArrayField(data, key);
    if (items) lines.push(`${key}: ${items.length}`);
  }
  if (lines.length === 0) return formatUnrecognizedDoctorFields(data);
  return lines.join("\n");
}

function formatCookieRecordText<Value>(item: Record<string, Value>, fallbackName: string): string {
  const name = redactModelFacingText(getStringField(item, "name") ?? fallbackName);
  const domain = getStringField(item, "domain");
  const path = getStringField(item, "path");
  const flags = [
    item.httpOnly === true ? "httpOnly" : undefined,
    item.secure === true ? "secure" : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const location = [domain, path].filter(Boolean).join("");
  return [
    name,
    location ? `(${redactModelFacingText(location)})` : undefined,
    flags ? `[${flags}]` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

function formatCookiesText<Value>(data: Record<string, Value>): string | undefined {
  const cookies = getArrayField(data, "cookies");
  if (cookies) {
    if (cookies.length === 0) return "No cookies.";
    return cookies
      .map((item, index) =>
        isRecord(item)
          ? formatCookieRecordText(item, `(cookie ${index + 1})`)
          : `${index + 1}. [REDACTED]`,
      )
      .join("\n");
  }
  if (
    getStringField(data, "name") ||
    getStringField(data, "domain") ||
    getStringField(data, "path") ||
    Object.hasOwn(data, "value")
  ) {
    return formatCookieRecordText(data, "cookie");
  }
  if (data.set === true) return "Cookie set.";
  if (data.cleared === true || data.clear === true) return "Cookies cleared.";
  return undefined;
}

function isSensitiveStorageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return Boolean(
      url.protocol === "http:" ||
      url.protocol === "https:" ||
      url.username ||
      url.password ||
      url.search,
    );
  } catch {
    return false;
  }
}

function matchesStorageSecretPattern(value: string): boolean {
  return (
    STORAGE_TOKEN_VALUE_PATTERN.test(value) ||
    STORAGE_SECRET_VALUE_WORD_PATTERN.test(value) ||
    STORAGE_EMAIL_VALUE_PATTERN.test(value) ||
    STORAGE_IDENTITY_VALUE_PATTERN.test(value)
  );
}

function stringContainsStorageSecret(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (matchesStorageSecretPattern(trimmed) || isSensitiveStorageUrl(trimmed)) return true;
  if (
    redactSensitiveText(trimmed) !== trimmed ||
    redactModelFacingTextIfSensitive(trimmed) !== trimmed
  )
    return true;
  try {
    return valueContainsStorageSecret(parseJsonForRedaction(trimmed));
  } catch {
    return false;
  }
}

function valueContainsStorageSecret(value: RuntimeValue): boolean {
  if (hasRuntimeType(value, "string")) return stringContainsStorageSecret(value);
  if (isRuntimeArray(value)) return value.some((item) => valueContainsStorageSecret(item));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, entryValue]) =>
      STORAGE_SECRET_KEY_PATTERN.test(key) || valueContainsStorageSecret(entryValue),
  );
}

function shouldRevealStorageValue(key: string | undefined, value: RuntimeValue): boolean {
  if (!key || STORAGE_SECRET_KEY_PATTERN.test(key) || !STORAGE_BENIGN_KEY_PATTERN.test(key))
    return false;
  if (valueContainsStorageSecret(value)) return false;
  if (hasRuntimeType(value, "string")) return value.length <= STORAGE_VALUE_PREVIEW_MAX_CHARS;
  return value === null || hasRuntimeType(value, "number") || hasRuntimeType(value, "boolean");
}

function formatStorageValue(key: string | undefined, value: RuntimeValue): string {
  if (!shouldRevealStorageValue(key, value)) return "[REDACTED]";
  if (hasRuntimeType(value, "string")) return redactModelFacingText(value);
  return stringifyModelFacing(value);
}

function isAgentBrowserResultRecord(
  value: AgentBrowserResultValue,
): value is AgentBrowserResultRecord {
  return hasRuntimeType(value, "object") && value !== null && !Array.isArray(value);
}

function redactStorageEntryValue(item: AgentBrowserResultRecord): AgentBrowserResultRecord {
  if (!Object.hasOwn(item, "value")) return redactStructuredPresentationRecord(item);
  const key = getStringField(item, "key") ?? getStringField(item, "name");
  const value = item.value;
  if (shouldRevealStorageValue(key, value)) return redactStructuredPresentationRecord(item);
  return {
    ...redactStructuredPresentationRecord({ ...item, value: undefined }),
    value: "[REDACTED]",
    valueRedacted: true,
    valueRedactionReason:
      key && STORAGE_SECRET_KEY_PATTERN.test(key) ? "sensitive-key" : "sensitive-value",
  };
}

function redactStorageData(value: AgentBrowserResultValue): AgentBrowserResultValue {
  if (Array.isArray(value)) return value.map((item) => redactStorageData(item));
  if (!isAgentBrowserResultRecord(value)) return redactStructuredPresentationValue(value);
  const entries: AgentBrowserResultRecord = Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => {
      if ((key === "entries" || key === "items") && Array.isArray(entryValue))
        return [
          key,
          entryValue.map((item) =>
            isAgentBrowserResultRecord(item)
              ? redactStorageEntryValue(item)
              : redactStructuredPresentationValue(item),
          ),
        ];
      if (key === "value") {
        const itemKey = getStringField(value, "key") ?? getStringField(value, "name");
        return [
          key,
          shouldRevealStorageValue(itemKey, entryValue)
            ? redactStructuredPresentationValue(entryValue)
            : "[REDACTED]",
        ];
      }
      return [key, redactStructuredPresentationValue(entryValue)];
    }),
  );
  if (Object.hasOwn(value, "value")) {
    const key = getStringField(value, "key") ?? getStringField(value, "name");
    if (!shouldRevealStorageValue(key, value.value)) {
      entries.valueRedacted = true;
      entries.valueRedactionReason =
        key && STORAGE_SECRET_KEY_PATTERN.test(key) ? "sensitive-key" : "sensitive-value";
    }
  }
  return entries;
}

function formatStorageText<Value>(data: Record<string, Value>): string | undefined {
  const type = getStringField(data, "type") ?? getStringField(data, "storage") ?? "storage";
  const entries = getArrayField(data, "entries") ?? getArrayField(data, "items");
  if (entries) {
    if (entries.length === 0) return `${type}: no entries.`;
    return entries
      .map((item, index) => {
        if (!isRecord(item)) return `${index + 1}. [REDACTED]`;
        const rawKey =
          getStringField(item, "key") ?? getStringField(item, "name") ?? `(entry ${index + 1})`;
        const key = redactModelFacingText(rawKey);
        return Object.hasOwn(item, "value")
          ? `${key}: ${formatStorageValue(rawKey, item.value)}`
          : key;
      })
      .join("\n");
  }
  const key = getStringField(data, "key");
  if (key && Object.hasOwn(data, "value"))
    return `${type} ${redactModelFacingText(key)}: ${formatStorageValue(key, data.value)}`;
  if (key && data.set === true) return `${type} set: ${redactModelFacingText(key)}`;
  if (data.cleared === true || data.clear === true) return `${type} cleared.`;
  return undefined;
}

function formatDialogText<Value>(data: Record<string, Value>): string | undefined {
  const lines: string[] = [];
  if (hasRuntimeType(data.open, "boolean"))
    lines.push(data.open ? "Dialog open." : "No dialog open.");
  const type = getStringField(data, "type");
  if (type) lines.push(`Type: ${redactModelFacingText(type)}`);
  const message = getStringField(data, "message");
  if (message)
    lines.push(
      `Message: ${/(?:auth|authorization|bearer|cookie|pass(?:word)?|secret|session|token)/i.test(message) ? "[REDACTED]" : redactModelFacingText(message)}`,
    );
  if (data.accepted === true) lines.push("Accepted.");
  if (data.dismissed === true) lines.push("Dismissed.");
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatFrameText<Value>(data: Record<string, Value>): string | undefined {
  const frame =
    getStringField(data, "frame") ??
    getStringField(data, "name") ??
    getStringField(data, "selector");
  const url = getStringField(data, "url");
  const title = getStringField(data, "title");
  const lines = [
    frame ? `Frame: ${redactModelFacingText(frame)}` : undefined,
    title ? `Title: ${redactModelFacingText(title)}` : undefined,
    url ? `URL: ${redactModelFacingTextIfSensitive(url)}` : undefined,
  ].filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatSavedStateDetails<Value>(data: Record<string, Value>): string {
  const filename =
    getStringField(data, "filename") ?? getStringField(data, "name") ?? "saved state";
  const summary = getStringField(data, "summary");
  const lines = [`Saved state: ${redactModelFacingText(filename)}`];
  if (summary) lines.push(`Summary: ${redactModelFacingText(summary)}`);
  if (hasRuntimeType(data.encrypted, "boolean"))
    lines.push(`Encrypted: ${data.encrypted ? "yes" : "no"}`);
  if (hasRuntimeType(data.size, "number")) lines.push(`Size: ${data.size} bytes`);
  return lines.join("\n");
}

function formatStateListItem(item: AgentBrowserResultValue, index: number): string {
  if (!isRecord(item))
    return `${index + 1}. ${redactModelFacingTextIfSensitive(stringifyModelFacing(item))}`;
  const name =
    getStringField(item, "name") ??
    getStringField(item, "file") ??
    getStringField(item, "path") ??
    `(state ${index + 1})`;
  const url = getStringField(item, "url");
  return url
    ? `${index + 1}. ${redactModelFacingText(name)} — ${redactModelFacingTextIfSensitive(url)}`
    : `${index + 1}. ${redactModelFacingText(name)}`;
}

function formatStateText<Value>(
  data: Record<string, Value>,
  subcommand?: string,
): string | undefined {
  if (subcommand === "show") return formatSavedStateDetails(data);
  const states = getArrayField(data, "states") ?? getArrayField(data, "files");
  if (states) {
    const visibleStates = filterCallerOwnedStateListItems(states);
    if (visibleStates.length === 0) return "No caller-owned saved states.";
    return visibleStates.map(formatStateListItem).join("\n");
  }
  if (data.loaded === true)
    return `State loaded: ${redactModelFacingText(getStringField(data, "path") ?? getStringField(data, "name") ?? "ok")}`;
  if (data.cleared === true || data.clear === true) return "State cleared.";
  return undefined;
}

function redactStructuredPresentationRecord(
  value: AgentBrowserResultRecord,
): AgentBrowserResultRecord {
  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [
      key,
      isSensitiveFieldName(key) ? "[REDACTED]" : redactStructuredPresentationValue(entryValue),
    ]),
  );
}

function redactStructuredPresentationValue(
  value: AgentBrowserResultValue,
): AgentBrowserResultValue {
  if (hasRuntimeType(value, "string")) return redactModelFacingTextIfSensitive(value);
  if (Array.isArray(value)) return value.map((item) => redactStructuredPresentationValue(item));
  if (!isAgentBrowserResultRecord(value)) return value;
  return redactStructuredPresentationRecord(value);
}

function redactStatefulValues(
  value: AgentBrowserResultValue,
  sensitiveKeys: Set<string>,
): AgentBrowserResultValue {
  if (Array.isArray(value)) return value.map((item) => redactStatefulValues(item, sensitiveKeys));
  if (!isAgentBrowserResultRecord(value)) return redactStructuredPresentationValue(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [
      key,
      sensitiveKeys.has(key.toLowerCase())
        ? "[REDACTED]"
        : redactStatefulValues(entryValue, sensitiveKeys),
    ]),
  );
}

export function redactPresentationData(
  commandInfo: CommandInfo,
  data: RuntimeValue,
): AgentBrowserResultValue {
  const parsedData = parseAgentBrowserResultValue(data);
  if (commandInfo.command === "cookies")
    return redactStatefulValues(parsedData, new Set(["value"]));
  if (commandInfo.command === "storage") return redactStorageData(parsedData);
  if (commandInfo.command === "session" && commandInfo.subcommand === "list") {
    const filteredData = filterManagedSessionListRows<AgentBrowserResultValue>(parsedData);
    return redactStructuredPresentationValue(filteredData);
  }
  if (commandInfo.command === "state" && commandInfo.subcommand === "list") {
    const filteredData = parseAgentBrowserResultValue(filterManagedStateListRows(parsedData));
    return redactStructuredPresentationValue(filteredData);
  }
  if (commandInfo.command === "state" && commandInfo.subcommand === "show")
    return redactStatefulValues(parsedData, new Set(["value"]));
  return redactStructuredPresentationValue(parsedData);
}

function formatNetworkDiagnosticText<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  if (commandInfo.subcommand === "requests") return formatNetworkRequestsText(data, commandInfo);
  if (commandInfo.subcommand === "request") return formatNetworkRequestText(data);
  return undefined;
}

function formatClipboardText<Value>(data: Record<string, Value>): string | undefined {
  const text =
    getStringField(data, "text") ?? getStringField(data, "value") ?? getStringField(data, "result");
  return text ? redactModelFacingText(text) : undefined;
}

function formatProfilesDiagnosticText<Value>(
  data: Record<string, Value>,
  label: string,
): string | undefined {
  const profiles = getArrayField(data, "profiles");
  return profiles ? formatProfilesText(profiles, label) : undefined;
}

const DIAGNOSTIC_TEXT_FORMATTERS = new Map<string, DiagnosticSummarizer>([
  ["session", (_commandInfo, data) => formatSessionText(data)],
  ["profiles", (_commandInfo, data) => formatProfilesDiagnosticText(data, "Chrome profiles")],
  [
    "auth",
    (commandInfo, data) =>
      formatProfilesDiagnosticText(data, "auth profiles") ??
      (commandInfo.subcommand === "show" ? formatAuthShowText(data) : undefined),
  ],
  ["cookies", (_commandInfo, data) => formatCookiesText(data)],
  ["storage", (_commandInfo, data) => formatStorageText(data)],
  ["dialog", (_commandInfo, data) => formatDialogText(data)],
  ["frame", (_commandInfo, data) => formatFrameText(data)],
  ["state", (commandInfo, data) => formatStateText(data, commandInfo.subcommand)],
  ["network", formatNetworkDiagnosticText],
  ["diff", (_commandInfo, data) => stringifyModelFacing(data)],
  ["clipboard", (_commandInfo, data) => formatClipboardText(data)],
  ["stream", (_commandInfo, data) => getStreamSummary(data)],
  ["chat", (_commandInfo, data) => formatChatText(data)],
  ["console", (commandInfo, data) => formatConsoleText(data, commandInfo)],
  ["errors", (commandInfo, data) => formatErrorsText(data, commandInfo)],
  ["a11y", (_commandInfo, data) => formatA11yText(data)],
  ["dashboard", (_commandInfo, data) => formatDashboardText(data)],
  ["doctor", (_commandInfo, data) => formatDoctorText(data)],
]);

export function formatDiagnosticText<Value>(
  commandInfo: CommandInfo,
  data: Record<string, Value>,
): string | undefined {
  return DIAGNOSTIC_TEXT_FORMATTERS.get(commandInfo.command ?? "")?.(commandInfo, data);
}
