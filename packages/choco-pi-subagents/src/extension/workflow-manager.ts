import { WorkflowManager, type WorkflowResult } from "../workflow.ts";
import { mayTriggerTurn } from "@choco-pi/shared/stop-control";
import {
  WORKFLOW_JOURNAL_ENTRY,
  buildWorkflowJournalData,
  journalEventOf,
  type WorkflowJournalEvent,
} from "../workflow-journal.ts";
import type { NotificationDetails } from "../types.ts";
import { escapeXml } from "./notification-format.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

type WorkflowAdmission = { root: string | undefined; epoch: number };

function stepStatusSummary(result: WorkflowResult): string {
  const counts = new Map<string, number>();
  for (const step of result.steps) counts.set(step.status, (counts.get(step.status) ?? 0) + 1);
  return [...counts].map(([status, count]) => `${count} ${status}`).join(", ");
}

function workflowNoticeStatus(result: WorkflowResult): NotificationDetails["status"] {
  if (result.status === "cancelled") return "stopped";
  const failed = result.status === "error" || result.status === "completed_with_errors";
  return failed ? "error" : "completed";
}

function workflowNoticeContent(result: WorkflowResult, summary: string): string {
  return (
    `<workflow-notification>\n` +
    `<workflow-id>${escapeXml(result.workflowId)}</workflow-id>\n` +
    `<status>${escapeXml(result.status)}</status>\n` +
    `<summary>Workflow "${escapeXml(result.name)}" ${escapeXml(result.status)}: ${escapeXml(summary)}</summary>\n` +
    `</workflow-notification>\nUse get_workflow_result for per-step outputs.`
  );
}

function sendWorkflowNotice(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  result: WorkflowResult,
  admission: WorkflowAdmission | undefined,
): void {
  const summary = stepStatusSummary(result);
  const workflowTriggerTurn = mayTriggerTurn(
    admission?.root ?? rt.state.activeRootSessionId,
    admission?.epoch,
  );
  if (workflowTriggerTurn) rt.state.programStatus?.hold.expectWake();
  pi.sendMessage<NotificationDetails>(
    {
      customType: "subagent-notification",
      content: workflowNoticeContent(result, summary),
      display: true,
      details: {
        id: result.workflowId,
        description: `Workflow: ${result.name}`,
        status: workflowNoticeStatus(result),
        toolUses: 0,
        turnCount: 0,
        totalTokens: 0,
        durationMs: (result.completedAt ?? Date.now()) - result.startedAt,
        resultPreview: summary,
      },
    },
    {
      deliverAs: "steer",
      triggerTurn: workflowTriggerTurn,
    },
  );
}

export function installWorkflowManager(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const workflowAdmissions = new Map<string, WorkflowAdmission>();

  function writeWorkflowJournal(workflowId: string, event: WorkflowJournalEvent): void {
    const root = rt.state.activeRootSessionId;
    if (!rt.state.journalActive || root === undefined) return;
    try {
      pi.appendEntry(WORKFLOW_JOURNAL_ENTRY, buildWorkflowJournalData(root, workflowId, event));
    } catch (error) {
      console.error(`[choco-pi-subagents] Workflow journal write failed for ${workflowId}`, error);
    }
  }

  function markNotified(workflowId: string): void {
    writeWorkflowJournal(workflowId, { kind: "notified" });
  }

  function scheduleCompletionNotice(result: WorkflowResult): void {
    rt.notifications.scheduleNudge(`workflow:${result.workflowId}`, () => {
      const admission = workflowAdmissions.get(result.workflowId);
      workflowAdmissions.delete(result.workflowId);
      if (workflowManager.isConsumed(result.workflowId)) {
        markNotified(result.workflowId);
        return;
      }
      sendWorkflowNotice(pi, rt, result, admission);
      markNotified(result.workflowId);
      rt.state.completionDeliveries += 1;
    });
  }

  const workflowManager = new WorkflowManager(
    (result) => {
      pi.events.emit("subagents:workflow_completed", result);
      pi.appendEntry("subagents:workflow_record", result);
      scheduleCompletionNotice(result);
      rt.backgroundWork.changed(workflowAdmissions.get(result.workflowId)?.root);
    },
    (event) => {
      const journal = journalEventOf(event);
      if (journal !== undefined) writeWorkflowJournal(event.workflowId, journal);
      rt.backgroundWork.changed(workflowAdmissions.get(event.workflowId)?.root);
    },
  );
  rt.state.workflows = workflowManager;

  return {
    workflowManager,
    workflowAdmissions,
    writeWorkflowJournal,
    markNotified,
    scheduleCompletionNotice,
  };
}
