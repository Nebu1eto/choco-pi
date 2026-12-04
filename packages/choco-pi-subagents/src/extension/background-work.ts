import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  registerBackgroundWorkParticipant,
  type BackgroundWorkItem,
  type BackgroundWorkParticipant,
} from "@choco-pi/shared/background-work";
import { rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.ts";
import type { WorkflowResult } from "../workflow.ts";
import type { SubagentsRuntime } from "./runtime.ts";

const WORKFLOW_NUDGE_PREFIX = "workflow:";

function recordLabel(record: AgentRecord): string {
  return record.alias ?? record.handle ?? record.type;
}

type NotificationItems = Map<string, BackgroundWorkItem>;

function recordOwner(rt: SubagentsRuntime, record: AgentRecord): string | undefined {
  return rt.core.manager.rootOf(record) ?? rt.state.activeRootSessionId;
}

function subagentItems(rt: SubagentsRuntime, rootSessionId: string): BackgroundWorkItem[] {
  return rt.core.manager.unsettledForRoot(rootSessionId).map((record) => ({
    kind: "subagent",
    id: record.id,
    label: recordLabel(record),
    startedAt: record.startedAt,
  }));
}

function workflowRoot(rt: SubagentsRuntime, workflowId: string): string | undefined {
  const admission = rt.workflowRuntime.workflowAdmissions.get(workflowId);
  if (admission === undefined) return undefined;
  return admission.root ?? rt.state.activeRootSessionId;
}

function hasActiveSteps(result: WorkflowResult | undefined): result is WorkflowResult {
  if (result?.status !== "running") return false;
  return result.steps.some((step) => step.status === "running" || step.status === "pending");
}

function workflowItems(rt: SubagentsRuntime, rootSessionId: string): BackgroundWorkItem[] {
  const workflows = rt.workflowRuntime.workflowManager;
  const items: BackgroundWorkItem[] = [];
  for (const workflowId of rt.workflowRuntime.workflowAdmissions.keys()) {
    if (workflowRoot(rt, workflowId) !== rootSessionId || !workflows.isLive(workflowId)) continue;
    const result = workflows.get(workflowId);
    if (!hasActiveSteps(result)) continue;
    items.push({
      kind: "workflow",
      id: workflowId,
      label: result.name,
      startedAt: result.startedAt,
    });
  }
  return items;
}

function addNotification(
  items: NotificationItems,
  key: string,
  label: string,
  startedAt: number,
): void {
  const id = `notification:${key}`;
  if (!items.has(id)) items.set(id, { kind: "notification", id, label, startedAt });
}

function addGatedNotifications(
  rt: SubagentsRuntime,
  rootSessionId: string,
  items: NotificationItems,
): void {
  for (const { key, queuedAt } of rt.notifications.notificationGate.pending(rootSessionId)) {
    const record = rt.core.manager.getRecord(key);
    addNotification(items, key, record === undefined ? key : recordLabel(record), queuedAt);
  }
}

function addHeldNotifications(
  rt: SubagentsRuntime,
  rootSessionId: string,
  items: NotificationItems,
): void {
  for (const record of rt.notifications.groupJoin.heldRecords()) {
    if (recordOwner(rt, record) !== rootSessionId) continue;
    addNotification(items, record.id, recordLabel(record), record.completedAt ?? record.startedAt);
  }
  for (const { id } of rt.state.currentBatchAgents) {
    const record = rt.core.manager.getRecord(id);
    if (record?.completedAt == null || recordOwner(rt, record) !== rootSessionId) continue;
    addNotification(items, record.id, recordLabel(record), record.completedAt);
  }
}

function nudgedWorkflowId(key: string): string | undefined {
  return key.startsWith(WORKFLOW_NUDGE_PREFIX)
    ? key.slice(WORKFLOW_NUDGE_PREFIX.length)
    : undefined;
}

function addNudgeNotifications(
  rt: SubagentsRuntime,
  rootSessionId: string,
  items: NotificationItems,
): void {
  for (const { key, queuedAt } of rt.notifications.pendingNudges()) {
    const workflowId = nudgedWorkflowId(key);
    const root = workflowId === undefined ? undefined : workflowRoot(rt, workflowId);
    if ((root ?? rt.state.activeRootSessionId) !== rootSessionId) continue;
    const name =
      workflowId === undefined
        ? undefined
        : rt.workflowRuntime.workflowManager.get(workflowId)?.name;
    addNotification(items, key, name === undefined ? key : `workflow ${name}`, queuedAt);
  }
}

function notificationItems(rt: SubagentsRuntime, rootSessionId: string): BackgroundWorkItem[] {
  const items: NotificationItems = new Map();
  addGatedNotifications(rt, rootSessionId, items);
  addHeldNotifications(rt, rootSessionId, items);
  addNudgeNotifications(rt, rootSessionId, items);
  return [...items.values()];
}

function outstandingWork(rt: SubagentsRuntime, rootSessionId: string): BackgroundWorkItem[] {
  return [
    ...subagentItems(rt, rootSessionId),
    ...workflowItems(rt, rootSessionId),
    ...notificationItems(rt, rootSessionId),
  ];
}

export function installBackgroundWork(pi: ExtensionAPI, rt: SubagentsRuntime) {
  let unregister: (() => void) | undefined;
  const pendingRoots = new Set<string>();
  let flushQueued = false;

  function emitChanged(rootSessionId: string): void {
    try {
      pi.events.emit(BACKGROUND_WORK_CHANGED_CHANNEL, { rootSessionId });
    } catch (error) {
      rethrowUnlessStaleContext(error);
    }
  }

  function flushChanged(): void {
    if (!flushQueued) return;
    flushQueued = false;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    for (const rootSessionId of roots) emitChanged(rootSessionId);
  }

  function changed(rootSessionId?: string): void {
    if (unregister === undefined) return;
    const root = rootSessionId ?? rt.state.activeRootSessionId;
    if (root === undefined) return;
    pendingRoots.add(root);
    if (flushQueued) return;
    flushQueued = true;
    queueMicrotask(flushChanged);
  }

  function outstanding(rootSessionId: string): BackgroundWorkItem[] {
    return outstandingWork(rt, rootSessionId);
  }

  const participant: BackgroundWorkParticipant = { name: "subagents", outstanding };

  function register(): void {
    if (unregister !== undefined) return;
    unregister = registerBackgroundWorkParticipant(participant);
    rt.core.manager.setActivityListener((record) => {
      changed(recordOwner(rt, record));
    });
    changed();
  }

  function dispose(): void {
    if (unregister === undefined) return;
    const release = unregister;
    unregister = undefined;
    rt.core.manager.setActivityListener(undefined);
    release();
    const root = rt.state.activeRootSessionId;
    if (root !== undefined) pendingRoots.add(root);
    flushQueued = true;
    flushChanged();
  }

  return { changed, register, dispose, outstanding };
}
