import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readStopState } from "@choco-pi/shared/stop-control";
import { USER_STOP_SETTLE_TIMEOUT_MS } from "../manager/state.ts";
import { keepsOnRestore, type WorkflowResult } from "../workflow.ts";
import {
  reduceWorkflowJournal,
  workflowResultOf,
  type WorkflowJournalState,
} from "../workflow-journal.ts";
import type { WorkflowResumeCause } from "./workflow-tools.ts";
import type { SubagentsRuntime } from "./runtime.ts";

function savedWorkflows(ctx: ExtensionContext, rootSessionId: string) {
  return reduceWorkflowJournal(ctx.sessionManager.getEntries(), rootSessionId);
}

function isInterrupted(state: WorkflowJournalState): boolean {
  return state.settled === undefined && state.stoppedEpoch === undefined && !state.cancelled;
}

function describeRestoredSteps(state: WorkflowJournalState): string {
  let kept = 0;
  let continuing = 0;
  let pending = 0;
  for (const step of state.definition.steps) {
    const saved = state.steps.get(step.id);
    if (saved !== undefined && keepsOnRestore(saved.status)) kept++;
    else if (saved?.agentId !== undefined) continuing++;
    else pending++;
  }
  return `${kept} finished step(s) kept, ${continuing} continuing on their saved agents, ${pending} to run`;
}

function adoptableSteps(state: WorkflowJournalState): Set<string> {
  const adopt = new Set<string>();
  for (const step of state.definition.steps) {
    const saved = state.steps.get(step.id);
    if (saved?.agentId !== undefined && !keepsOnRestore(saved.status)) adopt.add(step.id);
  }
  return adopt;
}

function announceRevival(pi: ExtensionAPI, content: string): void {
  pi.sendMessage(
    { customType: "subagent-revival", content, display: true },
    { deliverAs: "steer", triggerTurn: false },
  );
}

function restoreWorkflow(
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  state: WorkflowJournalState,
  cause: WorkflowResumeCause,
): string | undefined {
  const definition = state.definition;
  try {
    rt.workflowRuntime.workflowManager.restore(
      definition,
      {
        workflowId: state.workflowId,
        startedAt: state.startedAt,
        sealed: state.sealed,
        steps: [...state.steps.values()],
        adopt: adoptableSteps(state),
      },
      rt.workflowTools.resolveWorkflowType,
      rt.workflowTools.createWorkflowRunner(ctx, definition.work_task, definition.name, cause),
      rt.core.manager.getSchedulingMaxConcurrent(),
    );
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function admitResumedWorkflow(rt: SubagentsRuntime, state: WorkflowJournalState): void {
  const workflows = rt.workflowRuntime;
  const root = rt.state.activeRootSessionId;
  workflows.workflowAdmissions.set(state.workflowId, {
    root,
    epoch: root === undefined ? 0 : readStopState(root).epoch,
  });
}

function resumeWorkflow(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  state: WorkflowJournalState,
  cause: WorkflowResumeCause,
): void {
  const workflows = rt.workflowRuntime;
  const live = workflows.workflowManager.isLive(state.workflowId);
  if (live && cause.cause === "restart") return;
  const name = state.definition.name;
  const failure = live
    ? "its stopped steps have not finished winding down. Run it again if it is still needed."
    : restoreWorkflow(rt, ctx, state, cause);
  if (failure !== undefined) {
    if (cause.cause === "stop") {
      workflows.writeWorkflowJournal(state.workflowId, { kind: "abandon" });
    }
    announceRevival(pi, `Workflow ${state.workflowId} "${name}" could not be resumed: ${failure}`);
    return;
  }
  rt.notifications.cancelNudge(`workflow:${state.workflowId}`);
  workflows.writeWorkflowJournal(state.workflowId, { kind: "resume", cause: cause.cause });
  admitResumedWorkflow(rt, state);
  const how =
    cause.cause === "stop"
      ? "was stopped with /stop and has resumed after /resume-work"
      : "was interrupted by a restart, reload, or session switch and has resumed";
  announceRevival(
    pi,
    `Workflow ${state.workflowId} "${name}" ${how} under the same id: ${describeRestoredSteps(state)}. ` +
      "Do not start it again; you will be notified when it completes.",
  );
}

function resumeCauseOf(state: WorkflowJournalState, stoppedEpoch: number): WorkflowResumeCause {
  return state.stoppedEpoch === stoppedEpoch
    ? { cause: "stop", stoppedEpoch }
    : { cause: "restart" };
}

async function settledInTime(work: Promise<WorkflowResult[]>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, USER_STOP_SETTLE_TIMEOUT_MS);
    timer.unref();
  });
  await Promise.race([work, limit]);
  clearTimeout(timer);
}

export function installWorkflowResume(pi: ExtensionAPI, rt: SubagentsRuntime) {
  function hydrate(ctx: ExtensionContext, rootSessionId: string): void {
    const manager = rt.workflowRuntime.workflowManager;
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      manager.remember(workflowResultOf(state));
    }
  }

  function resumeAfterStart(
    ctx: ExtensionContext,
    rootSessionId: string,
    reopenedEpoch: number,
  ): void {
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      if (rt.workflowRuntime.workflowManager.isLive(state.workflowId)) continue;
      if (isInterrupted(state) || state.stoppedEpoch === reopenedEpoch) {
        resumeWorkflow(pi, rt, ctx, state, resumeCauseOf(state, reopenedEpoch));
      } else if (state.settled !== undefined && !state.notified) {
        rt.workflowRuntime.scheduleCompletionNotice(workflowResultOf(state));
      }
    }
  }

  function resumeTargets(
    ctx: ExtensionContext,
    rootSessionId: string,
    stoppedEpoch: number,
  ): WorkflowJournalState[] {
    const manager = rt.workflowRuntime.workflowManager;
    return [...savedWorkflows(ctx, rootSessionId).values()].filter(
      (state) =>
        state.stoppedEpoch === stoppedEpoch ||
        (isInterrupted(state) && !manager.isLive(state.workflowId)),
    );
  }

  async function settleStopped(workflowIds: ReadonlySet<string>): Promise<void> {
    const manager = rt.workflowRuntime.workflowManager;
    const settling: Promise<WorkflowResult>[] = [];
    for (const id of workflowIds) {
      const completion = manager.isLive(id) ? manager.wait(id) : undefined;
      if (completion !== undefined) settling.push(completion);
    }
    if (settling.length > 0) await settledInTime(Promise.all(settling));
  }

  function moveUnresumedStop(rootSessionId: string, fromEpoch: number, toEpoch: number): void {
    const ctx = rt.state.currentCtx;
    if (!rt.state.journalActive || !ctx) return;
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      if (state.stoppedEpoch !== fromEpoch) continue;
      rt.workflowRuntime.writeWorkflowJournal(state.workflowId, { kind: "stop", epoch: toEpoch });
    }
  }

  function abandonStopped(workflowId: string): void {
    const ctx = rt.state.currentCtx;
    const rootSessionId = rt.state.activeRootSessionId;
    if (!rt.state.journalActive || !ctx || rootSessionId === undefined) return;
    const state = savedWorkflows(ctx, rootSessionId).get(workflowId);
    if (state?.stoppedEpoch === undefined) return;
    rt.workflowRuntime.writeWorkflowJournal(workflowId, { kind: "abandon" });
  }

  function resumeAfterReopen(
    ctx: ExtensionContext,
    rootSessionId: string,
    acknowledged: ReadonlySet<string>,
    stoppedEpoch: number,
  ): void {
    if (!rt.state.journalActive) return;
    for (const state of resumeTargets(ctx, rootSessionId, stoppedEpoch)) {
      if (!acknowledged.has(state.workflowId)) continue;
      resumeWorkflow(pi, rt, ctx, state, resumeCauseOf(state, stoppedEpoch));
    }
  }

  return {
    hydrate,
    resumeAfterStart,
    resumeTargets,
    settleStopped,
    moveUnresumedStop,
    abandonStopped,
    resumeAfterReopen,
  };
}
