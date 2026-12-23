import type {
  BeforeAgentStartEvent,
  ContextEvent,
  ExtensionHandler,
  InputEvent,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";

import { continuationGoalIdFromPrompt } from "./prompts.ts";
import {
  applyQueuedGoalProviderContextRewrites,
  extensionQueuedGoalWorkMessageId,
} from "./queued-goal-work.ts";
import {
  isActiveGoalQueuedDetails,
  isCommandResumeQueuedGoalMessage,
} from "./queued-goal-messages.ts";
import { applyStaleQueuedWorkEffects } from "./goal-runtime-event-utils.ts";
import type {
  ContextEventResult,
  GoalRuntimeInputContextHandlerContext,
  MessageStartEvent,
  QueuedGoalWorkMessageIdResolver,
} from "./goal-runtime-event-handler-types.ts";

type HandlerContext = Parameters<ExtensionHandler<InputEvent, InputEventResult>>[1];
type Deps = GoalRuntimeInputContextHandlerContext;

function recordUserInput(
  deps: Deps,
  text: string,
  continuationGoalId: string | null,
  ctx: HandlerContext,
): void {
  const { runtimeState, stateController, continuation } = deps;
  deps.providerLimitAutoResume.clear();
  deps.recoveryRuntime.onUserInput();
  applyStaleQueuedWorkEffects(
    runtimeState.staleQueuedWorkGuard.planUserInputClearAbort().effects,
    ctx,
    deps,
  );
  if (continuationGoalId !== null) {
    continuation.notePassthroughContinuationInput(text);
  }
  const goal = stateController.getGoal();
  runtimeState.userInputs.record(goal, text);
  runtimeState.noActionContinuationRuns = 0;
  if (goal?.status === "paused" && goal.pausedBy === "agent") {
    stateController.resumePausedGoal(ctx);
  }
  deps.status.refreshUi(ctx);
}

function routeExtensionContinuation(deps: Deps, continuationGoalId: string, ctx: HandlerContext) {
  const { runtimeState, stateController, continuation } = deps;
  applyStaleQueuedWorkEffects(
    runtimeState.staleQueuedWorkGuard.planExtensionContinuationClearAbort().effects,
    ctx,
    deps,
  );
  if (stateController.isCurrentActiveGoalId(continuationGoalId)) {
    continuation.markContinuationQueued(continuationGoalId);
    return { action: "continue" } as const;
  }

  continuation.clearContinuationStateFor(continuationGoalId);
  deps.status.refreshUi(ctx);
  return { action: "handled" } as const;
}

function handleInput(deps: Deps, event: InputEvent, ctx: HandlerContext) {
  deps.continuation.clearPassthroughContinuationInput();
  const continuationGoalId = continuationGoalIdFromPrompt(event.text);
  if (event.source !== "extension") {
    recordUserInput(deps, event.text, continuationGoalId, ctx);
    return undefined;
  }
  if (continuationGoalId === null) {
    return undefined;
  }
  return routeExtensionContinuation(deps, continuationGoalId, ctx);
}

function mustKeepRunForWaitingWork(deps: Deps, ctx: HandlerContext): boolean {
  if (deps.runtimeState.staleQueuedWorkGuard.lifecycleKind() !== "observingTurn") return false;
  return deps.stateController.getGoal()?.status === "active" || ctx.hasPendingMessages();
}

function handleContext(
  deps: Deps,
  queuedGoalWorkMessageIdForRuntime: QueuedGoalWorkMessageIdResolver,
  event: ContextEvent,
  ctx: HandlerContext,
): ContextEventResult | undefined {
  const { runtimeState } = deps;
  const { messages, changed } = applyQueuedGoalProviderContextRewrites(event.messages, {
    goal: deps.stateController.getGoal(),
    resolveStaleQueuedGoalWorkMessageId: queuedGoalWorkMessageIdForRuntime,
    resolveActiveContinuationQueuedGoalWorkMessageId: extensionQueuedGoalWorkMessageId,
  });

  if (mustKeepRunForWaitingWork(deps, ctx)) {
    runtimeState.staleQueuedWorkGuard.noteRunnableWorkStarted();
  }
  const contextAbortPlan = runtimeState.staleQueuedWorkGuard.planContextAbort(
    runtimeState.currentTurnIndex,
  );
  if (contextAbortPlan !== null) {
    applyStaleQueuedWorkEffects(contextAbortPlan.effects, ctx, deps);
  }

  return changed ? { messages } : undefined;
}

function handleBeforeAgentStart(
  deps: Deps,
  event: BeforeAgentStartEvent,
  ctx: HandlerContext,
): void {
  if (event.messageType !== "user") return;
  const { runtimeState, continuation } = deps;
  const continuationGoalId = continuation.continuationGoalIdFromRuntimePrompt(event.prompt);
  if (continuationGoalId === null) {
    applyStaleQueuedWorkEffects(
      runtimeState.staleQueuedWorkGuard.planBeforeAgentStartClearAbort().effects,
      ctx,
      deps,
    );
    continuation.clearContinuationState();
    return;
  }
  continuation.clearContinuationStateFor(continuationGoalId);
  if (!deps.stateController.isCurrentActiveGoalId(continuationGoalId)) {
    deps.status.refreshUi(ctx);
    return;
  }
  applyStaleQueuedWorkEffects(
    runtimeState.staleQueuedWorkGuard.planBeforeAgentStartClearAbort().effects,
    ctx,
    deps,
  );
  return;
}

function noteActiveGoalWorkStarted(deps: Deps, message: MessageStartEvent["message"]): void {
  const { runtimeState } = deps;
  runtimeState.staleQueuedWorkGuard.noteRunnableWorkStarted();
  const details = "details" in message ? message.details : undefined;
  if (isActiveGoalQueuedDetails(details) && details.kind === "continuation") {
    runtimeState.agentRunFromContinuation = true;
  }
  if (isCommandResumeQueuedGoalMessage(message)) {
    deps.resetErrorRecovery();
  }
}

function handleMessageStart(
  deps: Deps,
  queuedGoalWorkMessageIdForRuntime: QueuedGoalWorkMessageIdResolver,
  event: MessageStartEvent,
): void {
  const { runtimeState, stateController, continuation } = deps;
  if (event.message.role === "user") {
    stateController.persistHostOverflowUserReset(false);
  }

  const queuedGoalId = queuedGoalWorkMessageIdForRuntime(event.message);
  if (queuedGoalId === null) {
    if (event.message.role === "user" || event.message.role === "custom") {
      runtimeState.staleQueuedWorkGuard.noteRunnableWorkStarted();
      continuation.clearContinuationState();
    }
    return;
  }

  continuation.clearContinuationStateFor(queuedGoalId);
  if (stateController.isCurrentActiveGoalId(queuedGoalId)) {
    noteActiveGoalWorkStarted(deps, event.message);
    return;
  }

  runtimeState.staleQueuedWorkGuard.noteStaleWorkStarted(queuedGoalId);
}

export function createInputContextEventHandlers(
  deps: GoalRuntimeInputContextHandlerContext,
  queuedGoalWorkMessageIdForRuntime: QueuedGoalWorkMessageIdResolver,
) {
  return {
    onInput: ((event, ctx) => handleInput(deps, event, ctx)) satisfies ExtensionHandler<
      InputEvent,
      InputEventResult
    >,

    onContext: ((event, ctx) =>
      handleContext(
        deps,
        queuedGoalWorkMessageIdForRuntime,
        event,
        ctx,
      )) satisfies ExtensionHandler<ContextEvent, ContextEventResult | undefined>,

    onBeforeAgentStart: ((event, ctx) => {
      handleBeforeAgentStart(deps, event, ctx);
    }) satisfies ExtensionHandler<BeforeAgentStartEvent>,

    onMessageStart: ((event, _ctx) => {
      handleMessageStart(deps, queuedGoalWorkMessageIdForRuntime, event);
    }) satisfies ExtensionHandler<MessageStartEvent>,
  };
}
