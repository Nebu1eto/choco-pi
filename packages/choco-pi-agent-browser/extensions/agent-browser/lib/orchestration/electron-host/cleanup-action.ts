import type { ChildProcess } from "node:child_process";

import {
  cleanupElectronLaunchResources,
  type ElectronCleanupResult,
} from "../../electron/cleanup.ts";
import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import type { CompiledAgentBrowserElectron } from "../../input-modes/types.ts";
import type { ManagedSessionRestoreState } from "../../managed-session-restore.ts";
import { buildAgentBrowserNextActions } from "../../results/action-recommendations.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../results/categories.ts";
import { redactSensitiveText } from "../../runtime.ts";
import { getSessionPageStateKey } from "../../session-page-state.ts";
import { buildElectronHostFailureResult, redactToolDetails } from "../browser-run/final-result.ts";
import { closeManagedSession } from "../browser-run/managed-session-daemon-policy.ts";
import { getActiveElectronRecords } from "../browser-run/session-state.ts";
import type { AgentBrowserToolResult, OwnedManagedSessionReference } from "../browser-run/types.ts";
import {
  getDisplayedCompiledElectron,
  type ElectronHostAction,
  type ElectronHostInputOptions,
} from "./host-options.ts";
import { selectOwnedElectronRecords } from "./launch-records.ts";
import { nonEmptyOrUndefined } from "./result-helpers.ts";

interface ElectronHostLaunchCleanupState {
  attachedSessionKeys: ReadonlySet<string>;
  electronChildProcesses: Map<string, ChildProcess>;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  managedSessionRestoreState: ManagedSessionRestoreState;
  ownedManagedSessions: ReadonlyMap<string, OwnedManagedSessionReference>;
}

interface ElectronHostLaunchCleanupOptions extends ElectronHostLaunchCleanupState {
  cwd: string;
  timeoutMs: number;
}

type ElectronCleanupStep = ElectronCleanupResult["steps"][number];

function formatElectronCleanupStepLine(step: ElectronCleanupStep): string {
  return `  - ${step.resource}: ${step.state}${step.error ? ` (${step.error})` : ""}`;
}

function formatElectronCleanupVisibleText(results: ElectronCleanupResult[]): string {
  if (results.length === 0) return "Electron cleanup: no active wrapper-tracked launches.";
  const fullyCleanedCount = results.filter((result) => !result.partial).length;
  const lines = [
    `Electron cleanup: ${fullyCleanedCount}/${results.length} launch(es) fully cleaned.`,
  ];
  for (const result of results)
    lines.push(`- ${result.summary}`, ...result.steps.map(formatElectronCleanupStepLine));
  return lines.join("\n");
}

function buildElectronCleanupResult(
  compiledElectron: CompiledAgentBrowserElectron,
  cleanupResults: ElectronCleanupResult[],
): AgentBrowserToolResult {
  const partial = cleanupResults.some((result) => result.partial);
  const records = cleanupResults.map((result) => result.record);
  const failureCategory = partial ? ("cleanup-failed" as const) : undefined;
  const nextActions = cleanupResults.flatMap(
    (result) =>
      buildAgentBrowserNextActions({
        electron: {
          launchId: result.launchId,
          sessionName: result.record.sessionName,
          status: result.record.cleanupState,
        },
        failureCategory,
        resultCategory: partial ? "failure" : "success",
        successCategory: partial ? undefined : "completed",
      }) ?? [],
  );
  const errorText = partial ? cleanupResults.map((result) => result.summary).join("\n") : undefined;
  const args: string[] = [];
  const details = {
    args,
    compiledElectron,
    electron: {
      action: "cleanup" as const,
      cleanup: { partial, records, results: cleanupResults },
      status: partial ? ("partial" as const) : ("succeeded" as const),
    },
    nextActions: nonEmptyOrUndefined(nextActions),
    ...buildAgentBrowserResultCategoryDetails({
      args: [],
      errorText,
      failureCategory,
      succeeded: !partial,
    }),
    summary: partial ? "Electron cleanup was partial." : "Electron cleanup completed.",
  };
  return {
    content: [
      { type: "text", text: redactSensitiveText(formatElectronCleanupVisibleText(cleanupResults)) },
    ],
    details: redactToolDetails(details, []),
    isError: partial,
  };
}

async function closeLaunchManagedSession(
  options: ElectronHostLaunchCleanupOptions,
  record: ElectronLaunchRecord,
): Promise<ElectronCleanupStep | undefined> {
  const { sessionName } = record;
  if (!sessionName) return undefined;
  const sessionKey = getSessionPageStateKey(sessionName, record.namespace) ?? sessionName;
  const managedSessionOwner = sessionKey ? options.ownedManagedSessions.get(sessionKey) : undefined;
  const closeError = await closeManagedSession({
    cwd: options.cwd,
    headedManagedAutosaveInterval: managedSessionOwner?.headedManagedAutosaveInterval,
    namespace: record.namespace,
    preserveAttachedBrowserSession: options.attachedSessionKeys.has(sessionKey),
    restoreState: options.managedSessionRestoreState,
    sessionName,
    timeoutMs: options.timeoutMs,
  });
  if (closeError)
    return { error: closeError, resource: "managed-session", sessionName, state: "failed" };
  return { resource: "managed-session", sessionName, state: "removed" };
}

function mergeManagedSessionCleanupStep(
  launchId: string,
  cleanupResult: ElectronCleanupResult,
  managedSessionStep: ElectronCleanupStep | undefined,
): ElectronCleanupResult {
  const steps = managedSessionStep
    ? [managedSessionStep, ...cleanupResult.steps]
    : [...cleanupResult.steps];
  if (managedSessionStep?.state === "failed")
    return {
      ...cleanupResult,
      partial: true,
      record: { ...cleanupResult.record, cleanupState: "partial" },
      remainingResources: [...new Set(["managed-session", ...cleanupResult.remainingResources])],
      steps,
      summary: `Electron cleanup for ${launchId} is partial; managed session close failed.`,
    };
  const record = managedSessionStep
    ? { ...cleanupResult.record, sessionName: undefined }
    : cleanupResult.record;
  return { ...cleanupResult, record, steps };
}

async function cleanupTrackedElectronHostLaunch(
  options: ElectronHostLaunchCleanupOptions,
  record: ElectronLaunchRecord,
): Promise<ElectronCleanupResult> {
  const managedSessionStep = await closeLaunchManagedSession(options, record);
  const cleanupResult = await cleanupElectronLaunchResources({
    child: options.electronChildProcesses.get(record.launchId),
    record,
    timeoutMs: options.timeoutMs,
  });
  const result = mergeManagedSessionCleanupStep(record.launchId, cleanupResult, managedSessionStep);
  options.electronLaunchRecords.set(record.launchId, result.record);
  if (!result.partial) options.electronChildProcesses.delete(record.launchId);
  return result;
}

export async function cleanupTrackedElectronHostLaunches(
  options: ElectronHostLaunchCleanupOptions & { records: ElectronLaunchRecord[] },
): Promise<ElectronCleanupResult[]> {
  const results: ElectronCleanupResult[] = [];
  for (const record of options.records)
    results.push(await cleanupTrackedElectronHostLaunch(options, record));
  return results;
}

export async function cleanupActiveElectronHostLaunches(
  options: ElectronHostLaunchCleanupOptions,
): Promise<ElectronCleanupResult[]> {
  const activeRecords = getActiveElectronRecords(options.electronLaunchRecords);
  return activeRecords.length > 0
    ? cleanupTrackedElectronHostLaunches({ ...options, records: activeRecords })
    : [];
}

export async function runElectronCleanupAction(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronHostAction<"cleanup" | "status">,
): Promise<AgentBrowserToolResult> {
  const displayedElectron = getDisplayedCompiledElectron(options, compiledElectron);
  const selection = selectOwnedElectronRecords(
    compiledElectron,
    options.electronLaunchRecords,
    options.ownerSessionId,
  );
  if (selection.error)
    return buildElectronHostFailureResult({
      compiledElectron: displayedElectron,
      errorText: selection.error,
      failureCategory: "validation-error",
    });
  const cleanupResults = await cleanupTrackedElectronHostLaunches({
    attachedSessionKeys: options.attachedSessionKeys,
    cwd: options.cwd,
    electronChildProcesses: options.electronChildProcesses,
    electronLaunchRecords: options.electronLaunchRecords,
    managedSessionRestoreState: options.managedSessionRestoreState,
    ownedManagedSessions: options.ownedManagedSessions,
    records: selection.records ?? [],
    timeoutMs: compiledElectron.timeoutMs ?? options.implicitSessionCloseTimeoutMs,
  });
  return buildElectronCleanupResult(displayedElectron, cleanupResults);
}
