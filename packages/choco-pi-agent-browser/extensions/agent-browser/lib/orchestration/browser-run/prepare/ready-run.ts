import { getAgentBrowserProcessEnvironment } from "../../../process-environment.ts";
import { hasRuntimeType } from "../../../parsing.ts";
import { redactInvocationArgs } from "../../../runtime.ts";
import type { SessionRefSnapshot } from "../../../session-page-state.ts";
import { prepareClickDispatchProbe } from "../click-dispatch.ts";
import { collectScrollPositionSnapshot } from "../diagnostics.ts";
import {
  buildSessionDetailFields,
  extractStringResultField,
  getGuardedRefUsage,
  runSessionCommandData,
} from "../session-state.ts";
import type { PreparedBrowserRun, PrepareBrowserRunResult } from "../types.ts";
import { isRestoreDisabled, type PreparedCommandContext } from "./prepare-scope.ts";
import { getExactSensitiveStdinValues } from "./stdin-contract.ts";
import type { SessionTabPinning } from "./tab-pinning.ts";
import {
  commandTimeoutNeedsActivePageUrl,
  getCommandAwareProcessTimeoutMs,
} from "./wait-timeouts.ts";

const DIALOG_COMMAND_PROCESS_TIMEOUT_MS = 5_000;
const DIALOG_COMMAND_PROCESS_TIMEOUT_ENV = "PI_AGENT_BROWSER_DIALOG_PROCESS_TIMEOUT_MS";
const LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_MS = 8_000;
const LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_ENV =
  "PI_AGENT_BROWSER_DIALOG_TRIGGER_PROCESS_TIMEOUT_MS";
const DIALOG_TRIGGER_TEXT_PATTERN = /\b(?:alert|confirm|dialog|prompt)\b/i;

function getPositiveIntegerEnv(name: string): number | undefined {
  const value = getAgentBrowserProcessEnvironment()[name];
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function getRefIdsFromDirectCommand(commandTokens: string[]): string[] {
  return [...new Set(getGuardedRefUsage(commandTokens))];
}

function commandTextLooksLikeDialogTrigger(
  commandTokens: string[],
  refSnapshot?: SessionRefSnapshot,
): boolean {
  if (commandTokens.some((token) => DIALOG_TRIGGER_TEXT_PATTERN.test(token))) return true;
  for (const refId of getRefIdsFromDirectCommand(commandTokens)) {
    const ref = refSnapshot?.refs?.[refId];
    if (ref && DIALOG_TRIGGER_TEXT_PATTERN.test(`${ref.role} ${ref.name}`)) return true;
  }
  return false;
}

function getDialogAwareProcessTimeoutMs(
  commandTokens: string[],
  refSnapshot?: SessionRefSnapshot,
  stdin?: string,
): number | undefined {
  const command = commandTokens[0];
  if (command === "dialog")
    return (
      getPositiveIntegerEnv(DIALOG_COMMAND_PROCESS_TIMEOUT_ENV) ?? DIALOG_COMMAND_PROCESS_TIMEOUT_MS
    );
  if (
    command === "eval" &&
    hasRuntimeType(stdin, "string") &&
    DIALOG_TRIGGER_TEXT_PATTERN.test(stdin)
  )
    return (
      getPositiveIntegerEnv(LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_ENV) ??
      LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_MS
    );
  if (
    (command === "click" ||
      command === "tap" ||
      (command === "find" && commandTokens.includes("click"))) &&
    commandTextLooksLikeDialogTrigger(commandTokens, refSnapshot)
  )
    return (
      getPositiveIntegerEnv(LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_ENV) ??
      LIKELY_DIALOG_TRIGGER_PROCESS_TIMEOUT_MS
    );
  return undefined;
}

export function buildInvocationPreview(effectiveArgs: string[]): string {
  const preview = effectiveArgs.join(" ");
  return preview.length > 120 ? `${preview.slice(0, 117)}...` : preview;
}

async function readTimeoutPageUrl(
  context: PreparedCommandContext,
  processStdin: string | undefined,
): Promise<string | undefined> {
  const { command, prep } = context;
  const { options } = prep.scope;
  const priorUrl = prep.priorSessionTabTarget?.url;
  const { sessionName } = prep.executionPlan;
  if (
    options.params.timeout_ms !== undefined ||
    priorUrl !== undefined ||
    !sessionName ||
    !commandTimeoutNeedsActivePageUrl(command.commandTokens, processStdin)
  )
    return priorUrl;
  try {
    const data = await runSessionCommandData({
      args: ["get", "url"],
      cwd: options.cwd,
      namespace: prep.executionPlan.namespace,
      sessionName,
      signal: options.signal,
    });
    return extractStringResultField(data, "result") ?? extractStringResultField(data, "url");
  } catch {
    return undefined;
  }
}

async function resolveProcessTimeoutMs(
  context: PreparedCommandContext,
  processStdin: string | undefined,
  promptRefSnapshot: SessionRefSnapshot | undefined,
): Promise<number | undefined> {
  const { commandTokens } = context.command;
  const pageUrl = await readTimeoutPageUrl(context, processStdin);
  return (
    context.prep.scope.options.params.timeout_ms ??
    getDialogAwareProcessTimeoutMs(commandTokens, promptRefSnapshot, processStdin) ??
    getCommandAwareProcessTimeoutMs(commandTokens, processStdin, pageUrl)
  );
}

function shouldProbeScrollNoop(context: PreparedCommandContext): boolean {
  const { command, prep } = context;
  const { executionPlan, scope } = prep;
  const scrollAmount = Number(command.commandTokens.find((token) => /^\d+(?:\.\d+)?$/.test(token)));
  return (
    executionPlan.commandInfo.command === "scroll" &&
    executionPlan.startupScopedFlags.length === 0 &&
    (scope.options.state.managedSessionActive || scope.sessionMode === "fresh") &&
    (!Number.isFinite(scrollAmount) || scrollAmount >= 500)
  );
}

function collectRunScrollPosition(context: PreparedCommandContext) {
  const { executionPlan, scope } = context.prep;
  return collectScrollPositionSnapshot({
    cwd: scope.options.cwd,
    namespace: executionPlan.namespace,
    sessionName: executionPlan.sessionName,
    signal: scope.options.signal,
  });
}

function prepareRunClickDispatchProbe(
  context: PreparedCommandContext,
  pinning: SessionTabPinning,
  promptRefSnapshot: SessionRefSnapshot | undefined,
): Promise<PreparedBrowserRun["clickDispatchProbe"]> {
  const { command, prep } = context;
  const { executionPlan, scope } = prep;
  if (pinning.pinnedBatchUnwrapMode !== undefined || scope.fields.compiledElectron !== undefined)
    return Promise.resolve(undefined);
  return prepareClickDispatchProbe({
    commandTokens: command.commandTokens,
    cwd: scope.options.cwd,
    namespace: executionPlan.namespace,
    refSnapshot: promptRefSnapshot,
    sessionName: executionPlan.sessionName,
    signal: scope.options.signal,
  });
}

function announceRun(
  context: PreparedCommandContext,
  pinning: SessionTabPinning,
  redactedProcessArgs: string[],
): void {
  const { command, prep } = context;
  const { executionPlan, scope } = prep;
  scope.options.onUpdate?.({
    content: [
      {
        type: "text",
        text: `Running agent-browser ${buildInvocationPreview(redactedProcessArgs)}`,
      },
    ],
    details: {
      compatibilityWorkaround: command.compatibilityWorkaround,
      effectiveArgs: redactedProcessArgs,
      sessionMode: scope.sessionMode,
      sessionTabCorrection: pinning.sessionTabCorrection,
      ...buildSessionDetailFields(
        executionPlan.sessionName,
        executionPlan.usedImplicitSession,
        executionPlan.namespace,
        isRestoreDisabled(prep),
      ),
    },
  });
}

function preparedInputFields(context: PreparedCommandContext) {
  const { fields } = context.prep.scope;
  return {
    compiledElectron: fields.compiledElectron,
    compiledJob: fields.compiledJob,
    compiledNetworkSourceLookup: fields.compiledNetworkSourceLookup,
    compiledQaPreset: fields.compiledQaPreset,
    compiledSemanticAction: fields.compiledSemanticAction,
    compiledSourceLookup: fields.compiledSourceLookup,
    redactedArgs: fields.redactedArgs,
    redactedCompiledElectron: fields.redactedCompiledElectron,
    redactedCompiledJob: fields.redactedCompiledJob,
    redactedCompiledNetworkSourceLookup: fields.redactedCompiledNetworkSourceLookup,
    redactedCompiledQaPreset: fields.redactedCompiledQaPreset,
    redactedCompiledSourceLookup: fields.redactedCompiledSourceLookup,
  };
}

function redactedSemanticAction(context: PreparedCommandContext) {
  const redacted = context.prep.scope.fields.redactedCompiledSemanticAction;
  const resolution = context.command.semanticActionVisibleRefResolution;
  if (!resolution || redacted?.action !== "select") return redacted;
  return { ...redacted, args: redactInvocationArgs(resolution.args) };
}

function preparedSessionFields(context: PreparedCommandContext) {
  const { command, prep } = context;
  const { scope } = prep;
  return {
    commandTokens: command.commandTokens,
    compatibilityWorkaround: command.compatibilityWorkaround,
    electronLaunch: scope.electronLaunch,
    exactSensitiveValues: getExactSensitiveStdinValues({
      command: prep.executionPlan.commandInfo.command,
      commandTokens: command.commandTokens,
      stdin: scope.runtimeToolStdin,
    }),
    executionPlan: prep.executionPlan,
    managedSessionPolicyLock: scope.managedSessionPolicyLock,
    ownedManagedSessionContext: prep.planned.ownedManagedSession,
    preparedArgs: prep.planned.preparedArgs,
    priorRefSnapshotState: prep.priorRefSnapshotState,
    priorSessionTabTarget: prep.priorSessionTabTarget,
    priorSessionTabTargetUnknown: prep.priorSessionTabTargetUnknown,
    redactedCompiledSemanticAction: redactedSemanticAction(context),
    redactedEffectiveArgs: command.redactedEffectiveArgs,
    redactedRecoveryHint: command.redactedRecoveryHint,
    resolvedSemanticActionRefSnapshot: command.resolvedSemanticActionRefSnapshot,
    runtimeToolArgs: scope.runtimeToolArgs,
    runtimeToolStdin: scope.runtimeToolStdin,
    sessionMode: scope.sessionMode,
    sessionTabPinningReason: prep.sessionTabPinningReason,
    statePatch: command.statePatch,
    userRequestedJson: prep.planned.userRequestedJson,
  };
}

export async function buildReadyRun(
  context: PreparedCommandContext,
  pinning: SessionTabPinning,
  promptRefSnapshot: SessionRefSnapshot | undefined,
): Promise<PrepareBrowserRunResult> {
  const { processArgs, processStdin } = pinning;
  const clickDispatchProbe = await prepareRunClickDispatchProbe(
    context,
    pinning,
    promptRefSnapshot,
  );
  const processTimeoutMs = await resolveProcessTimeoutMs(context, processStdin, promptRefSnapshot);
  const redactedProcessArgs = redactInvocationArgs(processArgs);
  const probeScrollNoop = shouldProbeScrollNoop(context);
  const scrollPositionBefore = probeScrollNoop
    ? await collectRunScrollPosition(context)
    : undefined;
  announceRun(context, pinning, redactedProcessArgs);
  context.prep.scope.resourcesTransferred = true;
  return {
    kind: "ready",
    prepared: {
      ...preparedInputFields(context),
      ...preparedSessionFields(context),
      clickDispatchProbe,
      includePinnedNavigationSummary: pinning.includePinnedNavigationSummary,
      pinnedBatchUnwrapMode: pinning.pinnedBatchUnwrapMode,
      processArgs,
      processStdin,
      processTimeoutMs,
      redactedProcessArgs,
      scrollPositionBefore,
      sessionTabCorrection: pinning.sessionTabCorrection,
      shouldProbeScrollNoop: probeScrollNoop,
    },
  };
}
