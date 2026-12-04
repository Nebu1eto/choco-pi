import { inspectElectronLaunchStatus, type ElectronLaunchStatus } from "../../electron/cleanup.ts";
import type { ElectronCdpTarget, ElectronLaunchRecord } from "../../electron/launch.ts";
import type { CompiledAgentBrowserElectron } from "../../input-modes/types.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../results/categories.ts";
import { redactSensitiveText } from "../../runtime.ts";
import { getSessionPageStateKey } from "../../session-page-state.ts";
import {
  buildElectronHostFailureResult,
  formatElectronTargetLines,
  redactToolDetails,
} from "../browser-run/final-result.ts";
import {
  buildElectronIdentifiers,
  buildElectronMismatchNextActions,
  buildElectronSessionMismatch,
  formatElectronLaunchLiveness,
  formatElectronSessionMismatchText,
} from "../browser-run/session-state.ts";
import type {
  AgentBrowserToolResult,
  ElectronManagedSessionTarget,
  ElectronSessionMismatch,
} from "../browser-run/types.ts";
import {
  getDisplayedCompiledElectron,
  type ElectronHostAction,
  type ElectronHostInputOptions,
} from "./host-options.ts";
import { selectElectronRecords } from "./launch-records.ts";
import { collectOwnedElectronManagedSessionTarget } from "./managed-session-policy.ts";
import {
  buildCompletedElectronLaunchNextActions,
  mergeElectronNextActions,
  nonEmptyOrUndefined,
  onlyItemOrUndefined,
  severalItemsOrUndefined,
} from "./result-helpers.ts";

type AttachedElectronLaunchRecord = ElectronLaunchRecord & { sessionName: string };

interface ElectronStatusReport {
  compiledElectron: CompiledAgentBrowserElectron;
  managedSessions?: ElectronManagedSessionTarget[];
  mismatches?: ElectronSessionMismatch[];
  records: ElectronLaunchRecord[];
  statuses: ElectronLaunchStatus[];
}

function extractTargetsFromStatus(statuses: ElectronLaunchStatus[]): ElectronCdpTarget[] {
  return statuses.flatMap((status) => status.targets);
}

function formatElectronLaunchStatusLines(
  status: ElectronLaunchStatus,
  record: ElectronLaunchRecord | undefined,
  managedSessionsByName: Map<string, ElectronManagedSessionTarget>,
): string[] {
  const sessionName = record?.sessionName;
  const appName = record?.appName ?? "Electron launch";
  const sessionText = sessionName ? `, session_name ${sessionName}` : "";
  const lines = [
    `- ${status.launchId}: ${appName}${sessionText}; ${formatElectronLaunchLiveness(status)} (port ${status.port})`,
    `  Identifiers: launch_id ${status.launchId}; session_name ${sessionName ?? "not attached"}.`,
    ...formatElectronTargetLines(status.targets, 4).map((targetLine) => `  ${targetLine}`),
  ];
  const managedSession = sessionName ? managedSessionsByName.get(sessionName) : undefined;
  if (managedSession?.error) lines.push(`  Managed session warning: ${managedSession.error}`);
  return lines;
}

function formatElectronStatusVisibleText(report: ElectronStatusReport): string {
  const { statuses } = report;
  if (statuses.length === 0) return "Electron status: no active wrapper-tracked launches.";
  const recordsByLaunchId = new Map(report.records.map((record) => [record.launchId, record]));
  const managedSessionsByName = new Map(
    (report.managedSessions ?? []).map((managedSession) => [
      managedSession.sessionName,
      managedSession,
    ]),
  );
  const lines = [`Electron status: ${statuses.length} wrapper-tracked launch(es).`];
  for (const status of statuses)
    lines.push(
      ...formatElectronLaunchStatusLines(
        status,
        recordsByLaunchId.get(status.launchId),
        managedSessionsByName,
      ),
    );
  for (const mismatch of report.mismatches ?? [])
    lines.push("", formatElectronSessionMismatchText(mismatch));
  return lines.join("\n");
}

function buildElectronStatusNextActions(report: ElectronStatusReport) {
  const launchNextActions = report.records.flatMap(buildCompletedElectronLaunchNextActions);
  const mismatchNextActions = (report.mismatches ?? []).flatMap((mismatch) => {
    const record = report.records.find((candidate) => candidate.launchId === mismatch.launchId);
    return record ? buildElectronMismatchNextActions(record, mismatch.liveTarget) : [];
  });
  return mergeElectronNextActions(
    launchNextActions,
    mismatchNextActions,
    Boolean(report.mismatches?.length),
  );
}

function buildElectronStatusDetails(report: ElectronStatusReport) {
  const singleRecord = onlyItemOrUndefined(report.records);
  return {
    action: "status" as const,
    identifierList: severalItemsOrUndefined(report.records)?.map(buildElectronIdentifiers),
    identifiers: singleRecord ? buildElectronIdentifiers(singleRecord) : undefined,
    launches: report.records,
    managedSession: onlyItemOrUndefined(report.managedSessions),
    managedSessions: nonEmptyOrUndefined(report.managedSessions),
    sessionMismatch: onlyItemOrUndefined(report.mismatches),
    sessionMismatches: severalItemsOrUndefined(report.mismatches),
    status: "succeeded" as const,
    statuses: report.statuses,
    targets: extractTargetsFromStatus(report.statuses),
  };
}

function buildElectronStatusResult(report: ElectronStatusReport): AgentBrowserToolResult {
  const args: string[] = [];
  const details = {
    args,
    compiledElectron: report.compiledElectron,
    electron: buildElectronStatusDetails(report),
    nextActions: nonEmptyOrUndefined(buildElectronStatusNextActions(report)),
    ...buildAgentBrowserResultCategoryDetails({ args: [], succeeded: true }),
    summary:
      report.statuses.length === 0
        ? "Electron status found no active wrapper-tracked launches."
        : `Electron status inspected ${report.statuses.length} launch(es).`,
  };
  return {
    content: [{ type: "text", text: redactSensitiveText(formatElectronStatusVisibleText(report)) }],
    details: redactToolDetails(details, []),
    isError: false,
  };
}

function isAttachedElectronLaunchRecord(
  record: ElectronLaunchRecord,
): record is AttachedElectronLaunchRecord {
  return record.sessionName !== undefined;
}

function collectLaunchManagedSessionTarget(
  options: ElectronHostInputOptions,
  record: AttachedElectronLaunchRecord,
  timeoutMs: number | undefined,
): Promise<ElectronManagedSessionTarget> {
  const sessionKey =
    getSessionPageStateKey(record.sessionName, record.namespace) ?? record.sessionName;
  const owner = options.ownedManagedSessions.get(sessionKey);
  return collectOwnedElectronManagedSessionTarget({
    cwd: options.cwd,
    headedManagedAutosaveDisabled: owner?.headedManagedAutosaveDisabled,
    headedManagedAutosaveInterval: owner?.headedManagedAutosaveInterval,
    namespace: record.namespace,
    restoreState: options.managedSessionRestoreState,
    sessionName: record.sessionName,
    signal: options.signal,
    timeoutMs,
  });
}

function findElectronSessionMismatches(
  records: ElectronLaunchRecord[],
  statuses: ElectronLaunchStatus[],
  managedSessions: ElectronManagedSessionTarget[],
): ElectronSessionMismatch[] {
  return managedSessions.flatMap((managedSession) => {
    const record = records.find(
      (candidate) =>
        candidate.sessionName === managedSession.sessionName &&
        candidate.namespace === managedSession.namespace,
    );
    const status = record
      ? statuses.find((candidate) => candidate.launchId === record.launchId)
      : undefined;
    const mismatch =
      record && status
        ? buildElectronSessionMismatch({ managedSession, record, statusTargets: status.targets })
        : undefined;
    return mismatch ? [mismatch] : [];
  });
}

export async function runElectronStatusAction(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronHostAction<"cleanup" | "status">,
): Promise<AgentBrowserToolResult> {
  const displayedElectron = getDisplayedCompiledElectron(options, compiledElectron);
  const selection = selectElectronRecords(compiledElectron, options.electronLaunchRecords);
  if (selection.error)
    return buildElectronHostFailureResult({
      compiledElectron: displayedElectron,
      errorText: selection.error,
      failureCategory: "validation-error",
    });
  const records = selection.records ?? [];
  const statuses = await Promise.all(records.map((record) => inspectElectronLaunchStatus(record)));
  const managedSessions = await Promise.all(
    records
      .filter(isAttachedElectronLaunchRecord)
      .map((record) =>
        collectLaunchManagedSessionTarget(options, record, compiledElectron.timeoutMs),
      ),
  );
  return buildElectronStatusResult({
    compiledElectron: displayedElectron,
    managedSessions,
    mismatches: findElectronSessionMismatches(records, statuses, managedSessions),
    records,
    statuses,
  });
}
