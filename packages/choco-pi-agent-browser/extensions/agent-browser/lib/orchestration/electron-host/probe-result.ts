import type { ElectronLaunchStatus } from "../../electron/cleanup.ts";
import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import type { CompiledAgentBrowserElectron } from "../../input-modes/types.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../results/categories.ts";
import { redactSensitiveText } from "../../runtime.ts";
import { isAboutBlankUrl, type SessionTabTarget } from "../../session-page-state.ts";
import { redactToolDetails } from "../browser-run/final-result.ts";
import {
  buildElectronIdentifiers,
  buildElectronMismatchNextActions,
  formatElectronLaunchLiveness,
  formatElectronSessionMismatchText,
  getLiveElectronRendererTargets,
} from "../browser-run/session-state.ts";
import type { AgentBrowserToolResult, ElectronSessionMismatch } from "../browser-run/types.ts";
import type {
  ElectronProbeFocusedElement,
  ElectronProbeResult,
  ElectronProbeSnapshotSummary,
} from "./probe-parsing.ts";
import {
  buildCompletedElectronLaunchNextActions,
  mergeElectronNextActions,
  nonEmptyOrUndefined,
} from "./result-helpers.ts";

export interface ElectronProbeContext {
  launchId?: string;
  mode: "current-managed-session" | "launchId";
  note?: string;
  sessionName: string;
}

interface ElectronProbeReport {
  context?: ElectronProbeContext;
  mismatch?: ElectronSessionMismatch;
  probe: ElectronProbeResult;
  status?: ElectronLaunchStatus;
}

export interface ElectronProbeResultOptions {
  compiledElectron: CompiledAgentBrowserElectron;
  headedManagedAutosaveDisabled?: boolean;
  headedManagedAutosaveInterval?: string;
  mismatch?: ElectronSessionMismatch;
  namespace?: string;
  probe: ElectronProbeResult;
  probeContext: ElectronProbeContext;
  record?: ElectronLaunchRecord;
  sessionTabTarget?: SessionTabTarget;
  status?: ElectronLaunchStatus;
}

const ELECTRON_ABOUT_BLANK_LIFECYCLE_WARNING =
  "Electron lifecycle warning: the browser session is on about:blank and the wrapper launch has no live renderer target to reattach. Run electron.status, cleanup if dead, or relaunch the app.";

function formatFocusedElementSuffix(focusedElement: ElectronProbeFocusedElement): string {
  return [
    focusedElement.id ? `#${focusedElement.id}` : undefined,
    focusedElement.type ? `type=${focusedElement.type}` : undefined,
    focusedElement.valueLength !== undefined
      ? `value_length=${focusedElement.valueLength}`
      : undefined,
    focusedElement.textLength !== undefined
      ? `text_length=${focusedElement.textLength}`
      : undefined,
  ]
    .filter((item): item is string => item !== undefined)
    .join(", ");
}

export function formatElectronProbeFocusedElement(
  focusedElement: ElectronProbeFocusedElement | undefined,
): string | undefined {
  if (!focusedElement) return undefined;
  const label =
    focusedElement.name ??
    focusedElement.textPreview ??
    focusedElement.placeholder ??
    focusedElement.ariaLabel ??
    focusedElement.title;
  const descriptor =
    [focusedElement.role, focusedElement.tagName].filter(Boolean).join("/") || "element";
  const suffix = formatFocusedElementSuffix(focusedElement);
  return `Focused: ${descriptor}${label ? ` "${label}"` : ""}${suffix ? ` (${suffix})` : ""}`;
}

function formatElectronProbeContextText(context: ElectronProbeContext): string {
  if (context.mode === "launchId") {
    return `Probe context: wrapper launch ${context.launchId} session ${context.sessionName}.`;
  }
  if (context.note) {
    return `Probe context: current managed session ${context.sessionName}; ${context.note}`;
  }
  if (context.launchId) {
    return `Probe context: current managed session ${context.sessionName} maps to Electron launch ${context.launchId}.`;
  }
  return `Probe context: current managed session ${context.sessionName} only; pass electron.probe.launch_id to compare wrapper-tracked launch status.`;
}

function hasNoReattachableRenderer(status: ElectronLaunchStatus): boolean {
  return (
    !status.portAlive ||
    status.pidAlive === false ||
    getLiveElectronRendererTargets(status.targets).length === 0
  );
}

function formatElectronProbeLaunchStatusLines(
  status: ElectronLaunchStatus | undefined,
  probe: ElectronProbeResult,
): string[] {
  if (!status) return [];
  const lines = [
    `Launch status: ${formatElectronLaunchLiveness(status)}; ${status.targets.length} CDP target(s).`,
  ];
  if (isAboutBlankUrl(probe.url) && hasNoReattachableRenderer(status))
    lines.push(ELECTRON_ABOUT_BLANK_LIFECYCLE_WARNING);
  return lines;
}

function formatActiveTabLabel(probe: ElectronProbeResult): string {
  const active = probe.activeTab;
  if (!active) return "";
  const activeLabel =
    [[active.title, active.url].filter(Boolean).join(" — "), active.tabId].find(
      (part) => part !== undefined && part !== "",
    ) ?? "tab";
  return `; active ${active.index ?? "?"}: ${activeLabel}`;
}

function formatElectronProbeTabLines(probe: ElectronProbeResult): string[] {
  if (!probe.tabs) return [];
  const omitted = probe.tabs.omittedCount ? ` (${probe.tabs.omittedCount} omitted)` : "";
  return [`Tabs: ${probe.tabs.total} total${omitted}${formatActiveTabLabel(probe)}`];
}

function formatElectronProbeSnapshotLines(
  snapshot: ElectronProbeSnapshotSummary | undefined,
): string[] {
  if (!snapshot) return [];
  const omittedRefs = snapshot.omittedRefCount
    ? ` (${snapshot.omittedRefCount} ref id(s) omitted)`
    : "";
  const lines = [`Snapshot: ${snapshot.refCount} interactive ref(s)${omittedRefs}.`];
  if (snapshot.text) lines.push(snapshot.text);
  if (snapshot.omittedLineCount)
    lines.push(`... ${snapshot.omittedLineCount} snapshot line(s) omitted`);
  return lines;
}

function formatElectronProbeWarningLines(probe: ElectronProbeResult): string[] {
  const lines: string[] = [];
  if (probe.status === "partial")
    lines.push(
      "Some probe commands did not return data; use raw agent_browser commands for deeper diagnostics.",
    );
  if (probe.errors && probe.errors.length > 0)
    lines.push(
      `Probe warning: ${probe.errors.slice(0, 2).join("; ")}${probe.errors.length > 2 ? "; ..." : ""}`,
    );
  return lines;
}

function formatElectronProbeVisibleText(report: ElectronProbeReport): string {
  const { context, mismatch, probe } = report;
  const page = [probe.title, probe.url].filter(Boolean).join(" — ");
  const focusedLine = formatElectronProbeFocusedElement(probe.focusedElement);
  return [
    `Electron probe: ${page || probe.sessionName}`,
    ...(context ? [formatElectronProbeContextText(context)] : []),
    ...formatElectronProbeLaunchStatusLines(report.status, probe),
    ...(mismatch ? [formatElectronSessionMismatchText(mismatch)] : []),
    ...(focusedLine ? [focusedLine] : []),
    ...formatElectronProbeTabLines(probe),
    ...formatElectronProbeSnapshotLines(probe.snapshot),
    ...formatElectronProbeWarningLines(probe),
  ].join("\n");
}

function buildElectronProbeNextActions(options: ElectronProbeResultOptions) {
  const { mismatch, record } = options;
  const launchNextActions = record ? buildCompletedElectronLaunchNextActions(record) : [];
  const mismatchNextActions =
    mismatch && record ? buildElectronMismatchNextActions(record, mismatch.liveTarget) : [];
  return mergeElectronNextActions(launchNextActions, mismatchNextActions, Boolean(mismatch));
}

export function buildElectronProbeResult(
  options: ElectronProbeResultOptions,
): AgentBrowserToolResult {
  const { refSnapshot: _refSnapshot, ...boundedProbe } = options.probe;
  const args: string[] = [];
  const details = {
    args,
    compiledElectron: options.compiledElectron,
    electron: {
      action: "probe" as const,
      identifiers: options.record ? buildElectronIdentifiers(options.record) : undefined,
      probe: boundedProbe,
      probeContext: options.probeContext,
      sessionMismatch: options.mismatch,
      status: options.probe.status,
      statusTargets: options.status?.targets,
      launchStatus: options.status,
    },
    nextActions: nonEmptyOrUndefined(buildElectronProbeNextActions(options)),
    ...buildAgentBrowserResultCategoryDetails({ args: [], succeeded: true }),
    managedSessionHeadedAutosaveDisabled:
      options.headedManagedAutosaveDisabled === true ? true : undefined,
    managedSessionHeadedAutosaveInterval: options.headedManagedAutosaveInterval,
    namespace: options.namespace,
    refSnapshot: options.probe.refSnapshot,
    sessionName: options.probe.sessionName,
    sessionTabTarget: options.sessionTabTarget,
    summary: options.mismatch?.summary ?? options.probe.summary,
    usedImplicitSession: options.probeContext.mode === "current-managed-session",
  };
  const text = formatElectronProbeVisibleText({
    context: options.probeContext,
    mismatch: options.mismatch,
    probe: options.probe,
    status: options.status,
  });
  return {
    content: [{ type: "text", text: redactSensitiveText(text) }],
    details: redactToolDetails(details, []),
    isError: false,
  };
}
