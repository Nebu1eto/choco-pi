import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import type { CompiledAgentBrowserSemanticAction } from "../../input-modes/types.ts";
import { hasRuntimeType, isRecord, isRuntimeArray, type RuntimeRecord } from "../../parsing.ts";
import type { CommandInfo } from "../../runtime.ts";
import {
  detectConfirmationRequired,
  type ConfirmationRequiredPresentation,
} from "../confirmation.ts";
import { formatRawSnapshotText, formatSnapshotSummary } from "../snapshot.ts";
import {
  getPageSummary,
  omitUpstreamLifecycle,
  redactModelFacingText,
  stringifyModelFacing,
} from "./common.ts";
import {
  formatDiagnosticSummary,
  formatDiagnosticText,
  formatProfilesText,
  getStreamSummary,
  getTabSummary,
} from "./diagnostics.ts";
import { getScreenshotSummary } from "./artifacts.ts";
import { formatSkillsText } from "./skills.ts";
import {
  formatExtractionSummary,
  formatExtractionText,
  formatNavigationActionResult,
  formatNavigationSummary,
  getNavigationSummary,
  isNavigationObservableCommand,
} from "./navigation.ts";
import {
  formatSemanticActionPresentationSummary,
  formatSemanticActionPresentationText,
  resolvePresentationCommandInfo,
} from "./semantic-action.ts";

function formatConfirmationRequiredSummary(confirmation: ConfirmationRequiredPresentation): string {
  return `Confirmation required: ${confirmation.id}`;
}

interface SimpleActionResults {
  [command: string]: { field: string; label: string };
}

const SIMPLE_ACTION_RESULTS: SimpleActionResults = {
  check: { field: "checked", label: "Checked" },
  click: { field: "clicked", label: "Clicked" },
  fill: { field: "filled", label: "Filled" },
  focus: { field: "focused", label: "Focused" },
  hover: { field: "hovered", label: "Hovered" },
  press: { field: "pressed", label: "Pressed" },
  select: { field: "selected", label: "Selected" },
  type: { field: "typed", label: "Typed" },
  uncheck: { field: "unchecked", label: "Unchecked" },
};

function formatSimpleActionResult(command: string, data: RuntimeValue): string | undefined {
  if (!isRecord(data)) return undefined;
  if (command === "click" && getNavigationSummary(data)) return undefined;
  const definition = SIMPLE_ACTION_RESULTS[command];
  if (!definition) return undefined;
  const value = data[definition.field];
  if (
    !hasRuntimeType(value, "string") &&
    !hasRuntimeType(value, "number") &&
    !hasRuntimeType(value, "boolean")
  )
    return undefined;
  return `${definition.label}: ${redactModelFacingText(String(value))}`;
}

function formatWaitResult(data: RuntimeValue): string | undefined {
  if (!isRecord(data)) return undefined;
  if (data.waited === "timeout") return "Fixed wait elapsed; no page condition was verified.";
  for (const field of ["selector", "text", "url", "state", "waited"] as const) {
    const value = data[field];
    if (hasRuntimeType(value, "string") && value.length > 0)
      return `Wait completed: ${redactModelFacingText(value)}`;
  }
  return undefined;
}

function formatCloseResult(data: RuntimeValue): string | undefined {
  return isRecord(data) && data.closed === true ? "Browser session closed." : undefined;
}

const VITALS_METRICS = ["lcp", "fcp", "ttfb", "inp", "cls"] as const;

function coerceVitalsMetricValue(value: RuntimeValue): number | undefined {
  if (hasRuntimeType(value, "number") && Number.isFinite(value)) return value;
  if (isRecord(value)) {
    for (const nestedKey of ["value", "duration", "startTime", "score"] as const) {
      const nestedValue = value[nestedKey];
      if (hasRuntimeType(nestedValue, "number") && Number.isFinite(nestedValue)) return nestedValue;
    }
  }
  return undefined;
}

function getVitalsMetric<Value>(data: Record<string, Value>, key: string): number | undefined {
  const metrics = isRecord(data.metrics) ? data.metrics : undefined;
  return coerceVitalsMetricValue(
    data[key] ?? data[key.toUpperCase()] ?? metrics?.[key] ?? metrics?.[key.toUpperCase()],
  );
}

function formatVitalsMetric(key: string, value: number): string {
  return key === "cls"
    ? `${key.toUpperCase()}: ${value}`
    : `${key.toUpperCase()}: ${Math.round(value)}ms`;
}

function getVitalsMetrics<Value>(data: Record<string, Value>): string[] {
  return VITALS_METRICS.flatMap((key) => {
    const value = getVitalsMetric(data, key);
    return value === undefined ? [] : [formatVitalsMetric(key, value)];
  });
}

function getVitalsUnavailableReason<Value>(data: Record<string, Value>): string {
  for (const key of ["reason", "message", "error", "status"] as const) {
    const value = data[key];
    if (hasRuntimeType(value, "string") && value.trim().length > 0)
      return redactModelFacingText(value.trim());
  }
  return "No Core Web Vitals metric fields were present in the upstream result.";
}

function formatVitalsText<Value>(data: Record<string, Value>): string {
  const url =
    hasRuntimeType(data.url, "string") && data.url.trim().length > 0
      ? redactModelFacingText(data.url.trim())
      : undefined;
  const metrics = getVitalsMetrics(data);
  const lines = [url ? `Vitals for ${url}` : "Vitals result"];
  if (metrics.length > 0) lines.push(...metrics.map((metric) => `- ${metric}`));
  else lines.push(`Metrics unavailable: ${getVitalsUnavailableReason(data)}`);
  return lines.join("\n");
}

function formatVitalsSummary<Value>(data: Record<string, Value>): string | undefined {
  const metrics = getVitalsMetrics(data);
  if (metrics.length > 0) return `Vitals: ${metrics.join(", ")}`;
  return "Vitals: metrics unavailable";
}

function formatConfirmationRequiredText(confirmation: ConfirmationRequiredPresentation): string {
  const lines = ["Confirmation required.", `Pending confirmation id: ${confirmation.id}`];
  if (confirmation.actionText) lines.push(`Action: ${confirmation.actionText}`);
  lines.push(
    "",
    "Next steps:",
    `- Approve: { "args": ["confirm", "${confirmation.id}"] }`,
    `- Deny: { "args": ["deny", "${confirmation.id}"] }`,
  );
  return lines.join("\n");
}

interface CommandPresenter {
  summary?: (commandInfo: CommandInfo, data: RuntimeValue) => string | undefined;
  text?: (commandInfo: CommandInfo, data: RuntimeValue) => string | undefined;
}

interface CommandPresenters {
  [command: string]: CommandPresenter;
}

function buildSimpleActionPresenter(command: string): CommandPresenter {
  return {
    summary: (_commandInfo, data) => formatSimpleActionResult(command, data),
    text: (_commandInfo, data) => formatSimpleActionResult(command, data),
  };
}

const COMMAND_PRESENTERS: CommandPresenters = {
  ...Object.fromEntries(
    Object.keys(SIMPLE_ACTION_RESULTS).map((command) => [
      command,
      buildSimpleActionPresenter(command),
    ]),
  ),
  close: {
    summary: (_commandInfo, data) => formatCloseResult(data),
    text: (_commandInfo, data) => formatCloseResult(data),
  },
  exit: {
    summary: (_commandInfo, data) => formatCloseResult(data),
    text: (_commandInfo, data) => formatCloseResult(data),
  },
  quit: {
    summary: (_commandInfo, data) => formatCloseResult(data),
    text: (_commandInfo, data) => formatCloseResult(data),
  },
  wait: {
    summary: (_commandInfo, data) => formatWaitResult(data),
    text: (_commandInfo, data) => formatWaitResult(data),
  },
  profiles: {
    summary: (_commandInfo, data) =>
      isRuntimeArray(data) ? `Chrome profiles: ${data.length}` : undefined,
    text: (_commandInfo, data) =>
      isRuntimeArray(data) ? formatProfilesText(data, "Chrome profiles") : undefined,
  },
  read: {
    summary: (_commandInfo, data) => {
      if (!isRecord(data)) return undefined;
      const url = data.finalUrl ?? data.url;
      return hasRuntimeType(url, "string") ? `Read: ${url}` : undefined;
    },
    text: (_commandInfo, data) =>
      isRecord(data) && hasRuntimeType(data.content, "string")
        ? redactModelFacingText(data.content)
        : undefined,
  },
  screenshot: {
    summary: (_commandInfo, data) =>
      isRecord(data) && hasRuntimeType(data.path, "string")
        ? `Screenshot saved: ${data.path}`
        : undefined,
    text: (_commandInfo, data) => (isRecord(data) ? getScreenshotSummary(data) : undefined),
  },
  skills: {
    summary: (commandInfo, data) => {
      if (Array.isArray(data) && commandInfo.subcommand === "list")
        return `agent-browser skills: ${data.length}`;
      if (commandInfo.subcommand === "get") return "agent-browser skill loaded";
      if (commandInfo.subcommand === "path") return "agent-browser skill path";
      return undefined;
    },
    text: formatSkillsText,
  },
  snapshot: {
    summary: (_commandInfo, data) => (isRecord(data) ? formatSnapshotSummary(data) : undefined),
    text: (_commandInfo, data) => (isRecord(data) ? formatRawSnapshotText(data) : undefined),
  },
  stream: {
    summary: (commandInfo, data) => {
      if (!isRecord(data) || commandInfo.subcommand !== "status") return undefined;
      const port = hasRuntimeType(data.port, "number") ? ` on port ${data.port}` : "";
      return `Stream ${data.enabled === true ? "enabled" : "disabled"}${port}`;
    },
    text: (commandInfo, data) =>
      isRecord(data) && commandInfo.subcommand === "status" ? getStreamSummary(data) : undefined,
  },
  tab: {
    summary: (_commandInfo, data) => formatTabPresentationSummary(data),
    text: (_commandInfo, data) => formatTabPresentationText(data),
  },
  vitals: {
    summary: (_commandInfo, data) => (isRecord(data) ? formatVitalsSummary(data) : undefined),
    text: (_commandInfo, data) => (isRecord(data) ? formatVitalsText(data) : undefined),
  },
  "web-vitals": {
    summary: (_commandInfo, data) => (isRecord(data) ? formatVitalsSummary(data) : undefined),
    text: (_commandInfo, data) => (isRecord(data) ? formatVitalsText(data) : undefined),
  },
};

function formatTabPresentationSummary(data: RuntimeValue): string | undefined {
  if (!isRecord(data)) return undefined;
  if (Array.isArray(data.tabs)) return `Tabs: ${data.tabs.length}`;
  return data.closed === true ? "Tab closed" : undefined;
}

function formatTabPresentationText(data: RuntimeValue): string | undefined {
  if (!isRecord(data)) return undefined;
  if (data.closed !== true) return getTabSummary(data);
  const tabId = hasRuntimeType(data.tabId, "string")
    ? `: ${redactModelFacingText(data.tabId)}`
    : ".";
  return `Tab closed${tabId}`;
}

function formatBatchSummary(data: RuntimeValue): string | undefined {
  if (!isRuntimeArray(data)) return undefined;
  const successCount = data.filter((item) => isRecord(item) && item.success !== false).length;
  return successCount === data.length
    ? `Batch: ${successCount}/${data.length} succeeded`
    : `Batch failed: ${successCount}/${data.length} succeeded`;
}

type PresentationRecord = RuntimeRecord<RuntimeValue>;

function getCommandPresenter(commandInfo: CommandInfo) {
  return commandInfo.command ? COMMAND_PRESENTERS[commandInfo.command] : undefined;
}

function getObservableNavigationText(
  data: PresentationRecord,
  presentationCommandInfo: CommandInfo,
): string | undefined {
  const navigationSummary = getNavigationSummary(data);
  if (!navigationSummary || !isNavigationObservableCommand(presentationCommandInfo.command))
    return undefined;
  return formatNavigationSummary(navigationSummary);
}

function formatObservedPageSummary(
  data: PresentationRecord,
  presentationCommandInfo: CommandInfo,
  compiledSemanticAction: CompiledAgentBrowserSemanticAction | undefined,
): string | undefined {
  if (compiledSemanticAction) {
    const semanticSummary = formatSemanticActionPresentationSummary(compiledSemanticAction, data);
    if (semanticSummary) return semanticSummary;
  }
  const navigationText = getObservableNavigationText(data, presentationCommandInfo);
  if (!navigationText) return undefined;
  return `${presentationCommandInfo.command ?? "navigation"} → ${navigationText.split("\n", 1)[0] ?? navigationText}`;
}

function formatRecordFallbackSummary(
  commandInfo: CommandInfo,
  data: PresentationRecord,
): string | undefined {
  const diagnosticSummary = formatDiagnosticSummary(commandInfo, data);
  if (diagnosticSummary) return diagnosticSummary;
  const extractionSummary = formatExtractionSummary(commandInfo, data);
  if (extractionSummary) return extractionSummary;
  const pageSummary = getPageSummary(data);
  if (pageSummary) return pageSummary.split("\n", 1)[0] ?? "agent-browser result";
  return undefined;
}

function formatCompletedSummary(
  commandInfo: CommandInfo,
  presentationCommandInfo: CommandInfo,
): string {
  return `${presentationCommandInfo.command ?? commandInfo.command ?? "agent-browser"} completed`;
}

export function formatPresentationSummary(
  commandInfo: CommandInfo,
  data: RuntimeValue,
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction,
): string {
  const confirmationRequired = detectConfirmationRequired(data);
  if (confirmationRequired) return formatConfirmationRequiredSummary(confirmationRequired);
  const presentationCommandInfo = resolvePresentationCommandInfo(
    commandInfo,
    compiledSemanticAction,
  );
  const batchSummary = commandInfo.command === "batch" ? formatBatchSummary(data) : undefined;
  if (batchSummary) return batchSummary;
  const observedPageSummary = isRecord(data)
    ? formatObservedPageSummary(data, presentationCommandInfo, compiledSemanticAction)
    : undefined;
  if (observedPageSummary) return observedPageSummary;
  const presenterSummary = getCommandPresenter(commandInfo)?.summary?.(commandInfo, data);
  if (presenterSummary) return presenterSummary;
  const recordSummary = isRecord(data) ? formatRecordFallbackSummary(commandInfo, data) : undefined;
  if (recordSummary !== undefined) return recordSummary;
  if (hasRuntimeType(data, "string") && data.length > 0) return data.split("\n", 1)[0] ?? data;
  return formatCompletedSummary(commandInfo, presentationCommandInfo);
}

function formatRecordContentText(
  commandInfo: CommandInfo,
  data: PresentationRecord,
  compiledSemanticAction: CompiledAgentBrowserSemanticAction | undefined,
): string {
  if (compiledSemanticAction) {
    const semanticText = formatSemanticActionPresentationText(compiledSemanticAction, data);
    if (semanticText) return semanticText;
  }
  const presentationCommandInfo = resolvePresentationCommandInfo(
    commandInfo,
    compiledSemanticAction,
  );
  const navigationText = getObservableNavigationText(data, presentationCommandInfo);
  if (navigationText) {
    const actionText = formatNavigationActionResult(data);
    return actionText
      ? `${actionText}\n\nCurrent page:\n${navigationText}`
      : `Current page:\n${navigationText}`;
  }
  const extractionText = formatExtractionText(commandInfo, data);
  if (extractionText) return extractionText;
  const diagnosticText = formatDiagnosticText(commandInfo, data);
  if (diagnosticText) return diagnosticText;
  const pageSummary = getPageSummary(data);
  if (pageSummary) return redactModelFacingText(pageSummary);
  const { navigationSummary: _navigationSummary, ...pageData } = omitUpstreamLifecycle(data);
  if (Object.keys(pageData).length > 0) return stringifyModelFacing(pageData);
  return formatCompletedSummary(commandInfo, presentationCommandInfo);
}

export function formatPresentationContentText(
  commandInfo: CommandInfo,
  data: RuntimeValue,
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction,
): string {
  const confirmationRequired = detectConfirmationRequired(data);
  if (confirmationRequired) return formatConfirmationRequiredText(confirmationRequired);
  const presenterText = getCommandPresenter(commandInfo)?.text?.(commandInfo, data);
  if (presenterText) return presenterText;
  if (hasRuntimeType(data, "string")) return redactModelFacingText(data);
  if (hasRuntimeType(data, "number") || hasRuntimeType(data, "boolean")) return String(data);
  if (!isRecord(data)) return stringifyModelFacing(data);
  return formatRecordContentText(commandInfo, data, compiledSemanticAction);
}
