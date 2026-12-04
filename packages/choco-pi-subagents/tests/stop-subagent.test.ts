import assert from "node:assert/strict";
import test from "node:test";
import { resolveStopOutcome } from "../src/stop-subagent.ts";
import { makeAgentRecord } from "./fixtures/agents.ts";

test("classifies a missing record", () => {
  assert.deepEqual(resolveStopOutcome(undefined), { kind: "not_found" });
});

test("refuses nested records before considering their other state", () => {
  const record = makeAgentRecord({
    parentAgentId: "parent-1",
    workflowId: "workflow-1",
    status: "completed",
  });
  assert.deepEqual(resolveStopOutcome(record), { kind: "nested", record });
});

test("allows workflow records because their scheduler observes manager settlement", () => {
  const workflowRecord = makeAgentRecord({ workflowId: "workflow-1", workflowStepId: "step-1" });
  assert.deepEqual(resolveStopOutcome(workflowRecord), { kind: "stop", record: workflowRecord });

  const stepRecord = makeAgentRecord({ workflowStepId: "step-2", status: "queued" });
  assert.deepEqual(resolveStopOutcome(stepRecord), { kind: "stop", record: stepRecord });
});

test("keeps legacy terminal records without generations already settled", () => {
  const statuses = [
    "completed",
    "steered",
    "aborted",
    "stopped",
    "error",
    "budget_exceeded",
    "watchdog_stopped",
  ] as const;
  for (const status of statuses) {
    const record = makeAgentRecord({ status });
    assert.deepEqual(resolveStopOutcome(record), { kind: "already_settled", record });
  }
});

test("classifies terminal records by generation publication rather than status", () => {
  for (const status of [
    "stopped",
    "aborted",
    "completed",
    "error",
    "budget_exceeded",
    "watchdog_stopped",
  ] as const) {
    const record = makeAgentRecord({ status, resultGeneration: 2, terminalResultGeneration: 1 });
    assert.deepEqual(resolveStopOutcome(record), { kind: "pending", record });
    record.terminalResultGeneration = 2;
    assert.deepEqual(resolveStopOutcome(record), { kind: "already_settled", record });
  }
});

test("does not re-abort running cancellation for the current unpublished generation", () => {
  const record = makeAgentRecord({
    resultGeneration: 2,
    cancellation: { generation: 2, cause: "user_stop", reason: "stop", requestedAt: 1 },
  });
  assert.deepEqual(resolveStopOutcome(record), { kind: "pending", record });
  record.cancellation!.generation = 1;
  assert.deepEqual(resolveStopOutcome(record), { kind: "stop", record });
});

test("allows running and queued records to stop", () => {
  for (const status of ["running", "queued"] as const) {
    const record = makeAgentRecord({ status });
    assert.deepEqual(resolveStopOutcome(record), { kind: "stop", record });
  }
});
