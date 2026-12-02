import type { StopWorkflowPort, UserStopResult } from "../types.ts";
import {
  type StopReport,
  STOP_CONTROL_REPORT_CHANNEL,
  STOP_CONTROL_REVOKE_CHANNEL,
  STOP_CONTROL_RESUME_CHANNEL,
  isResumeRequest,
  isRevokeRequest,
} from "@choco-pi/shared/stop-control";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

export function installStopIntegration(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const stopWorkflowPort: StopWorkflowPort = {
    runningFor: (rootSessionId) =>
      [...rt.workflowRuntime.workflowAdmissions]
        .filter(([id, admission]) => {
          const status = rt.workflowRuntime.workflowManager.get(id)?.status;
          return admission.root === rootSessionId && (status === "running" || status === "waiting");
        })
        .map(([id]) => id),
    cancel: (workflowId, stoppedEpoch) => {
      const status = rt.workflowRuntime.workflowManager.get(workflowId)?.status;
      if (status !== "running" && status !== "waiting") return false;
      if (stoppedEpoch !== undefined) {
        rt.workflowRuntime.writeWorkflowJournal(workflowId, { kind: "stop", epoch: stoppedEpoch });
      }
      rt.workflowRuntime.workflowManager.cancel(workflowId);
      return true;
    },
  };

  function emitStopReport(report: StopReport): void {
    pi.events.emit(STOP_CONTROL_REPORT_CHANNEL, report);
  }

  function applyStop(requestId: string, rootSessionId: string, stop: UserStopResult): void {
    const generation = rt.state.revivalGeneration;
    for (const record of stop.records)
      rt.notifications.emitLifecycle("subagents:stopped", rt.notifications.buildEventData(record));
    rt.views.fleet.update();
    emitStopReport({
      requestId,
      participant: "subagents",
      phase: "acknowledged",
      counts: { agents: stop.agents, workflows: stop.workflows },
      ownerSessionIds: stop.ownerSessionIds,
    });
    const report = (partial: Pick<StopReport, "phase"> & Partial<StopReport>): void => {
      if (
        generation !== rt.state.revivalGeneration ||
        rt.state.activeRootSessionId !== rootSessionId
      )
        return;
      emitStopReport({ requestId, participant: "subagents", ...partial });
    };
    void stop.settled.then(
      (retainedWorktrees) => {
        const settled: Pick<StopReport, "phase"> & Partial<StopReport> = {
          phase: "settled",
          counts: { agents: stop.agents, workflows: stop.workflows },
        };
        if (retainedWorktrees.length > 0) settled.retainedWorktrees = retainedWorktrees;
        report(settled);
      },
      (error) =>
        report({ phase: "failed", detail: error instanceof Error ? error.message : String(error) }),
    );
  }

  function subscribeStopControl(): void {
    if (rt.state.unsubscribeRevoke !== undefined) return;
    rt.state.unsubscribeRevoke = pi.events.on(STOP_CONTROL_REVOKE_CHANNEL, (payload) => {
      if (!isRevokeRequest(payload)) return;
      const rootSessionId = rt.state.activeRootSessionId;
      if (rootSessionId === undefined || payload.rootSessionId !== rootSessionId) return;
      if (payload.scope === "all") {
        applyStop(
          payload.requestId,
          rootSessionId,
          rt.core.manager.stopAllForRoot(rootSessionId, stopWorkflowPort, payload.epoch),
        );
        return;
      }
      const ref = payload.agentRef ?? "";
      const record = ref === "" ? undefined : rt.core.manager.findRecordForStop(ref);
      const owned =
        record !== undefined &&
        (record.admissionRoot === undefined || record.admissionRoot === rootSessionId);
      if (owned) {
        applyStop(
          payload.requestId,
          rootSessionId,
          rt.core.manager.stopTreeForUser(record, stopWorkflowPort),
        );
        return;
      }
      const known =
        ref !== "" &&
        (rt.core.manager.getDormant(ref) !== undefined ||
          rt.core.manager.resolveMention(ref) !== undefined);
      if (known) {
        applyStop(payload.requestId, rootSessionId, {
          agents: 0,
          workflows: 0,
          ownerSessionIds: [],
          records: [],
          settled: Promise.resolve([]),
        });
        return;
      }
      emitStopReport({
        requestId: payload.requestId,
        participant: "subagents",
        phase: "failed",
        detail: `No agent matches "${ref}" in this session; nothing was stopped.`,
      });
    });
    rt.state.unsubscribeResume = pi.events.on(STOP_CONTROL_RESUME_CHANNEL, (payload) => {
      if (!isResumeRequest(payload)) return;
      const rootSessionId = rt.state.activeRootSessionId;
      const ctx = rt.state.currentCtx;
      if (rootSessionId === undefined || payload.rootSessionId !== rootSessionId || !ctx) return;
      const stoppedEpoch = payload.stoppedEpoch;
      const workflows = rt.state.journalActive
        ? rt.workflowResume.resumeTargets(ctx, rootSessionId, stoppedEpoch)
        : [];
      const agents = rt.revival.resumeTargets(ctx, rootSessionId, stoppedEpoch);
      emitStopReport({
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
      })().catch((error) => {
        if (generation !== rt.state.revivalGeneration) return;
        console.error("[choco-pi-subagents] Resuming stopped work failed", error);
      });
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
