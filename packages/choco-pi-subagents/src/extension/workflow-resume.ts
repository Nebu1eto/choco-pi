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

export function installWorkflowResume(pi: ExtensionAPI, rt: SubagentsRuntime) {
  function savedWorkflows(ctx: ExtensionContext, rootSessionId: string) {
    return reduceWorkflowJournal(ctx.sessionManager.getEntries(), rootSessionId);
  }

  function isInterrupted(state: WorkflowJournalState): boolean {
    return state.settled === undefined && state.stoppedEpoch === undefined && !state.cancelled;
  }

  function hydrate(ctx: ExtensionContext, rootSessionId: string): void {
    const manager = rt.workflowRuntime.workflowManager;
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      manager.remember(workflowResultOf(state));
    }
  }

  function describe(state: WorkflowJournalState): string {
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

  function resumeWorkflow(
    ctx: ExtensionContext,
    state: WorkflowJournalState,
    cause: WorkflowResumeCause,
  ): boolean {
    const workflows = rt.workflowRuntime;
    if (workflows.workflowManager.isLive(state.workflowId)) return false;
    const adopt = new Set<string>();
    for (const step of state.definition.steps) {
      const saved = state.steps.get(step.id);
      if (saved?.agentId !== undefined && !keepsOnRestore(saved.status)) adopt.add(step.id);
    }
    const definition = state.definition;
    try {
      workflows.workflowManager.restore(
        definition,
        {
          workflowId: state.workflowId,
          startedAt: state.startedAt,
          sealed: state.sealed,
          steps: [...state.steps.values()],
          adopt,
        },
        rt.workflowTools.resolveWorkflowType,
        rt.workflowTools.createWorkflowRunner(ctx, definition.work_task, definition.name, cause),
        rt.core.manager.getSchedulingMaxConcurrent(),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      pi.sendMessage(
        {
          customType: "subagent-revival",
          content: `Workflow ${state.workflowId} "${definition.name}" could not be resumed: ${reason}`,
          display: true,
        },
        { deliverAs: "steer", triggerTurn: false },
      );
      return false;
    }
    workflows.writeWorkflowJournal(state.workflowId, { kind: "resume", cause: cause.cause });
    const root = rt.state.activeRootSessionId;
    workflows.workflowAdmissions.set(state.workflowId, {
      root,
      epoch: root === undefined ? 0 : readStopState(root).epoch,
    });
    const how =
      cause.cause === "stop"
        ? "was stopped with /stop and has resumed after /resume-work"
        : "was interrupted by a restart, reload, or session switch and has resumed";
    pi.sendMessage(
      {
        customType: "subagent-revival",
        content:
          `Workflow ${state.workflowId} "${definition.name}" ${how} under the same id: ${describe(state)}. ` +
          "Do not start it again; you will be notified when it completes.",
        display: true,
      },
      { deliverAs: "steer", triggerTurn: false },
    );
    return true;
  }

  function resumeAfterStart(ctx: ExtensionContext, rootSessionId: string): void {
    for (const state of savedWorkflows(ctx, rootSessionId).values()) {
      if (isInterrupted(state)) {
        resumeWorkflow(ctx, state, { cause: "restart" });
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
