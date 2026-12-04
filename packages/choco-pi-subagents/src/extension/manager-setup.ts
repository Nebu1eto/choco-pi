import { type AgentRecord, isRunningStatus } from "../types.ts";
import { DescendantFailureReporter } from "../subagent-tree.ts";
import { AgentManager } from "../agent-manager.ts";
import { TERMINAL_RESULT_RETRIEVAL_GUIDANCE } from "../result-read.ts";
import { mayTriggerTurn } from "@choco-pi/shared/stop-control";
import { formatModelLine } from "../invocation-config.ts";
import { registerSubagentStatusMessage } from "../limits.ts";
import { getMaxSubagentDepth } from "../nested-tools.ts";
import {
  type SubagentsUsageLimitEvent,
  SUBAGENTS_USAGE_LIMIT_EVENT,
  formatResetAt,
  scopeNote,
} from "../usage-limit-seam.ts";
import { formatProviderLabel } from "../../../choco-pi-ui/extensions/zentui/model-display.ts";
import { formatTaskNotification, buildNotificationDetails } from "./notification-format.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

type UsageLimit = NonNullable<AgentRecord["usageLimit"]>;

const FAILED_COMPLETION_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "error",
  "stopped",
  "aborted",
  "budget_exceeded",
  "watchdog_stopped",
]);

const PARENT_NOTIFICATION_RESULT_LIMIT = 500;

function sendDescendantFailure(pi: ExtensionAPI, failureLine: string): void {
  try {
    pi.sendMessage(
      {
        customType: "subagent-descendant-failure",
        content: `<task-notification>${failureLine}</task-notification>`,
        display: true,
      },
      { deliverAs: "steer", triggerTurn: false },
    );
  } catch (error) {
    console.error("[choco-pi-subagents] Descendant failure notice failed", error);
  }
}

function isParentAwaitingResult(parent: AgentRecord | undefined): parent is AgentRecord {
  return (
    parent !== undefined &&
    (isRunningStatus(parent.status) || parent.status === "queued") &&
    parent.cancellation?.generation !== (parent.resultGeneration ?? 1)
  );
}

function notifyParentSession(record: AgentRecord, parent: AgentRecord | undefined): void {
  const parentSession = parent?.session;
  if (!parentSession || !isParentAwaitingResult(parent)) return;
  if (record.terminalResultGeneration === undefined || record.resultConsumed) return;
  const content =
    formatTaskNotification(record, PARENT_NOTIFICATION_RESULT_LIMIT) +
    `\n\n${TERMINAL_RESULT_RETRIEVAL_GUIDANCE}`;
  void parentSession
    .sendCustomMessage(
      {
        customType: "subagent-notification",
        content,
        display: true,
        details: buildNotificationDetails(record, PARENT_NOTIFICATION_RESULT_LIMIT),
      },
      {
        deliverAs: "steer",
        triggerTurn: mayTriggerTurn(record.admissionRoot, record.admissionEpoch),
      },
    )
    .catch(() => {});
}

function completeChildAgent(
  pi: ExtensionAPI,
  manager: AgentManager,
  descendantFailures: DescendantFailureReporter,
  record: AgentRecord,
  parentAgentId: string,
): void {
  const parent = manager.getRecord(parentAgentId);
  const failureLine = descendantFailures.report(record, parent);
  if (failureLine !== undefined) sendDescendantFailure(pi, failureLine);
  notifyParentSession(record, parent);
}

function appendCompletionRecord(pi: ExtensionAPI, record: AgentRecord): void {
  pi.appendEntry("subagents:record", {
    id: record.id,
    type: record.type,
    description: record.description,
    status: record.status,
    result: record.result,
    error: record.error,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    ...(record.alias && { alias: record.alias }),
    ...(record.modelProvenance && {
      modelProvenance: record.modelProvenance,
      modelLine: formatModelLine(record.modelProvenance),
    }),
    ...(record.sideConversation && { sideConversation: true }),
    ...(record.workflowId && {
      workflowId: record.workflowId,
      workflowStepId: record.workflowStepId,
    }),
  });
}

function retireFromFleet(rt: SubagentsRuntime, id: string): void {
  rt.agentActivity.delete(id);
  rt.views.fleet.markFinished(id);
  rt.views.fleet.onAgentFinished(id);
}

function completeWorkflowStep(
  rt: SubagentsRuntime,
  manager: AgentManager,
  record: AgentRecord,
  workflowId: string,
): void {
  if (rt.state.workflows?.shouldNotifySteps(workflowId)) {
    rt.notifications.sendIndividualNudge(record);
    return;
  }
  record.resultConsumed = true;
  manager.journalRecord(record.id);
  retireFromFleet(rt, record.id);
  rt.views.fleet.update();
}

function routeTopLevelCompletion(rt: SubagentsRuntime, record: AgentRecord): void {
  if (record.sideConversation) {
    retireFromFleet(rt, record.id);
    rt.views.sideConversations.onAgentComplete(record);
    rt.views.fleet.update();
    return;
  }
  if (record.resultConsumed) {
    retireFromFleet(rt, record.id);
    rt.views.fleet.update();
    return;
  }
  if (rt.state.currentBatchAgents.some((a) => a.id === record.id)) {
    rt.views.fleet.update();
    return;
  }
  const result = rt.notifications.groupJoin.onAgentComplete(record);
  if (result === "pass") {
    rt.notifications.sendIndividualNudge(record);
  }
  rt.views.fleet.update();
}

function completeTopLevelAgent(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  manager: AgentManager,
  record: AgentRecord,
): void {
  const eventData = rt.notifications.buildEventData(record);
  const event = FAILED_COMPLETION_STATUSES.has(record.status)
    ? "subagents:failed"
    : "subagents:completed";
  rt.notifications.emitLifecycle(event, eventData);
  appendCompletionRecord(pi, record);
  if (record.workflowId) {
    completeWorkflowStep(rt, manager, record, record.workflowId);
    return;
  }
  routeTopLevelCompletion(rt, record);
}

function usageLimitPauseText(record: AgentRecord, usageLimit: UsageLimit): string {
  const name = record.alias ?? record.handle ?? record.id;
  const until =
    usageLimit.resetAt === undefined
      ? "the provider reports capacity again (reset time unknown)"
      : formatResetAt(usageLimit.resetAt);
  return (
    `child ${name} paused until ${until}: ${formatProviderLabel(usageLimit.provider)} usage limit (${usageLimit.kind})${scopeNote(usageLimit.scope)}. ` +
    `It resumes on the same model after the reset; its result will arrive as a notification. ` +
    `Suggested model: ${usageLimit.suggestedModel ?? "none available"}. ` +
    `To continue elsewhere now, stop it with stop_subagent and resume it with a model.`
  );
}

function announceUsageLimit(pi: ExtensionAPI, manager: AgentManager, record: AgentRecord): void {
  const usageLimit = record.usageLimit;
  if (!usageLimit) return;
  const event: SubagentsUsageLimitEvent = {
    agentId: record.id,
    provider: usageLimit.provider,
    resetAt: usageLimit.resetAt,
    status: usageLimit.status,
  };
  pi.events.emit(SUBAGENTS_USAGE_LIMIT_EVENT, event);
  if (record.status !== "waiting_for_reset") return;
  const content = usageLimitPauseText(record, usageLimit);
  const message = { customType: "subagent-usage-limit", content, display: true };
  if (!record.parentAgentId) {
    pi.sendMessage(message, { deliverAs: "steer", triggerTurn: false });
    return;
  }
  const parent = manager.getRecord(record.parentAgentId);
  if (parent?.session && isRunningStatus(parent.status)) {
    void parent.session
      .sendCustomMessage(message, { deliverAs: "steer", triggerTurn: false })
      .catch(() => {});
  }
}

export function installAgentManager(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const descendantFailures = new DescendantFailureReporter();

  const manager = new AgentManager(
    (record) => {
      if (record.parentAgentId) {
        completeChildAgent(pi, manager, descendantFailures, record, record.parentAgentId);
        return;
      }
      completeTopLevelAgent(pi, rt, manager, record);
    },
    undefined,
    (record) => {
      if (record.parentAgentId) return;
      if (rt.state.currentCtx?.hasUI) {
        rt.views.fleet.ensureTimer();
        rt.views.fleet.update();
      }
      rt.notifications.emitLifecycle("subagents:started", {
        id: record.id,
        type: record.type,
        description: record.description,
        ...(record.workflowId && {
          workflowId: record.workflowId,
          workflowStepId: record.workflowStepId,
        }),
      });
    },
    (record, info) => {
      if (record.parentAgentId) return;
      rt.notifications.emitLifecycle("subagents:compacted", {
        id: record.id,
        type: record.type,
        description: record.description,
        reason: info.reason,
        tokensBefore: info.tokensBefore,
        compactionCount: record.compactionCount,
      });
    },
  );

  registerSubagentStatusMessage(pi, {
    getActiveCount: () => manager.getActiveCount(),
    getScheduledActiveCount: () => manager.getScheduledActiveCount(),
    getMaxConcurrent: () => manager.getMaxConcurrent(),
    getMaxSubagentDepth,
  });

  manager.setUsageLimitListener((record) => {
    announceUsageLimit(pi, manager, record);
  });

  return { manager };
}
