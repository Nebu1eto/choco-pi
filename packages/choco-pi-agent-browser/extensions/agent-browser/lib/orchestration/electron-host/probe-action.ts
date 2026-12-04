import { inspectElectronLaunchStatus } from "../../electron/cleanup.ts";
import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import { getManagedSessionStateAccessValidationError } from "../../managed-session-state-policy.ts";
import {
  getSessionPageStateKey,
  normalizeSessionTabTarget,
  type SessionTabTarget,
} from "../../session-page-state.ts";
import { buildElectronHostFailureResult } from "../browser-run/final-result.ts";
import {
  buildElectronSessionMismatch,
  findElectronLaunchRecordForSession,
} from "../browser-run/session-state.ts";
import type { AgentBrowserToolResult, ElectronManagedSessionTarget } from "../browser-run/types.ts";
import {
  getDisplayedCompiledElectron,
  type ElectronHostAction,
  type ElectronHostInputOptions,
} from "./host-options.ts";
import {
  ElectronManagedSessionPolicyError,
  withOwnedElectronManagedSessionPolicy,
} from "./managed-session-policy.ts";
import { collectElectronProbe } from "./probe-collection.ts";
import type { ElectronProbeResult } from "./probe-parsing.ts";
import { buildElectronProbeResult, type ElectronProbeContext } from "./probe-result.ts";

interface ElectronProbeTarget {
  launchRecord?: ElectronLaunchRecord;
  namespace?: string;
  sessionName: string;
}

type ElectronProbeTargetResolution = { error: string } | { target: ElectronProbeTarget };

interface ElectronProbeSessionPolicy {
  headedManagedAutosaveDisabled: boolean;
  headedManagedAutosaveInterval?: string;
}

type ElectronProbeAction = ElectronHostAction<"probe">;

function resolveLaunchProbeTarget(
  options: ElectronHostInputOptions,
  launchId: string,
): ElectronProbeTargetResolution {
  const launchRecord = options.electronLaunchRecords.get(launchId);
  if (!launchRecord)
    return { error: `No wrapper-tracked Electron launch found for launch_id ${launchId}.` };
  if (!launchRecord.sessionName)
    return {
      error: `electron.probe launch_id ${launchId} has no attached managed session_name; reattach with connect or run electron.launch again.`,
    };
  return {
    target: {
      launchRecord,
      namespace: launchRecord.namespace,
      sessionName: launchRecord.sessionName,
    },
  };
}

function resolveCurrentSessionProbeTarget(
  options: ElectronHostInputOptions,
): ElectronProbeTargetResolution {
  if (!options.managedSessionActive)
    return {
      error:
        "electron.probe requires an active attached session. Run electron.launch or connect to an Electron debug port first.",
    };
  if (!options.managedSessionName)
    return { error: "electron.probe could not resolve a managed session to inspect." };
  return {
    target: {
      launchRecord: findElectronLaunchRecordForSession(
        options.managedSessionName,
        options.electronLaunchRecords,
        options.managedSessionNamespace,
      ),
      namespace: options.managedSessionNamespace,
      sessionName: options.managedSessionName,
    },
  };
}

async function assertProbePageStateAccessible(
  options: ElectronHostInputOptions,
  pageStateKey: string,
): Promise<void> {
  const currentPageState = options.sessionPageState.get(pageStateKey);
  const fileAccessError = await getManagedSessionStateAccessValidationError({
    args: ["snapshot", "-i"],
    currentPageUrl: currentPageState.tabTarget?.url,
    cwd: options.cwd,
    pageUrlUnknown: currentPageState.tabTargetUnknown === true,
  });
  if (fileAccessError) throw new ElectronManagedSessionPolicyError(fileAccessError);
}

function getProbeSessionPolicy(
  options: ElectronHostInputOptions,
  pageStateKey: string,
): ElectronProbeSessionPolicy {
  const managedSessionOwner = options.ownedManagedSessions.get(pageStateKey);
  return {
    headedManagedAutosaveDisabled: managedSessionOwner?.headedManagedAutosaveDisabled === true,
    headedManagedAutosaveInterval: managedSessionOwner?.headedManagedAutosaveInterval,
  };
}

function collectProbeUnderSessionPolicy(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronProbeAction,
  target: ElectronProbeTarget,
  policy: ElectronProbeSessionPolicy,
): Promise<ElectronProbeResult> {
  return withOwnedElectronManagedSessionPolicy(
    {
      args: ["snapshot", "-i"],
      cwd: options.cwd,
      ...policy,
      namespace: target.namespace,
      restoreState: options.managedSessionRestoreState,
      sessionName: target.sessionName,
      signal: options.signal,
    },
    async () =>
      collectElectronProbe({
        cwd: options.cwd,
        namespace: target.namespace,
        sessionName: target.sessionName,
        signal: options.signal,
        timeoutMs: compiledElectron.timeoutMs,
      }),
  );
}

function describeProbeContextNote(
  compiledElectron: ElectronProbeAction,
  launchRecord: ElectronLaunchRecord | undefined,
  probedSessionName: string,
): string | undefined {
  if (!launchRecord)
    return "No wrapper-tracked Electron launch matched this current managed session.";
  if (compiledElectron.launchId) return undefined;
  if (!launchRecord.sessionName || launchRecord.sessionName === probedSessionName) return undefined;
  return `single active Electron launch ${launchRecord.launchId} uses wrapper session ${launchRecord.sessionName}; pass electron.probe.launch_id to inspect that launch session directly.`;
}

function buildProbeContext(
  compiledElectron: ElectronProbeAction,
  launchRecord: ElectronLaunchRecord | undefined,
  probe: ElectronProbeResult,
): ElectronProbeContext {
  return {
    launchId: launchRecord?.launchId,
    mode: compiledElectron.launchId ? "launchId" : "current-managed-session",
    note: describeProbeContextNote(compiledElectron, launchRecord, probe.sessionName),
    sessionName: probe.sessionName,
  };
}

function recordProbedPageState(
  options: ElectronHostInputOptions,
  probe: ElectronProbeResult,
  namespace: string | undefined,
): SessionTabTarget | undefined {
  const { sessionPageState } = options;
  const sessionTabTarget = normalizeSessionTabTarget({
    title: probe.title ?? probe.activeTab?.title ?? probe.refSnapshot?.target?.title,
    url: probe.url ?? probe.activeTab?.url ?? probe.refSnapshot?.target?.url,
  });
  const update = sessionPageState.beginUpdate();
  const sessionName = getSessionPageStateKey(probe.sessionName, namespace) ?? probe.sessionName;
  if (sessionTabTarget)
    sessionPageState.applyTabTarget({ sessionName, target: sessionTabTarget, update });
  if (probe.refSnapshot)
    sessionPageState.applyRefSnapshot({
      fallbackTarget: sessionTabTarget,
      sessionName,
      snapshot: probe.refSnapshot,
      update,
    });
  return sessionTabTarget;
}

async function probeElectronTarget(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronProbeAction,
  target: ElectronProbeTarget,
): Promise<AgentBrowserToolResult> {
  const { launchRecord, namespace } = target;
  const status = launchRecord ? await inspectElectronLaunchStatus(launchRecord) : undefined;
  const pageStateKey = getSessionPageStateKey(target.sessionName, namespace) ?? target.sessionName;
  await assertProbePageStateAccessible(options, pageStateKey);
  const policy = getProbeSessionPolicy(options, pageStateKey);
  const probe = await collectProbeUnderSessionPolicy(options, compiledElectron, target, policy);
  const managedSession: ElectronManagedSessionTarget = {
    sessionName: probe.sessionName,
    title: probe.title ?? probe.activeTab?.title,
    url: probe.url ?? probe.activeTab?.url,
  };
  const mismatch =
    launchRecord && status
      ? buildElectronSessionMismatch({
          managedSession,
          record: launchRecord,
          statusTargets: status.targets,
        })
      : undefined;
  const probeContext = buildProbeContext(compiledElectron, launchRecord, probe);
  const sessionTabTarget = recordProbedPageState(options, probe, namespace);
  return buildElectronProbeResult({
    compiledElectron: getDisplayedCompiledElectron(options, compiledElectron),
    ...policy,
    mismatch,
    namespace,
    probe,
    probeContext,
    record: launchRecord,
    sessionTabTarget,
    status,
  });
}

export async function runElectronProbeAction(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronProbeAction,
): Promise<AgentBrowserToolResult> {
  const displayedElectron = getDisplayedCompiledElectron(options, compiledElectron);
  const resolution = compiledElectron.launchId
    ? resolveLaunchProbeTarget(options, compiledElectron.launchId)
    : resolveCurrentSessionProbeTarget(options);
  if ("error" in resolution)
    return buildElectronHostFailureResult({
      compiledElectron: displayedElectron,
      errorText: resolution.error,
      failureCategory: "validation-error",
    });
  try {
    return await probeElectronTarget(options, compiledElectron, resolution.target);
  } catch (error) {
    const errorText = error instanceof Error ? error.message : String(error);
    return buildElectronHostFailureResult({
      compiledElectron: displayedElectron,
      errorText: `Electron probe failed: ${errorText}`,
      failureCategory:
        error instanceof ElectronManagedSessionPolicyError ? "validation-error" : "upstream-error",
    });
  }
}
