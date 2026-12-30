import { getAvailableTypes, getAgentConfig } from "../agent-types.ts";
import {
  type AgentSession,
  type ExtensionContext,
  defineTool,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  type WorkflowStepDefinition,
  type WorkflowStepRunner,
  type WorkflowRunnerContext,
  type WorkflowRunnerResult,
  type WorkflowResult,
  WorkflowDefinitionSchema,
  WorkflowStepSchema,
} from "../workflow.ts";
import { buildInterruptionPrompt } from "../revival-journal.ts";
import { isRunningStatus, type AgentRecord } from "../types.ts";
import type { ReviewTicket } from "../review-rounds.ts";
import { resolveAgentInvocationConfig } from "../invocation-config.ts";
import { isWorktreeIsolationEnabled } from "../worktree.ts";
import { resolveModel } from "../model-resolver.ts";
import { promiseFrom } from "../promise-from.ts";
import { chooseVariant, loadPreferredVariants } from "../model-tiers.ts";
import { isWithinModelScope, checkModelScope } from "../model-scope.ts";
import { normalizeMaxTurns, getDefaultMaxTurns } from "../runner/turn-limit.ts";
import type { AgentInvocation } from "../types.ts";
import {
  getOutputTranscriptDefault,
  streamToOutputFile,
  createOutputFilePath,
  writeInitialEntry,
} from "../output-file.ts";
import { hostParams } from "../schema-bridge.ts";
import {
  isAdmissionOpen,
  ADMISSION_CLOSED_MESSAGE,
  readStopState,
} from "@choco-pi/shared/stop-control";
import { obj, str, opt, arr, bool } from "@earendil-works/pi-schema";
import { workflowResultView } from "../tool-output-keys.ts";
import { abortable } from "../abortable.ts";
import { splitGateKey, createActivityTracker, errorResult, textResult } from "./helpers.ts";
import type { SubagentsRuntime } from "./runtime.ts";

export type WorkflowResumeCause = { cause: "restart" } | { cause: "stop"; stoppedEpoch: number };

type ResolvedStep = ReturnType<typeof resolveWorkflowStepModel>;
type StepModel = ResolvedStep["model"];
type ActivityCallbacks = ReturnType<typeof createActivityTracker>["callbacks"];
type ActivityState = ReturnType<typeof createActivityTracker>["state"];

interface StepSpawn {
  step: WorkflowStepDefinition;
  prompt: string;
  workflowContext: WorkflowRunnerContext;
  model: StepModel;
  resolved: ResolvedStep;
  maxTurns: number | undefined;
  reviewTicket: ReviewTicket | undefined;
  callbacks: ActivityCallbacks;
}

function resolveWorkflowType(requested: string): string | undefined {
  const available = getAvailableTypes();
  if (available.includes(requested)) return requested;
  const matches = available.filter((type) => type.toLowerCase() === requested.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function resolveWorkflowStepModel(ctx: ExtensionContext, step: WorkflowStepDefinition) {
  const config = getAgentConfig(step.subagent_type);
  const resolvedConfig = resolveAgentInvocationConfig(config, step, {
    worktreeAllowed: isWorktreeIsolationEnabled(),
  });
  let model = ctx.model;
  let fromInput = false;
  if (resolvedConfig.modelInput) {
    const resolution = resolveModel(resolvedConfig.modelInput, ctx.modelRegistry);
    switch (resolution.tag) {
      case "error":
        if (resolvedConfig.modelFromParams) throw new Error(resolution.message);
        break;
      case "resolved":
        model = resolution.model;
        fromInput = true;
        break;
    }
  }
  return { config, resolvedConfig, model, fromInput };
}

function sessionOwner(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

function stepResultStatus(
  record: AgentRecord,
  signal: AbortSignal,
): WorkflowRunnerResult["status"] {
  if (record.status === "completed" || record.status === "steered") return "completed";
  return signal.aborted && record.status === "stopped" ? "cancelled" : "error";
}

function stepInvocation(
  ctx: ExtensionContext,
  model: StepModel,
  resolvedConfig: ResolvedStep["resolvedConfig"],
): AgentInvocation {
  const parentModelId = ctx.model?.id;
  const effectiveModelId = model?.id;
  return {
    modelName:
      effectiveModelId && effectiveModelId !== parentModelId
        ? (model?.name ?? effectiveModelId).replace(/^Claude\s+/i, "").toLowerCase()
        : undefined,
    thinking: resolvedConfig.thinking,
    maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
    isolated: resolvedConfig.isolated,
    inheritContext: false,
    runInBackground: true,
    isolation: resolvedConfig.isolation,
    fastMode: resolvedConfig.fastMode,
    daybreak: resolvedConfig.daybreak,
  };
}

const STEP_CANCELLED_TEXT = "The workflow step was cancelled before its agent started.";

class WorkflowStepLaunch {
  private readonly pi: ExtensionAPI;
  private readonly rt: SubagentsRuntime;
  private readonly ctx: ExtensionContext;
  private readonly workTask: string | undefined;
  private readonly stepDescription: string;
  private readonly owner: string | undefined;
  private readonly resumeCause: WorkflowResumeCause | undefined;

  constructor(
    pi: ExtensionAPI,
    rt: SubagentsRuntime,
    ctx: ExtensionContext,
    workTask: string | undefined,
    workflowName: string,
    resumeCause: WorkflowResumeCause | undefined,
  ) {
    this.pi = pi;
    this.rt = rt;
    this.ctx = ctx;
    this.workTask = workTask;
    const trimmedWorkflowName = workflowName.trim();
    this.stepDescription = trimmedWorkflowName
      ? `Workflow: ${trimmedWorkflowName}`
      : "Workflow step";
    this.owner = sessionOwner(ctx);
    this.resumeCause = resumeCause;
  }

  providerKey(step: WorkflowStepDefinition): string | undefined {
    try {
      const model = resolveWorkflowStepModel(this.ctx, step).model;
      return model === undefined ? "unknown" : `${model.provider.toLowerCase()}/${model.id}`;
    } catch {
      return undefined;
    }
  }

  isProviderAvailable(gateKey: string): boolean {
    const { provider, modelId } = splitGateKey(gateKey);
    return this.rt.core.manager.isProviderAvailable(provider, this.owner, modelId);
  }

  refreshProvider(gateKey: string) {
    const { provider, modelId } = splitGateKey(gateKey);
    return this.rt.core.manager.refreshProviderBlock(provider, this.owner, modelId);
  }

  unavailableMessage(gateKey: string) {
    const { provider, modelId } = splitGateKey(gateKey);
    return this.rt.core.manager.providerUnavailableMessage(provider, this.owner, modelId);
  }

  private async awaitStep(
    id: string,
    record: AgentRecord,
    workflowContext: WorkflowRunnerContext,
  ): Promise<WorkflowRunnerResult> {
    const abort = () => this.rt.core.manager.abort(id);
    workflowContext.signal.addEventListener("abort", abort, { once: true });
    if (workflowContext.signal.aborted) abort();
    try {
      while (record.status === "queued") {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, this.rt.notifications.QUEUE_WAIT_POLL_MS),
        );
      }
      if (record.promise) await record.promise;
    } finally {
      workflowContext.signal.removeEventListener("abort", abort);
    }

    const status = stepResultStatus(record, workflowContext.signal);
    return {
      status,
      output: record.result,
      error:
        status === "completed"
          ? undefined
          : (record.error ?? `Agent ended with status ${record.status}.`),
      agentId: id,
    };
  }

  private async chooseStepModel(resolved: ResolvedStep): Promise<StepModel> {
    if (!resolved.fromInput || !resolved.model) return resolved.model;
    const ctx = this.ctx;
    return chooseVariant(
      resolved.model,
      await loadPreferredVariants(),
      ctx.modelRegistry,
      (candidate) => isWithinModelScope(candidate, ctx.cwd, ctx.modelRegistry),
    ).model;
  }

  private enforceModelScope(
    step: WorkflowStepDefinition,
    resolved: ResolvedStep,
    model: StepModel,
  ): void {
    const scopeVerdict = checkModelScope({
      model,
      cwd: this.ctx.cwd,
      modelRegistry: this.ctx.modelRegistry,
      callerSupplied: resolved.resolvedConfig.callerOverridesRoleModel,
      agentLabel: resolved.config?.displayName ?? step.subagent_type,
      modelInput: resolved.resolvedConfig.modelInput,
    });
    if (scopeVerdict.kind === "error") throw new Error(scopeVerdict.message);
    if (scopeVerdict.kind === "warn") this.ctx.ui.notify(scopeVerdict.message, "warning");
  }

  private async admitStep(
    step: WorkflowStepDefinition,
    signal: AbortSignal,
  ): Promise<ReviewTicket | undefined> {
    if (signal.aborted) throw new Error(STEP_CANCELLED_TEXT);
    const admission = await this.rt.registry.admitReviewRound(
      this.ctx,
      step.subagent_type,
      this.workTask,
      "workflow",
      this.owner,
    );
    if (admission.kind === "refused") throw new Error(admission.message);
    const reviewTicket = this.rt.registry.ticketOf(admission);
    if (signal.aborted) {
      await this.releaseTicket(reviewTicket);
      throw new Error(STEP_CANCELLED_TEXT);
    }
    return reviewTicket;
  }

  private async releaseTicket(reviewTicket: ReviewTicket | undefined): Promise<void> {
    if (reviewTicket !== undefined) await this.rt.registry.reviewRounds.release(reviewTicket);
  }

  private async spawnStep(spawn: StepSpawn): Promise<string> {
    const { step, resolved, workflowContext, reviewTicket } = spawn;
    const resolvedConfig = resolved.resolvedConfig;
    const invocation = stepInvocation(this.ctx, spawn.model, resolvedConfig);
    try {
      return this.rt.core.manager.spawn(this.pi, this.ctx, step.subagent_type, spawn.prompt, {
        reviewTicket,
        description: this.stepDescription,
        name: step.id,
        model: spawn.model,
        maxTurns: spawn.maxTurns,
        isolated: resolvedConfig.isolated,
        inheritContext: false,
        thinkingLevel: resolvedConfig.thinking,
        fastModeRequested: resolvedConfig.fastMode,
        daybreakRequested: resolvedConfig.daybreak,
        isBackground: true,
        isolation: resolvedConfig.isolation,
        invocation,
        signal: workflowContext.signal,
        workflowId: workflowContext.workflowId,
        workflowStepId: step.id,
        rootSessionId: this.ctx.sessionManager.getSessionId(),
        ...spawn.callbacks,
      });
    } catch (error) {
      await this.releaseTicket(reviewTicket);
      throw error;
    }
  }

  private announceStep(
    record: AgentRecord,
    step: WorkflowStepDefinition,
    workflowContext: WorkflowRunnerContext,
    state: ActivityState,
  ): void {
    const id = record.id;
    this.rt.agentActivity.set(id, state);
    this.rt.views.fleet.ensureTimer();
    this.rt.views.fleet.update();
    this.rt.notifications.emitLifecycle("subagents:created", {
      id,
      type: step.subagent_type,
      description: record.description,
      isBackground: true,
      workflowId: workflowContext.workflowId,
      workflowStepId: step.id,
    });
  }

  async run(
    step: WorkflowStepDefinition,
    prompt: string,
    workflowContext: WorkflowRunnerContext,
  ): Promise<WorkflowRunnerResult> {
    const ctx = this.ctx;
    const resolved = resolveWorkflowStepModel(ctx, step);
    const model = await this.chooseStepModel(resolved);
    this.enforceModelScope(step, resolved, model);

    const maxTurns = normalizeMaxTurns(resolved.resolvedConfig.maxTurns ?? getDefaultMaxTurns());
    const { state, callbacks } = createActivityTracker(maxTurns);
    const outputTranscript = resolved.config?.outputTranscript ?? getOutputTranscriptDefault();

    let id = "";
    const originalOnSessionCreated = callbacks.onSessionCreated;
    callbacks.onSessionCreated = (session: AgentSession) => {
      originalOnSessionCreated(session);
      const record = this.rt.core.manager.getRecord(id);
      if (record?.outputFile) {
        record.outputCleanup = streamToOutputFile(session, record.outputFile, id, ctx.cwd);
      }
    };

    const reviewTicket = await this.admitStep(step, workflowContext.signal);
    id = await this.spawnStep({
      step,
      prompt,
      workflowContext,
      model,
      resolved,
      maxTurns,
      reviewTicket,
      callbacks,
    });
    workflowContext.onAgentStarted(id);

    const record = this.rt.core.manager.getRecord(id);
    if (!record) throw new Error(`Workflow step "${step.id}" disappeared after launch.`);
    record.resultConsumed = !this.rt.workflowRuntime.workflowManager.shouldNotifySteps(
      workflowContext.workflowId,
    );
    if (outputTranscript) {
      record.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
      writeInitialEntry(record.outputFile, id, prompt, ctx.cwd);
    }
    this.announceStep(record, step, workflowContext, state);
    return this.awaitStep(id, record, workflowContext);
  }

  private async resumeAdopted(
    agentId: string,
    live: AgentRecord | undefined,
    reviewTicket: ReviewTicket | undefined,
    signal: AbortSignal,
  ): Promise<AgentRecord | undefined> {
    const manager = this.rt.core.manager;
    const continuation = buildInterruptionPrompt({
      unclean: false,
      steers: [],
      cause: this.resumeCause?.cause ?? "restart",
    });
    try {
      if (live !== undefined) {
        return await manager.resumeCurrent(live, () => !signal.aborted, continuation, reviewTicket);
      }
      return await manager.resumeDormant(
        agentId,
        continuation,
        this.rt.revival.revivalContext(this.ctx, this.rt.state.revivalGeneration),
        { reviewTicket, signal, preserveWorkflow: true },
      );
    } catch (error) {
      await this.releaseTicket(reviewTicket);
      throw error;
    }
  }

  async adopt(
    step: WorkflowStepDefinition,
    agentId: string,
    prompt: string,
    workflowContext: WorkflowRunnerContext,
  ): Promise<WorkflowRunnerResult> {
    const manager = this.rt.core.manager;
    const live = manager.getRecord(agentId);
    if (live !== undefined && (isRunningStatus(live.status) || live.status === "queued")) {
      workflowContext.onAgentStarted(agentId);
      return this.awaitStep(agentId, live, workflowContext);
    }
    const resumable =
      live !== undefined ? live.session !== undefined : manager.canResumeDormant(agentId);
    if (!resumable) return this.run(step, prompt, workflowContext);
    const reviewTicket = await this.admitStep(step, workflowContext.signal);
    const record = await this.resumeAdopted(agentId, live, reviewTicket, workflowContext.signal);
    if (record === undefined) {
      await this.releaseTicket(reviewTicket);
      return this.run(step, prompt, workflowContext);
    }
    workflowContext.onAgentStarted(agentId);
    record.resultConsumed = !this.rt.workflowRuntime.workflowManager.shouldNotifySteps(
      workflowContext.workflowId,
    );
    this.rt.views.fleet.ensureTimer();
    this.rt.views.fleet.update();
    this.rt.revival.reviveDescendants(
      this.ctx,
      agentId,
      this.resumeCause?.cause === "stop" ? this.resumeCause.stoppedEpoch : undefined,
    );
    return this.awaitStep(agentId, record, workflowContext);
  }
}

function createWorkflowRunnerFor(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  workTask: string | undefined,
  workflowName: string,
  resumeCause?: WorkflowResumeCause,
): WorkflowStepRunner {
  const launch = new WorkflowStepLaunch(pi, rt, ctx, workTask, workflowName, resumeCause);
  return {
    providerKey: (step) => launch.providerKey(step),
    isProviderAvailable: (gateKey) => launch.isProviderAvailable(gateKey),
    refreshProvider: (gateKey) => launch.refreshProvider(gateKey),
    unavailableMessage: (gateKey) => launch.unavailableMessage(gateKey),
    run: (step, prompt, workflowContext) => launch.run(step, prompt, workflowContext),
    adopt: (step, agentId, prompt, workflowContext) =>
      launch.adopt(step, agentId, prompt, workflowContext),
  };
}

type WorkflowRunnerFactory = (
  ctx: ExtensionContext,
  workTask: string | undefined,
  workflowName: string,
  resumeCause?: WorkflowResumeCause,
) => WorkflowStepRunner;

function workflowStartedText(result: WorkflowResult): string {
  const mode = result.dynamic
    ? "dynamic (call workflow_update with finish: true when the plan is complete)"
    : "automatic";
  return (
    `Workflow started.\nWorkflow ID: ${result.workflowId}\nName: ${result.name}\n` +
    `Steps: ${result.steps.length}\nMode: ${mode}\n\n` +
    "You will be notified when the workflow completes. Use get_workflow_result for aggregate status and per-step outputs."
  );
}

function workflowRunTool(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  createWorkflowRunner: WorkflowRunnerFactory,
) {
  return defineTool({
    name: "workflow_run",
    label: "Run workflow",
    description: "Launch a dependency-aware workflow of subagents.",
    promptSnippet: "Launch a dynamic DAG workflow of subagents",
    parameters: hostParams(WorkflowDefinitionSchema),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const runRoot = sessionOwner(ctx);
      if (!(await rt.revival.refreshAgentsForSession())) {
        return errorResult(
          "Session changed while agent definitions were loading; the workflow was not started.",
        );
      }
      if (!isAdmissionOpen(runRoot)) return errorResult(ADMISSION_CLOSED_MESSAGE);
      try {
        const result = rt.workflowRuntime.workflowManager.start(
          params,
          resolveWorkflowType,
          createWorkflowRunner(ctx, params.work_task, params.name),
          rt.core.manager.getSchedulingMaxConcurrent(),
        );
        rt.workflowRuntime.workflowAdmissions.set(result.workflowId, {
          root: runRoot,
          epoch: runRoot === undefined ? 0 : readStopState(runRoot).epoch,
        });
        pi.events.emit("subagents:workflow_created", result);
        return textResult(workflowStartedText(result));
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  });
}

function workflowUpdateTool(rt: SubagentsRuntime) {
  return defineTool({
    name: "workflow_update",
    label: "Update workflow",
    description: "Add, replace, or finish pending workflow steps; requires steps or finish: true.",
    promptSnippet: "Adjust a running subagent workflow",
    parameters: hostParams(
      obj({
        workflow_id: str(),
        steps: opt(arr(WorkflowStepSchema, { minItems: 1 })),
        finish: opt(bool()),
      }),
    ),
    execute: async (_toolCallId, params) => {
      if (!(await rt.revival.refreshAgentsForSession())) {
        return errorResult(
          "Session changed while agent definitions were loading; the workflow was not updated.",
        );
      }
      if (!params.steps && params.finish !== true) {
        return errorResult("workflow_update requires `steps` or `finish: true`.");
      }
      const workflows = rt.workflowRuntime.workflowManager;
      try {
        let result = params.steps
          ? workflows.update(params.workflow_id, params.steps, resolveWorkflowType)
          : workflows.get(params.workflow_id);
        if (!result) return errorResult(`Workflow not found: "${params.workflow_id}".`);
        if (params.finish === true) result = workflows.finish(params.workflow_id);
        return textResult(JSON.stringify(workflowResultView(result), null, 2));
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  });
}

const WAIT_CANCELLED_TEXT =
  "Result wait cancelled. The agent continues and its result remains unconsumed.";

async function awaitWorkflowResult(
  rt: SubagentsRuntime,
  workflowId: string,
  current: WorkflowResult,
  signal: AbortSignal | undefined,
): Promise<WorkflowResult | undefined> {
  if (current.status !== "running" && current.status !== "waiting") return current;
  const completion = rt.workflowRuntime.workflowManager.wait(workflowId);
  if (!completion) return current;
  try {
    return await abortable(completion, signal);
  } catch (error) {
    if (signal?.aborted) return undefined;
    throw error;
  }
}

function consumeWorkflowResult(rt: SubagentsRuntime, workflowId: string): void {
  rt.workflowRuntime.workflowManager.markConsumed(workflowId);
  rt.notifications.cancelNudge(`workflow:${workflowId}`);
  rt.workflowRuntime.markNotified(workflowId);
}

function workflowResultTool(rt: SubagentsRuntime) {
  return defineTool({
    name: "get_workflow_result",
    label: "Get workflow result",
    description: "Retrieve aggregate workflow status and step outputs.",
    promptSnippet: "Get aggregate subagent workflow results",
    parameters: hostParams(
      obj({
        workflow_id: str(),
        wait: opt(bool()),
      }),
    ),
    execute: async (_toolCallId, params, signal) => {
      const current = rt.workflowRuntime.workflowManager.get(params.workflow_id);
      if (!current) return errorResult(`Workflow not found: "${params.workflow_id}".`);
      const result = params.wait
        ? await awaitWorkflowResult(rt, params.workflow_id, current, signal)
        : current;
      if (result === undefined) return textResult(WAIT_CANCELLED_TEXT);
      if (result.completedAt !== undefined) consumeWorkflowResult(rt, params.workflow_id);
      const serialized = JSON.stringify(workflowResultView(result), null, 2);
      if (params.wait && result.dynamic && !result.sealed && result.status === "waiting") {
        return textResult(
          "Workflow is idle and remains open. Add steps with workflow_update, or seal it with workflow_update { finish: true }.\n\n" +
            serialized,
        );
      }
      return textResult(serialized);
    },
  });
}

function workflowCancelTool(rt: SubagentsRuntime) {
  return defineTool({
    name: "workflow_cancel",
    label: "Cancel workflow",
    description: "Cancel pending and running workflow steps.",
    promptSnippet: "Cancel a running subagent workflow",
    parameters: hostParams(obj({ workflow_id: str() })),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        rt.workflowResume.abandonStopped(params.workflow_id);
        try {
          return textResult(
            JSON.stringify(
              workflowResultView(rt.workflowRuntime.workflowManager.cancel(params.workflow_id)),
              null,
              2,
            ),
          );
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
      }),
  });
}

export function installWorkflowTools(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const createWorkflowRunner: WorkflowRunnerFactory = (ctx, workTask, workflowName, resumeCause) =>
    createWorkflowRunnerFor(pi, rt, ctx, workTask, workflowName, resumeCause);

  pi.registerTool(workflowRunTool(pi, rt, createWorkflowRunner));
  pi.registerTool(workflowUpdateTool(rt));
  pi.registerTool(workflowResultTool(rt));
  pi.registerTool(workflowCancelTool(rt));

  return { createWorkflowRunner, resolveWorkflowType };
}
