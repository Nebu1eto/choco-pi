import assert from "node:assert/strict";
import test from "node:test";

import {
  hasRuntimeType,
  isRecord,
  type RuntimeValue,
} from "../extensions/agent-browser/lib/parsing.ts";
import {
  createBrowserRunHarness,
  type FakeInvocation,
  type RunOutcome,
} from "./fixtures/browser-run-harness.ts";
import { browserRunScenarios } from "./fixtures/browser-run-scenarios.ts";

interface StepRecord {
  managedSessionActive: boolean;
  managedSessionName: string;
  outcome: RunOutcome;
  routeSessionCount: number;
  traceOwners: string[];
}

interface ScenarioRun {
  baseSessionName: string;
  steps: StepRecord[];
}

async function runNamedScenario(name: string): Promise<ScenarioRun> {
  const scenario = browserRunScenarios.find((candidate) => candidate.name === name);
  assert.ok(scenario, "unknown scenario " + name);
  const harness = await createBrowserRunHarness();
  try {
    const steps: StepRecord[] = [];
    for (const step of scenario.steps) {
      const outcome = await harness.run(step);
      steps.push({
        managedSessionActive: harness.state.managedSessionActive,
        managedSessionName: harness.state.managedSessionName,
        outcome,
        routeSessionCount: harness.state.networkRoutesBySession.size,
        traceOwners: [...harness.state.traceOwners.values()],
      });
    }
    return { baseSessionName: harness.state.managedSessionBaseName, steps };
  } finally {
    await harness.dispose();
  }
}

function stepAt(run: ScenarioRun, index: number): StepRecord {
  const step = run.steps[index];
  assert.ok(step, "missing step " + String(index));
  return step;
}

function detailsOf(step: StepRecord): Record<string, RuntimeValue> {
  const details = step.outcome.result.details;
  assert.ok(isRecord(details));
  return details;
}

function detailRecord(step: StepRecord, key: string): Record<string, RuntimeValue> {
  const value = detailsOf(step)[key];
  assert.ok(isRecord(value), "details." + key + " is not a record");
  return value;
}

function detailText(step: StepRecord, key: string): string {
  const value = detailsOf(step)[key];
  assert.ok(hasRuntimeType(value, "string"), "details." + key + " is not a string");
  return value;
}

function firstText(step: StepRecord): string {
  const [first] = step.outcome.result.content;
  assert.equal(first?.type, "text");
  return first.type === "text" ? first.text : "";
}

function upstreamCommand(invocation: FakeInvocation): string {
  const sessionIndex = invocation.argv.indexOf("--session");
  return invocation.argv.slice(sessionIndex < 0 ? 0 : sessionIndex + 2).join(" ");
}

function upstreamCommands(step: StepRecord): string[] {
  return step.outcome.invocations.map(upstreamCommand);
}

function assertSucceeded(step: StepRecord): void {
  assert.equal(step.outcome.result.isError, false);
  assert.equal(detailsOf(step).resultCategory, "success");
}

function assertFailed(step: StepRecord, failureCategory: string): void {
  assert.equal(step.outcome.result.isError, true);
  assert.equal(detailsOf(step).resultCategory, "failure");
  assert.equal(detailsOf(step).failureCategory, failureCategory);
}

function managedOutcomeStatus(step: StepRecord): RuntimeValue {
  return detailRecord(step, "managedSessionOutcome").status;
}

test("a managed session is created by open, reused by later commands, and rotated by close", async () => {
  const run = await runNamedScenario("managed session lifecycle");
  const [open, snapshot, click, fill, , close, reopened] = run.steps;
  assert.ok(open && snapshot && click && fill && close && reopened);

  assertSucceeded(open);
  assert.equal(managedOutcomeStatus(open), "created");
  assert.deepEqual(upstreamCommands(open), ["session info", "open https://example.com/"]);
  assert.deepEqual(detailsOf(open).sessionTabTarget, {
    title: "Example",
    url: "https://example.com/",
  });

  assert.equal(detailsOf(snapshot).summary, "Snapshot: 2 refs on https://example.com/");
  assert.deepEqual(detailRecord(snapshot, "refSnapshot").refIds, ["e1", "e2"]);

  assertSucceeded(click);
  assert.deepEqual(upstreamCommands(click), [
    "session info",
    "snapshot -i",
    "eval --stdin",
    "click @e1",
    "get url",
    "get title",
    "snapshot -i",
  ]);
  assert.equal(firstText(click), "Clicked: @e1\n\nCurrent page:\nExample\nhttps://example.com/");
  assert.equal(detailsOf(fill).summary, "Filled: @e2");

  assertSucceeded(close);
  assert.equal(managedOutcomeStatus(close), "closed");
  assert.equal(close.managedSessionActive, false);
  assert.notEqual(close.managedSessionName, run.baseSessionName);
  assert.match(close.managedSessionName, /-fresh-/u);
  assert.equal(managedOutcomeStatus(reopened), "created");
  assert.equal(reopened.managedSessionActive, true);
});

test("upstream failures keep their error text and abandon a never-started managed session", async () => {
  const failure = stepAt(await runNamedScenario("upstream command failure"), 0);
  assertFailed(failure, "upstream-error");
  assert.equal(detailsOf(failure).summary, "net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/");
  assert.equal(managedOutcomeStatus(failure), "abandoned");
  assert.equal(failure.managedSessionActive, false);

  const malformed = stepAt(await runNamedScenario("malformed upstream output"), 0);
  assertFailed(malformed, "parse-failure");
  assert.match(firstText(malformed), /^agent-browser returned invalid JSON/u);
});

test("batch results drive nested close and failing-step reporting", async () => {
  const nestedClose = stepAt(await runNamedScenario("batch with nested close"), 1);
  assertSucceeded(nestedClose);
  assert.equal(detailsOf(nestedClose).summary, "Batch: 3/3 succeeded");
  assert.equal(managedOutcomeStatus(nestedClose), "closed");
  assert.equal(nestedClose.managedSessionActive, false);

  const failingStep = stepAt(await runNamedScenario("batch with failing step"), 1);
  assertFailed(failingStep, "upstream-error");
  assert.equal(detailsOf(failingStep).summary, "Batch step 1 failed");
  assert.equal(managedOutcomeStatus(failingStep), "preserved");
});

test("eval results report values and flag function-shaped stdin with empty results", async () => {
  const run = await runNamedScenario("eval with stdin");
  assert.equal(detailsOf(stepAt(run, 1)).summary, "Eval result: Example");
  assert.match(firstText(stepAt(run, 2)), /^\{\}\n\nEval stdin hint: /u);
});

test("allowed domains block navigation that lands outside the policy", async () => {
  const blocked = stepAt(await runNamedScenario("allowed domains violation"), 0);
  assertFailed(blocked, "policy-blocked");
  assert.match(
    firstText(blocked),
    /^Navigation policy blocked: --allowed-domains example\.com does not allow other\.test/u,
  );
  assert.equal(blocked.managedSessionActive, false);
});

test("network routes are tracked per session and current-origin filtering runs in the wrapper", async () => {
  const run = await runNamedScenario("network routes and requests");
  assert.equal(stepAt(run, 1).routeSessionCount, 1);
  assert.equal(detailsOf(stepAt(run, 2)).summary, "Network requests: 2");
  const filtered = stepAt(run, 3);
  assert.equal(
    detailsOf(filtered).summary,
    "Network requests filtered to current origin: 1/2 rows matched.",
  );
  assert.deepEqual(upstreamCommands(filtered), ["session info", "get url", "network requests"]);
  assert.equal(stepAt(run, 4).routeSessionCount, 0);
});

test("qa presets fail with a compact report when an expected check fails", async () => {
  const qa = stepAt(await runNamedScenario("qa preset"), 0);
  assertFailed(qa, "qa-failure");
  assert.equal(detailsOf(qa).summary, 'QA preset failed: expected text not found: "Example".');
  assert.match(firstText(qa), /\nPage: Example — https:\/\/example\.com\/\nFailed checks:\n/u);
});

test("semantic actions and jobs compile into upstream find and batch commands", async () => {
  const run = await runNamedScenario("semantic action and job");
  assert.deepEqual(upstreamCommands(stepAt(run, 1)).slice(1, 2), ["find text Go click"]);
  assert.equal(detailsOf(stepAt(run, 2)).summary, 'fill → label "Email"');
  assert.equal(detailsOf(stepAt(run, 3)).summary, "Batch: 3/3 succeeded");
});

test("a fresh session replaces and closes the previous managed session", async () => {
  const run = await runNamedScenario("fresh session replaces managed session");
  const replacement = stepAt(run, 1);
  assertSucceeded(replacement);
  assert.equal(managedOutcomeStatus(replacement), "replaced");
  assert.equal(detailRecord(replacement, "managedSessionOutcome").replacedSessionClosed, true);
  assert.deepEqual(upstreamCommands(replacement).slice(-2), ["session info", "close"]);
  assert.equal(managedOutcomeStatus(stepAt(run, 2)), "closed");
});

test("missing artifacts turn reported saves into artifact-missing failures", async () => {
  const screenshot = stepAt(await runNamedScenario("screenshot artifact missing"), 1);
  assertFailed(screenshot, "artifact-missing");
  assert.match(
    firstText(screenshot),
    /^Artifact verification failed: requested image was not found/u,
  );

  const recording = stepAt(await runNamedScenario("get text visibility and record warnings"), 3);
  assertFailed(recording, "artifact-missing");
});

test("about:blank drift is recovered by re-selecting the intended tab and pinning later commands", async () => {
  const run = await runNamedScenario("tab drift pinning");
  const drifted = stepAt(run, 1);
  assertSucceeded(drifted);
  assert.deepEqual(upstreamCommands(drifted), [
    "session info",
    "click #somewhere",
    "get url",
    "tab list",
    "tab 0",
  ]);
  assert.match(
    firstText(drifted),
    /^Warning: agent_browser detected that this session returned about:blank/u,
  );

  const pinned = stepAt(run, 2);
  assertSucceeded(pinned);
  const pinnedBatch = pinned.outcome.invocations.at(-1);
  assert.ok(pinnedBatch);
  assert.match(pinnedBatch.stdin, /^\[\["tab","0"\],\["click","#next"\],\["eval",/u);
  assert.equal(firstText(pinned), "Clicked: #next\n\nCurrent page:\nExample\nhttps://example.com/");

  assert.deepEqual(upstreamCommands(stepAt(run, 3)).slice(1, 4), [
    "tab list",
    "tab 0",
    "eval --stdin",
  ]);
  const failedSelection = stepAt(run, 4);
  assertFailed(failedSelection, "upstream-error");
  assert.equal(detailsOf(failedSelection).summary, "Tab not found");
});

test("scrolls without observed movement become failures while shims handle page scrolls", async () => {
  const run = await runNamedScenario("scroll variants");
  const noMovement = stepAt(run, 1);
  assertFailed(noMovement, "upstream-error");
  assert.match(firstText(noMovement), /^Scroll completed with no observed movement\./u);
  assert.deepEqual(upstreamCommands(stepAt(run, 2)), [
    "session info",
    "eval --stdin",
    "scroll down 300",
  ]);
  assertSucceeded(stepAt(run, 3));
});

test("process timeouts report the watchdog and keep the managed session", async () => {
  const timedOut = stepAt(await runNamedScenario("process timeout with partial progress"), 1);
  assertFailed(timedOut, "timeout");
  assert.match(firstText(timedOut), /^agent-browser exceeded the 1000ms wrapper watchdog/u);
  assert.equal(managedOutcomeStatus(timedOut), "preserved");
  assert.equal(timedOut.managedSessionActive, true);
});

test("stream enable no-ops succeed and trace ownership guards conflicting profilers", async () => {
  const run = await runNamedScenario("stream enable noop and trace ownership");
  const alreadyEnabled = stepAt(run, 1);
  assertSucceeded(alreadyEnabled);
  assert.equal(detailRecord(alreadyEnabled, "data").alreadyEnabled, true);
  assertFailed(stepAt(run, 2), "upstream-error");
  assert.deepEqual(stepAt(run, 3).traceOwners, ["trace"]);
  const guarded = stepAt(run, 4);
  assertFailed(guarded, "validation-error");
  assert.deepEqual(upstreamCommands(guarded), ["session info"]);
  assert.match(firstText(guarded), /stop trace before starting profiler\.$/u);
});

test("caller-owned sessions verify the live page and never become wrapper managed", async () => {
  const run = await runNamedScenario("explicit caller-owned session");
  for (const step of run.steps) {
    assertSucceeded(step);
    assert.equal(step.managedSessionActive, false);
  }
  assert.deepEqual(upstreamCommands(stepAt(run, 2)), ["get url", "click #go", "get url"]);
});

test("failed page transitions re-verify the live page before reporting", async () => {
  const failedBack = stepAt(await runNamedScenario("back navigation failure reverification"), 1);
  assertFailed(failedBack, "upstream-error");
  assert.deepEqual(upstreamCommands(failedBack), ["session info", "back", "get url", "get title"]);
});

test("snapshot search and role filters are answered by the wrapper", async () => {
  const run = await runNamedScenario("snapshot search filter");
  assert.match(
    detailText(stepAt(run, 1), "summary"),
    /^Snapshot filter: 1\/2 direct refs matched search "Go"/u,
  );
  assert.match(
    detailText(stepAt(run, 2), "summary"),
    /^Snapshot filter: 1\/2 direct refs matched role=button/u,
  );
});

test("plain-text help output passes through without a managed session", async () => {
  const run = await runNamedScenario("plain text inspection and help");
  assert.equal(detailsOf(stepAt(run, 0)).summary, "--help completed");
  assert.equal(firstText(stepAt(run, 2)), "No active sessions.");
  assert.equal(stepAt(run, 2).managedSessionActive, false);
});
