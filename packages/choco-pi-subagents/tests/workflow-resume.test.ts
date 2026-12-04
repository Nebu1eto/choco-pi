import assert from "node:assert/strict";
import test from "node:test";
import {
  WorkflowManager,
  type WorkflowRestore,
  type WorkflowResult,
  type WorkflowRunnerContext,
  type WorkflowRunnerResult,
  type WorkflowStepDefinition,
  type WorkflowStepRunner,
} from "../src/workflow.ts";
import {
  WORKFLOW_JOURNAL_ENTRY,
  buildWorkflowJournalData,
  journalEventOf,
  reduceWorkflowJournal,
  workflowResultOf,
  type WorkflowJournalEntryView,
  type WorkflowJournalEvent,
} from "../src/workflow-journal.ts";

const ROOT = "root-session";
const resolveType = (name: string) =>
  new Set(["Explore", "Plan", "implementer"]).has(name) ? name : undefined;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class Runner implements WorkflowStepRunner {
  starts: string[] = [];
  adopted: { id: string; agentId: string; prompt: string }[] = [];
  prompts = new Map<string, string>();
  private readonly pending = new Map<string, (result: WorkflowRunnerResult) => void>();

  run(step: WorkflowStepDefinition, prompt: string, context: WorkflowRunnerContext) {
    this.starts.push(step.id);
    this.prompts.set(step.id, prompt);
    context.onAgentStarted(`agent-${step.id}`);
    return new Promise<WorkflowRunnerResult>((resolve) => this.pending.set(step.id, resolve));
  }

  adopt(
    step: WorkflowStepDefinition,
    agentId: string,
    prompt: string,
    context: WorkflowRunnerContext,
  ) {
    this.adopted.push({ id: step.id, agentId, prompt });
    context.onAgentStarted(agentId);
    return new Promise<WorkflowRunnerResult>((resolve) => this.pending.set(step.id, resolve));
  }

  finish(
    id: string,
    result: WorkflowRunnerResult = { status: "completed", output: `${id}-output` },
  ) {
    const resolve = this.pending.get(id);
    assert.ok(resolve, `step ${id} has started`);
    this.pending.delete(id);
    resolve(result);
  }
}

function journaled() {
  const entries: WorkflowJournalEntryView[] = [];
  const write = (workflowId: string, event: WorkflowJournalEvent) =>
    entries.push({
      type: "custom",
      customType: WORKFLOW_JOURNAL_ENTRY,
      data: buildWorkflowJournalData(ROOT, workflowId, event),
    });
  const completed: WorkflowResult[] = [];
  const manager = new WorkflowManager(
    (result) => completed.push(result),
    (event) => {
      const journal = journalEventOf(event);
      if (journal !== undefined) write(event.workflowId, journal);
    },
  );
  return { entries, write, completed, manager };
}

const steps: WorkflowStepDefinition[] = [
  { id: "a", subagent_type: "Explore", prompt: "first" },
  { id: "b", subagent_type: "Plan", prompt: "second" },
  { id: "c", subagent_type: "implementer", prompt: "use {{steps.a.output}}", needs: ["a", "b"] },
];

function restoreOf(
  state: ReturnType<typeof reduceWorkflowJournal> extends Map<string, infer S> ? S : never,
  adopt: string[],
): WorkflowRestore {
  return {
    workflowId: state.workflowId,
    startedAt: state.startedAt,
    sealed: state.sealed,
    steps: [...state.steps.values()],
    adopt: new Set(adopt),
  };
}

test("a restored workflow keeps its id and finished outputs, adopts running steps, and runs the rest", async () => {
  const first = journaled();
  const firstRunner = new Runner();
  const started = first.manager.start({ name: "wf", steps }, resolveType, firstRunner, 4);
  await flush();
  firstRunner.finish("a");
  await flush();
  first.manager.suspendAll();
  first.manager.dispose();

  const state = reduceWorkflowJournal(first.entries, ROOT).get(started.workflowId);
  assert.ok(state);
  const second = journaled();
  const runner = new Runner();
  try {
    const restored = second.manager.restore(
      state.definition,
      restoreOf(state, ["b"]),
      resolveType,
      runner,
      4,
    );
    assert.equal(restored.workflowId, started.workflowId);
    await flush();
    assert.deepEqual(runner.starts, [], "no finished or adopted step starts a new agent");
    assert.deepEqual(
      runner.adopted.map((entry) => [entry.id, entry.agentId]),
      [["b", "agent-b"]],
    );
    assert.equal(runner.adopted[0]?.prompt, "second");
    assert.throws(
      () =>
        second.manager.restore(state.definition, restoreOf(state, ["b"]), resolveType, runner, 4),
      /is still running/,
    );

    runner.finish("b");
    await flush();
    assert.deepEqual(runner.starts, ["c"]);
    assert.equal(runner.prompts.get("c"), "use a-output", "templates read the saved output");
    runner.finish("c");
    const result = await second.manager.wait(started.workflowId);
    assert.equal(result?.status, "completed");
    assert.equal(result?.startedAt, started.startedAt);
    assert.deepEqual(
      result?.steps.map((step) => step.status),
      ["completed", "completed", "completed"],
    );
    assert.equal(second.completed.length, 1);
  } finally {
    second.manager.dispose();
  }
});

test("a restored hard failure keeps failing fast instead of running dependants", async () => {
  const { manager } = journaled();
  const runner = new Runner();
  try {
    manager.restore(
      { name: "wf", steps },
      {
        workflowId: "wf-failed",
        startedAt: 5,
        sealed: true,
        steps: [
          { id: "a", status: "error", error: "boom" },
          { id: "b", status: "cancelled", agentId: "agent-b" },
          { id: "c", status: "pending" },
        ],
        adopt: new Set(["b"]),
      },
      resolveType,
      runner,
      4,
    );
    await flush();
    assert.deepEqual(
      runner.adopted.map((entry) => entry.id),
      ["b"],
    );
    runner.finish("b");
    const result = await manager.wait("wf-failed");
    assert.equal(result?.status, "error");
    assert.equal(result?.steps.find((step) => step.id === "c")?.status, "skipped");
    assert.deepEqual(runner.starts, []);
  } finally {
    manager.dispose();
  }
});

test("the journal keeps a /stop epoch until the workflow resumes", async () => {
  const { entries, write, manager } = journaled();
  const runner = new Runner();
  try {
    const started = manager.start({ name: "wf", steps: steps.slice(0, 1) }, resolveType, runner, 4);
    await flush();
    write(started.workflowId, { kind: "stop", epoch: 3 });
    manager.cancel(started.workflowId);
    runner.finish("a", { status: "cancelled" });
    await manager.wait(started.workflowId);

    let state = reduceWorkflowJournal(entries, ROOT).get(started.workflowId);
    assert.equal(state?.stoppedEpoch, 3);
    assert.equal(state?.settled?.status, "cancelled");
    assert.equal(state?.steps.get("a")?.agentId, "agent-a");

    write(started.workflowId, { kind: "resume", cause: "stop" });
    state = reduceWorkflowJournal(entries, ROOT).get(started.workflowId);
    assert.equal(state?.stoppedEpoch, undefined);
    assert.equal(state?.settled, undefined);
    assert.equal(state?.notified, false);

    write(started.workflowId, { kind: "notified" });
    assert.equal(reduceWorkflowJournal(entries, ROOT).get(started.workflowId)?.notified, true);
  } finally {
    manager.dispose();
  }
});

test("a workflow cancelled before its steps settle is not resumed after a restart", async () => {
  const { entries, manager } = journaled();
  const runner = new Runner();
  try {
    const started = manager.start({ name: "wf", steps: steps.slice(0, 1) }, resolveType, runner, 4);
    await flush();
    manager.cancel(started.workflowId);
    manager.suspendAll();
    const state = reduceWorkflowJournal(entries, ROOT).get(started.workflowId);
    assert.ok(state);
    assert.equal(state.settled, undefined, "the running step never settled");
    assert.equal(state.cancelled, true);
    assert.equal(workflowResultOf(state).status, "cancelled");
  } finally {
    manager.dispose();
  }
});
