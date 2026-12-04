import { buildAgentBrowserResultCategoryDetails } from "../../../results/categories.ts";
import { applyNamespaceToNextActions } from "../../../results/next-actions.ts";
import { buildSessionAwareStaleRefNextActions } from "../../../results/recovery-next-actions.ts";
import type { SessionRefSnapshot } from "../../../session-page-state.ts";
import { validateQaAttachedPrecondition } from "../diagnostics.ts";
import { findRequestedArtifactCloseViolation } from "../prompt-guards.ts";
import {
  buildSessionDetailFields,
  buildStaleRefPreflight,
  getTraceOwnerGuardMessage,
} from "../session-state.ts";
import type {
  AgentBrowserToolResult,
  PrepareBrowserRunResult,
  StaleRefPreflight,
} from "../types.ts";
import {
  isRestoreDisabled,
  type PreparedCommandContext,
  type SessionPreparation,
} from "./prepare-scope.ts";
import { collectSamePageRefFreshnessPreflight } from "./ref-freshness.ts";
import { validateStdinCommandContract } from "./stdin-contract.ts";

type CategoryOptions = Parameters<typeof buildAgentBrowserResultCategoryDetails>[0];
type FailureCategoryOptions = Pick<
  CategoryOptions,
  "errorText" | "failureCategory" | "tabDrift" | "validationError"
>;

const REF_RECYCLE_NOTE =
  "Any click that rerenders a React list can recycle refs; re-snapshot before the next ref action even without navigation.";

export function failureHead({ command, prep }: PreparedCommandContext) {
  return {
    args: prep.scope.fields.redactedArgs,
    command: prep.executionPlan.commandInfo.command,
    compatibilityWorkaround: command.compatibilityWorkaround,
    effectiveArgs: command.redactedEffectiveArgs,
  };
}

export function failureCategory(
  { command, prep }: PreparedCommandContext,
  options: FailureCategoryOptions,
) {
  return buildAgentBrowserResultCategoryDetails({
    ...options,
    args: command.redactedEffectiveArgs,
    command: prep.executionPlan.commandInfo.command,
    succeeded: false,
  });
}

export function sessionFields({ prep }: PreparedCommandContext) {
  const { executionPlan } = prep;
  return buildSessionDetailFields(
    executionPlan.sessionName,
    executionPlan.usedImplicitSession,
    executionPlan.namespace,
    isRestoreDisabled(prep),
  );
}

export function earlyFailure(
  { command }: PreparedCommandContext,
  text: string,
  details: AgentBrowserToolResult["details"],
): PrepareBrowserRunResult {
  return {
    kind: "early-result",
    statePatch: command.statePatch,
    result: { content: [{ type: "text", text }], details, isError: true },
  };
}

export function buildPlanValidationFailure(
  { command, prep }: PreparedCommandContext,
  validationError: string,
): PrepareBrowserRunResult {
  const { fields, sessionMode } = prep.scope;
  const { executionPlan } = prep;
  return earlyFailure({ command, prep }, validationError, {
    args: fields.redactedArgs,
    compiledElectron: fields.redactedCompiledElectron,
    compiledJob: fields.redactedCompiledJob,
    compiledQaPreset: fields.redactedCompiledQaPreset,
    compiledSourceLookup: fields.redactedCompiledSourceLookup,
    compiledNetworkSourceLookup: fields.redactedCompiledNetworkSourceLookup,
    invalidValueFlag: executionPlan.invalidValueFlag,
    sessionMode,
    sessionRecoveryHint: command.redactedRecoveryHint,
    startupScopedFlags: executionPlan.startupScopedFlags,
    ...buildAgentBrowserResultCategoryDetails({
      args: fields.redactedArgs,
      command: executionPlan.commandInfo.command,
      errorText: validationError,
      succeeded: false,
      validationError,
    }),
    validationError,
  });
}

function buildGuardValidationFailure(
  context: PreparedCommandContext,
  validationError: string,
): PrepareBrowserRunResult {
  return earlyFailure(context, validationError, {
    ...failureHead(context),
    sessionMode: context.prep.scope.sessionMode,
    ...failureCategory(context, { errorText: validationError, validationError }),
    validationError,
    ...sessionFields(context),
  });
}

function staleRefNextActions(prep: SessionPreparation) {
  return applyNamespaceToNextActions(
    buildSessionAwareStaleRefNextActions(prep.executionPlan.sessionName),
    prep.executionPlan.namespace,
  );
}

function buildStaleRefFailure(
  context: PreparedCommandContext,
  staleRefPreflight: StaleRefPreflight,
): PrepareBrowserRunResult {
  return earlyFailure(context, `${staleRefPreflight.message} ${REF_RECYCLE_NOTE}`, {
    ...failureHead(context),
    nextActions: staleRefNextActions(context.prep),
    refIds: staleRefPreflight.refIds,
    refSnapshot: staleRefPreflight.snapshot,
    refSnapshotInvalidation: staleRefPreflight.snapshotInvalidation,
    sessionMode: context.prep.scope.sessionMode,
    ...failureCategory(context, {
      errorText: staleRefPreflight.message,
      failureCategory: "stale-ref",
    }),
    ...sessionFields(context),
  });
}

function buildSamePageRefFailure(
  context: PreparedCommandContext,
  freshness: StaleRefPreflight,
): PrepareBrowserRunResult {
  return earlyFailure(context, `${freshness.message} ${REF_RECYCLE_NOTE}`, {
    ...failureHead(context),
    nextActions: staleRefNextActions(context.prep),
    refIds: freshness.refIds,
    refSnapshot: freshness.snapshot,
    sessionMode: context.prep.scope.sessionMode,
    ...failureCategory(context, { errorText: freshness.message, failureCategory: "stale-ref" }),
    ...sessionFields(context),
  });
}

async function checkRequestedArtifactClose(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  const { options } = context.prep.scope;
  const violation = await findRequestedArtifactCloseViolation({
    artifactManifest: options.state.artifactManifest,
    command: context.prep.executionPlan.commandInfo.command,
    cwd: options.cwd,
    promptPolicy: options.promptPolicy,
  });
  if (!violation) return undefined;
  return earlyFailure(context, violation.message, {
    ...failureHead(context),
    promptGuard: violation,
    sessionMode: context.prep.scope.sessionMode,
    ...failureCategory(context, {
      errorText: violation.message,
      failureCategory: "policy-blocked",
      validationError: violation.message,
    }),
    validationError: violation.message,
    ...sessionFields(context),
  });
}

function checkStaleRefs(context: PreparedCommandContext): PrepareBrowserRunResult | undefined {
  const { command, prep } = context;
  const resolvedSnapshot = command.resolvedSemanticActionRefSnapshot;
  const staleRefPreflight = buildStaleRefPreflight({
    commandTokens: command.commandTokens,
    currentTarget: prep.priorSessionTabTarget,
    refSnapshot: resolvedSnapshot ?? prep.priorRefSnapshotState,
    refSnapshotInvalidation: resolvedSnapshot ? undefined : prep.priorRefSnapshotInvalidation,
    stdin: prep.scope.runtimeToolStdin,
  });
  return staleRefPreflight ? buildStaleRefFailure(context, staleRefPreflight) : undefined;
}

async function checkSamePageRefFreshness(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  const { command, prep } = context;
  const { options } = prep.scope;
  const freshness = await collectSamePageRefFreshnessPreflight({
    commandTokens: command.commandTokens,
    cwd: options.cwd,
    currentTarget: prep.priorSessionTabTarget,
    previousSnapshot: command.resolvedSemanticActionRefSnapshot
      ? undefined
      : prep.priorRefSnapshotState,
    stdin: prep.scope.runtimeToolStdin,
    namespace: prep.executionPlan.namespace,
    sessionName: prep.executionPlan.sessionName,
    signal: options.signal,
  });
  if (!freshness) return undefined;
  if (freshness.snapshot && prep.sessionStateKey)
    options.state.sessionPageState.applyRefSnapshot({
      fallbackTarget: prep.priorSessionTabTarget,
      sessionName: prep.sessionStateKey,
      snapshot: freshness.snapshot,
      update: options.sessionPageStateUpdate,
    });
  return buildSamePageRefFailure(context, freshness);
}

async function checkQaAttachedPrecondition(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  const { prep } = context;
  const { fields, options } = prep.scope;
  if (!fields.compiledQaPreset?.checks.attached) return undefined;
  const precondition = await validateQaAttachedPrecondition({
    cwd: options.cwd,
    namespace: prep.executionPlan.namespace,
    sessionName: prep.executionPlan.sessionName,
    signal: options.signal,
  });
  if (!precondition) return undefined;
  return earlyFailure(context, precondition.error, {
    args: fields.redactedArgs,
    compiledQaPreset: fields.redactedCompiledQaPreset,
    compatibilityWorkaround: context.command.compatibilityWorkaround,
    effectiveArgs: context.command.redactedEffectiveArgs,
    nextActions: applyNamespaceToNextActions(
      precondition.nextActions,
      prep.executionPlan.namespace,
    ),
    sessionMode: prep.scope.sessionMode,
    ...failureCategory(context, {
      errorText: precondition.error,
      validationError: precondition.error,
    }),
    validationError: precondition.error,
    ...sessionFields(context),
  });
}

function checkCommandContract(
  context: PreparedCommandContext,
): PrepareBrowserRunResult | undefined {
  const { command, prep } = context;
  const { commandInfo } = prep.executionPlan;
  const traceOwnerGuardMessage = getTraceOwnerGuardMessage({
    command: commandInfo.command,
    sessionName: prep.sessionStateKey,
    subcommand: commandInfo.subcommand,
    traceOwners: prep.scope.options.state.traceOwners,
  });
  if (traceOwnerGuardMessage) return buildGuardValidationFailure(context, traceOwnerGuardMessage);
  const stdinValidationError = validateStdinCommandContract({
    command: commandInfo.command,
    commandTokens: command.commandTokens,
    stdin: prep.scope.runtimeToolStdin,
  });
  return stdinValidationError
    ? buildGuardValidationFailure(context, stdinValidationError)
    : undefined;
}

export async function runPreflightGuards(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  return (
    checkCommandContract(context) ??
    (await checkRequestedArtifactClose(context)) ??
    checkStaleRefs(context) ??
    (await checkSamePageRefFreshness(context)) ??
    (await checkQaAttachedPrecondition(context))
  );
}

export function resolvePromptRefSnapshot(
  context: PreparedCommandContext,
): SessionRefSnapshot | undefined {
  return context.command.resolvedSemanticActionRefSnapshot ?? context.prep.priorRefSnapshotState;
}
