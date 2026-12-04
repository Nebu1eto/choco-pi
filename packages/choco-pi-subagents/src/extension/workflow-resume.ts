import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readStopState } from "@choco-pi/shared/stop-control";
import { keepsOnRestore } from "../workflow.ts";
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
): boolean {
  const workflows = rt.workflowRuntime;
  if (workflows.workflowManager.isLive(state.workflowId)) return false;
  const name = state.definition.name;
  const failure = restoreWorkflow(rt, ctx, state, cause);
  if (failure !== undefined) {
    announceRevival(pi, `Workflow ${state.workflowId} "${name}" could not be resumed: ${failure}`);
    return false;
  }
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
  return true;
}

export function installWorkflowResume(pi: ExtensionAPI, rt: SubagentsRuntime) {
  function hydrate(ctx: ExtensionContext, rootSessionId: string): void {
    const manager = rt.workflowRuntime.workflowManager;
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      manager.remember(workflowResultOf(state));
    }
  }

  function resumeAfterStart(ctx: ExtensionContext, rootSessionId: string): void {
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      if (isInterrupted(state)) {
        resumeWorkflow(pi, rt, ctx, state, { cause: "restart" });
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
        !manager.isLive(state.workflowId) &&
        (state.stoppedEpoch === stoppedEpoch || isInterrupted(state)),
    );
  }

  function resumeAfterReopen(
    ctx: ExtensionContext,
    targets: readonly WorkflowJournalState[],
    stoppedEpoch: number,
  ): void {
    for (const state of targets) {
      resumeWorkflow(
        pi,
        rt,
        ctx,
        state,
        state.stoppedEpoch === stoppedEpoch
          ? { cause: "stop", stoppedEpoch }
          : { cause: "restart" },
      );
    }
  }

  return { hydrate, resumeAfterStart, resumeTargets, resumeAfterReopen };
}
