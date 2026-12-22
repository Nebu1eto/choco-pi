import { randomUUID } from "node:crypto";
import { setLongTimeout, type LongTimer } from "@choco-pi/shared/long-timer";
import { arr, bool, compile, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import {
  providerKeyFromUnavailableMessage,
  providerUnavailableMessage,
} from "./provider-health.ts";
import { WORK_TASK_PATTERN } from "./review-rounds.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function thinkingLevelSchema(description?: string) {
  return description === undefined
    ? oneOf(THINKING_LEVELS)
    : oneOf(THINKING_LEVELS, { description });
}

const STEP_ID_PATTERN = "^[A-Za-z][A-Za-z0-9_-]{0,63}$";
const TEMPLATE_REFERENCE =
  /\{\{\s*steps\.([A-Za-z][A-Za-z0-9_-]{0,63})\.([A-Za-z][A-Za-z0-9_-]*)\s*\}\}/g;

export const WORKFLOW_REFERENCE_MAX_CHARS = 32_000;

export const WorkflowStepSchema = obj({
  id: str({
    pattern: STEP_ID_PATTERN,
    description: "Unique step id (letters, digits, underscore, hyphen; starts with a letter).",
  }),
  subagent_type: str({ description: "Enabled agent type that executes this step." }),
  prompt: str({
    description: "Step prompt. Upstream output references use {{steps.<id>.output}}.",
  }),
  needs: opt(
    arr(str({ pattern: STEP_ID_PATTERN }), {
      uniqueItems: true,
      description: "Step ids that must settle before this step starts.",
    }),
  ),
  model: opt(str({ description: "Optional model override." })),
  thinking: opt(thinkingLevelSchema()),
  fast_mode: opt(bool({ description: "Request fast mode for this step." })),
  daybreak: opt(bool({ description: "Request Daybreak for this step." })),
  max_turns: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: "Per-step turn limit override.",
    }),
  ),
  timeout_ms: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: "Per-step wall-clock timeout. Omit for no timeout.",
    }),
  ),
  isolation: opt(oneOf(["worktree", "off"])),
  continue_on_error: opt(
    bool({
      description:
        "Continue scheduling dependent steps if this step fails. Default: false (fail fast).",
    }),
  ),
});

export const WorkflowDefinitionSchema = obj({
  name: str({ minLength: 1, maxLength: 120 }),
  work_task: opt(
    str({
      pattern: WORK_TASK_PATTERN,
      description:
        "Stable id of the work task this review or verification belongs to (lowercase, digits, hyphens). Required for review roles (reviewer) and verification roles (verifier); reuse it for every round of the same task.",
    }),
  ),
  dynamic: opt(
    bool({
      description:
        "Keep the workflow open while idle so workflow_update can add steps based on results.",
    }),
  ),
  steps: arr(WorkflowStepSchema, { minItems: 1 }),
});

const workflowDefinitionValidator = compile(WorkflowDefinitionSchema);

export type WorkflowStepDefinition = Static<typeof WorkflowStepSchema>;
export type WorkflowDefinition = Static<typeof WorkflowDefinitionSchema>;

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "error"
  | "skipped"
  | "cancelled";
export type WorkflowStatus =
  | "running"
  | "waiting"
  | "completed"
  | "completed_with_errors"
  | "error"
  | "cancelled"
  | "interrupted";

export type WorkflowStepResult = {
  id: string;
  agentId?: string;
  status: WorkflowStepStatus;
  output?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
};

export type WorkflowResult = {
  workflowId: string;
  name: string;
  dynamic: boolean;
  sealed: boolean;
  status: WorkflowStatus;
  startedAt: number;
  completedAt?: number;
  steps: WorkflowStepResult[];
};

export type WorkflowRunnerResult = {
  status: "completed" | "error" | "cancelled";
  output?: string;
  error?: string;
  agentId?: string;
};

export type WorkflowRunnerContext = {
  workflowId: string;
  signal: AbortSignal;
  onAgentStarted(agentId: string): void;
};

export type WorkflowStepRunner = {
  providerKey?(step: WorkflowStepDefinition): string | undefined;
  isProviderAvailable?(providerKey: string): boolean;
  refreshProvider?: (providerKey: string) => Promise<void>;
  unavailableMessage?(providerKey: string): string;
  run(
    step: WorkflowStepDefinition,
    prompt: string,
    context: WorkflowRunnerContext,
  ): Promise<WorkflowRunnerResult>;
  adopt?(
    step: WorkflowStepDefinition,
    agentId: string,
    prompt: string,
    context: WorkflowRunnerContext,
  ): Promise<WorkflowRunnerResult>;
};

export type WorkflowEvent =
  | { kind: "start"; workflowId: string; startedAt: number; definition: WorkflowDefinition }
  | { kind: "definition"; workflowId: string; definition: WorkflowDefinition; sealed: boolean }
  | { kind: "step"; workflowId: string; step: WorkflowStepResult }
  | { kind: "cancel"; workflowId: string }
  | { kind: "settle"; workflowId: string; result: WorkflowResult };

export type WorkflowEventSink = (event: WorkflowEvent) => void;

export type WorkflowRestore = {
  workflowId: string;
  startedAt: number;
  sealed: boolean;
  steps: readonly WorkflowStepResult[];
  adopt: ReadonlySet<string>;
};

function unavailableProvider(error: string | undefined): string | undefined {
  return providerKeyFromUnavailableMessage(error);
}

function refusalCovers(refused: string, stepKey: string | undefined): boolean {
  return stepKey !== undefined && (stepKey === refused || stepKey.startsWith(`${refused}/`));
}

export type WorkflowTypeResolver = (requested: string) => string | undefined;

type WorkflowBoundaryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | WorkflowBoundaryValue[]
  | { [key: string]: WorkflowBoundaryValue };

function parseWorkflowDefinition(input: WorkflowBoundaryValue): WorkflowDefinition {
  if (workflowDefinitionValidator.check(input)) return structuredClone(input);
  for (const error of workflowDefinitionValidator.errors(input)) {
    const path = error.path || "/";
    throw new Error(`Invalid workflow definition: ${path}: ${error.message}`);
  }
  throw new Error("Invalid workflow definition: invalid workflow definition");
}

function templateReferences(prompt: string): { id: string; field: string }[] {
  const refs: { id: string; field: string }[] = [];
  for (const match of prompt.matchAll(TEMPLATE_REFERENCE)) {
    refs.push({ id: match[1], field: match[2] });
  }
  return refs;
}

function ancestorsOf(id: string, byId: Map<string, WorkflowStepDefinition>): Set<string> {
  const ancestors = new Set<string>();
  const visit = (current: string) => {
    for (const dependency of byId.get(current)?.needs ?? []) {
      if (ancestors.has(dependency)) continue;
      ancestors.add(dependency);
      visit(dependency);
    }
  };
  visit(id);
  return ancestors;
}

type StepsById = Map<string, WorkflowStepDefinition>;
type TemplateReference = ReturnType<typeof templateReferences>[number];

function resolveStepTypes(
  definition: WorkflowDefinition,
  resolveType: WorkflowTypeResolver,
): StepsById {
  const byId: StepsById = new Map();
  for (const step of definition.steps) {
    if (byId.has(step.id))
      throw new Error(`Invalid workflow definition: duplicate step id "${step.id}".`);
    const resolvedType = resolveType(step.subagent_type);
    if (!resolvedType) {
      throw new Error(
        `Invalid workflow definition: step "${step.id}" uses unknown or disabled agent type "${step.subagent_type}".`,
      );
    }
    step.subagent_type = resolvedType;
    step.needs ??= [];
    byId.set(step.id, step);
  }
  return byId;
}

function assertKnownDependencies(definition: WorkflowDefinition, byId: StepsById): void {
  for (const step of definition.steps) {
    for (const dependency of step.needs ?? []) {
      if (!byId.has(dependency)) {
        throw new Error(
          `Invalid workflow definition: step "${step.id}" needs unknown step "${dependency}".`,
        );
      }
      if (dependency === step.id) {
        throw new Error(`Invalid workflow definition: cycle detected at step "${step.id}".`);
      }
    }
  }
}

function dependencyGraph(definition: WorkflowDefinition) {
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of definition.steps) {
    indegree.set(step.id, step.needs?.length ?? 0);
    for (const dependency of step.needs ?? []) {
      const list = dependents.get(dependency) ?? [];
      list.push(step.id);
      dependents.set(dependency, list);
    }
  }
  return { indegree, dependents };
}

function assertAcyclic(definition: WorkflowDefinition): void {
  const { indegree, dependents } = dependencyGraph(definition);
  const ready = definition.steps
    .filter((step) => indegree.get(step.id) === 0)
    .map((step) => step.id);
  let visited = 0;
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index];
    visited++;
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, remaining);
      if (remaining === 0) ready.push(dependent);
    }
  }
  if (visited === definition.steps.length) return;
  const cyclic = definition.steps
    .filter((step) => (indegree.get(step.id) ?? 0) > 0)
    .map((step) => step.id);
  throw new Error(`Invalid workflow definition: cycle detected involving ${cyclic.join(", ")}.`);
}

function referenceProblem(
  step: WorkflowStepDefinition,
  reference: TemplateReference,
  byId: StepsById,
  ancestors: ReadonlySet<string>,
): string | undefined {
  if (reference.field !== "output") {
    return `step "${step.id}" has unsupported reference "steps.${reference.id}.${reference.field}"; only .output is available.`;
  }
  if (!byId.has(reference.id)) {
    return `step "${step.id}" references unknown step "${reference.id}".`;
  }
  if (!ancestors.has(reference.id)) {
    return `step "${step.id}" references "${reference.id}" but it is not an upstream dependency.`;
  }
  return undefined;
}

function assertUpstreamReferences(definition: WorkflowDefinition, byId: StepsById): void {
  for (const step of definition.steps) {
    const ancestors = ancestorsOf(step.id, byId);
    for (const reference of templateReferences(step.prompt)) {
      const problem = referenceProblem(step, reference, byId, ancestors);
      if (problem !== undefined) throw new Error(`Invalid workflow definition: ${problem}`);
    }
  }
}

export function validateWorkflowDefinition(
  input: WorkflowBoundaryValue,
  resolveType: WorkflowTypeResolver,
): WorkflowDefinition {
  const definition = parseWorkflowDefinition(input);
  const byId = resolveStepTypes(definition, resolveType);
  assertKnownDependencies(definition, byId);
  assertAcyclic(definition);
  assertUpstreamReferences(definition, byId);
  return definition;
}

function boundedReference(output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  const suffix = `\n...[truncated to ${maxChars} characters]`;
  return output.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

export function renderWorkflowPrompt(
  prompt: string,
  results: ReadonlyMap<string, Pick<WorkflowStepResult, "output">>,
  maxChars = WORKFLOW_REFERENCE_MAX_CHARS,
): string {
  if (!Number.isInteger(maxChars) || maxChars < 1)
    throw new Error("maxChars must be a positive integer.");
  return prompt.replace(TEMPLATE_REFERENCE, (_raw, id: string, field: string) => {
    if (field !== "output") throw new Error(`Unsupported workflow template field: ${field}`);
    const result = results.get(id);
    if (!result) throw new Error(`Workflow template result is unavailable: ${id}`);
    return boundedReference(result.output ?? "", maxChars);
  });
}

function terminal(status: WorkflowStepStatus): boolean {
  return status !== "pending" && status !== "running";
}

export function keepsOnRestore(status: WorkflowStepStatus): boolean {
  return status === "completed" || status === "error" || status === "skipped";
}

const MAX_ARCHIVED_WORKFLOWS = 200;

type ProviderGate =
  | { kind: "open" }
  | { kind: "rechecking" }
  | { kind: "unavailable"; error: string };

function finishedStepError(
  step: WorkflowStepDefinition,
  result: WorkflowRunnerResult,
  status: WorkflowStepStatus,
  timedOut: boolean,
): string | undefined {
  if (timedOut) return `Step timed out after ${step.timeout_ms}ms.`;
  if (status === "cancelled") return "Step cancelled.";
  return result.error;
}

class WorkflowController {
  readonly id: string;
  readonly completion: Promise<WorkflowResult>;
  private definition: WorkflowDefinition;
  private readonly runner: WorkflowStepRunner;
  private readonly maxConcurrent: number;
  private readonly onComplete?: (result: WorkflowResult) => void;
  private readonly states = new Map<string, WorkflowStepResult>();
  private readonly stepControllers = new Map<string, AbortController>();
  private readonly providerAborts = new Map<string, string>();
  private readonly progressWaiters = new Set<(result: WorkflowResult) => void>();
  private resolveCompletion!: (result: WorkflowResult) => void;
  private runningCount = 0;
  private readonly providerRechecks = new Set<string>();
  private readonly recheckedProviders = new Set<string>();
  private sealed: boolean;
  private settled = false;
  private cancelled = false;
  private failFastError: string | undefined;
  private status: WorkflowStatus = "running";
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private suspended = false;
  private readonly onEvent?: WorkflowEventSink;
  private readonly adoptOnStart = new Set<string>();

  constructor(
    definition: WorkflowDefinition,
    runner: WorkflowStepRunner,
    maxConcurrent: number,
    onComplete?: (result: WorkflowResult) => void,
    onEvent?: WorkflowEventSink,
    restore?: WorkflowRestore,
  ) {
    this.id = restore?.workflowId ?? randomUUID().slice(0, 17);
    this.startedAt = restore?.startedAt ?? Date.now();
    this.definition = definition;
    this.runner = runner;
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.onComplete = onComplete;
    this.onEvent = onEvent;
    this.sealed = restore?.sealed ?? definition.dynamic !== true;
    const saved = new Map((restore?.steps ?? []).map((step) => [step.id, step]));
    for (const step of definition.steps) this.initStepState(step, saved.get(step.id), restore);
    if (restore !== undefined) {
      this.reapplyRestoredFailure(definition);
    } else {
      this.emit({
        kind: "start",
        workflowId: this.id,
        startedAt: this.startedAt,
        definition: this.definition,
      });
    }
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve;
    });
  }

  private initStepState(
    step: WorkflowStepDefinition,
    prior: WorkflowStepResult | undefined,
    restore: WorkflowRestore | undefined,
  ): void {
    if (prior !== undefined && keepsOnRestore(prior.status)) {
      this.states.set(step.id, { ...prior });
      return;
    }
    if (prior?.agentId !== undefined && restore?.adopt.has(step.id) === true) {
      this.states.set(step.id, { id: step.id, status: "pending", agentId: prior.agentId });
      this.adoptOnStart.add(step.id);
      return;
    }
    this.states.set(step.id, { id: step.id, status: "pending" });
  }

  private reapplyRestoredFailure(definition: WorkflowDefinition): void {
    const hardError = definition.steps.find(
      (step) => this.states.get(step.id)?.status === "error" && step.continue_on_error !== true,
    );
    if (hardError === undefined) return;
    this.failFastError = `Step "${hardError.id}" failed: ${this.states.get(hardError.id)?.error ?? "unknown error"}`;
    for (const step of definition.steps) {
      const state = this.states.get(step.id)!;
      if (state.status !== "pending" || this.adoptOnStart.has(step.id)) continue;
      state.status = "skipped";
      state.error = this.failFastError;
      state.completedAt = Date.now();
      this.emitStep(state);
    }
  }

  start(): void {
    queueMicrotask(() => {
      if (this.suspended) return;
      for (const step of this.definition.steps) {
        if (!this.adoptOnStart.has(step.id)) continue;
        this.adoptOnStart.delete(step.id);
        this.launch(step, this.states.get(step.id)?.agentId);
      }
      this.pump();
    });
  }

  suspend(): void {
    if (this.settled) return;
    this.suspended = true;
  }

  private emit(event: WorkflowEvent): void {
    if (this.suspended || this.onEvent === undefined) return;
    try {
      this.onEvent(event);
    } catch {}
  }

  private emitStep(state: WorkflowStepResult): void {
    this.emit({ kind: "step", workflowId: this.id, step: { ...state } });
  }

  snapshot(): WorkflowResult {
    return {
      workflowId: this.id,
      name: this.definition.name,
      dynamic: this.definition.dynamic === true,
      sealed: this.sealed,
      status: this.status,
      startedAt: this.startedAt,
      completedAt: this.completedAt,
      steps: this.definition.steps.map((step) => ({ ...this.states.get(step.id)! })),
    };
  }

  wait(): Promise<WorkflowResult> {
    if (this.settled || this.sealed || this.definition.dynamic !== true) return this.completion;
    const result = this.snapshot();
    if (result.status === "waiting") return Promise.resolve(result);
    return new Promise((resolve) => this.progressWaiters.add(resolve));
  }

  isSettledBefore(cutoff: number): boolean {
    return this.completedAt !== undefined && this.completedAt < cutoff;
  }

  isSettled(): boolean {
    return this.settled || this.suspended;
  }

  shouldNotifySteps(): boolean {
    return this.definition.dynamic === true && !this.sealed && !this.cancelled && !this.settled;
  }

  updateSteps(steps: WorkflowStepDefinition[], resolveType: WorkflowTypeResolver): WorkflowResult {
    if (this.settled || this.cancelled || this.failFastError || this.suspended)
      throw new Error(`Workflow "${this.id}" is already terminal.`);
    if (steps.length === 0) throw new Error("workflow_update requires at least one step.");

    const replacements = new Map(steps.map((step) => [step.id, step]));
    for (const [id] of replacements) {
      const current = this.states.get(id);
      if (current && current.status !== "pending") {
        throw new Error(`Workflow step "${id}" is ${current.status} and can no longer be changed.`);
      }
    }

    const combined = this.definition.steps
      .filter((step) => !replacements.has(step.id))
      .concat(steps);
    const validated = validateWorkflowDefinition(
      {
        name: this.definition.name,
        dynamic: this.definition.dynamic,
        steps: combined,
      },
      resolveType,
    );

    this.definition = validated;
    for (const step of validated.steps) {
      if (!this.states.has(step.id)) this.states.set(step.id, { id: step.id, status: "pending" });
    }
    this.emit({
      kind: "definition",
      workflowId: this.id,
      definition: this.definition,
      sealed: this.sealed,
    });
    this.status = "running";
    this.pump();
    return this.snapshot();
  }

  finish(): WorkflowResult {
    if (this.settled || this.suspended) return this.snapshot();
    this.sealed = true;
    this.emit({
      kind: "definition",
      workflowId: this.id,
      definition: this.definition,
      sealed: true,
    });
    this.pump();
    return this.snapshot();
  }

  cancel(): WorkflowResult {
    if (this.settled || this.suspended) return this.snapshot();
    this.cancelled = true;
    this.status = "cancelled";
    this.emit({ kind: "cancel", workflowId: this.id });
    for (const state of this.states.values()) {
      if (state.status === "pending") {
        state.status = "cancelled";
        state.error = "Workflow cancelled before this step started.";
        state.completedAt = Date.now();
        this.emitStep(state);
      }
    }
    for (const controller of this.stepControllers.values()) controller.abort();
    if (this.runningCount === 0) this.settle("cancelled");
    return this.snapshot();
  }

  private pump(): void {
    if (this.suspended) return;
    if (this.settled || this.cancelled || this.failFastError) {
      if (this.runningCount === 0 && !this.settled)
        this.settle(this.cancelled ? "cancelled" : "error");
      return;
    }
    const providerError = this.launchReadySteps();
    this.settleWhenIdle(providerError);
  }

  private isReadyToLaunch(candidate: WorkflowStepDefinition, holding: boolean): boolean {
    const state = this.states.get(candidate.id)!;
    return (
      state.status === "pending" &&
      (candidate.needs ?? []).every((id) => terminal(this.states.get(id)!.status)) &&
      !(holding && this.providerRechecks.has(this.runner.providerKey?.(candidate) ?? ""))
    );
  }

  private gateProvider(step: WorkflowStepDefinition): ProviderGate {
    const providerKey = this.runner.providerKey?.(step);
    if (providerKey === undefined) return { kind: "open" };
    const rechecked = this.recheckedProviders.delete(providerKey);
    if (this.runner.isProviderAvailable?.(providerKey) !== false) return { kind: "open" };
    if (!rechecked && this.runner.refreshProvider !== undefined) {
      this.recheckProvider(providerKey, this.runner.refreshProvider);
      return { kind: "rechecking" };
    }
    return { kind: "unavailable", error: this.failProviderUnavailable(providerKey) };
  }

  private launchReadySteps(): string | undefined {
    let providerError: string | undefined;
    while (this.runningCount < this.maxConcurrent) {
      const holding = this.providerRechecks.size > 0;
      const step = this.definition.steps.find((candidate) =>
        this.isReadyToLaunch(candidate, holding),
      );
      if (!step) break;
      const gate = this.gateProvider(step);
      if (gate.kind === "unavailable") providerError = gate.error;
      if (gate.kind === "open") this.launch(step);
    }
    return providerError;
  }

  private settleWhenIdle(providerError: string | undefined): void {
    const hasPending = [...this.states.values()].some((state) => state.status === "pending");
    if (this.runningCount !== 0 || hasPending) return;
    if (providerError !== undefined && this.settleAfterProviderFail(providerError)) return;
    if (!this.sealed) {
      this.status = "waiting";
      const result = this.snapshot();
      for (const resolve of this.progressWaiters) resolve(result);
      this.progressWaiters.clear();
      return;
    }
    const hasErrors = [...this.states.values()].some(
      (state) => state.status === "error" || state.status === "skipped",
    );
    this.settle(hasErrors ? "completed_with_errors" : "completed");
  }

  private recheckProvider(providerKey: string, refresh: (providerKey: string) => Promise<void>) {
    this.providerRechecks.add(providerKey);
    void Promise.resolve()
      .then(() => refresh(providerKey))
      .catch(() => undefined)
      .then(() => {
        this.providerRechecks.delete(providerKey);
        this.recheckedProviders.add(providerKey);
        this.pump();
      });
  }

  private launch(step: WorkflowStepDefinition, adoptAgentId?: string): void {
    const state = this.states.get(step.id)!;
    state.status = "running";
    state.startedAt = Date.now();
    this.runningCount++;
    this.status = "running";
    this.emitStep(state);

    const controller = new AbortController();
    this.stepControllers.set(step.id, controller);
    let timedOut = false;
    const timer =
      step.timeout_ms === undefined
        ? undefined
        : setLongTimeout(() => {
            timedOut = true;
            controller.abort();
          }, step.timeout_ms);
    const outputs = new Map<string, Pick<WorkflowStepResult, "output">>();
    for (const [id, result] of this.states) outputs.set(id, result);

    const context: WorkflowRunnerContext = {
      workflowId: this.id,
      signal: controller.signal,
      onAgentStarted: (agentId) => {
        state.agentId = agentId;
        this.emitStep(state);
      },
    };

    let prompt: string;
    try {
      prompt = renderWorkflowPrompt(step.prompt, outputs);
    } catch (error) {
      this.finishStep(
        step,
        {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        },
        timedOut,
        timer,
      );
      return;
    }

    const run =
      adoptAgentId !== undefined && this.runner.adopt !== undefined
        ? this.runner.adopt(step, adoptAgentId, prompt, context)
        : this.runner.run(step, prompt, context);
    void run.then(
      (result) => {
        this.finishStep(step, result, timedOut, timer);
      },
      (cause: unknown) => {
        this.finishStep(
          step,
          {
            status: controller.signal.aborted ? "cancelled" : "error",
            error: cause instanceof Error ? cause.message : String(cause),
          },
          timedOut,
          timer,
        );
      },
    );
  }

  private finishStep(
    step: WorkflowStepDefinition,
    result: WorkflowRunnerResult,
    timedOut: boolean,
    timer: LongTimer | undefined,
  ): void {
    timer?.cancel();
    if (this.suspended) return;
    this.stepControllers.delete(step.id);
    const state = this.recordStepResult(step, result, timedOut);
    this.runningCount--;
    this.emitStep(state);
    if (this.settleAfterStepFailure(step, state)) return;
    this.pump();
  }

  private finishedStatus(result: WorkflowRunnerResult, timedOut: boolean): WorkflowStepStatus {
    if (timedOut) return "error";
    if (this.cancelled || result.status === "cancelled") return "cancelled";
    return result.status;
  }

  private recordStepResult(
    step: WorkflowStepDefinition,
    result: WorkflowRunnerResult,
    timedOut: boolean,
  ): WorkflowStepResult {
    const state = this.states.get(step.id)!;
    state.agentId ??= result.agentId;
    state.output = result.output;
    state.status = this.finishedStatus(result, timedOut);
    state.error = finishedStepError(step, result, state.status, timedOut);
    state.completedAt = Date.now();
    return state;
  }

  private settleAfterStepFailure(step: WorkflowStepDefinition, state: WorkflowStepResult): boolean {
    const providerAbortError = this.providerAborts.get(step.id);
    this.providerAborts.delete(step.id);
    const providerKey = state.status === "error" ? unavailableProvider(state.error) : undefined;
    if (providerKey !== undefined && !this.cancelled) {
      const error = this.failProviderUnavailable(providerKey);
      if (step.continue_on_error === true && this.settleAfterProviderFail(error)) return true;
    }
    const hardError = state.status === "error" && step.continue_on_error !== true;
    if (providerAbortError !== undefined && !hardError && !this.cancelled) {
      return this.settleAfterProviderFail(providerAbortError);
    }
    if (hardError && !this.cancelled) this.failFast(step, state);
    return false;
  }

  private failFast(step: WorkflowStepDefinition, state: WorkflowStepResult): void {
    this.failFastError = `Step "${step.id}" failed: ${state.error ?? "unknown error"}`;
    for (const pending of this.states.values()) {
      if (pending.status !== "pending") continue;
      pending.status = "skipped";
      pending.error = this.failFastError;
      pending.completedAt = Date.now();
      this.emitStep(pending);
    }
    for (const active of this.stepControllers.values()) active.abort();
  }

  private failProviderUnavailable(providerKey: string): string {
    const message =
      this.runner.unavailableMessage?.(providerKey) ?? providerUnavailableMessage(providerKey);
    const refused = unavailableProvider(message) ?? providerKey;
    const pendingSteps = this.definition.steps.filter(
      (step) =>
        this.states.get(step.id)?.status === "pending" &&
        refusalCovers(refused, this.runner.providerKey?.(step)),
    );
    const count = pendingSteps.length;
    const unavailable = message.replace(/\.$/, "");
    const error = `${unavailable}; ${count} step${count === 1 ? "" : "s"} skipped.`;
    for (const step of pendingSteps) {
      const state = this.states.get(step.id)!;
      state.status = "skipped";
      state.error = error;
      state.completedAt = Date.now();
      this.emitStep(state);
    }
    for (const [stepId, active] of this.stepControllers) {
      const step = this.definition.steps.find((candidate) => candidate.id === stepId);
      if (step !== undefined && refusalCovers(refused, this.runner.providerKey?.(step))) {
        this.providerAborts.set(stepId, error);
        active.abort();
      }
    }
    return error;
  }

  private settleAfterProviderFail(error: string): boolean {
    if (
      this.runningCount !== 0 ||
      [...this.states.values()].some((state) => state.status === "pending")
    ) {
      return false;
    }
    const hasHardFailure =
      this.failFastError !== undefined ||
      this.definition.steps.some(
        (step) => this.states.get(step.id)?.status === "error" && step.continue_on_error !== true,
      );
    if (hasHardFailure) {
      this.failFastError ??= error;
      this.settle("error");
      return true;
    }
    const skippedSteps = this.definition.steps.filter(
      (step) => this.states.get(step.id)?.status === "skipped",
    );
    if (skippedSteps.length > 0 && skippedSteps.every((step) => step.continue_on_error === true)) {
      this.settle("completed_with_errors");
      return true;
    }
    this.failFastError = error;
    this.settle("error");
    return true;
  }

  private settle(status: WorkflowStatus): void {
    if (this.settled || this.suspended) return;
    this.settled = true;
    this.status = status;
    this.completedAt = Date.now();
    const result = this.snapshot();
    this.emit({ kind: "settle", workflowId: this.id, result });
    this.resolveCompletion(result);
    for (const resolve of this.progressWaiters) resolve(result);
    this.progressWaiters.clear();
    try {
      this.onComplete?.(result);
    } catch {}
  }
}

export class WorkflowManager {
  private readonly workflows = new Map<string, WorkflowController>();
  private readonly archive = new Map<string, WorkflowResult>();
  private readonly consumed = new Set<string>();
  private readonly cleanupInterval: ReturnType<typeof setInterval>;
  private readonly onComplete?: (result: WorkflowResult) => void;
  private readonly onEvent?: WorkflowEventSink;

  constructor(onComplete?: (result: WorkflowResult) => void, onEvent?: WorkflowEventSink) {
    this.onComplete = onComplete;
    this.onEvent = onEvent;
    this.cleanupInterval = setInterval(() => {
      this.cleanup();
    }, 60_000);
    this.cleanupInterval.unref();
  }

  start(
    input: WorkflowBoundaryValue,
    resolveType: WorkflowTypeResolver,
    runner: WorkflowStepRunner,
    maxConcurrent: number,
  ): WorkflowResult {
    const definition = validateWorkflowDefinition(input, resolveType);
    const controller = new WorkflowController(
      definition,
      runner,
      maxConcurrent,
      this.onComplete,
      this.onEvent,
    );
    this.workflows.set(controller.id, controller);
    controller.start();
    return controller.snapshot();
  }

  restore(
    input: WorkflowBoundaryValue,
    restore: WorkflowRestore,
    resolveType: WorkflowTypeResolver,
    runner: WorkflowStepRunner,
    maxConcurrent: number,
  ): WorkflowResult {
    const live = this.workflows.get(restore.workflowId);
    if (live !== undefined && !live.isSettled()) {
      throw new Error(`Workflow "${restore.workflowId}" is still running.`);
    }
    const definition = validateWorkflowDefinition(input, resolveType);
    const controller = new WorkflowController(
      definition,
      runner,
      maxConcurrent,
      this.onComplete,
      this.onEvent,
      restore,
    );
    this.workflows.set(controller.id, controller);
    this.archive.delete(controller.id);
    this.consumed.delete(controller.id);
    controller.start();
    return controller.snapshot();
  }

  remember(result: WorkflowResult): void {
    if (this.workflows.has(result.workflowId)) return;
    this.archive.delete(result.workflowId);
    this.archive.set(result.workflowId, result);
    while (this.archive.size > MAX_ARCHIVED_WORKFLOWS) {
      const oldest = this.archive.keys().next();
      if (oldest.done === true) break;
      this.archive.delete(oldest.value);
    }
  }

  isLive(id: string): boolean {
    const workflow = this.workflows.get(id);
    return workflow !== undefined && !workflow.isSettled();
  }

  suspendAll(): void {
    for (const workflow of this.workflows.values()) workflow.suspend();
  }

  get(id: string): WorkflowResult | undefined {
    return this.workflows.get(id)?.snapshot() ?? this.archive.get(id);
  }

  wait(id: string): Promise<WorkflowResult> | undefined {
    return this.workflows.get(id)?.wait();
  }

  update(
    id: string,
    steps: WorkflowStepDefinition[],
    resolveType: WorkflowTypeResolver,
  ): WorkflowResult {
    const workflow = this.workflows.get(id);
    if (!workflow) throw this.missing(id);
    return workflow.updateSteps(steps, resolveType);
  }

  finish(id: string): WorkflowResult {
    const workflow = this.workflows.get(id);
    if (!workflow) throw this.missing(id);
    return workflow.finish();
  }

  cancel(id: string): WorkflowResult {
    const workflow = this.workflows.get(id);
    if (!workflow) throw this.missing(id);
    return workflow.cancel();
  }

  private missing(id: string): Error {
    const archived = this.archive.get(id);
    return archived === undefined
      ? new Error(`Workflow not found: "${id}".`)
      : new Error(`Workflow "${id}" is ${archived.status} and no longer running in this session.`);
  }

  shouldNotifySteps(id: string): boolean {
    return this.workflows.get(id)?.shouldNotifySteps() ?? false;
  }

  markConsumed(id: string): void {
    if (this.workflows.has(id)) this.consumed.add(id);
  }

  isConsumed(id: string): boolean {
    return this.consumed.has(id);
  }

  private cleanup(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, workflow] of this.workflows) {
      if (!workflow.isSettledBefore(cutoff)) continue;
      this.workflows.delete(id);
      this.consumed.delete(id);
      this.remember(workflow.snapshot());
    }
  }

  dispose(): void {
    clearInterval(this.cleanupInterval);
    for (const workflow of this.workflows.values()) workflow.cancel();
    this.workflows.clear();
    this.archive.clear();
    this.consumed.clear();
  }
}
