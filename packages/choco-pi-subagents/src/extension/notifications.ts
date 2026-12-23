import type { NotificationDetails, AgentRecord } from "../types.ts";
import { renderVerdictNotification } from "../delegation-render.ts";
import { Text } from "@earendil-works/pi-tui";
import {
  renderSubagentNotification,
  renderAgentMessageEnvelope,
} from "../ui/notification-render.ts";
import { extractText } from "../context.ts";
import { NotificationGate, NUDGE_HOLD_MS } from "../notification-gate.ts";
import { isDormantRunUnfinished, TERMINAL_RESULT_RETRIEVAL_GUIDANCE } from "../result-read.ts";
import { mayTriggerTurn } from "@choco-pi/shared/stop-control";
import { GroupJoinManager } from "../group-join.ts";
import { buildLifecycleMetadata, finalReportSummary } from "../lifecycle-event.ts";
import { getLifetimeTotal } from "../usage.ts";
import {
  dormantNotificationRecord,
  buildNotificationDetails,
  formatTaskNotification,
} from "./notification-format.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

type LifecyclePayload = { readonly id: string; readonly [key: string]: RuntimeValue };

export function installMessageRenderers(pi: ExtensionAPI) {
  pi.registerMessageRenderer<NotificationDetails>(
    "subagent-notification",
    (message, { expanded }, theme) => {
      const details = message.details;
      if (!details) return undefined;
      return (
        renderVerdictNotification(details, expanded, theme) ??
        new Text(renderSubagentNotification(details, { expanded }, theme), 0, 0)
      );
    },
  );
  pi.registerMessageRenderer("subagent-message", (message, _options, theme) => {
    const content = Array.isArray(message.content) ? extractText(message.content) : message.content;
    const rendered = renderAgentMessageEnvelope(content, theme);
    return rendered === undefined ? undefined : new Text(rendered, 0, 0);
  });
}

const UNSETTLED_NOTIFICATION_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "running",
  "queued",
  "waiting_for_reset",
  "waiting_for_reply",
  "interrupted",
]);

const GROUP_JOIN_TIMEOUT_MS = 30_000;

function notifiableRecord(rt: SubagentsRuntime, key: string): AgentRecord | undefined {
  const record = rt.core.manager.getRecord(key);
  if (record !== undefined) {
    return UNSETTLED_NOTIFICATION_STATUSES.has(record.status) ? undefined : record;
  }
  const dormant = rt.core.manager.getDormant(key);
  if (dormant === undefined || dormant.parentAgentId !== undefined) return undefined;
  return isDormantRunUnfinished(dormant.status) ? undefined : dormantNotificationRecord(dormant);
}

export function heldNotificationKeys(rt: SubagentsRuntime): string[] {
  const batched = rt.state.currentBatchAgents.flatMap(({ id }) => {
    const record = rt.core.manager.getRecord(id);
    return record?.completedAt == null ? [] : [record];
  });
  return [...rt.notifications.groupJoin.heldRecords(), ...batched]
    .filter((record) => !record.resultConsumed && notifiableRecord(rt, record.id) !== undefined)
    .map((record) => record.id);
}

function completionMayTriggerTurn(rt: SubagentsRuntime, records: readonly AgentRecord[]): boolean {
  return records.every((record) =>
    mayTriggerTurn(record.admissionRoot ?? rt.state.activeRootSessionId, record.admissionEpoch),
  );
}

function completionNotificationText(records: readonly AgentRecord[], limit: number): string {
  const notifications = records.map((record) => {
    const footer = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : "";
    return formatTaskNotification(record, limit) + footer;
  });
  return `${notifications.join("\n\n")}\n\n${TERMINAL_RESULT_RETRIEVAL_GUIDANCE}`;
}

function emitCompletionNudges(pi: ExtensionAPI, rt: SubagentsRuntime, records: AgentRecord[]) {
  const [first, ...rest] = records;
  if (!first) return;
  const limit = rest.length > 0 ? 300 : 500;
  const details = buildNotificationDetails(first, limit, rt.agentActivity.get(first.id));
  if (rest.length > 0) {
    details.others = rest.map((record) =>
      buildNotificationDetails(record, limit, rt.agentActivity.get(record.id)),
    );
  }
  const content = completionNotificationText(records, limit);
  const triggerTurn = completionMayTriggerTurn(rt, records);
  if (triggerTurn) rt.state.programStatus?.hold.expectWake();
  pi.sendMessage<NotificationDetails>(
    {
      customType: "subagent-notification",
      content,
      display: true,
      details,
    },
    { deliverAs: "steer", triggerTurn },
  );
  rt.state.completionDeliveries += 1;
}

function retireFinishedAgent(rt: SubagentsRuntime, id: string): void {
  rt.agentActivity.delete(id);
  rt.views.fleet.markFinished(id);
  rt.views.fleet.onAgentFinished(id);
}

function emitLifecycleEvent(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  event: string,
  payload: LifecyclePayload,
): void {
  const record = rt.core.manager.getRecord(payload.id);
  if (record !== undefined) {
    pi.events.emit(event, { ...payload, ...buildLifecycleMetadata(record) });
    return;
  }
  pi.events.emit(event, {
    toolCallId: null,
    outputFile: null,
    parentAgentId: null,
    description: null,
    model: null,
    cwd: null,
    ...payload,
  });
}

function buildEventData(record: AgentRecord) {
  const durationMs = record.completedAt
    ? record.completedAt - record.startedAt
    : Date.now() - record.startedAt;
  const u = record.lifetimeUsage;
  const total = getLifetimeTotal(u);
  const tokens = total > 0 ? { input: u.input, output: u.output, total } : undefined;
  return {
    id: record.id,
    type: record.type,
    description: record.description,
    result: record.result,
    error: record.error,
    status: record.status,
    toolUses: record.toolUses,
    durationMs,
    tokens,
    agentTranscriptPath: record.outputFile ?? record.sessionFile,
    summary: finalReportSummary(record.result),
    ...(record.usageLimit && { usageLimit: record.usageLimit }),
    ...(record.pendingDependents && { pendingDependents: record.pendingDependents }),
    ...(record.sideConversation && { sideConversation: true }),
    ...(record.workflowId && {
      workflowId: record.workflowId,
      workflowStepId: record.workflowStepId,
    }),
  };
}

export function installNotifications(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const notificationGate = new NotificationGate<AgentRecord>({
    resolve: (key) => notifiableRecord(rt, key),
    send: (records) => {
      emitCompletionNudges(pi, rt, records);
    },
    onError: (error) => {
      console.error("[choco-pi-subagents] Notification delivery failed", error);
    },
    onChange: () => {
      rt.backgroundWork.changed();
    },
  });
  const QUEUE_WAIT_POLL_MS = Math.floor(NUDGE_HOLD_MS / 4);

  const workflowNudges = new Map<string, ReturnType<typeof setTimeout>>();
  const nudgeQueuedAt = new Map<string, number>();
  function scheduleNudge(key: string, send: () => void) {
    cancelNudge(key);
    nudgeQueuedAt.set(key, Date.now());
    workflowNudges.set(
      key,
      setTimeout(() => {
        workflowNudges.delete(key);
        nudgeQueuedAt.delete(key);
        try {
          send();
        } catch {}
        rt.backgroundWork.changed();
      }, NUDGE_HOLD_MS),
    );
    rt.backgroundWork.changed();
  }

  function cancelNudge(key: string) {
    notificationGate.cancel(key);
    const timer = workflowNudges.get(key);
    if (timer !== undefined) clearTimeout(timer);
    nudgeQueuedAt.delete(key);
    if (workflowNudges.delete(key)) rt.backgroundWork.changed();
  }

  function pendingNudges(): { key: string; queuedAt: number }[] {
    return [...nudgeQueuedAt].map(([key, queuedAt]) => ({ key, queuedAt }));
  }

  function clearNudges(): void {
    for (const timer of workflowNudges.values()) clearTimeout(timer);
    const hadNudges = workflowNudges.size > 0;
    workflowNudges.clear();
    nudgeQueuedAt.clear();
    if (hadNudges) rt.backgroundWork.changed();
  }

  function sendIndividualNudge(record: AgentRecord) {
    retireFinishedAgent(rt, record.id);
    notificationGate.enqueue(record.id);
    rt.views.fleet.update();
  }

  const groupJoin = new GroupJoinManager((records) => {
    for (const r of records) retireFinishedAgent(rt, r.id);
    for (const record of records) notificationGate.enqueue(record.id);
    rt.views.fleet.update();
  }, GROUP_JOIN_TIMEOUT_MS);

  function emitLifecycle(event: string, payload: LifecyclePayload): void {
    emitLifecycleEvent(pi, rt, event, payload);
  }

  return {
    buildEventData,
    emitLifecycle,
    sendIndividualNudge,
    groupJoin,
    cancelNudge,
    notificationGate,
    workflowNudges,
    scheduleNudge,
    pendingNudges,
    clearNudges,
    QUEUE_WAIT_POLL_MS,
  };
}
