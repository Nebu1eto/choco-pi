import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  registerBackgroundWorkParticipant,
  type BackgroundWorkItem,
  type BackgroundWorkParticipant,
} from "@choco-pi/shared/background-work";
import { rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.ts";
import type { SubagentsRuntime } from "./runtime.ts";

const WORKFLOW_NUDGE_PREFIX = "workflow:";

function recordLabel(record: AgentRecord): string {
  return record.alias ?? record.handle ?? record.type;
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

  function ownerOf(record: AgentRecord): string | undefined {
    return rt.core.manager.rootOf(record) ?? rt.state.activeRootSessionId;
  }

  function subagentItems(rootSessionId: string): BackgroundWorkItem[] {
    return rt.core.manager.unsettledForRoot(rootSessionId).map((record) => ({
      kind: "subagent",
      id: record.id,
      label: recordLabel(record),
      startedAt: record.startedAt,
    }));
  }

  function workflowRoot(workflowId: string): string | undefined {
    const admission = rt.workflowRuntime.workflowAdmissions.get(workflowId);
    if (admission === undefined) return undefined;
    return admission.root ?? rt.state.activeRootSessionId;
  }

  function workflowItems(rootSessionId: string): BackgroundWorkItem[] {
    const workflows = rt.workflowRuntime.workflowManager;
    const items: BackgroundWorkItem[] = [];
    for (const workflowId of rt.workflowRuntime.workflowAdmissions.keys()) {
      if (workflowRoot(workflowId) !== rootSessionId || !workflows.isLive(workflowId)) continue;
      const result = workflows.get(workflowId);
      if (result === undefined || result.status !== "running") continue;
      const active = result.steps.some(
        (step) => step.status === "running" || step.status === "pending",
      );
      if (!active) continue;
      items.push({
        kind: "workflow",
        id: workflowId,
        label: result.name,
        startedAt: result.startedAt,
      });
    }
    return items;
  }

  function notificationItems(rootSessionId: string): BackgroundWorkItem[] {
    const items = new Map<string, BackgroundWorkItem>();
    const add = (key: string, label: string, startedAt: number): void => {
      const id = `notification:${key}`;
      if (!items.has(id)) items.set(id, { kind: "notification", id, label, startedAt });
    };
    for (const { key, queuedAt } of rt.notifications.notificationGate.pending(rootSessionId)) {
      const record = rt.core.manager.getRecord(key);
      add(key, record === undefined ? key : recordLabel(record), queuedAt);
    }
    for (const record of rt.notifications.groupJoin.heldRecords()) {
      if (ownerOf(record) !== rootSessionId) continue;
      add(record.id, recordLabel(record), record.completedAt ?? record.startedAt);
    }
    for (const { id } of rt.state.currentBatchAgents) {
      const record = rt.core.manager.getRecord(id);
      if (record?.completedAt == null || ownerOf(record) !== rootSessionId) continue;
      add(record.id, recordLabel(record), record.completedAt);
    }
    for (const { key, queuedAt } of rt.notifications.pendingNudges()) {
      const workflowId = key.startsWith(WORKFLOW_NUDGE_PREFIX)
        ? key.slice(WORKFLOW_NUDGE_PREFIX.length)
        : undefined;
      const root = workflowId === undefined ? undefined : workflowRoot(workflowId);
      if ((root ?? rt.state.activeRootSessionId) !== rootSessionId) continue;
      const name =
        workflowId === undefined
          ? undefined
          : rt.workflowRuntime.workflowManager.get(workflowId)?.name;
      add(key, name === undefined ? key : `workflow ${name}`, queuedAt);
    }
    return [...items.values()];
  }

  function outstanding(rootSessionId: string): BackgroundWorkItem[] {
    return [
      ...subagentItems(rootSessionId),
      ...workflowItems(rootSessionId),
      ...notificationItems(rootSessionId),
    ];
  }

  const participant: BackgroundWorkParticipant = { name: "subagents", outstanding };

  function register(): void {
    if (unregister !== undefined) return;
    unregister = registerBackgroundWorkParticipant(participant);
    rt.core.manager.setActivityListener((record) => changed(ownerOf(record)));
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
