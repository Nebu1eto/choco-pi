import { getCompiledSemanticActionSessionPrefix } from "../../../input-modes/semantic-action.ts";
import type { CompiledAgentBrowserSemanticAction } from "../../../input-modes/types.ts";
import {
  getCallerOwnedSessionLivePageVerificationRequirement,
  getManagedSessionStateAccessValidationError,
} from "../../../managed-session-state-policy.ts";
import { resolveVisibleRefActionFromSnapshot } from "../../../results/selector-recovery.ts";
import { extractUpstreamCommandTokens, redactInvocationArgs } from "../../../runtime.ts";
import type { SessionRefSnapshot } from "../../../session-page-state.ts";
import { redactRecoveryHint } from "../final-result.ts";
import {
  buildStaleRefPreflight,
  extractStringResultField,
  getSessionContextKey,
  runSessionCommandData,
} from "../session-state.ts";
import type { BrowserRunStatePatch, SemanticActionVisibleRefResolution } from "../types.ts";
import {
  buildScopedExecutionPlan,
  withValidationError,
  type PlannedExecution,
  type PreparedCommand,
  type PrepareScope,
  type SessionPreparation,
} from "./prepare-scope.ts";
import { validateStdinCommandContract } from "./stdin-contract.ts";

interface LivePageRequest {
  args: string[];
  requirement?: string;
  stdin?: string;
}

const SELECT_LOCATOR_FRESH_ERROR =
  "semantic_action select with locator cannot resolve a current @ref in session_mode fresh. Open the page first, then reuse that session, or pass selector plus value/values.";
const SELECT_LOCATOR_AMBIGUOUS_ERROR =
  "semantic_action select with locator could not resolve to exactly one current visible combobox/listbox ref. Run snapshot -i and retry with selector or a more specific role/name.";
const SELECT_LOCATOR_NO_SESSION_ERROR =
  "semantic_action select with locator requires an active browser session so the wrapper can resolve a current @ref; open a page first or pass selector plus value/values.";

export function canResolveSemanticVisibleRef(
  compiled: CompiledAgentBrowserSemanticAction | undefined,
): compiled is CompiledAgentBrowserSemanticAction {
  if (!compiled?.locator) return false;
  if (compiled.action === "select") return true;
  return compiled.locator === "role" && ["check", "click", "fill"].includes(compiled.action);
}

function requiresResolvedSemanticVisibleRef(
  compiled: CompiledAgentBrowserSemanticAction | undefined,
): boolean {
  return compiled?.action === "select" && compiled.locator !== undefined;
}

function resolveSemanticActionVisibleRefArgsFromSnapshot(
  compiled: CompiledAgentBrowserSemanticAction | undefined,
  snapshotData: Awaited<ReturnType<typeof runSessionCommandData>>,
): SemanticActionVisibleRefResolution | undefined {
  if (!canResolveSemanticVisibleRef(compiled)) return undefined;
  const resolution = resolveVisibleRefActionFromSnapshot({
    allowFill: true,
    compiledAction: compiled,
    snapshotData,
  });
  if (!resolution) return undefined;
  return {
    args: [...getCompiledSemanticActionSessionPrefix(compiled), ...resolution.args],
    snapshot: resolution.snapshot,
  };
}

export async function resolveSemanticActionVisibleRefArgs(options: {
  compiled: CompiledAgentBrowserSemanticAction | undefined;
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<SemanticActionVisibleRefResolution | undefined> {
  if (!options.compiled || !options.sessionName) return undefined;
  const snapshotData = await runSessionCommandData({
    args: ["snapshot", "-i"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  return resolveSemanticActionVisibleRefArgsFromSnapshot(options.compiled, snapshotData);
}

export function beginSessionPreparation(
  scope: PrepareScope,
  planned: PlannedExecution,
): SessionPreparation {
  const { executionPlan } = planned;
  const sessionStateKey = getSessionContextKey(executionPlan.sessionName, executionPlan.namespace);
  const priorSessionPageState = scope.options.state.sessionPageState.get(sessionStateKey);
  return {
    executionPlan,
    livePageVerified: false,
    planned,
    priorRefSnapshotInvalidation: priorSessionPageState.refSnapshotInvalidation,
    priorRefSnapshotState: priorSessionPageState.refSnapshot,
    priorSessionTabTarget: priorSessionPageState.tabTarget,
    priorSessionTabTargetUnknown: priorSessionPageState.tabTargetUnknown,
    scope,
    sessionStateKey,
    sessionTabPinningReason: priorSessionPageState.pinningReason,
  };
}

function isCallerOwnedExplicitSession(prep: SessionPreparation): boolean {
  const { executionPlan } = prep;
  return (
    executionPlan.sessionName !== undefined &&
    !executionPlan.usedImplicitSession &&
    prep.planned.ownedManagedSession === undefined
  );
}

function requiresLivePageVerification(prep: SessionPreparation): boolean {
  return (
    isCallerOwnedExplicitSession(prep) || prep.scope.options.preserveAttachedBrowserSession === true
  );
}

async function readLivePageUrl(prep: SessionPreparation, sessionName: string) {
  const { cwd, signal } = prep.scope.options;
  try {
    const liveUrlData = await runSessionCommandData({
      args: ["get", "url"],
      cwd,
      namespace: prep.executionPlan.namespace,
      sessionName,
      signal,
      throwOnFailure: true,
    });
    return (
      extractStringResultField(liveUrlData, "result") ??
      extractStringResultField(liveUrlData, "url")
    );
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return undefined;
  }
}

async function inspectLivePage(
  prep: SessionPreparation,
  request: LivePageRequest & { requirement: string },
  sessionName: string,
): Promise<{ liveUrl: string } | { rejection: string }> {
  const { options } = prep.scope;
  if (options.establishAttachedBrowserSession) return { rejection: request.requirement };
  const liveUrl = await readLivePageUrl(prep, sessionName);
  if (liveUrl === undefined) return { rejection: request.requirement };
  const livePageValidationError = await getManagedSessionStateAccessValidationError({
    args: request.args,
    currentPageUrl: liveUrl,
    cwd: options.cwd,
    pageUrlUnknown: false,
    parentEnv: prep.scope.agentBrowserProcessEnv,
    stdin: request.stdin,
  });
  return livePageValidationError ? { rejection: livePageValidationError } : { liveUrl };
}

async function verifyLivePage(prep: SessionPreparation, request: LivePageRequest): Promise<void> {
  const { requirement } = request;
  const { sessionName } = prep.executionPlan;
  if (!requirement || !sessionName) return;
  const inspection = await inspectLivePage(prep, { ...request, requirement }, sessionName);
  if ("rejection" in inspection) {
    prep.executionPlan = withValidationError(prep.executionPlan, inspection.rejection);
    return;
  }
  prep.livePageVerified = true;
  prep.priorSessionTabTarget ??= { url: inspection.liveUrl };
  prep.priorSessionTabTargetUnknown = undefined;
}

function hasPotentialLiveSemanticSession(prep: SessionPreparation): boolean {
  const { options } = prep.scope;
  return (
    options.state.managedSessionActive ||
    prep.priorSessionTabTarget !== undefined ||
    isCallerOwnedExplicitSession(prep) ||
    options.preserveAttachedBrowserSession === true
  );
}

function rejectUnresolvedSelectLocator(prep: SessionPreparation, potentialLiveSession: boolean) {
  const freshLocatorError =
    prep.executionPlan.managedSessionName === prep.scope.freshSessionName
      ? SELECT_LOCATOR_FRESH_ERROR
      : undefined;
  const sessionError = potentialLiveSession
    ? SELECT_LOCATOR_AMBIGUOUS_ERROR
    : SELECT_LOCATOR_NO_SESSION_ERROR;
  prep.executionPlan = {
    ...prep.executionPlan,
    validationError: freshLocatorError ?? sessionError,
  };
}

async function resolveSemanticVisibleRef(
  prep: SessionPreparation,
): Promise<SemanticActionVisibleRefResolution | undefined> {
  const { scope } = prep;
  const { cwd, signal } = scope.options;
  const compiled = scope.fields.compiledSemanticAction;
  const potentialLiveSession = hasPotentialLiveSemanticSession(prep);
  const mayResolveSemanticVisibleRef =
    prep.executionPlan.managedSessionName !== scope.freshSessionName &&
    potentialLiveSession &&
    canResolveSemanticVisibleRef(compiled);
  if (
    !prep.executionPlan.validationError &&
    mayResolveSemanticVisibleRef &&
    requiresLivePageVerification(prep)
  )
    await verifyLivePage(prep, {
      args: ["snapshot", "-i"],
      requirement: await getCallerOwnedSessionLivePageVerificationRequirement({
        args: ["snapshot", "-i"],
        cwd,
      }),
    });
  const resolution =
    !prep.executionPlan.validationError && mayResolveSemanticVisibleRef
      ? await resolveSemanticActionVisibleRefArgs({
          compiled,
          cwd,
          namespace: prep.executionPlan.namespace,
          sessionName: prep.executionPlan.sessionName,
          signal,
        })
      : undefined;
  if (
    !prep.executionPlan.validationError &&
    requiresResolvedSemanticVisibleRef(compiled) &&
    !resolution
  )
    rejectUnresolvedSelectLocator(prep, potentialLiveSession);
  if (resolution) prep.executionPlan = buildScopedExecutionPlan(scope, resolution.args);
  return resolution;
}

function resolveSemanticRefSnapshot(
  prep: SessionPreparation,
  resolution: SemanticActionVisibleRefResolution | undefined,
): SessionRefSnapshot | undefined {
  const snapshot = resolution?.snapshot;
  if (!snapshot) return undefined;
  return { ...snapshot, target: snapshot.target ?? prep.priorSessionTabTarget };
}

function isLivePageAccessEligible(
  prep: SessionPreparation,
  commandTokens: string[],
  resolvedSemanticActionRefSnapshot: SessionRefSnapshot | undefined,
): boolean {
  const stdin = prep.scope.runtimeToolStdin;
  const preLiveStaleRefPreflight = buildStaleRefPreflight({
    commandTokens,
    currentTarget: prep.priorSessionTabTarget,
    refSnapshot: resolvedSemanticActionRefSnapshot ?? prep.priorRefSnapshotState,
    refSnapshotInvalidation: resolvedSemanticActionRefSnapshot
      ? undefined
      : prep.priorRefSnapshotInvalidation,
    stdin,
  });
  return (
    !prep.executionPlan.validationError &&
    preLiveStaleRefPreflight === undefined &&
    validateStdinCommandContract({
      command: prep.executionPlan.commandInfo.command,
      commandTokens,
      stdin,
    }) === undefined &&
    requiresLivePageVerification(prep)
  );
}

async function verifyCommandLivePage(
  prep: SessionPreparation,
  commandTokens: string[],
  resolvedSemanticActionRefSnapshot: SessionRefSnapshot | undefined,
): Promise<void> {
  const stdin = prep.scope.runtimeToolStdin;
  const eligible = isLivePageAccessEligible(prep, commandTokens, resolvedSemanticActionRefSnapshot);
  const requirement =
    eligible && !prep.livePageVerified
      ? await getCallerOwnedSessionLivePageVerificationRequirement({
          args: prep.executionPlan.effectiveArgs,
          cwd: prep.scope.options.cwd,
          stdin,
        })
      : undefined;
  await verifyLivePage(prep, { args: prep.executionPlan.effectiveArgs, requirement, stdin });
}

function buildFreshSessionStatePatch(prep: SessionPreparation): BrowserRunStatePatch {
  const { scope } = prep;
  return prep.executionPlan.managedSessionName === scope.freshSessionName
    ? { freshSessionOrdinal: scope.freshSessionOrdinal + 1 }
    : {};
}

export async function resolvePreparedCommand(prep: SessionPreparation): Promise<PreparedCommand> {
  const semanticActionVisibleRefResolution = await resolveSemanticVisibleRef(prep);
  const commandTokens = extractUpstreamCommandTokens(
    semanticActionVisibleRefResolution?.args ?? prep.planned.preparedArgs.args,
  );
  const resolvedSemanticActionRefSnapshot = resolveSemanticRefSnapshot(
    prep,
    semanticActionVisibleRefResolution,
  );
  await verifyCommandLivePage(prep, commandTokens, resolvedSemanticActionRefSnapshot);
  const { executionPlan } = prep;
  return {
    commandTokens,
    compatibilityWorkaround: executionPlan.compatibilityWorkaround,
    redactedEffectiveArgs: redactInvocationArgs(executionPlan.effectiveArgs),
    redactedRecoveryHint: redactRecoveryHint(executionPlan.recoveryHint),
    resolvedSemanticActionRefSnapshot,
    semanticActionVisibleRefResolution,
    statePatch: buildFreshSessionStatePatch(prep),
  };
}
