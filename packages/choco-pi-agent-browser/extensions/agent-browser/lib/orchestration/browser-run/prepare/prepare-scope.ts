import type { ElectronLaunchSuccess } from "../../../electron/launch.ts";
import type { ManagedSessionPolicyLock } from "../../../managed-session-policy-lock.ts";
import type { OwnedManagedSessionContext } from "../../../managed-session-restore.ts";
import { buildExecutionPlan, type CompatibilityWorkaround } from "../../../runtime.ts";
import type {
  SessionRefSnapshot,
  SessionRefSnapshotInvalidation,
  SessionTabTarget,
} from "../../../session-page-state.ts";
import type {
  AgentBrowserExecutionPlan,
  BrowserRunInputFields,
  BrowserRunOptions,
  BrowserRunStatePatch,
  PreparedAgentBrowserArgs,
  PreparedBrowserRun,
  SemanticActionVisibleRefResolution,
} from "../types.ts";

export interface PrepareScope {
  readonly agentBrowserProcessEnv: NodeJS.ProcessEnv;
  readonly fields: BrowserRunInputFields;
  readonly freshSessionName: string;
  readonly freshSessionOrdinal: number;
  readonly options: BrowserRunOptions;
  readonly sessionMode: PreparedBrowserRun["sessionMode"];
  electronLaunch: ElectronLaunchSuccess | undefined;
  managedSessionPolicyLock: ManagedSessionPolicyLock | undefined;
  resourcesTransferred: boolean;
  runtimeToolArgs: string[];
  runtimeToolStdin: string | undefined;
}

export interface PlannedExecution {
  executionPlan: AgentBrowserExecutionPlan;
  ownedManagedSession: OwnedManagedSessionContext | undefined;
  preparedArgs: PreparedAgentBrowserArgs;
  userRequestedJson: boolean;
}

export interface SessionPreparation {
  readonly planned: PlannedExecution;
  readonly priorRefSnapshotInvalidation: SessionRefSnapshotInvalidation | undefined;
  readonly priorRefSnapshotState: SessionRefSnapshot | undefined;
  readonly scope: PrepareScope;
  readonly sessionStateKey: string | undefined;
  readonly sessionTabPinningReason: PreparedBrowserRun["sessionTabPinningReason"];
  executionPlan: AgentBrowserExecutionPlan;
  livePageVerified: boolean;
  priorSessionTabTarget: SessionTabTarget | undefined;
  priorSessionTabTargetUnknown: true | undefined;
}

export interface PreparedCommand {
  commandTokens: string[];
  compatibilityWorkaround: CompatibilityWorkaround | undefined;
  redactedEffectiveArgs: string[];
  redactedRecoveryHint: PreparedBrowserRun["redactedRecoveryHint"];
  resolvedSemanticActionRefSnapshot: SessionRefSnapshot | undefined;
  semanticActionVisibleRefResolution: SemanticActionVisibleRefResolution | undefined;
  statePatch: BrowserRunStatePatch;
}

export interface PreparedCommandContext {
  command: PreparedCommand;
  prep: SessionPreparation;
}

export function buildScopedExecutionPlan(
  scope: PrepareScope,
  args: string[],
): AgentBrowserExecutionPlan {
  const { state } = scope.options;
  return buildExecutionPlan(args, {
    freshSessionName: scope.freshSessionName,
    managedSessionActive: state.managedSessionActive,
    managedSessionCompatibilityWorkaround: state.managedSessionCompatibilityWorkaround,
    managedSessionName: state.managedSessionName,
    managedSessionNamespace: state.managedSessionNamespace,
    sessionMode: scope.sessionMode,
  });
}

export function withValidationError(
  executionPlan: AgentBrowserExecutionPlan,
  validationError: string,
): AgentBrowserExecutionPlan {
  return { ...executionPlan, recoveryHint: undefined, validationError };
}

export function isRestoreDisabled(prep: SessionPreparation): boolean {
  return prep.scope.options.state.managedSessionRestoreState.isDisabled(
    prep.executionPlan.sessionName,
    prep.executionPlan.namespace,
  );
}
