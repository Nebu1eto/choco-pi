import type { AgentRecord } from "../types.ts";
import type { ManagerState } from "./contracts.ts";

type PendingDependent = NonNullable<AgentRecord["pendingDependents"]>[number];

type UnsettledStatus = PendingDependent["status"] | "waiting_for_reply";

function isUnsettledStatus(status: AgentRecord["status"]): status is UnsettledStatus {
  return (
    status === "running" ||
    status === "waiting_for_reply" ||
    status === "queued" ||
    status === "waiting_for_reset"
  );
}

function guardsLiveRun(mgr: ManagerState, record: AgentRecord, generation: number): boolean {
  if (mgr.disposed || record.resultGeneration !== generation) return false;
  if (record.status !== "running" && record.status !== "waiting_for_reply") return false;
  return record.cancellation?.generation !== generation;
}

function pendingDependentsOf(mgr: ManagerState, record: AgentRecord): PendingDependent[] {
  const pending: PendingDependent[] = [];
  for (const child of mgr.agents.values()) {
    if (child.parentAgentId !== record.id) continue;
    if (!isUnsettledStatus(child.status)) continue;
    pending.push({
      id: child.id,
      handle: child.handle,
      status: child.status === "waiting_for_reply" ? "running" : child.status,
    });
  }
  return pending;
}

function dependentLabels(pending: PendingDependent[]): string {
  return pending
    .map((child) => (child.handle ? `${child.id}/@${child.handle}` : child.id))
    .join(", ");
}

export function dependencyCompletionGuard(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
) {
  let corrected = false;
  record.pendingDependents = undefined;
  return () => {
    if (!guardsLiveRun(mgr, record, generation)) return undefined;
    const pending = pendingDependentsOf(mgr, record);
    if (pending.length === 0) return undefined;
    if (!corrected) {
      corrected = true;
      return {
        steer: `Delegated run(s) ${dependentLabels(pending)} you own are still running. Await their result with get_subagent_result (or stop them) before finishing.`,
      };
    }
    record.pendingDependents = pending;
    return { failure: "Owned delegated runs were unsettled at the terminal boundary." };
  };
}
