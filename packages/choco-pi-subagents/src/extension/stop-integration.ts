import type { StopWorkflowPort, UserStopResult } from "../types.ts";
import {
  type ResumeRequest,
  type RevokeRequest,
  type StopReport,
  STOP_CONTROL_REPORT_CHANNEL,
  STOP_CONTROL_REVOKE_CHANNEL,
  STOP_CONTROL_RESUME_CHANNEL,
  isResumeRequest,
  isRevokeRequest,
} from "@choco-pi/shared/stop-control";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

type PartialStopReport = Pick<StopReport, "phase"> & Partial<StopReport>;

function isActiveWorkflowStatus(status: string | undefined): boolean {
  return status === "running" || status === "waiting";
}

function createStopWorkflowPort(rt: SubagentsRuntime): StopWorkflowPort {
  return {
    runningFor: (rootSessionId) =>
      [...rt.workflowRuntime.workflowAdmissions]
        .filter(
          ([id, admission]) =>
            admission.root === rootSessionId &&
            isActiveWorkflowStatus(rt.workflowRuntime.workflowManager.get(id)?.status),
        )
        .map(([id]) => id),
    cancel: (workflowId, stoppedEpoch) => {
      const status = rt.workflowRuntime.workflowManager.get(workflowId)?.status;
      if (!isActiveWorkflowStatus(status)) return false;
      if (stoppedEpoch !== undefined) {
        rt.workflowRuntime.writeWorkflowJournal(workflowId, { kind: "stop", epoch: stoppedEpoch });
      }
      rt.workflowRuntime.workflowManager.cancel(workflowId);
      return true;
    },
  };
}

function emitStopReport(pi: ExtensionAPI, report: StopReport): void {
  pi.events.emit(STOP_CONTROL_REPORT_CHANNEL, report);
}

const NOTHING_STOPPED: UserStopResult = {
  agents: 0,
  workflows: 0,
  ownerSessionIds: [],
  records: [],
  settled: Promise.resolve([]),
};

function applyStop(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  request: { requestId: string; rootSessionId: string },
  stop: UserStopResult,
): void {
  const { requestId, rootSessionId } = request;
  const generation = rt.state.revivalGeneration;
  for (const record of stop.records)
    rt.notifications.emitLifecycle("subagents:stopped", rt.notifications.buildEventData(record));
  rt.views.fleet.update();
  emitStopReport(pi, {
    requestId,
    participant: "subagents",
    phase: "acknowledged",
    counts: { agents: stop.agents, workflows: stop.workflows },
    ownerSessionIds: stop.ownerSessionIds,
  });
  const report = (partial: PartialStopReport): void => {
    if (generation !== rt.state.revivalGeneration || rt.state.activeRootSessionId !== rootSessionId)
      return;
    emitStopReport(pi, { requestId, participant: "subagents", ...partial });
  };
  void stop.settled.then(
    (retainedWorktrees) => {
      const settled: PartialStopReport = {
        phase: "settled",
        counts: { agents: stop.agents, workflows: stop.workflows },
      };
      if (retainedWorktrees.length > 0) settled.retainedWorktrees = retainedWorktrees;
      report(settled);
    },
    (cause: unknown) => {
      report({ phase: "failed", detail: cause instanceof Error ? cause.message : String(cause) });
    },
  );
}

function agentStopResult(
  rt: SubagentsRuntime,
  port: StopWorkflowPort,
  ref: string,
  rootSessionId: string,
): UserStopResult | undefined {
  if (ref === "") return undefined;
  const manager = rt.core.manager;
  const record = manager.findRecordForStop(ref);
  const owned =
    record !== undefined &&
    (record.admissionRoot === undefined || record.admissionRoot === rootSessionId);
  if (owned) return manager.stopTreeForUser(record, port);
  const known = manager.getDormant(ref) !== undefined || manager.resolveMention(ref) !== undefined;
  return known ? NOTHING_STOPPED : undefined;
}

function handleRevoke(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  port: StopWorkflowPort,
  payload: RevokeRequest,
): void {
  const rootSessionId = rt.state.activeRootSessionId;
  if (rootSessionId === undefined || payload.rootSessionId !== rootSessionId) return;
  const request = { requestId: payload.requestId, rootSessionId };
  if (payload.scope === "all") {
    applyStop(pi, rt, request, rt.core.manager.stopAllForRoot(rootSessionId, port, payload.epoch));
    return;
  }
  const ref = payload.agentRef ?? "";
  const stop = agentStopResult(rt, port, ref, rootSessionId);
  if (stop !== undefined) {
    applyStop(pi, rt, request, stop);
    return;
  }
  emitStopReport(pi, {
    requestId: payload.requestId,
    participant: "subagents",
    phase: "failed",
    detail: `No agent matches "${ref}" in this session; nothing was stopped.`,
  });
}

function handleResume(pi: ExtensionAPI, rt: SubagentsRuntime, payload: ResumeRequest): void {
  const rootSessionId = rt.state.activeRootSessionId;
  const ctx = rt.state.currentCtx;
  if (rootSessionId === undefined || payload.rootSessionId !== rootSessionId || !ctx) return;
  const stoppedEpoch = payload.stoppedEpoch;
  const workflows = rt.state.journalActive
    ? rt.workflowResume.resumeTargets(ctx, rootSessionId, stoppedEpoch)
    : [];
  const agents = rt.revival.resumeTargets(ctx, rootSessionId, stoppedEpoch);
  emitStopReport(pi, {
    requestId: payload.requestId,
    participant: "subagents",
    phase: "acknowledged",
    counts: { agents: agents.live.length + agents.saved.length, workflows: workflows.length },
  });
  if (workflows.length === 0 && agents.live.length === 0 && agents.saved.length === 0) return;
  const generation = rt.state.revivalGeneration;
  void (async () => {
    if (!(await rt.revival.refreshAgentsForSession())) return;
    if (generation !== rt.state.revivalGeneration) return;
    rt.workflowResume.resumeAfterReopen(ctx, workflows, stoppedEpoch);
    await rt.revival.resumeAfterReopen(ctx, agents, stoppedEpoch);
  })().catch((cause: unknown) => {
    if (generation !== rt.state.revivalGeneration) return;
    console.error("[choco-pi-subagents] Resuming stopped work failed", cause);
  });
}

export function installStopIntegration(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const stopWorkflowPort = createStopWorkflowPort(rt);

  function subscribeStopControl(): void {
    if (rt.state.unsubscribeRevoke !== undefined) return;
    rt.state.unsubscribeRevoke = pi.events.on(STOP_CONTROL_REVOKE_CHANNEL, (payload) => {
      if (isRevokeRequest(payload)) handleRevoke(pi, rt, stopWorkflowPort, payload);
    });
    rt.state.unsubscribeResume = pi.events.on(STOP_CONTROL_RESUME_CHANNEL, (payload) => {
      if (isResumeRequest(payload)) handleResume(pi, rt, payload);
    });
  }

  function unsubscribeStopControl(): void {
    rt.state.unsubscribeRevoke?.();
    rt.state.unsubscribeRevoke = undefined;
    rt.state.unsubscribeResume?.();
    rt.state.unsubscribeResume = undefined;
  }

  return { subscribeStopControl, unsubscribeStopControl };
}
