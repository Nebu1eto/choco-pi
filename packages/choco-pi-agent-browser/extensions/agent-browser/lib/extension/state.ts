import type { ChildProcess } from "node:child_process";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isRuntimeArray as isRuntimeValueArray,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";
import { getAgentBrowserSessionIdentityKey } from "../argv-grammar.ts";
import { isCloseCommand } from "../command-taxonomy.ts";
import type { AgentBrowserCompatibilityProfile } from "../compatibility-contract.ts";
import { canRegisterWebSearchTool, loadAgentBrowserConfig } from "../config.ts";
import {
  getAgentBrowserExecutableFingerprintKey,
  resolveAgentBrowserExecutable,
} from "../executable-resolution.ts";
import {
  AGENT_BROWSER_SCRIPT_NAMESPACE,
  isAgentBrowserScriptSessionName,
} from "../input-modes/script.ts";
import { ManagedSessionRestoreState } from "../managed-session-restore.ts";
import type { AllowedDomainsPolicy } from "../navigation-policy.ts";
import {
  closeManagedSession,
  getSessionContextKey,
  type AgentBrowserToolResult,
  type TraceOwner,
} from "../orchestration/browser-run/index.ts";
import { getActiveElectronRecords } from "../orchestration/browser-run/session-state.ts";
import {
  restoreElectronLaunchRecordsFromBranch,
  type ElectronLaunchRecord,
} from "../orchestration/electron-host/index.ts";
import {
  appendScriptSessionLease,
  getScriptSessionLeasesFromBranch,
} from "../orchestration/script-mode.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  isString,
  type RuntimeRecord,
} from "../parsing.ts";
import { getAgentBrowserExecutableContext, runAgentBrowserProcess } from "../process.ts";
import {
  getAgentBrowserProcessEnvironment,
  withIsolatedAgentBrowserEnvironment,
} from "../process-environment.ts";
import {
  appendRecordingReservationTransition,
  applyRecordingArtifactsToReservations,
  restoreRecordingReservationStateFromBranch,
  retireRecordingReservation,
  type ActiveRecordingReservation,
} from "../recording-reservations.ts";
import { retirePendingRecordingManifestEntries } from "../results/artifact-manifest.ts";
import type { NetworkRouteRecord, SessionArtifactManifest } from "../results/contracts.ts";
import {
  applyNamespaceToNextActions,
  applySessionToNextActions,
  buildNextToolAction,
} from "../results/next-actions.ts";
import {
  createEphemeralSessionSeed,
  createFreshSessionName,
  createImplicitSessionName,
  extractUpstreamCommandTokens,
  getImplicitSessionCloseTimeoutMs,
  getImplicitSessionIdleTimeoutMs,
  isRestorableManagedSessionName,
  redactSensitiveText,
  restoreManagedSessionStateFromBranch,
  type CompatibilityWorkaround,
} from "../runtime.ts";
import { SessionPageState } from "../session-page-state.ts";
import { SnapshotRevisionStore } from "../snapshot-revisions.ts";
import { getSecureTempSessionId } from "../temp.ts";
import { createDeferredAgentBrowserWebSearchTool } from "../web-search-registration.ts";
import { WebMcpInvocationRegistry, type WebMcpOwner } from "../webmcp-policy.ts";
import {
  batchStepReportsNoRecordingInProgress,
  getResultFileArtifacts,
  isResultFileArtifact,
} from "./artifacts.ts";
import {
  restoreAllowedDomainsBySessionFromBranch,
  restoreArtifactManifestFromBranch,
  restoreAttachedSessionKeysFromBranch,
  restoreManagedSessionCompatibilityWorkaroundFromBranch,
  restoreManagedSessionHeadedAutosaveDisabledFromBranch,
  restoreManagedSessionHeadedAutosaveIntervalFromBranch,
  type RestoredBranchSnapshot,
} from "./branch-restore.ts";
import { probeAgentBrowserCompatibility, shouldIncludeProjectConfig } from "./compatibility.ts";
import {
  AsyncExecutionQueue,
  KeyedAsyncExecutionQueue,
  collectBranchManagedResourceEvents,
  mergeActiveElectronLaunchRecords,
  removeInactiveOwnedElectronLaunchRecords,
  trackOwnedManagedSession,
  untrackOwnedManagedSession,
  untrackOwnedManagedSessionFromBranchClose,
  type OwnedManagedSession,
} from "./managed-resources.ts";

export type AgentBrowserConfigState = Awaited<ReturnType<typeof loadAgentBrowserConfig>>;

export interface ExtensionRuntimeState {
  pi: ExtensionAPI;
  ephemeralSessionSeed: string;
  implicitSessionIdleTimeoutMs: string;
  implicitSessionCloseTimeoutMs: number;
  webSearchToolRegistered: boolean;
  managedSessionActive: boolean;
  managedSessionBaseName: string;
  managedSessionCompatibilityWorkaround: CompatibilityWorkaround | undefined;
  managedSessionHeadedAutosaveDisabled: boolean;
  managedSessionHeadedAutosaveInterval: string | undefined;
  managedSessionName: string;
  managedSessionCwd: string;
  managedSessionNamespace: string | undefined;
  freshSessionOrdinal: number;
  sessionPageState: SessionPageState;
  snapshotRevisionStore: SnapshotRevisionStore;
  snapshotIdentityBySession: Map<string, { documentGeneration: number; tabGeneration: number }>;
  traceOwners: Map<string, TraceOwner>;
  artifactManifest: SessionArtifactManifest | undefined;
  activeRecordingReservations: Map<string, ActiveRecordingReservation>;
  recordingSessionTombstones: Map<string, ActiveRecordingReservation>;
  recordingSessionTombstonesToPersist: Map<string, ActiveRecordingReservation>;
  allowedDomainsBySession: Map<string, AllowedDomainsPolicy>;
  attachedSessionKeys: Set<string>;
  networkRoutesBySession: Map<string, NetworkRouteRecord[]>;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  ownedElectronLaunchRecords: Map<string, ElectronLaunchRecord>;
  branchOwnedElectronLaunchIds: Set<string>;
  electronChildProcesses: Map<string, ChildProcess>;
  managedSessionRestoreState: ManagedSessionRestoreState;
  ownedManagedSessions: Map<string, OwnedManagedSession>;
  managedSessionExecutionQueue: AsyncExecutionQueue;
  artifactExecutionQueue: AsyncExecutionQueue;
  callerOwnedSessionExecutionQueues: KeyedAsyncExecutionQueue;
  activeScriptControllers: Set<AbortController>;
  activeScriptExecutions: Set<Promise<void>>;
  branchRestoreGeneration: number;
  branchStateGeneration: number;
  warnedUpstreamFingerprints: Set<string>;
  compatibilityByFingerprint: Map<string, AgentBrowserCompatibilityProfile>;
  webMcpInvocations: WebMcpInvocationRegistry;
  webMcpOwnersByInvocation: Map<string, WebMcpOwner>;
  webMcpGenerationBySession: Map<string, number>;
}

export function createExtensionRuntimeState(pi: ExtensionAPI): ExtensionRuntimeState {
  const ephemeralSessionSeed = createEphemeralSessionSeed();
  const managedSessionBaseName = createImplicitSessionName(
    undefined,
    process.cwd(),
    ephemeralSessionSeed,
  );
  return {
    pi,
    ephemeralSessionSeed,
    implicitSessionIdleTimeoutMs: String(getImplicitSessionIdleTimeoutMs()),
    implicitSessionCloseTimeoutMs: getImplicitSessionCloseTimeoutMs(),
    webSearchToolRegistered: false,
    managedSessionActive: false,
    managedSessionBaseName,
    managedSessionCompatibilityWorkaround: undefined,
    managedSessionHeadedAutosaveDisabled: false,
    managedSessionHeadedAutosaveInterval: undefined,
    managedSessionName: managedSessionBaseName,
    managedSessionCwd: process.cwd(),
    managedSessionNamespace: undefined,
    freshSessionOrdinal: 0,
    sessionPageState: new SessionPageState(),
    snapshotRevisionStore: new SnapshotRevisionStore(),
    snapshotIdentityBySession: new Map(),
    traceOwners: new Map(),
    artifactManifest: undefined,
    activeRecordingReservations: new Map(),
    recordingSessionTombstones: new Map(),
    recordingSessionTombstonesToPersist: new Map(),
    allowedDomainsBySession: new Map(),
    attachedSessionKeys: new Set(),
    networkRoutesBySession: new Map(),
    electronLaunchRecords: new Map(),
    ownedElectronLaunchRecords: new Map(),
    branchOwnedElectronLaunchIds: new Set(),
    electronChildProcesses: new Map(),
    managedSessionRestoreState: new ManagedSessionRestoreState(),
    ownedManagedSessions: new Map(),
    managedSessionExecutionQueue: new AsyncExecutionQueue(),
    artifactExecutionQueue: new AsyncExecutionQueue(),
    callerOwnedSessionExecutionQueues: new KeyedAsyncExecutionQueue(),
    activeScriptControllers: new Set(),
    activeScriptExecutions: new Set(),
    branchRestoreGeneration: 0,
    branchStateGeneration: 0,
    warnedUpstreamFingerprints: new Set(),
    compatibilityByFingerprint: new Map(),
    webMcpInvocations: new WebMcpInvocationRegistry(),
    webMcpOwnersByInvocation: new Map(),
    webMcpGenerationBySession: new Map(),
  };
}

export function appendRecordingTransitions(
  state: ExtensionRuntimeState,
  transitions: ReturnType<typeof applyRecordingArtifactsToReservations>,
): void {
  for (const transition of transitions) {
    const key = getAgentBrowserSessionIdentityKey(
      transition.reservation.sessionName,
      transition.reservation.namespace,
    );
    if (transition.state === "active") {
      state.recordingSessionTombstones.delete(key);
      state.recordingSessionTombstonesToPersist.delete(key);
    } else {
      state.recordingSessionTombstones.set(key, transition.reservation);
    }
    try {
      appendRecordingReservationTransition(state.pi, transition);
      state.recordingSessionTombstonesToPersist.delete(key);
    } catch {
      if (transition.state === "closed")
        state.recordingSessionTombstonesToPersist.set(key, transition.reservation);
    }
  }
}

export function appendActiveRecordingCleanupAction(
  result: AgentBrowserToolResult,
  reservation: ActiveRecordingReservation,
): AgentBrowserToolResult {
  if (result.isError !== true) return result;
  const details = isRecord(result.details) ? result.details : {};
  const existingActions: RuntimeValue = details.nextActions;
  const nextActions: RuntimeValue[] = isRuntimeValueArray(existingActions)
    ? existingActions.slice()
    : [];
  if (nextActions.some((action) => isRecord(action) && action.id === "stop-pending-recording"))
    return result;
  const stopActions = applyNamespaceToNextActions(
    applySessionToNextActions(
      [
        buildNextToolAction({
          args: ["record", "stop"],
          id: "stop-pending-recording",
          reason:
            "Stop the active recording so the requested video can be finalized and verified on disk.",
          safety:
            "The file remains pending until record stop succeeds; verify details.artifactVerification afterward.",
        }),
      ],
      reservation.sessionName,
    ),
    reservation.namespace,
  );
  nextActions.push(...(stopActions ?? []));
  const cleanupNotice =
    "An active recording remains open. Use the exact stop-pending-recording payload in details.nextActions before leaving this session.";
  let noticeAppended = false;
  const content = result.content.map((item) => {
    if (noticeAppended || item.type !== "text") return item;
    noticeAppended = true;
    return { ...item, text: `${item.text}\n\n${cleanupNotice}` };
  });
  if (!noticeAppended) content.push({ type: "text", text: cleanupNotice });
  return { ...result, content, details: { ...details, nextActions } };
}

export function retireRecordingSession(
  state: ExtensionRuntimeState,
  sessionName: string,
  namespace?: string,
  retireManifest = true,
): void {
  const reservation = retireRecordingReservation(
    state.activeRecordingReservations,
    sessionName,
    namespace,
  );
  const previousManifest = state.artifactManifest;
  if (retireManifest && state.artifactManifest)
    state.artifactManifest = retirePendingRecordingManifestEntries(
      state.artifactManifest,
      sessionName,
      namespace,
    );
  if (!reservation && state.artifactManifest === previousManifest) return;
  const terminalReservation = reservation ?? {
    absolutePath: "",
    cwd: state.managedSessionCwd,
    namespace,
    path: "",
    sessionName,
  };
  const terminalKey = getAgentBrowserSessionIdentityKey(sessionName, namespace);
  state.recordingSessionTombstones.set(terminalKey, terminalReservation);
  try {
    appendRecordingReservationTransition(state.pi, {
      reservation: terminalReservation,
      state: "closed",
    });
    state.recordingSessionTombstonesToPersist.delete(terminalKey);
  } catch {
    state.recordingSessionTombstonesToPersist.set(terminalKey, terminalReservation);
  }
}

interface ResultSessionIdentity {
  namespace?: string;
  sessionName?: string;
}

function getBatchStepCommandName(step: RuntimeRecord<RuntimeValue>): string | undefined {
  const command =
    isRuntimeArray(step.command) && step.command.every(isString) ? step.command : undefined;
  return command ? extractUpstreamCommandTokens(command)[0] : undefined;
}

class BatchRecordingReservationSync {
  readonly handledClosedSessionKeys = new Set<string>();
  private readonly identity: ResultSessionIdentity;
  private sessionClosed = false;
  private readonly state: ExtensionRuntimeState;

  constructor(state: ExtensionRuntimeState, identity: ResultSessionIdentity) {
    this.state = state;
    this.identity = identity;
  }

  applyStep(step: RuntimeRecord<RuntimeValue>): void {
    const commandName = getBatchStepCommandName(step);
    const { sessionName } = this.identity;
    if (sessionName && batchStepReportsNoRecordingInProgress(step)) {
      this.retireSession(sessionName);
      return;
    }
    if (step.success === true && commandName && isCloseCommand(commandName) && sessionName) {
      this.retireSession(sessionName);
      this.sessionClosed = true;
      return;
    }
    if (this.sessionClosed && commandName === "record") return;
    if (step.success === true && this.sessionClosed) this.sessionClosed = false;
    const artifacts = isRuntimeArray(step.artifacts)
      ? step.artifacts.filter(isResultFileArtifact)
      : [];
    appendRecordingTransitions(
      this.state,
      applyRecordingArtifactsToReservations(this.state.activeRecordingReservations, artifacts),
    );
  }

  retirePendingManifestEntries(): void {
    const { namespace, sessionName } = this.identity;
    for (const sessionKey of this.handledClosedSessionKeys) {
      if (
        !this.state.activeRecordingReservations.has(sessionKey) &&
        this.state.artifactManifest &&
        sessionName
      ) {
        this.state.artifactManifest = retirePendingRecordingManifestEntries(
          this.state.artifactManifest,
          sessionName,
          namespace,
        );
      }
    }
  }

  private retireSession(sessionName: string): void {
    const { namespace } = this.identity;
    const sessionKey = getAgentBrowserSessionIdentityKey(sessionName, namespace);
    retireRecordingSession(this.state, sessionName, namespace, false);
    this.handledClosedSessionKeys.add(sessionKey);
  }
}

export function syncRecordingReservationsFromResult(
  state: ExtensionRuntimeState,
  result: AgentBrowserToolResult,
): Set<string> {
  const details = isRecord(result.details) ? result.details : undefined;
  const batchSteps = isRuntimeArray(details?.batchSteps) ? details.batchSteps : undefined;
  if (!batchSteps) {
    appendRecordingTransitions(
      state,
      applyRecordingArtifactsToReservations(
        state.activeRecordingReservations,
        getResultFileArtifacts(result),
      ),
    );
    return new Set<string>();
  }
  const sync = new BatchRecordingReservationSync(state, {
    namespace: hasRuntimeType(details?.namespace, "string") ? details.namespace : undefined,
    sessionName: hasRuntimeType(details?.sessionName, "string") ? details.sessionName : undefined,
  });
  for (const step of batchSteps) {
    if (isRecord(step)) sync.applyStep(step);
  }
  sync.retirePendingManifestEntries();
  return sync.handledClosedSessionKeys;
}

export async function inspectUpstreamVersion(
  state: ExtensionRuntimeState,
  cwd: string,
  signal?: AbortSignal,
): Promise<{
  profile?: AgentBrowserCompatibilityProfile;
  warnings: readonly string[];
}> {
  const processEnvironment = getAgentBrowserProcessEnvironment();
  const fingerprint =
    getAgentBrowserExecutableContext() ??
    (await resolveAgentBrowserExecutable({
      cwd,
      path: processEnvironment.PATH ?? processEnvironment.Path,
      pathExt: processEnvironment.PATHEXT,
    }));
  if (!fingerprint || signal?.aborted) return { warnings: [] };
  const fingerprintKey = getAgentBrowserExecutableFingerprintKey(fingerprint);
  const cached = state.compatibilityByFingerprint.get(fingerprintKey);
  if (cached) {
    const warnings = state.warnedUpstreamFingerprints.has(fingerprintKey)
      ? []
      : cached.warnings.map((warning) => warning.message);
    return { profile: cached, warnings };
  }
  const profile = await probeAgentBrowserCompatibility({
    fingerprint,
    runVersion: () =>
      runAgentBrowserProcess({ args: ["--version"], cwd, signal, timeoutMs: 5_000 }),
    signal,
  });
  if (!profile) return { warnings: [] };
  state.compatibilityByFingerprint.set(fingerprintKey, profile);
  return { profile, warnings: profile.warnings.map((warning) => warning.message) };
}

export function clearSessionScopedBrowserState(
  state: ExtensionRuntimeState,
  sessionName: string,
  namespace?: string,
): void {
  const key = getSessionContextKey(sessionName, namespace) ?? sessionName;
  state.allowedDomainsBySession = new Map(state.allowedDomainsBySession);
  state.allowedDomainsBySession.delete(key);
  state.attachedSessionKeys.delete(key);
  state.networkRoutesBySession = new Map(state.networkRoutesBySession);
  state.networkRoutesBySession.delete(key);
  state.traceOwners.delete(key);
  state.sessionPageState.clearSession(key);
  state.snapshotIdentityBySession.delete(key);
  state.snapshotRevisionStore.invalidateSession(namespace, sessionName);
  state.webMcpGenerationBySession.set(key, (state.webMcpGenerationBySession.get(key) ?? 0) + 1);
}

export async function closeScriptSessionLeaseWithinQueue(
  state: ExtensionRuntimeState,
  sessionName: string,
  cwd: string,
): Promise<string | undefined> {
  const closeError = await withIsolatedAgentBrowserEnvironment(() =>
    closeManagedSession({
      cwd,
      namespace: AGENT_BROWSER_SCRIPT_NAMESPACE,
      restoreState: state.managedSessionRestoreState,
      sessionName,
      timeoutMs: state.implicitSessionCloseTimeoutMs,
    }),
  );
  if (closeError) {
    try {
      appendScriptSessionLease(state.pi, sessionName, "failed");
    } catch {}
    return redactSensitiveText(closeError);
  }
  try {
    appendScriptSessionLease(state.pi, sessionName, "closed");
  } catch {
    state.managedSessionRestoreState.disable(sessionName);
    return "The isolated session closed, but its durable cleanup record could not be saved.";
  }
  untrackOwnedManagedSession(
    state.ownedManagedSessions,
    sessionName,
    AGENT_BROWSER_SCRIPT_NAMESPACE,
  );
  state.managedSessionRestoreState.clear(sessionName, AGENT_BROWSER_SCRIPT_NAMESPACE);
  retireRecordingSession(state, sessionName, AGENT_BROWSER_SCRIPT_NAMESPACE);
  clearSessionScopedBrowserState(state, sessionName, AGENT_BROWSER_SCRIPT_NAMESPACE);
  return undefined;
}

export async function recoverScriptSessionLeasesWithinQueue(
  state: ExtensionRuntimeState,
  branch: unknown[],
  cwd: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const pendingSessionNames = new Set(
    [...state.ownedManagedSessions.values()]
      .map((session) => session.sessionName)
      .filter(isAgentBrowserScriptSessionName),
  );
  const sessionId = getSecureTempSessionId();
  for (const lease of getScriptSessionLeasesFromBranch(branch).values()) {
    const owned = sessionId !== undefined && lease.ownerSessionId === sessionId;
    if (owned && lease.cleanup !== "closed") pendingSessionNames.add(lease.sessionName);
  }
  for (const sessionName of pendingSessionNames) {
    if (!isCurrent()) return;
    trackOwnedManagedSession(state.ownedManagedSessions, sessionName, cwd, {
      branchOwned: true,
      namespace: AGENT_BROWSER_SCRIPT_NAMESPACE,
    });
    state.managedSessionRestoreState.disable(sessionName, AGENT_BROWSER_SCRIPT_NAMESPACE);
    await closeScriptSessionLeaseWithinQueue(state, sessionName, cwd);
  }
}

interface PreviousManagedSessionSnapshot {
  active: boolean;
  attachedSessionKeys: Set<string>;
  freshSessionOrdinal: number;
  sessionName: string;
}

interface ManagedSessionNamePlan {
  freshSessionOrdinal: number;
  namespace?: string;
  sessionName: string;
}

type RestoredManagedSessionState = ReturnType<typeof restoreManagedSessionStateFromBranch>;
type BranchResourceEvents = ReturnType<typeof collectBranchManagedResourceEvents>;
type BranchEntries = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

function planRestoredManagedSessionName(
  state: ExtensionRuntimeState,
  restoredState: RestoredManagedSessionState,
  previous: PreviousManagedSessionSnapshot,
  resetRuntimeOwnership: boolean,
): ManagedSessionNamePlan {
  const restoredFreshSessionOrdinal = resetRuntimeOwnership
    ? restoredState.freshSessionOrdinal
    : Math.max(previous.freshSessionOrdinal, restoredState.freshSessionOrdinal);
  const shouldReservePostCloseSession =
    !restoredState.active && restoredState.closedSessionName === restoredState.sessionName;
  if (!shouldReservePostCloseSession) {
    return {
      freshSessionOrdinal: restoredFreshSessionOrdinal,
      namespace: restoredState.namespace,
      sessionName: restoredState.sessionName,
    };
  }
  const alreadyReservedPostCloseSession =
    !resetRuntimeOwnership &&
    !previous.active &&
    previous.freshSessionOrdinal > restoredState.freshSessionOrdinal &&
    previous.freshSessionOrdinal === restoredFreshSessionOrdinal &&
    previous.sessionName ===
      createFreshSessionName(
        state.managedSessionBaseName,
        state.ephemeralSessionSeed,
        restoredFreshSessionOrdinal,
      );
  if (alreadyReservedPostCloseSession) {
    return {
      freshSessionOrdinal: restoredFreshSessionOrdinal,
      namespace: undefined,
      sessionName: previous.sessionName,
    };
  }
  const nextFreshSessionOrdinal = restoredFreshSessionOrdinal + 1;
  return {
    freshSessionOrdinal: nextFreshSessionOrdinal,
    namespace: undefined,
    sessionName: createFreshSessionName(
      state.managedSessionBaseName,
      state.ephemeralSessionSeed,
      nextFreshSessionOrdinal,
    ),
  };
}

function restoreManagedSessionSettings(state: ExtensionRuntimeState, branch: BranchEntries): void {
  const { managedSessionName: sessionName, managedSessionNamespace: namespace } = state;
  state.managedSessionCompatibilityWorkaround = state.managedSessionActive
    ? restoreManagedSessionCompatibilityWorkaroundFromBranch(branch, sessionName, namespace)
    : undefined;
  state.managedSessionHeadedAutosaveDisabled =
    state.managedSessionActive &&
    restoreManagedSessionHeadedAutosaveDisabledFromBranch(branch, sessionName, namespace);
  state.managedSessionHeadedAutosaveInterval = state.managedSessionActive
    ? restoreManagedSessionHeadedAutosaveIntervalFromBranch(branch, sessionName, namespace)
    : undefined;
}

function restoreRecordingStateFromBranch(
  state: ExtensionRuntimeState,
  branch: BranchEntries,
): void {
  const restoredRecordingState = restoreRecordingReservationStateFromBranch(branch);
  for (const [key, reservation] of state.recordingSessionTombstones) {
    if (restoredRecordingState.terminal.has(key))
      state.recordingSessionTombstonesToPersist.delete(key);
    else state.recordingSessionTombstonesToPersist.set(key, reservation);
  }
  for (const [key, reservation] of restoredRecordingState.terminal) {
    if (!state.activeRecordingReservations.has(key))
      state.recordingSessionTombstones.set(key, reservation);
  }
  for (const key of state.recordingSessionTombstones.keys())
    restoredRecordingState.active.delete(key);
  for (const [key, reservation] of state.activeRecordingReservations)
    restoredRecordingState.active.set(key, reservation);
  state.activeRecordingReservations = restoredRecordingState.active;
}

function restoreSessionPoliciesFromBranch(
  state: ExtensionRuntimeState,
  branch: BranchEntries,
): void {
  state.allowedDomainsBySession = restoreAllowedDomainsBySessionFromBranch(branch);
  state.attachedSessionKeys = restoreAttachedSessionKeysFromBranch(branch);
  state.networkRoutesBySession = new Map<string, NetworkRouteRecord[]>();
  state.electronLaunchRecords = restoreElectronLaunchRecordsFromBranch(branch);
  for (const record of getActiveElectronRecords(state.electronLaunchRecords)) {
    if (record.sessionName)
      state.attachedSessionKeys.add(
        getSessionContextKey(record.sessionName, record.namespace) ?? record.sessionName,
      );
  }
}

function reconcileRuntimeOwnership(
  state: ExtensionRuntimeState,
  branchResourceEvents: BranchResourceEvents,
  resetRuntimeOwnership: boolean,
): void {
  if (resetRuntimeOwnership) {
    state.ownedManagedSessions.clear();
    state.ownedElectronLaunchRecords = new Map<string, ElectronLaunchRecord>();
    state.branchOwnedElectronLaunchIds = new Set<string>();
    return;
  }
  for (const [sessionName, closeRank] of branchResourceEvents.managedSessionCloseRanks) {
    untrackOwnedManagedSessionFromBranchClose(
      state.ownedManagedSessions,
      sessionName,
      branchResourceEvents.managedSessionActiveRanks.get(sessionName),
      closeRank,
    );
  }
  removeInactiveOwnedElectronLaunchRecords(
    state.ownedElectronLaunchRecords,
    state.branchOwnedElectronLaunchIds,
    state.electronLaunchRecords,
    branchResourceEvents.electronLaunchActiveRanks,
    branchResourceEvents.electronLaunchCleanupRanks,
  );
}

function isBranchSessionStillActive(
  branchResourceEvents: BranchResourceEvents,
  sessionKey: string,
): boolean {
  const activeRank = branchResourceEvents.managedSessionActiveRanks.get(sessionKey);
  const closeRank = branchResourceEvents.managedSessionCloseRanks.get(sessionKey);
  return activeRank !== undefined && (closeRank === undefined || closeRank < activeRank);
}

function trackBranchActiveManagedSessions(
  state: ExtensionRuntimeState,
  branch: BranchEntries,
  branchResourceEvents: BranchResourceEvents,
  cwd: string,
): void {
  for (const [sessionKey, identity] of branchResourceEvents.managedSessionActiveIdentities) {
    if (!isBranchSessionStillActive(branchResourceEvents, sessionKey)) continue;
    if (!isRestorableManagedSessionName(identity.sessionName, state.managedSessionBaseName))
      continue;
    trackOwnedManagedSession(state.ownedManagedSessions, identity.sessionName, cwd, {
      branchOwned: true,
      compatibilityWorkaround: restoreManagedSessionCompatibilityWorkaroundFromBranch(
        branch,
        identity.sessionName,
        identity.namespace,
      ),
      headedManagedAutosaveDisabled: restoreManagedSessionHeadedAutosaveDisabledFromBranch(
        branch,
        identity.sessionName,
        identity.namespace,
      ),
      headedManagedAutosaveInterval: restoreManagedSessionHeadedAutosaveIntervalFromBranch(
        branch,
        identity.sessionName,
        identity.namespace,
      ),
      namespace: identity.namespace,
    });
  }
}

function trackActiveElectronManagedSessions(
  state: ExtensionRuntimeState,
  branch: BranchEntries,
  branchResourceEvents: BranchResourceEvents,
  cwd: string,
): void {
  for (const record of getActiveElectronRecords(state.electronLaunchRecords)) {
    if (
      !record.sessionName ||
      !isRestorableManagedSessionName(record.sessionName, state.managedSessionBaseName)
    )
      continue;
    const sessionKey = getSessionContextKey(record.sessionName) ?? record.sessionName;
    if (!isBranchSessionStillActive(branchResourceEvents, sessionKey)) continue;
    trackOwnedManagedSession(state.ownedManagedSessions, record.sessionName, cwd, {
      branchOwned: true,
      headedManagedAutosaveDisabled: restoreManagedSessionHeadedAutosaveDisabledFromBranch(
        branch,
        record.sessionName,
      ),
      headedManagedAutosaveInterval: restoreManagedSessionHeadedAutosaveIntervalFromBranch(
        branch,
        record.sessionName,
      ),
    });
  }
}

function restorePreviousAttachedSessionKeys(
  state: ExtensionRuntimeState,
  previousAttachedSessionKeys: Set<string>,
): void {
  for (const sessionKey of previousAttachedSessionKeys) {
    if (state.ownedManagedSessions.has(sessionKey)) state.attachedSessionKeys.add(sessionKey);
  }
  for (const record of state.ownedElectronLaunchRecords.values()) {
    const sessionKey = getSessionContextKey(record.sessionName);
    if (sessionKey && previousAttachedSessionKeys.has(sessionKey))
      state.attachedSessionKeys.add(sessionKey);
  }
}

function restoreManagedSessionFromBranch(
  state: ExtensionRuntimeState,
  restoredState: RestoredManagedSessionState,
  previous: PreviousManagedSessionSnapshot,
  resetRuntimeOwnership: boolean,
): number {
  state.managedSessionRestoreState.replace(restoredState.managedSessionRestoreDisabledIdentities, {
    preserveDaemonRestoreKeys: !resetRuntimeOwnership,
  });
  state.managedSessionActive = restoredState.active;
  const namePlan = planRestoredManagedSessionName(
    state,
    restoredState,
    previous,
    resetRuntimeOwnership,
  );
  state.managedSessionName = namePlan.sessionName;
  state.managedSessionNamespace = namePlan.namespace;
  return namePlan.freshSessionOrdinal;
}

export interface SessionBranchSnapshot {
  readonly branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
  readonly cwd: string;
  readonly sessionId: string;
}

export function captureSessionBranch(ctx: ExtensionContext): SessionBranchSnapshot {
  return {
    branch: ctx.sessionManager.getBranch(),
    cwd: ctx.cwd,
    sessionId: ctx.sessionManager.getSessionId(),
  };
}

export function restoreBranchBackedState(
  state: ExtensionRuntimeState,
  snapshot: SessionBranchSnapshot,
  options: { resetRuntimeOwnership: boolean },
): RestoredBranchSnapshot {
  const { branch, cwd, sessionId } = snapshot;
  state.branchStateGeneration += 1;
  const previous: PreviousManagedSessionSnapshot = {
    active: state.managedSessionActive,
    attachedSessionKeys: state.attachedSessionKeys,
    freshSessionOrdinal: state.freshSessionOrdinal,
    sessionName: state.managedSessionName,
  };
  state.managedSessionBaseName = createImplicitSessionName(
    sessionId,
    cwd,
    state.ephemeralSessionSeed,
  );
  const branchResourceEvents = collectBranchManagedResourceEvents(branch);
  const restoredState = restoreManagedSessionStateFromBranch(branch, state.managedSessionBaseName);
  const freshSessionOrdinal = restoreManagedSessionFromBranch(
    state,
    restoredState,
    previous,
    options.resetRuntimeOwnership,
  );
  restoreManagedSessionSettings(state, branch);
  state.managedSessionCwd = cwd;
  state.freshSessionOrdinal = freshSessionOrdinal;
  state.sessionPageState = SessionPageState.fromBranch(branch);
  state.traceOwners = new Map<string, TraceOwner>();
  state.artifactManifest = restoreArtifactManifestFromBranch(branch);
  restoreRecordingStateFromBranch(state, branch);
  restoreSessionPoliciesFromBranch(state, branch);
  reconcileRuntimeOwnership(state, branchResourceEvents, options.resetRuntimeOwnership);
  trackBranchActiveManagedSessions(state, branch, branchResourceEvents, cwd);
  if (restoredState.active) {
    trackOwnedManagedSession(state.ownedManagedSessions, restoredState.sessionName, cwd, {
      branchOwned: true,
      compatibilityWorkaround: state.managedSessionCompatibilityWorkaround,
      headedManagedAutosaveDisabled: state.managedSessionHeadedAutosaveDisabled,
      headedManagedAutosaveInterval: state.managedSessionHeadedAutosaveInterval,
      namespace: restoredState.namespace,
    });
  }
  trackActiveElectronManagedSessions(state, branch, branchResourceEvents, cwd);
  mergeActiveElectronLaunchRecords(state.ownedElectronLaunchRecords, state.electronLaunchRecords, {
    branchOwnedLaunchIds: state.branchOwnedElectronLaunchIds,
    markBranchOwned: true,
    ownerSessionId: sessionId,
  });
  if (!options.resetRuntimeOwnership) {
    restorePreviousAttachedSessionKeys(state, previous.attachedSessionKeys);
  }
  return { branch, cwd };
}

export function registerWebSearchToolIfAvailable(
  state: ExtensionRuntimeState,
  configState: AgentBrowserConfigState,
): void {
  if (state.webSearchToolRegistered || !canRegisterWebSearchTool(configState)) return;
  state.pi.registerTool(
    createDeferredAgentBrowserWebSearchTool(configState, {
      loadConfigState(ctx) {
        const cwd = ctx.cwd;
        const includeProjectConfig = shouldIncludeProjectConfig(ctx);
        return loadAgentBrowserConfig({
          cwd,
          includeProjectConfig,
        });
      },
    }),
  );
  state.webSearchToolRegistered = true;
}
