import type { ElectronLaunchStatus } from "../../../electron/cleanup.ts";
import type { AllowedDomainsPolicy } from "../../../navigation-policy.ts";
import type {
  AgentBrowserEnvelope,
  NetworkRouteRecord,
  SessionArtifactManifest,
} from "../../../results/contracts.ts";
import type { RuntimeValue } from "../../../parsing.ts";
import type { CompatibilityWorkaround, OpenResultTabCorrection } from "../../../runtime.ts";
import { createFreshSessionName } from "../../../runtime.ts";
import type {
  SessionRefSnapshot,
  SessionRefSnapshotInvalidation,
  SessionTabTarget,
} from "../../../session-page-state.ts";
import { getSessionContextKey } from "../session-state.ts";
import type {
  AgentBrowserExecutionPlan,
  AgentBrowserProcessResult,
  BrowserRunState,
  BrowserRunStatePatch,
  ManagedSessionOutcome,
  NavigationSummary,
  PreparedBrowserRun,
  ProcessBrowserOutputInput,
} from "../types.ts";

export interface TrackedSessionState {
  allowedDomainsBySession: Map<string, AllowedDomainsPolicy>;
  artifactManifest?: SessionArtifactManifest;
  freshSessionOrdinal: number;
  managedSessionActive: boolean;
  managedSessionCompatibilityWorkaround?: CompatibilityWorkaround;
  managedSessionCwd: string;
  managedSessionHeadedAutosaveDisabled: boolean;
  managedSessionHeadedAutosaveInterval?: string;
  managedSessionName: string;
  managedSessionNamespace?: string;
  networkRoutesBySession: Map<string, NetworkRouteRecord[]>;
}

export interface OutputRun {
  readonly command: AgentBrowserExecutionPlan["commandInfo"]["command"];
  readonly cwd: string;
  readonly electronChildProcesses: BrowserRunState["electronChildProcesses"];
  readonly electronLaunchRecords: BrowserRunState["electronLaunchRecords"];
  readonly input: ProcessBrowserOutputInput;
  readonly plan: AgentBrowserExecutionPlan;
  readonly prepared: PreparedBrowserRun;
  readonly processResult: AgentBrowserProcessResult;
  readonly sessionPageState: BrowserRunState["sessionPageState"];
  readonly sessionStateKey: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly state: BrowserRunState;
  readonly subcommand: AgentBrowserExecutionPlan["commandInfo"]["subcommand"];
  readonly traceOwners: BrowserRunState["traceOwners"];
  readonly tracked: TrackedSessionState;
  currentRefSnapshot: SessionRefSnapshot | undefined;
  currentRefSnapshotInvalidation: SessionRefSnapshotInvalidation | undefined;
  currentSessionTabTarget: SessionTabTarget | undefined;
  electronStatusAfterCommand: ElectronLaunchStatus | undefined;
  envelope: AgentBrowserEnvelope | undefined;
  managedSessionOutcome: ManagedSessionOutcome | undefined;
  navigationSummary: NavigationSummary | undefined;
  parseError: string | undefined;
  sessionTabCorrection: OpenResultTabCorrection | undefined;
  succeeded: boolean;
}

function trackSessionState(state: BrowserRunState): TrackedSessionState {
  return {
    allowedDomainsBySession: state.allowedDomainsBySession,
    artifactManifest: state.artifactManifest,
    freshSessionOrdinal: state.freshSessionOrdinal,
    managedSessionActive: state.managedSessionActive,
    managedSessionCompatibilityWorkaround: state.managedSessionCompatibilityWorkaround,
    managedSessionCwd: state.managedSessionCwd,
    managedSessionHeadedAutosaveDisabled: state.managedSessionHeadedAutosaveDisabled === true,
    managedSessionHeadedAutosaveInterval: state.managedSessionHeadedAutosaveInterval,
    managedSessionName: state.managedSessionName,
    managedSessionNamespace: state.managedSessionNamespace,
    networkRoutesBySession: state.networkRoutesBySession,
  };
}

export function createOutputRun(input: ProcessBrowserOutputInput): OutputRun {
  const { cwd, prepared, processResult, signal, state } = input;
  const plan = prepared.executionPlan;
  return {
    command: plan.commandInfo.command,
    currentRefSnapshot: undefined,
    currentRefSnapshotInvalidation: undefined,
    currentSessionTabTarget: undefined,
    cwd,
    electronChildProcesses: state.electronChildProcesses,
    electronLaunchRecords: state.electronLaunchRecords,
    electronStatusAfterCommand: undefined,
    envelope: undefined,
    input,
    managedSessionOutcome: undefined,
    navigationSummary: undefined,
    parseError: undefined,
    plan,
    prepared,
    processResult,
    sessionPageState: state.sessionPageState,
    sessionStateKey: getSessionContextKey(plan.sessionName, plan.namespace),
    sessionTabCorrection: prepared.sessionTabCorrection,
    signal,
    state,
    subcommand: plan.commandInfo.subcommand,
    succeeded: false,
    traceOwners: state.traceOwners,
    tracked: trackSessionState(state),
  };
}

export function buildTrackedStatePatch(tracked: TrackedSessionState): BrowserRunStatePatch {
  return {
    allowedDomainsBySession: tracked.allowedDomainsBySession,
    artifactManifest: tracked.artifactManifest,
    freshSessionOrdinal: tracked.freshSessionOrdinal,
    managedSessionActive: tracked.managedSessionActive,
    managedSessionCompatibilityWorkaround: tracked.managedSessionCompatibilityWorkaround,
    managedSessionHeadedAutosaveDisabled: tracked.managedSessionHeadedAutosaveDisabled,
    managedSessionHeadedAutosaveInterval: tracked.managedSessionHeadedAutosaveInterval,
    managedSessionCwd: tracked.managedSessionCwd,
    managedSessionName: tracked.managedSessionName,
    managedSessionNamespace: tracked.managedSessionNamespace,
    networkRoutesBySession: tracked.networkRoutesBySession,
  };
}

export function markRunFailed(run: OutputRun, error: RuntimeValue): void {
  run.succeeded = false;
  run.envelope = { ...run.envelope, error, success: false };
}

export function replaceWithFailure(run: OutputRun, error: string): void {
  run.succeeded = false;
  run.envelope = { error, success: false };
}

export function forgetSessionRouting(tracked: TrackedSessionState, sessionKey: string): void {
  tracked.allowedDomainsBySession = new Map(tracked.allowedDomainsBySession);
  tracked.allowedDomainsBySession.delete(sessionKey);
  tracked.networkRoutesBySession = new Map(tracked.networkRoutesBySession);
  tracked.networkRoutesBySession.delete(sessionKey);
}

export function rotateToFreshManagedSession(run: OutputRun): void {
  const { state, tracked } = run;
  tracked.freshSessionOrdinal += 1;
  tracked.managedSessionName = createFreshSessionName(
    state.managedSessionBaseName,
    state.ephemeralSessionSeed,
    tracked.freshSessionOrdinal,
  );
  tracked.managedSessionNamespace = undefined;
}
