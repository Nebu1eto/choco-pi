import { applyNamespaceToNextActions } from "../../../results/next-actions.ts";
import { buildSessionTabRecoveryNextActions } from "../../../results/recovery-next-actions.ts";
import type { OpenResultTabCorrection } from "../../../runtime.ts";
import type { SessionRefSnapshot, SessionTabTarget } from "../../../session-page-state.ts";
import {
  applyOpenResultTabCorrection,
  buildPinnedBatchPlan,
  collectAnySessionTabSelection,
  collectSessionTabSelection,
  getGuardedRefUsage,
  shouldPinSessionTabForCommand,
} from "../session-state.ts";
import type { PinnedBatchPlan, PreparedBrowserRun, PrepareBrowserRunResult } from "../types.ts";
import { earlyFailure, failureCategory, failureHead, sessionFields } from "./preflight-guards.ts";
import type { PreparedCommandContext } from "./prepare-scope.ts";

const TAB_RESELECT_FAILURE =
  "agent-browser could not re-select the intended tab before running the command.";

export interface SessionTabPinning {
  includePinnedNavigationSummary: boolean;
  kind: "pinning";
  pinnedBatchUnwrapMode: PreparedBrowserRun["pinnedBatchUnwrapMode"];
  processArgs: string[];
  processStdin: string | undefined;
  sessionTabCorrection: OpenResultTabCorrection | undefined;
}

interface PinningTarget {
  correction: OpenResultTabCorrection;
  sessionName: string;
  target: SessionTabTarget;
}

function unpinnedCommand(context: PreparedCommandContext): SessionTabPinning {
  const { prep } = context;
  return {
    includePinnedNavigationSummary: false,
    kind: "pinning",
    pinnedBatchUnwrapMode: undefined,
    processArgs: prep.executionPlan.effectiveArgs,
    processStdin: prep.planned.preparedArgs.stdin ?? prep.scope.runtimeToolStdin,
    sessionTabCorrection: undefined,
  };
}

function buildTabDriftFailure(
  context: PreparedCommandContext,
  error: string,
  pinning: PinningTarget,
): PrepareBrowserRunResult {
  const { prep } = context;
  return earlyFailure(context, error, {
    ...failureHead(context),
    sessionMode: prep.scope.sessionMode,
    sessionTabCorrection: pinning.correction,
    ...failureCategory(context, {
      errorText: error,
      failureCategory: "tab-drift",
      tabDrift: true,
      validationError: error,
    }),
    nextActions: applyNamespaceToNextActions(
      buildSessionTabRecoveryNextActions({
        kind: "tab-drift",
        resultCategory: "failure",
        sessionName: pinning.sessionName,
        tabCorrection: pinning.correction,
        target: pinning.target,
      }),
      prep.executionPlan.namespace,
    ),
    validationError: error,
    ...sessionFields(context),
  });
}

function shouldPinSessionTab(context: PreparedCommandContext): boolean {
  const { command, prep } = context;
  return shouldPinSessionTabForCommand({
    command: prep.executionPlan.commandInfo.command,
    commandTokens: command.commandTokens,
    pinningRequired: prep.sessionTabPinningReason !== undefined,
    sessionName: prep.executionPlan.sessionName,
    stdin: prep.scope.runtimeToolStdin,
  });
}

function collectPinningSelection(
  context: PreparedCommandContext,
  target: SessionTabTarget,
  promptRefSnapshot: SessionRefSnapshot | undefined,
): Promise<OpenResultTabCorrection | undefined> {
  const { command, prep } = context;
  const { cwd, signal } = prep.scope.options;
  const usesGuardedRefs =
    promptRefSnapshot !== undefined &&
    getGuardedRefUsage(command.commandTokens, prep.scope.runtimeToolStdin).length > 0;
  const collectTabSelection = usesGuardedRefs
    ? collectAnySessionTabSelection
    : collectSessionTabSelection;
  return collectTabSelection({
    cwd,
    namespace: prep.executionPlan.namespace,
    sessionName: prep.executionPlan.sessionName,
    signal,
    target,
  });
}

async function reselectTabBeforeEval(
  context: PreparedCommandContext,
  pinning: PinningTarget,
): Promise<SessionTabPinning | PrepareBrowserRunResult> {
  const { prep } = context;
  const applied = await applyOpenResultTabCorrection({
    correction: pinning.correction,
    cwd: prep.scope.options.cwd,
    namespace: prep.executionPlan.namespace,
    sessionName: pinning.sessionName,
    signal: prep.scope.options.signal,
  });
  if (!applied) return buildTabDriftFailure(context, TAB_RESELECT_FAILURE, pinning);
  return { ...unpinnedCommand(context), sessionTabCorrection: applied };
}

function buildPinnedProcessArgs(context: PreparedCommandContext, sessionName: string): string[] {
  const { namespace } = context.prep.executionPlan;
  const pinnedBailArgs = context.command.commandTokens.includes("--bail") ? ["--bail"] : [];
  return [
    "--json",
    ...(namespace !== undefined ? ["--namespace", namespace] : []),
    "--session",
    sessionName,
    "batch",
    ...pinnedBailArgs,
  ];
}

function pinnedBatchCommand(
  context: PreparedCommandContext,
  pinning: PinningTarget,
  pinnedBatchPlan: PinnedBatchPlan,
): SessionTabPinning {
  return {
    includePinnedNavigationSummary: pinnedBatchPlan.includeNavigationSummary,
    kind: "pinning",
    pinnedBatchUnwrapMode: pinnedBatchPlan.unwrapMode,
    processArgs: buildPinnedProcessArgs(context, pinning.sessionName),
    processStdin: JSON.stringify(pinnedBatchPlan.steps),
    sessionTabCorrection: pinning.correction,
  };
}

function pinCommandToTab(
  context: PreparedCommandContext,
  pinning: PinningTarget,
): SessionTabPinning | PrepareBrowserRunResult {
  const { command, prep } = context;
  const pinnedBatchPlan = buildPinnedBatchPlan({
    command: prep.executionPlan.commandInfo.command,
    commandTokens: command.commandTokens,
    selectedTab: pinning.correction.selectedTab,
    stdin: prep.scope.runtimeToolStdin,
  });
  if (pinnedBatchPlan && "error" in pinnedBatchPlan)
    return buildTabDriftFailure(context, pinnedBatchPlan.error, pinning);
  if (!pinnedBatchPlan) return unpinnedCommand(context);
  return pinnedBatchCommand(context, pinning, pinnedBatchPlan);
}

export async function pinSessionTab(
  context: PreparedCommandContext,
  promptRefSnapshot: SessionRefSnapshot | undefined,
): Promise<SessionTabPinning | PrepareBrowserRunResult> {
  const { prep } = context;
  const target = prep.priorSessionTabTarget;
  if (!target || !shouldPinSessionTab(context)) return unpinnedCommand(context);
  const correction = await collectPinningSelection(context, target, promptRefSnapshot);
  const { sessionName } = prep.executionPlan;
  if (!correction || !sessionName) return unpinnedCommand(context);
  const pinning: PinningTarget = { correction, sessionName, target };
  if (
    prep.executionPlan.commandInfo.command === "eval" &&
    prep.scope.runtimeToolStdin !== undefined
  )
    return reselectTabBeforeEval(context, pinning);
  return pinCommandToTab(context, pinning);
}
