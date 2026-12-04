import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AppBlockedError } from "../app-policy.ts";
import {
  focusEstablishedBy,
  outcomeAfterCheck,
  outcomeAfterObservedValues,
  prepareAction,
  type ActionState,
  type PreparedAction,
} from "../actions.ts";
import { getComputerUseConfig } from "../config.ts";
import type { ActParams, UiAction } from "../contract.ts";
import { noteAfterAct, noteRegionKeyForRef, type WindowNote } from "../note.ts";
import { nodeByRef, type LookResponse, type Outline, type OutlineNode } from "../outline.ts";
import { currentPlatformBackend } from "../platform/index.ts";
import {
  HelperInterruption,
  PlatformCommandError,
  type ComputerUsePlatformBackend,
  type HelperActResult,
  type HelperDestinationFailure,
  type HelperInterruptionState,
  type PlatformActRequest,
  type PlatformRoot as HelperWindow,
} from "../platform/types.ts";
import type { OperationState } from "../state.ts";
import { actionLabel } from "../tool-params.ts";
import { assertNever } from "@choco-pi/shared/exhaustiveness";
import {
  aggregateExecutions,
  batchPreparationError,
  deliveredActionsText,
  destinationFailureOf,
  endedAfterExtendedDelivery,
  keyWindowRefusalOf,
  keyWindowRefusalText,
  endForegroundSection,
  ensurePointIsInLookImage,
  errorEffectPossible,
  executionTraceFromAct,
  helperAct,
  helperActRequest,
  refusalForResult,
  resultErrorEvidence,
  restoreFocusAfterDestinationRefusal,
  restoreFocusAfterGrantedInput,
  stoppedSummary,
} from "./helper-act.ts";
import { buildToolResult, captureCurrentTarget, noteWindowForTarget } from "./observation.ts";
import {
  conditionScopeNode,
  outlineConditionPresent,
  platformRole,
  validateCondition,
  verificationStatus,
} from "./read-wait.ts";
import {
  AUTO_IMAGE_MAX_DIMENSION,
  COMMAND_TIMEOUT_MS,
  currentLookOrThrow,
  detailsConfig,
  executionTrace,
  observationRefreshRequired,
  operationState,
  outlineNodeByRef,
  outlineNodeCenter,
  settleMsForExecution,
  sleep,
  validateStateId,
  wireRefForNode,
  withWindowWriteLock,
} from "./state-store.ts";
import {
  ensureTargetWindowId,
  listWindows,
  nativeWindowRequest,
  resolveCurrentTarget,
} from "./targets.ts";
import type {
  ComputerUseDetails,
  DesktopDispatch,
  DesktopDispatchFailure,
  ExecutionTrace,
  ForegroundRefusal,
  ForegroundSession,
  HelperInterruptionOutcome,
  InterruptedExecutionTrace,
  NativePreparedAction,
  ResolvedTarget,
  TerminalDesktopActionDetails,
  UnverifiedAction,
  ValidatedCondition,
} from "./types.ts";

export function prepareUiAction(
  action: UiAction,
  state: ActionState,
  look: LookResponse,
  headless: boolean,
): PreparedAction {
  return prepareAction(action, state, {
    headless,
    image: look.image,
    node: outlineNodeByRef,
    center: outlineNodeCenter,
    validatePoint: (x, y, label) => {
      ensurePointIsInLookImage(x, y, look, label);
    },
  });
}

export function isKeyboardUiAction(action: UiAction): action is UiAction & {
  action: "typeText" | "keypress";
} {
  return action.action === "typeText" || action.action === "keypress";
}

export function prepareDesktopTransaction(
  actions: UiAction[],
  look: LookResponse,
  headless: boolean,
): NativePreparedAction[] {
  const state: ActionState = { currentFocus: false };
  return actions.map((action, index) => {
    let prepared: PreparedAction;
    try {
      prepared = prepareUiAction(action, state, look, headless);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw batchPreparationError(actions, index, error);
    }
    if (prepared.action === "wait")
      throw new Error("Native action transactions cannot contain wait actions.");
    if (focusEstablishedBy(prepared, headless)) state.currentFocus = true;
    return prepared;
  });
}

export function usesImplicitFocus(prepared: NativePreparedAction[]): boolean {
  return prepared.some(
    (action) =>
      (action.action === "typeText" || action.action === "keypress") && action.implicitFocus,
  );
}

export async function assertImplicitFocusWindow(
  target: ResolvedTarget,
  signal?: AbortSignal,
): Promise<void> {
  const windows = await listWindows(target.pid, signal);
  const isTargetWindow = (window: HelperWindow): boolean =>
    (target.nativeWindowRef !== undefined && window.windowRef === target.nativeWindowRef) ||
    (target.windowId > 0 && window.windowId === target.windowId);
  const focused = windows.filter((window) => window.isFocused);
  const holders = focused.length > 0 ? focused : windows.filter((window) => window.isMain);
  const other = holders.find((window) => !isTargetWindow(window));
  if (!other || holders.some(isTargetWindow)) return;
  throw new Error(
    `Keyboard input without ref goes to ${target.appName}'s focused element, which is in window "${other.title || "(untitled)"}", not this state's window "${target.windowTitle}". Nothing was sent. Pass an @e ref from this state, or observe that window first.`,
  );
}

type BatchBackend = ComputerUsePlatformBackend & {
  actBatch: NonNullable<ComputerUsePlatformBackend["actBatch"]>;
};

function supportsActBatch(backend: ComputerUsePlatformBackend): backend is BatchBackend {
  return backend.actBatch !== undefined;
}

function batchTimeoutMs(prepared: NativePreparedAction[]): number {
  const textLength = prepared.reduce(
    (sum, action) => sum + ("text" in action.params ? action.params.text.length : 0),
    0,
  );
  return Math.max(COMMAND_TIMEOUT_MS, textLength * 25 + 6_000);
}

function batchExecution(
  result: HelperActResult,
  prepared: NativePreparedAction[],
  target: ResolvedTarget,
  requests: PlatformActRequest[],
): ExecutionTrace {
  if (!result.steps || result.steps.length === 0)
    throw new Error("Native action transaction returned no checked steps.");
  const execution = aggregateExecutions(
    result.steps.map((step, index) =>
      nativeBatchStepTrace(step, prepared[index], target, requests[index]?.requestId),
    ),
  );
  const batchTrace = executionTraceFromAct(result, "ax_only");
  execution.outcome = result.outcome;
  execution.performed = result.performed;
  execution.rootDelta = batchTrace.rootDelta;
  execution.stoppedAt = result.stoppedAt ?? execution.stoppedAt;
  execution.frontmostBefore = batchTrace.frontmostBefore;
  execution.frontmostAfter = batchTrace.frontmostAfter;
  return execution;
}

async function dispatchHeadlessBatch(
  backend: BatchBackend,
  prepared: NativePreparedAction[],
  target: ResolvedTarget,
  signal?: AbortSignal,
): Promise<DesktopDispatch> {
  const timeoutMs = batchTimeoutMs(prepared);
  const requests = prepared.map((action) => helperActRequest(target, action, "ax_only", timeoutMs));
  let result: HelperActResult;
  try {
    result = await backend.actBatch(requests, { signal, timeoutMs });
  } catch (error) {
    const first = requests[0];
    if (signal?.aborted || !(error instanceof Error) || !first || !isLookGone(error)) throw error;
    return {
      execution: aggregateExecutions([]),
      failure: { index: 0, error, request: { requestId: first.requestId, policy: "ax_only" } },
    };
  }
  return { execution: batchExecution(result, prepared, target, requests) };
}

interface SequentialContext {
  target: ResolvedTarget;
  headless: boolean;
  session: ForegroundSession;
  signal: AbortSignal | undefined;
}

interface SequentialProgress {
  steps: ExecutionTrace[];
  failure?: DesktopDispatchFailure;
  unfinished?: HelperInterruption;
}

async function actOrRecordFailure(
  context: SequentialContext,
  progress: SequentialProgress,
  index: number,
  action: NativePreparedAction,
): Promise<ExecutionTrace | undefined> {
  const { target, headless, session, signal } = context;
  try {
    return await helperAct(target, action, headless, signal, session);
  } catch (error) {
    if (error instanceof Error) progress.unfinished = unfinishedDelivery(error);
    if (signal?.aborted || !(error instanceof Error)) throw error;
    progress.failure = {
      index,
      error,
      request: session.lastRequest,
      interruption: helperInterruption(error),
    };
    return undefined;
  }
}

function endsTransaction(step: ExecutionTrace): boolean {
  return step.refusal !== undefined || step.outcome === "didnt" || endedAfterExtendedDelivery(step);
}

async function runSequentialActions(
  context: SequentialContext,
  prepared: NativePreparedAction[],
  progress: SequentialProgress,
): Promise<void> {
  for (const [index, action] of prepared.entries()) {
    context.session.lastRequest = undefined;
    const step = await actOrRecordFailure(context, progress, index, action);
    if (!step) return;
    progress.steps.push(step);
    if (endsTransaction(step)) return;
  }
}

async function restoreFocusAfterDispatch(
  execution: ExecutionTrace,
  context: SequentialContext,
  progress: SequentialProgress,
): Promise<void> {
  const { target, session, signal } = context;
  if (progress.unfinished) {
    if (progress.steps.some((step) => step.foregroundGrant === true)) {
      execution.focusRestored = false;
      execution.focusRestoreReason = "delivery_may_continue";
    }
    return;
  }
  const failure = progress.failure;
  const refused =
    failure && !failure.interruption ? destinationFailureOf(failure.error) : undefined;
  if (refused) {
    await restoreFocusAfterDestinationRefusal(execution, target, session, refused, signal);
    return;
  }
  await restoreFocusAfterGrantedInput(execution, target, session, signal);
}

async function dispatchSequentially(
  prepared: NativePreparedAction[],
  target: ResolvedTarget,
  headless: boolean,
  signal?: AbortSignal,
  ctx?: ExtensionContext,
): Promise<DesktopDispatch> {
  const session: ForegroundSession = { ctx, focusCaptured: false };
  const context: SequentialContext = { target, headless, session, signal };
  const progress: SequentialProgress = { steps: [] };
  try {
    await runSequentialActions(context, prepared, progress);
    const execution = aggregateExecutions(progress.steps);
    if (session.section) execution.foregroundSection = session.section.trace;
    await restoreFocusAfterDispatch(execution, context, progress);
    return { execution, failure: progress.failure };
  } finally {
    endForegroundSection(session, progress.unfinished);
  }
}

export async function dispatchUiTransaction(
  prepared: NativePreparedAction[],
  target: ResolvedTarget,
  headless: boolean,
  signal?: AbortSignal,
  ctx?: ExtensionContext,
): Promise<DesktopDispatch> {
  const backend = currentPlatformBackend;
  if (headless && supportsActBatch(backend))
    return dispatchHeadlessBatch(backend, prepared, target, signal);
  return dispatchSequentially(prepared, target, headless, signal, ctx);
}

export function nativeBatchStepTrace(
  step: HelperActResult,
  action: NativePreparedAction | undefined,
  target: ResolvedTarget,
  requestId: string | undefined,
): ExecutionTrace {
  const trace = executionTraceFromAct(step, "ax_only");
  trace.requestId = requestId;
  const keyWindow = keyWindowRefusalOf(step.error?.code, resultErrorEvidence(step.error));
  const keyRefusal = keyWindow && action && refusalForResult(target, action, true, "ax_only", step);
  if (keyRefusal) {
    trace.outcome = "didnt";
    trace.refusal = keyRefusal;
    if (trace.error) trace.error = { ...trace.error, effectPossible: false };
    return trace;
  }
  if (
    step.error?.extendedDelivery === "used" ||
    step.error?.evidence?.extendedDelivery === "used"
  ) {
    trace.outcome = "unknown";
    return trace;
  }
  const refusal = action && refusalForResult(target, action, true, "ax_only", step);
  if (refusal) {
    trace.outcome = "didnt";
    trace.refusal = refusal;
  }
  return trace;
}

function unfinishedDelivery(error: Error): HelperInterruption | undefined {
  if (!("interruption" in error)) return undefined;
  const interruption = error.interruption;
  if (!(interruption instanceof HelperInterruption)) return undefined;
  return TERMINAL_INTERRUPTION_STATES.has(interruption.state) ? undefined : interruption;
}

export const TERMINAL_INTERRUPTION_STATES: ReadonlySet<HelperInterruptionState> = new Set([
  "stopped",
  "completed",
  "refused",
]);

export function unverifiedActions(
  execution: ExecutionTrace,
  actions: UiAction[],
): UnverifiedAction[] {
  if (execution.outcome === "worked") return [];
  const steps = execution.steps;
  return actions.flatMap((action, index) => {
    const outcome = (steps ? steps[index]?.outcome : execution.outcome) ?? "unknown";
    return outcome === "worked" ? [] : [{ index, action, outcome }];
  });
}

export function unverifiedEffectText(unverified: UnverifiedAction[]): string {
  if (unverified.length === 0) return "";
  const listed = unverified
    .map(
      ({ index, action, outcome }) =>
        `action ${index + 1} (${actionLabel(action.action)}: ${outcome})`,
    )
    .join(", ");
  return ` Effect not verified for ${listed}; confirm it in the returned state before reporting success.`;
}

export function extendedDeliveryText(execution: ExecutionTrace): string {
  const steps = execution.steps ?? [execution];
  const used = steps.filter((step) => step.performed?.extendedDelivery === "used").length;
  if (used === 0) return "";
  const ended = steps.findIndex(endedAfterExtendedDelivery);
  const endedText =
    ended < 0
      ? ""
      : ` Action ${ended + 1} ended after the app was told it was active, before its effect could be verified.`;
  return ` Extended background delivery was used for ${used === 1 ? "1 action" : `${used} actions`} (the app was told it was active while the input was sent); an effect that was not verified was not sent again.${endedText}`;
}

export function offSpaceActText(execution: ExecutionTrace): string {
  const steps = execution.steps ?? [execution];
  return steps.some((step) => step.performed?.offSpace === true)
    ? " The target window is on a Space no display shows; the input was sent in the background without switching Spaces, and no discovery activation was used for it."
    : "";
}

export function notSentText(executed: number, total: number): string {
  if (executed >= total) return "";
  const first = executed + 1;
  const range = first === total ? `Action ${total} was` : `Actions ${first}-${total} were`;
  return ` ${range} not sent.`;
}

export function markUnverifiedRegions(
  note: WindowNote | undefined,
  outline: Outline,
  unverified: UnverifiedAction[],
): void {
  if (!note) return;
  for (const { action } of unverified) {
    const ref = action.ref?.trim();
    const key = ref ? noteRegionKeyForRef(outline, ref) : undefined;
    const region = key ? note.regions.find((candidate) => candidate.key === key) : undefined;
    if (!region) continue;
    region.detail =
      region.detail === "acted here"
        ? "acted here; some effects not verified"
        : "effect not verified";
  }
}

export function exactPlatformRootMatchesTarget(
  root: HelperWindow,
  target: ResolvedTarget,
): boolean {
  if (root.pid !== target.pid) return false;
  const nativeRefMatches = Boolean(
    target.nativeWindowRef &&
    (root.rootRef === target.nativeWindowRef || root.windowRef === target.nativeWindowRef),
  );
  const windowIdMatches = target.windowId > 0 && root.windowId === target.windowId;
  return nativeRefMatches || windowIdMatches;
}

export function clearDesktopOperationState(state: OperationState): void {
  state.currentTarget = undefined;
  state.currentCapture = undefined;
  state.currentStateTarget = undefined;
  state.currentLook = undefined;
  state.currentOutline = undefined;
  state.currentNote = undefined;
}

export function terminalTargetDetails(
  target: ResolvedTarget,
): TerminalDesktopActionDetails["target"] {
  return {
    app: target.appName,
    bundleId: target.bundleId,
    pid: target.pid,
    windowTitle: target.windowTitle,
    windowId: target.windowId,
    windowRef: target.windowRef,
    nativeWindowRef: target.nativeWindowRef,
  };
}

async function probeExactRoot(target: ResolvedTarget): Promise<boolean | undefined> {
  let available: boolean | undefined;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const roots = await currentPlatformBackend.listRoots({ pid: target.pid });
      available = roots.some((root) => exactPlatformRootMatchesTarget(root, target));
      if (available) break;
      if (attempt < 2) await sleep(75);
    }
  } catch {
    return available;
  }
  return available;
}

function recordClosedSourceRoot(execution: ExecutionTrace, target: ResolvedTarget): void {
  const deltas = execution.rootDelta ?? [];
  const alreadyRecorded = deltas.some(
    (delta) =>
      delta.change === "closed" &&
      delta.pid === target.pid &&
      (delta.ref === target.windowRef || delta.ref === target.nativeWindowRef),
  );
  if (alreadyRecorded) return;
  execution.rootDelta = [
    ...deltas,
    {
      change: "closed",
      kind: "window",
      ref: target.windowRef,
      title: target.windowTitle,
      pid: target.pid,
      metadata: { source: "post_action_identity_probe" },
    },
  ];
}

function verifyAgainstClosedRoot(
  execution: ExecutionTrace,
  condition: ReturnType<typeof validateCondition>,
): void {
  const verificationStatus = condition.gone ? "verified" : "failed";
  execution.verification = {
    status: verificationStatus,
    text: condition.text,
    role: condition.role,
    value: condition.value,
    gone: condition.gone || undefined,
    timeoutMs: condition.timeoutMs,
  };
  execution.outcome = outcomeAfterCheck(execution.outcome ?? "unknown", verificationStatus);
  if (verificationStatus === "failed") {
    execution.error = {
      code: "postcondition_failed",
      message:
        "The source root closed before the requested presence or value postcondition could be verified.",
    };
  }
}

export async function terminalDesktopActionResult(
  target: ResolvedTarget,
  baseStateId: string,
  execution: ExecutionTrace,
  cause: unknown,
  condition?: ReturnType<typeof validateCondition>,
): Promise<AgentToolResult<TerminalDesktopActionDetails>> {
  const targetClosed = (await probeExactRoot(target)) === false;
  if (targetClosed) recordClosedSourceRoot(execution, target);
  if (targetClosed && condition) verifyAgainstClosedRoot(execution, condition);
  const status = targetClosed ? "target_closed" : "post_action_observation_failed";
  const message = cause instanceof Error ? cause.message : String(cause);
  clearDesktopOperationState(operationState());
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status,
    baseStateId,
    target: terminalTargetDetails(target),
    execution,
    error: { code: status, message },
  };
  const where = `${target.appName} — ${target.windowTitle}`;
  const result = targetClosed
    ? `The action was delivered, and its source root ${where} closed before a successor observation could be captured.`
    : `The action was delivered, but its source root ${where} could not be observed afterward: ${message}`;
  return {
    content: [
      {
        type: "text",
        text: `${result}\nNo successor state was created. Call find_roots, then observe_ui to continue.`,
      },
    ],
    details,
  };
}

function refusalNoEffectText(refusal: ForegroundRefusal, target: ResolvedTarget): string {
  if (refusal.nextStep)
    return `The input was sent to ${target.appName} in the background and produced no observable change; it was not repeated in the foreground in this call.`;
  if (refusal.pidPointerAttempted)
    return "The refused action was posted as background pointer input and produced no observable change.";
  return "The refused action delivered no input.";
}

export function foregroundRequiredResult(
  target: ResolvedTarget,
  baseStateId: string,
  execution: ExecutionTrace,
  refusal: ForegroundRefusal,
): AgentToolResult<TerminalDesktopActionDetails> {
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status: "foreground_required",
    baseStateId,
    target: {
      app: target.appName,
      bundleId: target.bundleId,
      pid: target.pid,
      windowTitle: target.windowTitle,
      windowId: target.windowId,
      windowRef: target.windowRef,
      nativeWindowRef: target.nativeWindowRef,
    },
    execution,
    error: { code: refusal.code, message: refusal.reason },
    config: detailsConfig(),
  };
  if (refusal.nextStep) details.nextStep = refusal.nextStep;
  const step = execution.stoppedAt === undefined ? "" : ` (action ${execution.stoppedAt + 1})`;
  if (refusal.key_window) {
    const earlier =
      execution.stoppedAt !== undefined && execution.stoppedAt > 0
        ? " Earlier actions in this call were delivered."
        : "";
    return {
      content: [
        {
          type: "text",
          text: [
            `foreground_required: ${actionLabel(refusal.action)}${step} in ${target.appName} — ${target.windowTitle} was refused before any key was sent. ${keyWindowRefusalText(refusal.key_window)} It will not be retried automatically.${earlier}`,
            "No foreground grant was requested for it in this call.",
            "Call observe_ui for a fresh state before the next act_ui.",
          ].join("\n"),
        },
      ],
      details,
    };
  }
  const noEffect = refusalNoEffectText(refusal, target);
  const effect = refusal.effectPossible
    ? "The refused action may still have reached the app; observe before continuing."
    : noEffect;
  const prefix =
    execution.stoppedAt !== undefined && execution.stoppedAt > 0
      ? " Earlier actions in this call were delivered."
      : "";
  return {
    content: [
      {
        type: "text",
        text: [
          target.offSpace
            ? `foreground_required: ${actionLabel(refusal.action)}${step} in ${target.appName} — ${target.windowTitle} needs ${refusal.capability}, which background delivery could not provide here, and the window is on a Space no display shows, so foreground delivery is not used for it. It will not be retried automatically.`
            : `foreground_required: ${actionLabel(refusal.action)}${step} in ${target.appName} — ${target.windowTitle} needs ${refusal.capability}, which requires granted foreground delivery. It will not be retried automatically.`,
          `${effect}${prefix}`,
          refusal.grantHint,
          refusal.nextStep
            ? `next step: observe_then_retry — call observe_ui on ${target.appName} — ${target.windowTitle} before acting on it again.`
            : "Call observe_ui for a fresh state before the next act_ui.",
        ].join("\n"),
      },
    ],
    details,
  };
}

const SESSION_CONFLICT_CODES = ["target_busy", "foreground_busy", "key_window_conflict"] as const;
type SessionConflictCode = (typeof SESSION_CONFLICT_CODES)[number];

export function busyCodeOf(error: Error): SessionConflictCode | undefined {
  if (!(error instanceof PlatformCommandError)) return undefined;
  return SESSION_CONFLICT_CODES.find((code) => code === error.code);
}

function sessionConflictHeadline(code: SessionConflictCode, target: ResolvedTarget): string {
  const where = `${target.appName} — ${target.windowTitle}`;
  switch (code) {
    case "target_busy":
      return `target_busy: another computer-use session was acting on ${where} and did not finish within the wait; nothing was sent.`;
    case "foreground_busy":
      return `foreground_busy: another computer-use session held the foreground and did not finish within the wait; nothing was sent to ${where}.`;
    case "key_window_conflict":
      return `key_window_conflict: keyboard input of ${target.appName} goes to another of its windows, not ${where}; no key was sent.`;
  }
  return assertNever(code);
}

export function sessionConflictResult(
  target: ResolvedTarget,
  baseStateId: string,
  dispatched: ExecutionTrace,
  failure: DesktopDispatchFailure,
  code: SessionConflictCode,
): AgentToolResult<TerminalDesktopActionDetails> {
  const failedStep = failedStepTrace(failure);
  const execution = aggregateExecutions([...(dispatched.steps ?? []), failedStep]);
  execution.stoppedAt = failure.index;
  execution.error = failedStep.error;
  execution.focusRestored = dispatched.focusRestored;
  execution.focusRestoreReason = dispatched.focusRestoreReason;
  const nextStep = code === "key_window_conflict" ? "retry_later_or_other_window" : "retry_later";
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status: code,
    baseStateId,
    target: {
      app: target.appName,
      bundleId: target.bundleId,
      pid: target.pid,
      windowTitle: target.windowTitle,
      windowId: target.windowId,
      windowRef: target.windowRef,
      nativeWindowRef: target.nativeWindowRef,
    },
    execution,
    error: { code, message: failure.error.message, inputSent: false, effectPossible: false },
    nextStep,
    config: detailsConfig(),
  };
  const headline = sessionConflictHeadline(code, target);
  const advice =
    code === "key_window_conflict"
      ? "next step: retry_later_or_other_window — another session or the user may be using that window; retry later, or observe and act on the window that has the keyboard focus. The state_id is still usable."
      : "next step: retry_later — the state_id is still usable; retry this act_ui later.";
  return { content: [{ type: "text", text: `${headline}\n${advice}` }], details };
}

export function isLookGone(error: Error): boolean {
  return (
    error instanceof PlatformCommandError &&
    error.code === "stale_look" &&
    !errorEffectPossible(error)
  );
}

export function lookGoneResult(
  target: ResolvedTarget,
  baseStateId: string,
  dispatched: ExecutionTrace,
  failure: DesktopDispatchFailure,
): AgentToolResult<TerminalDesktopActionDetails> {
  const failedStep = failedStepTrace(failure);
  const execution = aggregateExecutions([...(dispatched.steps ?? []), failedStep]);
  execution.stoppedAt = failure.index;
  execution.error = failedStep.error;
  execution.focusRestored = dispatched.focusRestored;
  execution.focusRestoreReason = dispatched.focusRestoreReason;
  if (dispatched.foregroundSection) execution.foregroundSection = dispatched.foregroundSection;
  const { requirement } = observationRefreshRequired(
    "act_ui",
    "stale",
    operationState(),
    baseStateId,
  );
  requirement.cause = { code: "stale_look", message: failure.error.message };
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status: "observation_refresh_required",
    baseStateId,
    target: {
      app: target.appName,
      bundleId: target.bundleId,
      pid: target.pid,
      windowTitle: target.windowTitle,
      windowId: target.windowId,
      windowRef: target.windowRef,
      nativeWindowRef: target.nativeWindowRef,
    },
    execution,
    error: {
      code: "stale_look",
      message: failure.error.message,
      inputSent: false,
      effectPossible: false,
    },
    nextStep: "observe_then_retry",
    refresh: requirement.refresh,
    config: detailsConfig(),
  };
  return { content: [{ type: "text", text: JSON.stringify(requirement) }], details };
}

function interruptionOf(error: Error): HelperInterruption | undefined {
  return "interruption" in error && error.interruption instanceof HelperInterruption
    ? error.interruption
    : undefined;
}

function interruptedOutcome(
  interruption: HelperInterruption,
  effectPossible: boolean,
): InterruptedExecutionTrace["outcome"] {
  if (interruption.state === "stopping") return "partial";
  if (interruption.result?.outcome === "rejected_before_delivery" || !effectPossible)
    return "rejected_before_delivery";
  return "partial";
}

function interruptionReason(interruption: HelperInterruption): InterruptedExecutionTrace["reason"] {
  const reported = interruption.result?.reason;
  if (reported !== undefined) return reported;
  if (interruption.clientTimeout) return "client_timeout";
  if (interruption.connectionLost) return "connection_lost";
  return undefined;
}

export function helperInterruption(error: Error): HelperInterruptionOutcome | undefined {
  const interruption = interruptionOf(error);
  if (!interruption) return undefined;
  const effectPossible = interruption.effectPossible !== false;
  if (interruption.code === "owned_by_other_session") {
    return {
      code: "owned_by_other_session",
      message: error.message,
      execution: { strategy: "act", outcome: "rejected_before_delivery", effectPossible },
    };
  }
  const { result, cancel, state } = interruption;
  const execution: InterruptedExecutionTrace = {
    strategy: "act",
    outcome: interruptedOutcome(interruption, effectPossible),
    effectPossible: state === "stopping" || effectPossible,
    state,
  };
  const stoppedAt = result?.stoppedAt ?? cancel?.stoppedAt;
  if (stoppedAt !== undefined) execution.stoppedAt = stoppedAt;
  const reason = interruptionReason(interruption);
  if (reason) execution.reason = reason;
  if (interruption.reason) execution.stateReason = interruption.reason;
  if (cancel) execution.cancel = cancel;
  return { code: "cancelled", message: error.message, execution };
}

export function cancelledHeadline(execution: InterruptedExecutionTrace): string {
  const at = execution.stoppedAt === undefined ? "" : ` at action ${execution.stoppedAt + 1}`;
  const stopped = `cancelled: the helper stopped this act_ui request (${execution.outcome}${at}).`;
  switch (execution.state) {
    case "stopping":
      return `cancelled: the helper acknowledged the cancel but had not stopped this act_ui request; ${execution.stateReason ?? "delivery may continue until the helper reports stopped"}.`;
    case "completed":
      return "cancelled: the act_ui request completed in the helper before the cancel reached it; its result was not received.";
    case "not_found":
      return "cancelled: the helper had not registered this act_ui request; it refuses the request if it arrives within 60 s.";
    case "unacknowledged":
      return "cancelled: the helper did not acknowledge the cancel; whether this act_ui request is still delivering is unknown.";
    case "refused":
    case "stopped":
    case undefined:
      return stopped;
  }
  return stopped;
}

export function helperInterruptedResult(
  target: ResolvedTarget,
  baseStateId: string,
  interruption: HelperInterruptionOutcome,
  delivered?: { index: number; execution: ExecutionTrace },
): AgentToolResult<TerminalDesktopActionDetails> {
  const { code, message } = interruption;
  const execution: InterruptedExecutionTrace = delivered
    ? {
        ...interruption.execution,
        outcome: "partial",
        effectPossible: true,
        stoppedAt: delivered.index,
        steps: delivered.execution.steps,
        focusRestored: delivered.execution.focusRestored,
        focusRestoreReason: delivered.execution.focusRestoreReason,
      }
    : interruption.execution;
  if (execution.effectPossible) clearDesktopOperationState(operationState());
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status: code,
    baseStateId,
    target: {
      app: target.appName,
      bundleId: target.bundleId,
      pid: target.pid,
      windowTitle: target.windowTitle,
      windowId: target.windowId,
      windowRef: target.windowRef,
      nativeWindowRef: target.nativeWindowRef,
    },
    execution,
    error: { code, message },
    config: detailsConfig(),
  };
  const ownership = delivered
    ? `owned_by_other_session: the computer-use helper refused this session (a helper that admits one session at a time is held by another session, or another generation of this session holds it); it refused action ${delivered.index + 1} on ${target.appName} — ${target.windowTitle}.`
    : `owned_by_other_session: the computer-use helper refused this session (a helper that admits one session at a time is held by another session, or another generation of this session holds it); ${target.appName} — ${target.windowTitle} was not touched by this request.`;
  const headline = code === "owned_by_other_session" ? ownership : cancelledHeadline(execution);
  return {
    content: [
      { type: "text", text: `${headline}\n${interruptedEffectText(execution, delivered)}` },
    ],
    details,
  };
}

export function interruptedEffectText(
  execution: InterruptedExecutionTrace,
  delivered: { index: number } | undefined,
): string {
  if (delivered)
    return `${deliveredActionsText(delivered.index)} before the interruption; call observe_ui before continuing.`;
  if (execution.effectPossible)
    return "Some input may already have reached the app; call observe_ui before continuing.";
  return "The helper reported that this request delivered no input. Earlier actions in the same call may have been delivered.";
}

export function refusalMayHaveChangedUi(
  execution: ExecutionTrace,
  refusal: ForegroundRefusal,
): boolean {
  return (
    (execution.stoppedAt ?? 0) > 0 ||
    refusal.effectPossible ||
    refusal.pidPointerAttempted === true ||
    execution.retryDeferred === true
  );
}

function failedStepCode(error: Error): string {
  if (error instanceof PlatformCommandError && error.code !== undefined) return error.code;
  if (error instanceof AppBlockedError && error.code !== undefined) return error.code;
  return "action_failed";
}

function applyDeliveryEvidence(
  traceError: NonNullable<ExecutionTrace["error"]>,
  error: Error,
  destination: HelperDestinationFailure | undefined,
): void {
  if (!destination) {
    if (error instanceof PlatformCommandError && error.inputSent !== undefined)
      traceError.inputSent = error.inputSent;
    return;
  }
  traceError.inputSent = destination.inputSent;
  if (destination.activationAttempted !== undefined)
    traceError.activationAttempted = destination.activationAttempted;
  if (destination.charactersSent !== undefined)
    traceError.charactersSent = destination.charactersSent;
  if (destination.reason !== undefined) traceError.destinationReason = destination.reason;
}

export function failedStepTrace(failure: DesktopDispatchFailure): ExecutionTrace {
  const effectPossible = errorEffectPossible(failure.error);
  const code = failedStepCode(failure.error);
  const destination = destinationFailureOf(failure.error);
  const error: NonNullable<ExecutionTrace["error"]> = {
    code,
    message: failure.error.message,
    effectPossible,
  };
  applyDeliveryEvidence(error, failure.error, destination);
  return executionTrace("act", "default", {
    outcome: effectPossible && destination?.inputSent !== false ? "unknown" : "didnt",
    error,
    deliveryPolicy: failure.request?.policy,
    requestId: failure.request?.requestId,
  });
}

export function foregroundNotAcquiredResult(
  target: ResolvedTarget,
  baseStateId: string,
  dispatched: ExecutionTrace,
  failure: DesktopDispatchFailure,
  actions: UiAction[],
): AgentToolResult<TerminalDesktopActionDetails> {
  const failedStep = failedStepTrace(failure);
  const execution = aggregateExecutions([...(dispatched.steps ?? []), failedStep]);
  execution.stoppedAt = failure.index;
  execution.error = failedStep.error;
  execution.focusRestored = dispatched.focusRestored;
  execution.focusRestoreReason = dispatched.focusRestoreReason;
  const effectPossible = failedStep.error?.effectPossible === true;
  if (effectPossible) clearDesktopOperationState(operationState());
  const code = failedStep.error?.code ?? "foreground_not_acquired";
  const details: TerminalDesktopActionDetails = {
    tool: "act_ui",
    status: "foreground_not_acquired",
    baseStateId,
    target: {
      app: target.appName,
      bundleId: target.bundleId,
      pid: target.pid,
      windowTitle: target.windowTitle,
      windowId: target.windowId,
      windowRef: target.windowRef,
      nativeWindowRef: target.nativeWindowRef,
    },
    execution,
    error: { code, message: failure.error.message, inputSent: false, effectPossible },
    config: detailsConfig(),
  };
  const failed = `action ${failure.index + 1} (${actionLabel(actions[failure.index]?.action ?? "unknown")})`;
  const restored =
    execution.focusRestored === true
      ? ` ${target.appName} came to the front late, so focus was given back to the previous app.`
      : "";
  const sideEffect = effectPossible
    ? `The helper asked ${target.appName} to activate or raise its window, a side effect that may still bring it to the front.${restored} Call observe_ui for a fresh state before the next act_ui.`
    : "Call observe_ui before the next act_ui.";
  return {
    content: [
      {
        type: "text",
        text: [
          `${code}: no input was sent; the target did not come to the front. ${failed} in ${target.appName} — ${target.windowTitle} was not delivered and will not be retried automatically.`,
          `Helper: ${failure.error.message}`,
          sideEffect,
        ].join("\n"),
      },
    ],
    details,
  };
}

interface DesktopTransaction {
  state: OperationState;
  look: LookResponse;
  baseView: { stateId: string; outline: Outline };
  condition: ValidatedCondition | undefined;
  scopeNode: OutlineNode | undefined;
  headless: boolean;
  prepared: NativePreparedAction[];
  target: ResolvedTarget;
  noteBefore: WindowNote | undefined;
  actions: UiAction[];
  signal: AbortSignal | undefined;
  ctx: ExtensionContext | undefined;
}

type DesktopActResult = AgentToolResult<ComputerUseDetails | TerminalDesktopActionDetails>;

function firstActionFailureResult(
  transaction: DesktopTransaction,
  execution: ExecutionTrace,
  failure: DesktopDispatchFailure,
): DesktopActResult | undefined {
  const { target, baseView, actions } = transaction;
  const busy = busyCodeOf(failure.error);
  if (busy) return sessionConflictResult(target, baseView.stateId, execution, failure, busy);
  if (isLookGone(failure.error))
    return lookGoneResult(target, baseView.stateId, execution, failure);
  const destination = destinationFailureOf(failure.error);
  if (!destination) throw failure.error;
  if (!destination.inputSent)
    return foregroundNotAcquiredResult(target, baseView.stateId, execution, failure, actions);
  return undefined;
}

function earlyDispatchResult(
  transaction: DesktopTransaction,
  dispatched: DesktopDispatch,
): DesktopActResult | undefined {
  const { target, baseView, state } = transaction;
  const { failure, execution } = dispatched;
  if (failure?.interruption)
    return helperInterruptedResult(
      target,
      baseView.stateId,
      failure.interruption,
      failure.index > 0 ? { index: failure.index, execution } : undefined,
    );
  if (failure?.index === 0) {
    const firstFailure = firstActionFailureResult(transaction, execution, failure);
    if (firstFailure) return firstFailure;
  }
  if (!execution.refusal) return undefined;
  if (refusalMayHaveChangedUi(execution, execution.refusal)) clearDesktopOperationState(state);
  return foregroundRequiredResult(target, baseView.stateId, execution, execution.refusal);
}

function withFailedStep(
  execution: ExecutionTrace,
  failure: DesktopDispatchFailure | undefined,
): ExecutionTrace {
  if (!failure) return execution;
  const failedStep = failedStepTrace(failure);
  const merged = aggregateExecutions([...(execution.steps ?? []), failedStep]);
  merged.stoppedAt = failure.index;
  merged.error = failedStep.error;
  merged.focusRestored = execution.focusRestored;
  merged.focusRestoreReason = execution.focusRestoreReason;
  return merged;
}

async function verifyDesktopCondition(
  transaction: DesktopTransaction,
  condition: ValidatedCondition,
  execution: ExecutionTrace,
): Promise<void> {
  const { look, target, scopeNode, signal } = transaction;
  const { text, role, value, scopeExact, gone, timeoutMs } = condition;
  const desiredWasPreexisting = outlineConditionPresent(look.parsedOutline!, condition) !== gone;
  const verification = await currentPlatformBackend.waitFor(
    {
      ...nativeWindowRequest(target),
      lookId: look.parsedOutline!.lookId,
      text,
      role: platformRole(look.parsedOutline!, role),
      value,
      scopeRef: scopeNode ? wireRefForNode(scopeNode) : undefined,
      scopeExact,
      gone,
      timeoutMs,
    },
    { signal, timeoutMs: timeoutMs + 2_000 },
  );
  execution.verification = {
    status: verificationStatus(verification.found, desiredWasPreexisting),
    text,
    role,
    value,
    gone: gone || undefined,
    timeoutMs,
  };
  execution.outcome = outcomeAfterCheck(
    execution.outcome ?? "unknown",
    execution.verification.status,
  );
  if (!verification.found) {
    execution.error = {
      code: "postcondition_failed",
      message: `The action was delivered but its postcondition was not satisfied within ${timeoutMs}ms.`,
    };
  }
}

type DesktopCapture = Awaited<ReturnType<typeof captureCurrentTarget>>;

function applyObservedValues(
  execution: ExecutionTrace,
  executedActions: UiAction[],
  capture: DesktopCapture,
): void {
  const valueWriteOnly = (execution.steps ?? [execution]).some(
    (step) => step.evidence?.valueWriteOnly === true,
  );
  if (valueWriteOnly) return;
  execution.outcome = outcomeAfterObservedValues(
    execution.outcome ?? "unknown",
    executedActions,
    (ref) => nodeByRef(capture.outline, ref)?.value,
  );
}

function updateNoteAfterActions(
  transaction: DesktopTransaction,
  execution: ExecutionTrace,
  executedActions: UiAction[],
  capture: DesktopCapture,
  unverified: UnverifiedAction[],
): void {
  const { state, noteBefore } = transaction;
  const unverifiedIndexes = new Set(unverified.map((entry) => entry.index));
  for (const [index, action] of executedActions.entries()) {
    state.currentNote = noteAfterAct(
      state.currentNote ?? noteBefore,
      unverifiedIndexes.has(index) ? undefined : action.ref,
      capture.outline,
      {
        window: noteWindowForTarget(capture.target, capture.look),
        rootDelta: execution.rootDelta,
      },
    );
  }
  markUnverifiedRegions(state.currentNote, capture.outline, unverified);
}

function desktopActSummary(
  transaction: DesktopTransaction,
  execution: ExecutionTrace,
  executedActions: UiAction[],
  capture: DesktopCapture,
  failure: DesktopDispatchFailure | undefined,
): string {
  const { actions, target } = transaction;
  const stateId = capture.capture.stateId;
  if (failure) return partialSummary(failure, actions, stateId, target);
  const plural = executedActions.length === 1 ? "" : "s";
  return `Executed ${executedActions.length} checked UI action${plural} in ${target.appName} — ${target.windowTitle}. Returned state ${stateId}.`;
}

async function observeAfterDesktopActions(
  transaction: DesktopTransaction,
  execution: ExecutionTrace,
  failure: DesktopDispatchFailure | undefined,
): Promise<DesktopActResult> {
  const { state, actions, condition, target, baseView, signal } = transaction;
  const executedActions = actions.slice(0, execution.actionCount ?? actions.length);
  try {
    if (condition && !failure) await verifyDesktopCondition(transaction, condition, execution);
    else await sleep(settleMsForExecution(execution), signal);
    const capture = await captureCurrentTarget(signal, "auto", AUTO_IMAGE_MAX_DIMENSION, target);
    if (!failure) applyObservedValues(execution, executedActions, capture);
    const unverified = unverifiedActions(execution, executedActions);
    updateNoteAfterActions(transaction, execution, executedActions, capture, unverified);
    const summary = desktopActSummary(transaction, execution, executedActions, capture, failure);
    const notSent = failure ? "" : notSentText(executedActions.length, actions.length);
    const result = await buildToolResult({
      tool: "act_ui",
      summary: `${summary}${unverifiedEffectText(unverified)}${extendedDeliveryText(execution)}${offSpaceActText(execution)}${notSent}`,
      result: capture,
      execution,
      imageMode: state.currentImageMode,
      base: baseView,
    });
    if (failure) result.details.status = "partial";
    return result;
  } catch (error) {
    if (signal?.aborted) {
      clearDesktopOperationState(state);
      throw error;
    }
    return terminalDesktopActionResult(target, baseView.stateId, execution, error, condition);
  }
}

async function commitDesktopTransaction(
  transaction: DesktopTransaction,
): Promise<DesktopActResult> {
  const { prepared, target, headless, signal, ctx, baseView } = transaction;
  let dispatched: DesktopDispatch;
  try {
    dispatched = await dispatchUiTransaction(prepared, target, headless, signal, ctx);
  } catch (error) {
    const interruption =
      signal?.aborted || !(error instanceof Error) ? undefined : helperInterruption(error);
    if (!interruption) throw error;
    return helperInterruptedResult(target, baseView.stateId, interruption);
  }
  const early = earlyDispatchResult(transaction, dispatched);
  if (early) return early;
  const execution = withFailedStep(dispatched.execution, dispatched.failure);
  return observeAfterDesktopActions(transaction, execution, dispatched.failure);
}

export async function performDesktopTransaction(
  params: ActParams,
  actions: UiAction[],
  signal?: AbortSignal,
  ctx?: ExtensionContext,
): Promise<DesktopActResult> {
  const state = operationState();
  state.currentImageMode = "auto";
  validateStateId(params.stateId);
  const look = currentLookOrThrow();
  const baseView = { stateId: state.currentCapture!.stateId, outline: state.currentOutline! };
  const condition = params.expect ? validateCondition(params.expect) : undefined;
  const scopeNode = condition ? conditionScopeNode(look.parsedOutline!, condition) : undefined;
  const headless = getComputerUseConfig().headless;
  const prepared = prepareDesktopTransaction(actions, look, headless);
  const target = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
  const noteBefore = state.currentNote;
  if (usesImplicitFocus(prepared)) await assertImplicitFocusWindow(target, signal);
  const transaction: DesktopTransaction = {
    state,
    look,
    baseView,
    condition,
    scopeNode,
    headless,
    prepared,
    target,
    noteBefore,
    actions,
    signal,
    ctx,
  };
  return withWindowWriteLock(target, async () => commitDesktopTransaction(transaction));
}

export function partialSummary(
  failure: DesktopDispatchFailure,
  actions: UiAction[],
  stateId: string,
  target: ResolvedTarget,
): string {
  return `${stoppedSummary(failure, actions, `${target.appName} — ${target.windowTitle}`, "the app")} Returned state ${stateId}.`;
}
