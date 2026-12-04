import { getBooleanFlagValue, isUpstreamEnvFlagEnabled } from "../../../argv-grammar.ts";
import { isCloseCommand } from "../../../command-taxonomy.ts";
import {
  buildOwnedManagedSessionRestoreContext,
  canonicalizeOwnedManagedSessionCloseArgs,
  resolveExplicitAutosaveInterval,
  type OwnedManagedSessionContext,
} from "../../../managed-session-restore.ts";
import {
  getManagedSessionStateAccessValidationError,
  getManagedSessionTargetAccessValidationError,
} from "../../../managed-session-state-policy.ts";
import {
  canUseHeadlessCompatibilityUserAgent,
  getDefaultHeadlessCompatUserAgent,
} from "../../../runtime.ts";
import {
  acquireOwnedManagedSessionDaemonPolicy,
  getRunningHeadedAutosavePolicyChangeError,
} from "../managed-session-daemon-policy.ts";
import { getSessionContextKey } from "../session-state.ts";
import type {
  AgentBrowserExecutionPlan,
  OwnedManagedSessionReference,
  PreparedAgentBrowserArgs,
} from "../types.ts";
import {
  buildScopedExecutionPlan,
  withValidationError,
  type PlannedExecution,
  type PrepareScope,
} from "./prepare-scope.ts";

interface SessionOwnership {
  offCurrentCompatibilityUpgrade: boolean;
  offCurrentLaunchScopedFlags: string[];
  recordedOwnedSession: OwnedManagedSessionReference | undefined;
  targetsCurrentManagedSession: boolean;
  targetsOffCurrentOwnedSession: boolean;
}

interface HeadedAutosavePolicy {
  headedManagedAutosaveDisabled: boolean;
  headedManagedAutosaveInterval: string | undefined;
}

interface CompatibilityUserAgent {
  applied: boolean;
  userAgent: string | undefined;
}

function idleTimeoutMismatch(args: string[], configuredValue: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token !== "--idle-timeout" && !token.startsWith("--idle-timeout=")) continue;
    const requestedToken = token.includes("=")
      ? token.slice(token.indexOf("=") + 1)
      : args[++index];
    if (
      !requestedToken ||
      !/^\d+$/.test(requestedToken) ||
      Number(requestedToken) === Number(configuredValue)
    )
      continue;
    return `--idle-timeout ${requestedToken} conflicts with this Pi process's managed-session idle timeout (${configuredValue} ms). Restart Pi with PI_AGENT_BROWSER_IMPLICIT_SESSION_IDLE_TIMEOUT_MS=${requestedToken} and omit --idle-timeout; changing the launch value for one call can restart the upstream browser and discard the active tab.`;
  }
  return undefined;
}

async function buildInitialExecutionPlan(
  scope: PrepareScope,
  preparedArgs: PreparedAgentBrowserArgs,
): Promise<AgentBrowserExecutionPlan> {
  const { options } = scope;
  const executionPlan = buildScopedExecutionPlan(scope, preparedArgs.args);
  const idleError = idleTimeoutMismatch(preparedArgs.args, options.implicitSessionIdleTimeoutMs);
  const plan = idleError ? withValidationError(executionPlan, idleError) : executionPlan;
  const plannedSessionPageState = options.state.sessionPageState.get(
    getSessionContextKey(plan.sessionName, plan.namespace),
  );
  const managedStateAccessError = await getManagedSessionStateAccessValidationError({
    args: plan.effectiveArgs,
    currentPageUrl: plannedSessionPageState.tabTarget?.url,
    pageUrlUnknown: plannedSessionPageState.tabTargetUnknown === true,
    cwd: options.cwd,
    parentEnv: scope.agentBrowserProcessEnv,
    stdin: scope.runtimeToolStdin,
  });
  return !plan.validationError && managedStateAccessError
    ? withValidationError(plan, managedStateAccessError)
    : plan;
}

function describeSessionOwnership(
  scope: PrepareScope,
  executionPlan: AgentBrowserExecutionPlan,
): SessionOwnership {
  const { state } = scope.options;
  const ownedSessionKey = getSessionContextKey(executionPlan.sessionName, executionPlan.namespace);
  const recordedOwnedSession = ownedSessionKey
    ? state.ownedManagedSessions.get(ownedSessionKey)
    : undefined;
  const targetsCurrentManagedSession =
    state.managedSessionActive &&
    ownedSessionKey ===
      getSessionContextKey(state.managedSessionName, state.managedSessionNamespace);
  const targetsOffCurrentOwnedSession =
    recordedOwnedSession !== undefined && !targetsCurrentManagedSession;
  return {
    offCurrentCompatibilityUpgrade:
      targetsOffCurrentOwnedSession &&
      executionPlan.compatibilityWorkaround !== undefined &&
      recordedOwnedSession.compatibilityWorkaround === undefined,
    offCurrentLaunchScopedFlags: targetsOffCurrentOwnedSession
      ? executionPlan.startupScopedFlags.filter((flag) => flag !== "--namespace")
      : [],
    recordedOwnedSession,
    targetsCurrentManagedSession,
    targetsOffCurrentOwnedSession,
  };
}

function withoutUserAgentFlag(effectiveArgs: string[]): string[] {
  const userAgentIndex = effectiveArgs.indexOf("--user-agent");
  if (userAgentIndex < 0) return effectiveArgs;
  return [...effectiveArgs.slice(0, userAgentIndex), ...effectiveArgs.slice(userAgentIndex + 2)];
}

function adoptOffCurrentCompatibility(
  scope: PrepareScope,
  executionPlan: AgentBrowserExecutionPlan,
  preparedArgs: PreparedAgentBrowserArgs,
  ownership: SessionOwnership,
): AgentBrowserExecutionPlan {
  if (
    !ownership.targetsOffCurrentOwnedSession ||
    !canUseHeadlessCompatibilityUserAgent(preparedArgs.args, scope.agentBrowserProcessEnv)
  )
    return executionPlan;
  const compatibilityWorkaround =
    executionPlan.compatibilityWorkaround ??
    ownership.recordedOwnedSession?.compatibilityWorkaround;
  if (!compatibilityWorkaround) return executionPlan;
  return {
    ...executionPlan,
    compatibilityWorkaround,
    effectiveArgs: withoutUserAgentFlag(executionPlan.effectiveArgs),
  };
}

function resolveHeadedAutosavePolicy(
  scope: PrepareScope,
  executionPlan: AgentBrowserExecutionPlan,
  ownership: SessionOwnership,
): HeadedAutosavePolicy & { policyChangeError: string | undefined } {
  const { state } = scope.options;
  const env = scope.agentBrowserProcessEnv;
  const { recordedOwnedSession, targetsCurrentManagedSession } = ownership;
  const retainedHeadedAutosaveDisabled =
    recordedOwnedSession?.headedManagedAutosaveDisabled === true ||
    (targetsCurrentManagedSession && state.managedSessionHeadedAutosaveDisabled === true);
  const retainedHeadedAutosaveInterval =
    recordedOwnedSession?.headedManagedAutosaveInterval ??
    (targetsCurrentManagedSession ? state.managedSessionHeadedAutosaveInterval : undefined);
  const explicitAutosaveInterval = resolveExplicitAutosaveInterval(
    env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS,
  );
  const policyChangeError = getRunningHeadedAutosavePolicyChangeError(
    retainedHeadedAutosaveInterval,
    isCloseCommand(executionPlan.commandInfo.command),
  );
  const headedLaunch =
    getBooleanFlagValue(executionPlan.effectiveArgs, "--headed") ??
    isUpstreamEnvFlagEnabled(env.AGENT_BROWSER_HEADED);
  const launchedInterval = headedLaunch ? (explicitAutosaveInterval ?? "0") : undefined;
  return {
    headedManagedAutosaveDisabled:
      retainedHeadedAutosaveDisabled || (explicitAutosaveInterval === undefined && headedLaunch),
    headedManagedAutosaveInterval: retainedHeadedAutosaveInterval ?? launchedInterval,
    policyChangeError,
  };
}

function resolveCompatibilityUserAgent(
  executionPlan: AgentBrowserExecutionPlan,
): CompatibilityUserAgent {
  const userAgent = executionPlan.compatibilityWorkaround
    ? getDefaultHeadlessCompatUserAgent()
    : undefined;
  const applied =
    userAgent !== undefined &&
    executionPlan.effectiveArgs.some(
      (token, index) =>
        token === "--user-agent" && executionPlan.effectiveArgs[index + 1] === userAgent,
    );
  return { applied, userAgent };
}

function buildOwnedManagedSession(
  scope: PrepareScope,
  executionPlan: AgentBrowserExecutionPlan,
  ownership: SessionOwnership,
  policies: { autosave: HeadedAutosavePolicy; userAgent: CompatibilityUserAgent },
): Promise<OwnedManagedSessionContext | undefined> {
  const { cwd, state } = scope.options;
  const { autosave, userAgent } = policies;
  return buildOwnedManagedSessionRestoreContext({
    args: executionPlan.effectiveArgs,
    cwd: ownership.recordedOwnedSession?.cwd ?? cwd,
    currentManagedSessionName: state.managedSessionName,
    currentManagedSessionNamespace: state.managedSessionNamespace,
    headedManagedAutosaveDisabled: autosave.headedManagedAutosaveDisabled,
    headedManagedAutosaveInterval: autosave.headedManagedAutosaveInterval,
    managedSessionName: executionPlan.managedSessionName,
    namespace: executionPlan.namespace,
    parentEnv: scope.agentBrowserProcessEnv,
    recordedOwnedSession: ownership.recordedOwnedSession,
    restoreState: state.managedSessionRestoreState,
    sessionName: executionPlan.sessionName,
    stdin: scope.runtimeToolStdin,
    compatibilityUserAgent: userAgent.applied ? userAgent.userAgent : undefined,
    wrapperInjectedUserAgent: userAgent.applied,
  });
}

function offCurrentLaunchFlagsError(flags: string[]): string {
  return `This older wrapper-owned session is already running, so launch-scoped flags ${flags.join(", ")} would replace or be ignored by upstream agent-browser. Close it first, or remove the explicit --session and retry with session_mode: "fresh".`;
}

const OFF_CURRENT_COMPATIBILITY_ERROR =
  'This older wrapper-owned session is already running without the user agent required by this site. Close it first, or remove the explicit --session and retry with session_mode: "fresh".';

function applyReusePolicy(
  executionPlan: AgentBrowserExecutionPlan,
  daemonStatus: string | undefined,
  context: {
    ownedManagedSession: OwnedManagedSessionContext;
    ownership: SessionOwnership;
    userAgent: CompatibilityUserAgent;
  },
): AgentBrowserExecutionPlan {
  const { ownership, userAgent } = context;
  if (daemonStatus === "active" && ownership.offCurrentLaunchScopedFlags.length > 0)
    return withValidationError(
      executionPlan,
      offCurrentLaunchFlagsError(ownership.offCurrentLaunchScopedFlags),
    );
  if (daemonStatus === "active" && ownership.offCurrentCompatibilityUpgrade)
    return withValidationError(executionPlan, OFF_CURRENT_COMPATIBILITY_ERROR);
  if (daemonStatus !== "inactive" || !userAgent.userAgent || userAgent.applied)
    return executionPlan;
  context.ownedManagedSession.compatibilityUserAgent = userAgent.userAgent;
  return {
    ...executionPlan,
    effectiveArgs: ["--user-agent", userAgent.userAgent, ...executionPlan.effectiveArgs],
  };
}

async function acquireManagedSessionPolicy(
  scope: PrepareScope,
  executionPlan: AgentBrowserExecutionPlan,
  context: {
    ownedManagedSession: OwnedManagedSessionContext;
    ownership: SessionOwnership;
    userAgent: CompatibilityUserAgent;
  },
): Promise<AgentBrowserExecutionPlan> {
  const { cwd, signal, state } = scope.options;
  const closeCommand = isCloseCommand(executionPlan.commandInfo.command);
  const policy = await acquireOwnedManagedSessionDaemonPolicy({
    context: context.ownedManagedSession,
    mode: closeCommand ? "close" : "reuse",
    signal,
  });
  scope.managedSessionPolicyLock = policy.lock;
  if (policy.error) return withValidationError(executionPlan, policy.error);
  if (!closeCommand) return applyReusePolicy(executionPlan, policy.daemonStatus, context);
  if (!scope.managedSessionPolicyLock) return executionPlan;
  return {
    ...executionPlan,
    effectiveArgs: canonicalizeOwnedManagedSessionCloseArgs(
      {
        args: executionPlan.effectiveArgs,
        cwd,
        ownedManagedSession: true,
        restoreState: state.managedSessionRestoreState,
      },
      true,
    ),
  };
}

function withPolicyError(
  executionPlan: AgentBrowserExecutionPlan,
  error: string | undefined,
): AgentBrowserExecutionPlan {
  return !executionPlan.validationError && error
    ? withValidationError(executionPlan, error)
    : executionPlan;
}

export async function planExecution(
  scope: PrepareScope,
  preparedArgs: PreparedAgentBrowserArgs,
): Promise<PlannedExecution> {
  const initialPlan = await buildInitialExecutionPlan(scope, preparedArgs);
  const ownership = describeSessionOwnership(scope, initialPlan);
  const compatiblePlan = adoptOffCurrentCompatibility(scope, initialPlan, preparedArgs, ownership);
  const autosave = resolveHeadedAutosavePolicy(scope, compatiblePlan, ownership);
  let executionPlan = withPolicyError(compatiblePlan, autosave.policyChangeError);
  const userAgent = resolveCompatibilityUserAgent(executionPlan);
  const ownedManagedSession = await buildOwnedManagedSession(scope, executionPlan, ownership, {
    autosave,
    userAgent,
  });
  executionPlan = withPolicyError(
    executionPlan,
    getManagedSessionTargetAccessValidationError(
      executionPlan.effectiveArgs,
      ownedManagedSession !== undefined,
      scope.agentBrowserProcessEnv,
    ),
  );
  if (!executionPlan.validationError && ownedManagedSession)
    executionPlan = await acquireManagedSessionPolicy(scope, executionPlan, {
      ownedManagedSession,
      ownership,
      userAgent,
    });
  return {
    executionPlan,
    ownedManagedSession,
    preparedArgs,
    userRequestedJson: scope.runtimeToolArgs.includes("--json"),
  };
}
