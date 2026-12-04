import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import { providerUnavailableMessage } from "../packages/choco-pi-subagents/src/provider-health.ts";
import {
  WorkflowManager,
  keepsOnRestore,
  type WorkflowDefinition,
  type WorkflowEvent,
  type WorkflowResult,
  type WorkflowRunnerContext,
  type WorkflowRunnerResult,
  type WorkflowStepDefinition,
  type WorkflowStepRunner,
} from "../packages/choco-pi-subagents/src/workflow.ts";
import {
  WORKFLOW_JOURNAL_ENTRY,
  buildWorkflowJournalData,
  journalEventOf,
  reduceWorkflowJournal,
  type WorkflowJournalEntryView,
} from "../packages/choco-pi-subagents/src/workflow-journal.ts";

const RUNS = { seed: 0x3f10_c0de, numRuns: 150 };

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const providers = ["p1", "p2"] as const;
type Provider = (typeof providers)[number];

type GeneratedStep = {
  needs: number[];
  continueOnError: boolean;
  provider: Provider;
  referenceFirstNeed: boolean;
};

type Outcome = "completed" | "error" | "cancelled" | "reject" | "providerError";

type RefreshResult = "open" | "closed" | "reject";

type Operation =
  | { kind: "settle"; pick: number; outcome: Outcome }
  | { kind: "cancel" }
  | { kind: "finish" }
  | { kind: "toggleProvider"; provider: Provider }
  | { kind: "refresh"; pick: number; result: RefreshResult };

type Scenario = {
  steps: GeneratedStep[];
  order: number[];
  dynamic: boolean;
  maxConcurrent: number;
  refresh: boolean;
  operations: Operation[];
};

const stepId = (index: number) => `s${index}`;

const generatedSteps: fc.Arbitrary<GeneratedStep[]> = fc
  .integer({ min: 1, max: 6 })
  .chain((count) =>
    fc.tuple(
      ...Array.from({ length: count }, (_unused, index) =>
        fc.record({
          needs: fc.subarray(
            Array.from({ length: index }, (_value, earlier) => earlier),
            { maxLength: Math.min(3, index) },
          ),
          continueOnError: fc.boolean(),
          provider: fc.constantFrom(...providers),
          referenceFirstNeed: fc.boolean(),
        }),
      ),
    ),
  );

const operation: fc.Arbitrary<Operation> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("settle" as const),
      pick: fc.nat({ max: 5 }),
      outcome: fc.constantFrom<Outcome>(
        "completed",
        "completed",
        "error",
        "cancelled",
        "reject",
        "providerError",
      ),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "cancel" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "finish" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("toggleProvider" as const),
      provider: fc.constantFrom(...providers),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("refresh" as const),
      pick: fc.nat({ max: 3 }),
      result: fc.constantFrom<RefreshResult>("open", "closed", "reject"),
    }),
  },
);

const scenario: fc.Arbitrary<Scenario> = generatedSteps.chain((steps) =>
  fc.record({
    steps: fc.constant(steps),
    order: fc.shuffledSubarray(
      steps.map((_step, index) => index),
      { minLength: steps.length, maxLength: steps.length },
    ),
    dynamic: fc.boolean(),
    maxConcurrent: fc.integer({ min: 1, max: 3 }),
    refresh: fc.boolean(),
    operations: fc.array(operation, { maxLength: 16 }),
  }),
);

function toDefinition(input: Scenario): WorkflowDefinition {
  return {
    name: "property workflow",
    dynamic: input.dynamic,
    steps: input.order.map((index) => {
      const step = input.steps[index];
      const needs = step.needs.map(stepId);
      const firstNeed = needs[0];
      return {
        id: stepId(index),
        subagent_type: "worker",
        prompt:
          step.referenceFirstNeed && firstNeed !== undefined
            ? `use {{steps.${firstNeed}.output}}`
            : `step ${index}`,
        needs,
        model: `${step.provider}/model`,
        continue_on_error: step.continueOnError,
      };
    }),
  };
}

type PendingRun = {
  step: WorkflowStepDefinition;
  settle: (result: WorkflowRunnerResult) => void;
  fail: (error: Error) => void;
};

type PendingRefresh = {
  key: string;
  done: () => void;
  fail: (error: Error) => void;
};

type Trace = {
  violations: string[];
  completions: WorkflowResult[];
  completionResolved: boolean;
  finalSnapshot: WorkflowResult | undefined;
  outstandingAtEnd: number;
  refreshCalls: number;
};

class ScenarioHarness {
  readonly violations: string[] = [];
  readonly completions: WorkflowResult[] = [];
  readonly pending: PendingRun[] = [];
  readonly refreshes: PendingRefresh[] = [];
  readonly unavailable = new Set<Provider>();
  readonly manager = new WorkflowManager((result) => this.completions.push(result));
  readonly input: Scenario;
  refreshCalls = 0;
  workflowId = "";

  constructor(input: Scenario) {
    this.input = input;
  }

  runner(): WorkflowStepRunner {
    const runner: WorkflowStepRunner = {
      providerKey: (step) => step.model?.split("/")[0],
      isProviderAvailable: (key) => !providers.some((p) => p === key && this.unavailable.has(p)),
      run: (step, _prompt, context) => this.runStep(step, context),
    };
    if (this.input.refresh) runner.refreshProvider = (key) => this.refreshProvider(key);
    return runner;
  }

  refreshProvider(key: string): Promise<void> {
    this.refreshCalls++;
    if (this.refreshes.some((refresh) => refresh.key === key)) {
      this.violations.push(`concurrent refresh of ${key}`);
    }
    return new Promise<void>((done, fail) => {
      this.refreshes.push({ key, done, fail });
    });
  }

  runStep(step: WorkflowStepDefinition, context: WorkflowRunnerContext) {
    if (this.completions.length > 0) this.violations.push(`run(${step.id}) after settle`);
    const provider = step.model?.split("/")[0];
    if (this.refreshes.some((refresh) => refresh.key === provider)) {
      this.violations.push(`run(${step.id}) while its provider is rechecked`);
    }
    this.checkNeedsAreTerminal(step, context.workflowId);
    return new Promise<WorkflowRunnerResult>((settle, fail) => {
      this.pending.push({ step, settle, fail });
      if (this.pending.length > this.input.maxConcurrent) {
        this.violations.push(
          `${this.pending.length} runs exceed maxConcurrent ${this.input.maxConcurrent}`,
        );
      }
    });
  }

  checkNeedsAreTerminal(step: WorkflowStepDefinition, workflowId: string): void {
    const snapshot = this.manager.get(workflowId);
    for (const need of step.needs ?? []) {
      const status = snapshot?.steps.find((candidate) => candidate.id === need)?.status;
      if (status === "pending" || status === "running") {
        this.violations.push(`run(${step.id}) while need ${need} is ${status}`);
      }
    }
  }

  observe(label: string): void {
    const snapshot = this.manager.get(this.workflowId);
    const running = snapshot?.steps.filter((step) => step.status === "running").length ?? 0;
    if (running !== this.pending.length) {
      this.violations.push(
        `${label}: ${running} running steps but ${this.pending.length} live runs`,
      );
    }
  }

  settleRun(index: number, outcome: Outcome): void {
    const [run] = this.pending.splice(index, 1);
    if (!run) return;
    const provider = run.step.model?.split("/")[0] ?? "";
    switch (outcome) {
      case "reject":
        run.fail(new Error("runner failed"));
        return;
      case "providerError":
        run.settle({ status: "error", error: providerUnavailableMessage(provider) });
        return;
      case "completed":
        run.settle({ status: "completed", output: `out-${run.step.id}` });
        return;
      case "cancelled":
      case "error":
        run.settle({ status: outcome, error: `${outcome} result` });
    }
  }

  settleRefresh(index: number, result: RefreshResult): void {
    const [refresh] = this.refreshes.splice(index, 1);
    if (!refresh) return;
    if (result === "open") {
      for (const provider of providers)
        if (provider === refresh.key) this.unavailable.delete(provider);
    }
    if (result === "reject") refresh.fail(new Error("refresh failed"));
    else refresh.done();
  }

  toggleProvider(provider: Provider): void {
    if (this.unavailable.has(provider)) this.unavailable.delete(provider);
    else this.unavailable.add(provider);
  }

  async drain(label: string): Promise<void> {
    for (
      let guard = 0;
      (this.pending.length > 0 || this.refreshes.length > 0) && guard < 64;
      guard++
    ) {
      if (this.refreshes.length > 0) this.settleRefresh(0, "closed");
      else this.settleRun(0, "completed");
      await flush();
      this.observe(label);
    }
  }

  async start(): Promise<void> {
    this.workflowId = this.manager.start(
      toDefinition(this.input),
      (type) => type,
      this.runner(),
      this.input.maxConcurrent,
    ).workflowId;
    await flush();
    this.observe("start");
  }

  perform(op: Operation): void {
    switch (op.kind) {
      case "settle":
        if (this.pending.length > 0) this.settleRun(op.pick % this.pending.length, op.outcome);
        break;
      case "cancel":
        this.manager.cancel(this.workflowId);
        break;
      case "finish":
        this.manager.finish(this.workflowId);
        break;
      case "toggleProvider":
        this.toggleProvider(op.provider);
        break;
      case "refresh":
        if (this.refreshes.length > 0) {
          this.settleRefresh(op.pick % this.refreshes.length, op.result);
        }
        break;
    }
  }

  async apply(op: Operation): Promise<void> {
    this.perform(op);
    await flush();
    this.observe(op.kind);
  }

  async finishAndDrain(): Promise<void> {
    await this.drain("drain");
    this.manager.finish(this.workflowId);
    await flush();
    this.observe("finish");
    await this.drain("final drain");
  }

  async trace(): Promise<Trace> {
    let completionResolved = false;
    const completion = this.manager.wait(this.workflowId);
    void completion?.then(() => {
      completionResolved = true;
    });
    await flush();
    return {
      violations: this.violations,
      completions: [...this.completions],
      completionResolved,
      finalSnapshot: this.manager.get(this.workflowId),
      outstandingAtEnd: this.pending.length + this.refreshes.length,
      refreshCalls: this.refreshCalls,
    };
  }
}

async function runScenario(input: Scenario): Promise<Trace> {
  const harness = new ScenarioHarness(input);
  try {
    await harness.start();
    for (const op of input.operations) await harness.apply(op);
    await harness.finishAndDrain();
    return await harness.trace();
  } finally {
    harness.manager.dispose();
  }
}

function terminal(status: string): boolean {
  return status !== "pending" && status !== "running";
}

test("a step starts only after every step it needs is terminal", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      assert.deepEqual(
        trace.violations.filter((violation) => violation.includes("while need")),
        [],
      );
    }),
    RUNS,
  );
});

test("live runs never exceed maxConcurrent and always match the running steps", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      assert.deepEqual(
        trace.violations.filter(
          (violation) => violation.includes("exceed") || violation.includes("live runs"),
        ),
        [],
      );
    }),
    RUNS,
  );
});

test("a closed provider's steps wait for one re-check and never start during it", async () => {
  let refreshCalls = 0;
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      refreshCalls += trace.refreshCalls;
      assert.deepEqual(
        trace.violations.filter(
          (violation) =>
            violation.includes("rechecked") || violation.includes("concurrent refresh"),
        ),
        [],
      );
    }),
    RUNS,
  );
  assert.ok(refreshCalls > 0, "no scenario re-checked a closed provider");
});

test("the workflow settles exactly once and starts nothing afterwards", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      assert.equal(trace.completions.length <= 1, true, `${trace.completions.length} completions`);
      assert.deepEqual(
        trace.violations.filter((violation) => violation.includes("after settle")),
        [],
      );
    }),
    RUNS,
  );
});

test("a sealed workflow whose runs have all returned always settles", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      assert.equal(trace.outstandingAtEnd, 0);
      assert.equal(trace.completions.length, 1, "onComplete was not called");
      assert.equal(trace.completionResolved, true, "completion promise is unresolved");
    }),
    RUNS,
  );
});

test("a settled workflow reports a final status with every step terminal", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const trace = await runScenario(input);
      for (const result of trace.completions) {
        assert.ok(
          ["completed", "completed_with_errors", "error", "cancelled"].includes(result.status),
          `settled with status ${result.status}`,
        );
        for (const step of result.steps) {
          assert.ok(terminal(step.status), `step ${step.id} is ${step.status} at settle`);
        }
        assert.equal(trace.finalSnapshot?.status, result.status, "status changed after settle");
      }
    }),
    RUNS,
  );
});

type ResumeTrace = {
  violations: string[];
  restored: boolean;
  completions: number;
  finalSteps: string[];
};

type SavedWorkflow = NonNullable<ReturnType<ReturnType<typeof reduceWorkflowJournal>["get"]>>;

type CutState = {
  entries: WorkflowJournalEntryView[];
  workflowId: string;
  atCut: WorkflowResult | undefined;
};

function journalSink(entries: WorkflowJournalEntryView[]) {
  return (event: WorkflowEvent) => {
    const journal = journalEventOf(event);
    if (journal === undefined) return;
    entries.push({
      type: "custom",
      customType: WORKFLOW_JOURNAL_ENTRY,
      data: buildWorkflowJournalData("root", event.workflowId, journal),
    });
  };
}

function settleWithOutcome(run: PendingRun, outcome: Outcome): void {
  if (outcome === "reject") {
    run.fail(new Error("runner failed"));
    return;
  }
  if (outcome === "completed") {
    run.settle({ status: "completed", output: `out-${run.step.id}` });
    return;
  }
  if (outcome === "providerError") {
    run.settle({ status: "error", error: "provider gone" });
    return;
  }
  run.settle({ status: outcome, error: `${outcome} result` });
}

function applyBeforeCut(
  manager: WorkflowManager,
  workflowId: string,
  pending: PendingRun[],
  op: Operation,
): void {
  if (op.kind === "settle") {
    if (pending.length === 0) return;
    const [run] = pending.splice(op.pick % pending.length, 1);
    if (run) settleWithOutcome(run, op.outcome);
    return;
  }
  if (op.kind === "cancel") manager.cancel(workflowId);
  else if (op.kind === "finish") manager.finish(workflowId);
}

async function interruptAtCut(
  input: Scenario,
  cut: number,
  violations: string[],
): Promise<CutState> {
  const entries: WorkflowJournalEntryView[] = [];
  const pending: PendingRun[] = [];
  const first = new WorkflowManager(undefined, journalSink(entries));
  const firstRunner: WorkflowStepRunner = {
    run(step, _prompt, context) {
      context.onAgentStarted(`agent-${step.id}`);
      return new Promise<WorkflowRunnerResult>((settle, fail) =>
        pending.push({ step, settle, fail }),
      );
    },
  };
  let workflowId = "";
  let atCut: WorkflowResult | undefined;
  try {
    workflowId = first.start(
      toDefinition(input),
      (type) => type,
      firstRunner,
      input.maxConcurrent,
    ).workflowId;
    await flush();
    for (const op of input.operations.slice(0, cut)) {
      applyBeforeCut(first, workflowId, pending, op);
      await flush();
    }
    atCut = first.get(workflowId);
    first.suspendAll();
    const written = entries.length;
    for (const run of pending.splice(0)) run.settle({ status: "error", error: "interrupted" });
    await flush();
    if (entries.length !== written) violations.push("journal written after suspend");
  } finally {
    first.dispose();
  }
  return { entries, workflowId, atCut };
}

function journalEnded(saved: SavedWorkflow, atCut: WorkflowResult, violations: string[]): boolean {
  for (const step of atCut.steps) {
    const journaled = saved.steps.get(step.id);
    if (journaled?.status !== step.status || journaled.output !== step.output) {
      violations.push(
        `journal has ${step.id}=${journaled?.status} but the workflow had ${step.status}`,
      );
    }
  }
  const settledAtCut = atCut.status !== "running" && atCut.status !== "waiting";
  const endedInJournal = saved.settled !== undefined || saved.cancelled;
  if (settledAtCut !== endedInJournal) {
    violations.push(`journal ended=${endedInJournal} but status was ${atCut.status}`);
  }
  return endedInJournal;
}

function restoreRunner(
  finished: ReadonlySet<string>,
  counter: { completions: number },
  pending: PendingRun[],
  violations: string[],
): WorkflowStepRunner {
  const started = (step: WorkflowStepDefinition, how: string) => {
    if (finished.has(step.id)) violations.push(`${how}(${step.id}) after it had finished`);
    if (counter.completions > 0) violations.push(`${how}(${step.id}) after settle`);
  };
  return {
    run(step) {
      started(step, "run");
      return new Promise<WorkflowRunnerResult>((settle, fail) =>
        pending.push({ step, settle, fail }),
      );
    },
    adopt(step, agentId) {
      started(step, "adopt");
      if (agentId !== `agent-${step.id}`) violations.push(`adopt(${step.id}) with ${agentId}`);
      return new Promise<WorkflowRunnerResult>((settle, fail) =>
        pending.push({ step, settle, fail }),
      );
    },
  };
}

async function settleUntilSealed(
  manager: WorkflowManager,
  workflowId: string,
  pending: PendingRun[],
): Promise<void> {
  for (let guard = 0; guard < 64; guard++) {
    if (pending.length === 0) {
      manager.finish(workflowId);
      await flush();
      if (pending.length === 0) break;
    }
    const [run] = pending.splice(0, 1);
    if (run) run.settle({ status: "completed", output: `out-${run.step.id}` });
    await flush();
  }
}

async function resumeFromJournal(
  input: Scenario,
  cutState: { saved: SavedWorkflow; atCut: WorkflowResult; workflowId: string },
  violations: string[],
): Promise<ResumeTrace> {
  const { saved, atCut, workflowId } = cutState;
  const finished = new Set(
    atCut.steps.filter((step) => keepsOnRestore(step.status)).map((step) => step.id),
  );
  const adopt = new Set(
    [...saved.steps.values()]
      .filter((step) => step.agentId !== undefined && !keepsOnRestore(step.status))
      .map((step) => step.id),
  );
  const counter = { completions: 0 };
  const second = new WorkflowManager(() => {
    counter.completions++;
  });
  const secondPending: PendingRun[] = [];
  const secondRunner = restoreRunner(finished, counter, secondPending, violations);
  try {
    second.restore(
      saved.definition,
      {
        workflowId,
        startedAt: saved.startedAt,
        sealed: saved.sealed,
        steps: [...saved.steps.values()],
        adopt,
      },
      (type) => type,
      secondRunner,
      input.maxConcurrent,
    );
    await flush();
    await settleUntilSealed(second, workflowId, secondPending);
    const final = second.get(workflowId);
    return {
      violations,
      restored: true,
      completions: counter.completions,
      finalSteps: final?.steps.map((step) => step.status) ?? [],
    };
  } finally {
    second.dispose();
  }
}

async function runRestoreScenario(input: Scenario, cut: number): Promise<ResumeTrace> {
  const violations: string[] = [];
  const { entries, workflowId, atCut } = await interruptAtCut(input, cut, violations);
  const saved = reduceWorkflowJournal(entries, "root").get(workflowId);
  if (saved === undefined || atCut === undefined) {
    violations.push("workflow missing from its journal");
    return { violations, restored: false, completions: 0, finalSteps: [] };
  }
  if (journalEnded(saved, atCut, violations)) {
    return { violations, restored: false, completions: 0, finalSteps: [] };
  }
  return resumeFromJournal(input, { saved, atCut, workflowId }, violations);
}

test("a workflow restored from its journal never reruns a finished step and settles once", async () => {
  let restoredRuns = 0;
  await fc.assert(
    fc.asyncProperty(scenario, fc.nat({ max: 16 }), async (input, cut) => {
      const trace = await runRestoreScenario(input, cut);
      assert.deepEqual(trace.violations, []);
      if (!trace.restored) return;
      restoredRuns++;
      assert.equal(trace.completions, 1, "the restored workflow settles exactly once");
      for (const status of trace.finalSteps) assert.ok(terminal(status), `step left ${status}`);
    }),
    RUNS,
  );
  assert.ok(restoredRuns > 0, "no scenario restored an unfinished workflow");
});
