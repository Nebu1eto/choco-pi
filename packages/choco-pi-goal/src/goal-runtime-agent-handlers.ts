import type {
  AgentEndEvent,
  AgentStartEvent,
  ExtensionHandler,
} from "@earendil-works/pi-coding-agent";

import { isAbortedAssistantMessage } from "./goal-accounting.ts";
import { isErrorAssistantMessage } from "./recovery.ts";
import {
  handleAgentErrorMessage,
  isNoActionContinuationRun,
  NO_ACTION_CONTINUATION_PAUSE_REASON,
  NO_ACTION_CONTINUATION_RUN_LIMIT,
  recordAssistantContextOverflow,
  runStaleQueuedWorkPlan,
} from "./goal-runtime-event-utils.ts";
import type { GoalRuntimeAgentHandlerContext } from "./goal-runtime-event-handler-types.ts";

export function createAgentEventHandlers(deps: GoalRuntimeAgentHandlerContext) {
  const { runtimeState, stateController, continuation, goalAccounting, resetErrorRecovery } = deps;

  return {
    onAgentStart: (async (_event, ctx) => {
      runtimeState.agentRunSequence += 1;
      runtimeState.agentRunning = true;
      runtimeState.agentRunFromContinuation = false;
      runtimeState.agentRunToolNames = [];
      goalAccounting.syncAccounting(ctx);
    }) satisfies ExtensionHandler<AgentStartEvent>,

    onAgentEnd: (async (event, ctx) => {
      runtimeState.agentRunning = false;
      continuation.clearPassthroughContinuationInput();
      const noActionRun = isNoActionContinuationRun(
        runtimeState.agentRunFromContinuation,
        runtimeState.agentRunToolNames,
      );
      if (!noActionRun) {
        runtimeState.noActionContinuationRuns = 0;
      }
      if (
        runStaleQueuedWorkPlan(
          runtimeState.staleQueuedWorkGuard.planAgentEnd(event.messages),
          ctx,
          deps,
        )
      ) {
        goalAccounting.syncAccounting(ctx);
        return;
      }

      const abortedMessages = event.messages.filter(isAbortedAssistantMessage);
      goalAccounting.syncAccounting(ctx);
      stateController.flushGoalPersistence("runtime");
      if (abortedMessages.length > 0) {
        stateController.pauseForAbort(ctx);
        return;
      }
      const errorMessages = event.messages.filter(isErrorAssistantMessage);
      if (errorMessages.length > 0) {
        const lastError = errorMessages.at(-1);
        if (lastError) {
          handleAgentErrorMessage(lastError, ctx, deps);
        }
        return;
      }

      const lastAssistant = [...event.messages]
        .reverse()
        .find((message) => message.role === "assistant");
      if (lastAssistant && recordAssistantContextOverflow(lastAssistant, ctx, deps)) {
        return;
      }
      if (noActionRun) {
        runtimeState.noActionContinuationRuns += 1;
        if (runtimeState.noActionContinuationRuns >= NO_ACTION_CONTINUATION_RUN_LIMIT) {
          runtimeState.noActionContinuationRuns = 0;
          stateController.pauseForAbort(ctx, NO_ACTION_CONTINUATION_PAUSE_REASON);
          return;
        }
      }
      resetErrorRecovery();
      continuation.maybeContinue(ctx);
    }) satisfies ExtensionHandler<AgentEndEvent>,
  };
}
