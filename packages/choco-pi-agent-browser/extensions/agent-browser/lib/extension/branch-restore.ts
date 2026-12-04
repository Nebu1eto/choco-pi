import type { RuntimeValue as OpaqueRuntimeValue } from "@choco-pi/shared/runtime-values";

import {
  extractExplicitNamespace,
  extractExplicitSessionName,
  isAgentBrowserSessionIdentityKeyInNamespace,
  isUpstreamEnvFlagEnabled,
} from "../argv-grammar.ts";
import {
  batchHasSuccessfulCloseAll,
  getSuccessfulBatchCloseLifecycle,
} from "../batch-lifecycle.ts";
import { isCloseAllCommand, isCloseCommand } from "../command-taxonomy.ts";
import { hasLaunchScopedFlagToken } from "../launch-scoped-flags.ts";
import {
  parseAllowedDomainsPolicyFromArgs,
  type AllowedDomainsPolicy,
} from "../navigation-policy.ts";
import { getSessionContextKey } from "../orchestration/browser-run/index.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../parsing.ts";
import { getAgentBrowserProcessEnvironment } from "../process-environment.ts";
import { isSessionArtifactManifest } from "../results/artifact-manifest.ts";
import type { SessionArtifactManifest } from "../results/contracts.ts";
import {
  canUseHeadlessCompatibilityUserAgent,
  extractUpstreamCommandTokens,
  type CompatibilityWorkaround,
} from "../runtime.ts";

export interface ElectronClosedManagedSessionIdentity {
  namespace?: string;
  sessionName: string;
}

function getStringField(
  record: RuntimeRecord<RuntimeValue> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return hasRuntimeType(value, "string") ? value : undefined;
}

function isClosedManagedSessionStep(step: RuntimeValue): step is RuntimeRecord<RuntimeValue> {
  return (
    isRecord(step) &&
    step.resource === "managed-session" &&
    (step.state === "removed" || step.state === "already-gone")
  );
}

export function getCleanupResultClosedManagedSessionIdentities(
  result: OpaqueRuntimeValue,
  fallbackNamespace?: string,
): ElectronClosedManagedSessionIdentity[] {
  if (!isRecord(result) || !isRuntimeArray(result.steps)) return [];
  const identities = new Map<string, ElectronClosedManagedSessionIdentity>();
  const record = isRecord(result.record) ? result.record : undefined;
  for (const step of result.steps.filter(isClosedManagedSessionStep)) {
    const sessionName =
      getStringField(step, "sessionName") ?? getStringField(record, "sessionName");
    if (!sessionName) continue;
    const namespace =
      getStringField(step, "namespace") ?? getStringField(record, "namespace") ?? fallbackNamespace;
    identities.set(getSessionContextKey(sessionName, namespace) ?? sessionName, {
      namespace,
      sessionName,
    });
  }
  return [...identities.values()];
}

export function getCleanupResultsClosedManagedSessionIdentities(
  cleanupResults: unknown[],
  fallbackNamespace?: string,
): ElectronClosedManagedSessionIdentity[] {
  const identities = new Map<string, ElectronClosedManagedSessionIdentity>();
  for (const result of cleanupResults) {
    for (const identity of getCleanupResultClosedManagedSessionIdentities(
      result,
      fallbackNamespace,
    )) {
      identities.set(
        getSessionContextKey(identity.sessionName, identity.namespace) ?? identity.sessionName,
        identity,
      );
    }
  }
  return [...identities.values()];
}

export function getManagedSessionOutcome(
  details: RuntimeRecord<RuntimeValue>,
): RuntimeRecord<RuntimeValue> | undefined {
  return isRecord(details.managedSessionOutcome) ? details.managedSessionOutcome : undefined;
}

export function getSuccessfulToolResult(
  details: RuntimeRecord<RuntimeValue>,
  message: RuntimeRecord<RuntimeValue>,
): boolean {
  const messageIsError = hasRuntimeType(message.isError, "boolean") ? message.isError : undefined;
  const exitCode = hasRuntimeType(details.exitCode, "number") ? details.exitCode : undefined;
  return messageIsError === undefined ? exitCode === undefined || exitCode === 0 : !messageIsError;
}

export function restoreArtifactManifestFromBranch(
  branch: unknown[],
): SessionArtifactManifest | undefined {
  let restoredManifest: SessionArtifactManifest | undefined;
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== "message") continue;
    const message = isRecord(entry.message) ? entry.message : undefined;
    if (message?.toolName !== "agent_browser") continue;
    const details = isRecord(message.details) ? message.details : undefined;
    if (
      isSessionArtifactManifest(details?.artifactManifest) &&
      (!restoredManifest || details.artifactManifest.updatedAtMs >= restoredManifest.updatedAtMs)
    ) {
      restoredManifest = details.artifactManifest;
    }
  }
  return restoredManifest;
}

export function getRecognizedCompatibilityWorkaround(
  value: OpaqueRuntimeValue,
): CompatibilityWorkaround | undefined {
  const workaround = isRecord(value) ? value : undefined;
  return (workaround?.id === "chatgpt-headless-user-agent" ||
    workaround?.id === "cloudflare-headless-user-agent") &&
    hasRuntimeType(workaround.reason, "string")
    ? { id: workaround.id, reason: workaround.reason }
    : undefined;
}

export interface AgentBrowserBranchResult {
  details: RuntimeRecord<RuntimeValue>;
  message: RuntimeRecord<RuntimeValue>;
}

function getAgentBrowserBranchResult(
  entry: OpaqueRuntimeValue,
): AgentBrowserBranchResult | undefined {
  if (!isRecord(entry) || entry.type !== "message") return undefined;
  const message = isRecord(entry.message) ? entry.message : undefined;
  if (message?.toolName !== "agent_browser") return undefined;
  const details = isRecord(message.details) ? message.details : undefined;
  return details ? { details, message } : undefined;
}

export function getAgentBrowserBranchResults(
  branch: OpaqueRuntimeValue[],
): AgentBrowserBranchResult[] {
  return branch.flatMap((entry) => {
    const result = getAgentBrowserBranchResult(entry);
    return result ? [result] : [];
  });
}

function getTargetSessionBranchResults(
  branch: OpaqueRuntimeValue[],
  targetKey: string | undefined,
): AgentBrowserBranchResult[] {
  return getAgentBrowserBranchResults(branch).filter(
    ({ details }) =>
      getSessionContextKey(
        getStringField(details, "sessionName"),
        getStringField(details, "namespace"),
      ) === targetKey,
  );
}

function outcomeKeepsTargetActive(
  outcome: RuntimeRecord<RuntimeValue> | undefined,
  targetKey: string | undefined,
): boolean {
  const currentSessionName = getStringField(outcome, "currentSessionName");
  return (
    outcome?.activeAfter === true &&
    currentSessionName !== undefined &&
    getSessionContextKey(currentSessionName, getStringField(outcome, "currentSessionNamespace")) ===
      targetKey
  );
}

function isActiveSessionOutcomeStatus(status: RuntimeValue): boolean {
  return status === "created" || status === "replaced" || status === "unchanged";
}

function isRestorableTargetResult(
  { details, message }: AgentBrowserBranchResult,
  targetKey: string | undefined,
): boolean {
  return (
    getSuccessfulToolResult(details, message) ||
    outcomeKeepsTargetActive(getManagedSessionOutcome(details), targetKey)
  );
}

function workaroundSurvivesFailure(
  details: RuntimeRecord<RuntimeValue>,
  targetKey: string | undefined,
): boolean {
  const outcome = getManagedSessionOutcome(details);
  return (
    outcomeKeepsTargetActive(outcome, targetKey) && isActiveSessionOutcomeStatus(outcome?.status)
  );
}

export function restoreManagedSessionCompatibilityWorkaroundFromBranch(
  branch: unknown[],
  sessionName: string,
  namespace?: string,
): CompatibilityWorkaround | undefined {
  let restored: CompatibilityWorkaround | undefined;
  const targetKey = getSessionContextKey(sessionName, namespace);
  for (const { details, message } of getTargetSessionBranchResults(branch, targetKey)) {
    const recognizedWorkaround = getRecognizedCompatibilityWorkaround(
      details.compatibilityWorkaround,
    );
    const activeAfterFailure =
      recognizedWorkaround !== undefined && workaroundSurvivesFailure(details, targetKey);
    if (!getSuccessfulToolResult(details, message) && !activeAfterFailure) continue;
    if (recognizedWorkaround) {
      restored = recognizedWorkaround;
    } else if (!canUseHeadlessCompatibilityUserAgent(getToolResultArgs(details))) {
      restored = undefined;
    }
  }
  return restored;
}

export function restoreManagedSessionHeadedAutosaveDisabledFromBranch(
  branch: unknown[],
  sessionName: string,
  namespace?: string,
): boolean {
  let restored = false;
  const targetKey = getSessionContextKey(sessionName, namespace);
  for (const result of getTargetSessionBranchResults(branch, targetKey)) {
    const disabled = result.details.managedSessionHeadedAutosaveDisabled;
    if (isRestorableTargetResult(result, targetKey) && hasRuntimeType(disabled, "boolean")) {
      restored = disabled;
    }
  }
  return restored;
}

export function restoreManagedSessionHeadedAutosaveIntervalFromBranch(
  branch: unknown[],
  sessionName: string,
  namespace?: string,
): string | undefined {
  let restored: string | undefined;
  const targetKey = getSessionContextKey(sessionName, namespace);
  for (const result of getTargetSessionBranchResults(branch, targetKey)) {
    if (!isRestorableTargetResult(result, targetKey)) continue;
    const { details } = result;
    if (hasRuntimeType(details.managedSessionHeadedAutosaveInterval, "string"))
      restored = details.managedSessionHeadedAutosaveInterval;
    else if (details.managedSessionHeadedAutosaveDisabled === true) restored = "0";
  }
  return restored;
}

export function getToolResultArgs(details: RuntimeRecord<RuntimeValue>): string[] {
  if (
    isRuntimeArray(details.args) &&
    details.args.every((arg): arg is string => hasRuntimeType(arg, "string"))
  )
    return details.args;
  if (
    isRuntimeArray(details.effectiveArgs) &&
    details.effectiveArgs.every((arg): arg is string => hasRuntimeType(arg, "string"))
  )
    return details.effectiveArgs;
  return [];
}

export function detailsReportCloseAllApplied(
  details: RuntimeRecord<RuntimeValue>,
  succeeded: boolean,
): boolean {
  const args = getToolResultArgs(details);
  return (
    details.closeAllApplied === true ||
    (succeeded && isCloseAllCommand(extractUpstreamCommandTokens(args))) ||
    batchHasSuccessfulCloseAll(details.batchSteps)
  );
}

export function deleteIdentityKeysInNamespace(
  entries: Set<string> | Map<string, unknown>,
  namespace?: string,
): void {
  for (const key of entries.keys()) {
    if (isAgentBrowserSessionIdentityKeyInNamespace(key, namespace)) entries.delete(key);
  }
}

export function isAttachedBrowserInvocation(
  args: string[],
  env: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
): boolean {
  const autoConnectEnv = env.AGENT_BROWSER_AUTO_CONNECT;
  return (
    extractUpstreamCommandTokens(args)[0] === "connect" ||
    hasLaunchScopedFlagToken(args, "--cdp") ||
    hasLaunchScopedFlagToken(args, "--auto-connect") ||
    env.AGENT_BROWSER_CDP !== undefined ||
    isUpstreamEnvFlagEnabled(autoConnectEnv)
  );
}

function getCleanupClosedSessionKeys(
  details: RuntimeRecord<RuntimeValue>,
  namespace: string | undefined,
): string[] {
  const electron = isRecord(details.electron) ? details.electron : undefined;
  const cleanup = isRecord(electron?.cleanup) ? electron.cleanup : undefined;
  const cleanupResults = isRuntimeArray(cleanup?.results) ? cleanup.results : [];
  return cleanupResults.flatMap((cleanupResult) =>
    getCleanupResultClosedManagedSessionIdentities(cleanupResult, namespace).map(
      (identity) =>
        getSessionContextKey(identity.sessionName, identity.namespace) ?? identity.sessionName,
    ),
  );
}

interface AttachedSessionResultContext {
  args: string[];
  batchCloseLifecycle: ReturnType<typeof getSuccessfulBatchCloseLifecycle>;
  details: RuntimeRecord<RuntimeValue>;
  namespace: string | undefined;
  sessionName: string | undefined;
  succeeded: boolean;
}

function getAttachedSessionResultContext({
  details,
  message,
}: AgentBrowserBranchResult): AttachedSessionResultContext {
  const args = getToolResultArgs(details);
  return {
    args,
    batchCloseLifecycle: getSuccessfulBatchCloseLifecycle(details.batchSteps),
    details,
    namespace: getStringField(details, "namespace") ?? extractExplicitNamespace(args),
    sessionName: getStringField(details, "sessionName") ?? extractExplicitSessionName(args),
    succeeded: getSuccessfulToolResult(details, message),
  };
}

function applyAttachedCloseAll(
  attachedSessionKeys: Set<string>,
  context: AttachedSessionResultContext,
): void {
  const { namespace, sessionName } = context;
  deleteIdentityKeysInNamespace(attachedSessionKeys, namespace);
  if (
    sessionName &&
    context.details.attachedBrowserSession === true &&
    context.batchCloseLifecycle?.endsClosed === false
  ) {
    attachedSessionKeys.add(getSessionContextKey(sessionName, namespace) ?? sessionName);
  }
}

function shouldTrackAttachedSessionResult(context: AttachedSessionResultContext): boolean {
  const retainedFailedAttachment =
    context.details.attachedBrowserSession === true &&
    getManagedSessionOutcome(context.details)?.activeAfter === true;
  return (
    context.succeeded ||
    retainedFailedAttachment ||
    context.batchCloseLifecycle?.endsClosed === true
  );
}

function updateAttachedSessionKey(
  attachedSessionKeys: Set<string>,
  context: AttachedSessionResultContext,
  sessionName: string,
): void {
  const { args, succeeded } = context;
  const sessionKey = getSessionContextKey(sessionName, context.namespace) ?? sessionName;
  const terminalBatchClose = context.batchCloseLifecycle?.endsClosed === true;
  if ((succeeded && isCloseCommand(extractUpstreamCommandTokens(args)[0])) || terminalBatchClose)
    attachedSessionKeys.delete(sessionKey);
  else if (context.details.attachedBrowserSession === true || isAttachedBrowserInvocation(args, {}))
    attachedSessionKeys.add(sessionKey);
}

function applyAttachedSessionResult(
  attachedSessionKeys: Set<string>,
  result: AgentBrowserBranchResult,
): void {
  const context = getAttachedSessionResultContext(result);
  for (const closedKey of getCleanupClosedSessionKeys(context.details, context.namespace)) {
    attachedSessionKeys.delete(closedKey);
  }
  if (detailsReportCloseAllApplied(context.details, context.succeeded)) {
    applyAttachedCloseAll(attachedSessionKeys, context);
    return;
  }
  if (!shouldTrackAttachedSessionResult(context) || !context.sessionName) return;
  updateAttachedSessionKey(attachedSessionKeys, context, context.sessionName);
}

export function restoreAttachedSessionKeysFromBranch(branch: unknown[]): Set<string> {
  const attachedSessionKeys = new Set<string>();
  for (const result of getAgentBrowserBranchResults(branch)) {
    applyAttachedSessionResult(attachedSessionKeys, result);
  }
  return attachedSessionKeys;
}

interface AllowedDomainsResultContext {
  args: string[];
  batchCloseLifecycle: ReturnType<typeof getSuccessfulBatchCloseLifecycle>;
  command: string | undefined;
  details: RuntimeRecord<RuntimeValue>;
  namespace: string | undefined;
  outcome: RuntimeRecord<RuntimeValue> | undefined;
  sessionName: string | undefined;
  succeeded: boolean;
}

function getAllowedDomainsResultContext({
  details,
  message,
}: AgentBrowserBranchResult): AllowedDomainsResultContext {
  const args = getToolResultArgs(details);
  return {
    args,
    batchCloseLifecycle: getSuccessfulBatchCloseLifecycle(details.batchSteps),
    command: getStringField(details, "command") ?? extractUpstreamCommandTokens(args)[0],
    details,
    namespace: getStringField(details, "namespace"),
    outcome: getManagedSessionOutcome(details),
    sessionName: getStringField(details, "sessionName"),
    succeeded: getSuccessfulToolResult(details, message),
  };
}

function deleteSessionPolicy(
  policies: Map<string, AllowedDomainsPolicy>,
  sessionName: string | undefined,
  namespace: string | undefined,
): void {
  if (sessionName) policies.delete(getSessionContextKey(sessionName, namespace) ?? sessionName);
}

function deleteOutcomeClosedPolicies(
  policies: Map<string, AllowedDomainsPolicy>,
  context: AllowedDomainsResultContext,
): void {
  const { namespace, outcome } = context;
  if (outcome?.succeeded !== true) return;
  const attemptedSessionName = getStringField(outcome, "attemptedSessionName");
  const currentSessionName = getStringField(outcome, "currentSessionName");
  if (outcome.status === "closed") {
    deleteSessionPolicy(
      policies,
      attemptedSessionName ?? currentSessionName ?? context.sessionName,
      namespace,
    );
  }
  if (outcome.status === "replaced") {
    deleteSessionPolicy(
      policies,
      getStringField(outcome, "replacedSessionName"),
      getStringField(outcome, "replacedSessionNamespace") ?? namespace,
    );
  }
}

function deleteCommandClosedPolicy(
  policies: Map<string, AllowedDomainsPolicy>,
  context: AllowedDomainsResultContext,
): void {
  if (!(context.succeeded && isCloseCommand(context.command)) && !context.batchCloseLifecycle)
    return;
  deleteSessionPolicy(
    policies,
    extractExplicitSessionName(context.args) ??
      context.sessionName ??
      getStringField(context.outcome, "attemptedSessionName") ??
      getStringField(context.outcome, "currentSessionName"),
    context.namespace,
  );
}

function getRetainedAllowedDomainsPolicy(
  context: AllowedDomainsResultContext,
  sessionKey: string | undefined,
): AllowedDomainsPolicy | undefined {
  const { outcome } = context;
  const outcomeKeepsSessionCurrent =
    outcome?.activeAfter === true &&
    isActiveSessionOutcomeStatus(getStringField(outcome, "status")) &&
    getStringField(outcome, "currentSessionName") === context.sessionName;
  if (!context.succeeded && !outcomeKeepsSessionCurrent) return undefined;
  if (!sessionKey || isCloseCommand(context.command)) return undefined;
  if (context.batchCloseLifecycle?.endsClosed === true) return undefined;
  return parseAllowedDomainsPolicyFromArgs(context.args);
}

function applyAllowedDomainsResult(
  policies: Map<string, AllowedDomainsPolicy>,
  result: AgentBrowserBranchResult,
): void {
  const context = getAllowedDomainsResultContext(result);
  const sessionKey = getSessionContextKey(context.sessionName, context.namespace);
  if (detailsReportCloseAllApplied(context.details, context.succeeded))
    deleteIdentityKeysInNamespace(policies, context.namespace);
  deleteOutcomeClosedPolicies(policies, context);
  deleteCommandClosedPolicy(policies, context);
  for (const closedKey of getCleanupClosedSessionKeys(context.details, context.namespace)) {
    policies.delete(closedKey);
  }
  const policy = getRetainedAllowedDomainsPolicy(context, sessionKey);
  if (policy && sessionKey) policies.set(sessionKey, policy);
}

export function restoreAllowedDomainsBySessionFromBranch(
  branch: unknown[],
): Map<string, AllowedDomainsPolicy> {
  const restoredPolicies = new Map<string, AllowedDomainsPolicy>();
  for (const result of getAgentBrowserBranchResults(branch)) {
    applyAllowedDomainsResult(restoredPolicies, result);
  }
  return restoredPolicies;
}

export interface BranchRestoreQueue {
  run<T>(work: () => Promise<T>): Promise<T>;
}

export interface RestoredBranchSnapshot {
  branch: unknown[];
  cwd: string;
}

export async function runBranchRestoreForGeneration<T>(options: {
  artifactQueue: BranchRestoreQueue;
  generation: number;
  isCurrent: (generation: number) => boolean;
  managedSessionQueue: BranchRestoreQueue;
  recover: (restored: T, isCurrent: () => boolean) => Promise<void>;
  restore: () => T;
  waitForActiveScripts: () => Promise<void>;
}): Promise<void> {
  await options.waitForActiveScripts();
  if (!options.isCurrent(options.generation)) return;
  await options.artifactQueue.run(async () => {
    if (!options.isCurrent(options.generation)) return;
    await options.managedSessionQueue.run(async () => {
      if (!options.isCurrent(options.generation)) return;
      const restored = options.restore();
      if (!options.isCurrent(options.generation)) return;
      await options.recover(restored, () => options.isCurrent(options.generation));
    });
  });
}
