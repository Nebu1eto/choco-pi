import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { TouchFileResult } from "../clients/lsp/diagnostic-binding.ts";
import {
  TOUCH_SCENARIOS,
  runTouchScenario,
  type TouchScenarioOutcome,
} from "./lsp-sub-touch-scenarios.ts";

const TUNABLES = {
  CHOCO_PI_LSP_LSP_NOTIFY_BUDGET_MS: "40",
  CHOCO_PI_LSP_AUX_GRACE_MS: "40",
};

function onlyResult(outcome: TouchScenarioOutcome): TouchFileResult {
  assert.equal(outcome.results.length, 1);
  const [result] = outcome.results;
  assert.ok(result, "touchFile returned no result");
  return result;
}

function messages(result: TouchFileResult): string[] {
  return result.diags.map((diagnostic) => diagnostic.message);
}

function assertNotTouched(outcome: TouchScenarioOutcome): void {
  assert.deepEqual(outcome.results, [undefined]);
  assert.deepEqual([...outcome.opensByServer.values()], []);
}

function assertInconclusive(serverId: string, reason: string) {
  return (outcome: TouchScenarioOutcome): void => {
    const result = onlyResult(outcome);
    assert.deepEqual(messages(result), []);
    assert.equal(result.inconclusive, true);
    assert.equal(result.inconclusiveReason, reason);
    assert.deepEqual(result.inconclusiveServerIds, [serverId]);
    assert.equal(result.confirmation, undefined);
  };
}

function assertPartialAfterAuxiliaryCutoff(outcome: TouchScenarioOutcome): void {
  const result = onlyResult(outcome);
  assert.deepEqual(messages(result), ["boom"]);
  assert.equal(result.confirmation, "partial");
  assert.deepEqual(result.unconfirmedServerIds, ["fake-aux"]);
}

const EXPECTATIONS = new Map<string, (outcome: TouchScenarioOutcome) => void>([
  ["destroyed", assertNotTouched],
  ["no-clients", assertNotTouched],
  [
    "publish",
    (outcome) => {
      const result = onlyResult(outcome);
      assert.deepEqual(messages(result), ["boom", "meh"]);
      assert.equal(result.confirmation, "confirmed");
      assert.ok(result.binding);
      assert.equal(outcome.lastKnownDiagnosticCount, 2);
    },
  ],
  [
    "debounce",
    (outcome) => {
      assert.equal(outcome.results.length, 2);
      assert.equal(outcome.opensByServer.get("fake-lang"), 1);
      assert.equal(outcome.diagnosticWaitsByServer.get("fake-lang"), 0);
    },
  ],
  ["open-hang", assertInconclusive("fake-lang", "notify-write")],
  ["open-reject", assertInconclusive("fake-lang", "notify-write")],
  ["silent", assertInconclusive("fake-lang", "diagnostics-wait")],
  ["typescript-silent", assertInconclusive("typescript", "diagnostics-wait")],
  ["aux-cutoff", assertPartialAfterAuxiliaryCutoff],
  ["all-aux-stale", assertPartialAfterAuxiliaryCutoff],
  [
    "aux-published",
    (outcome) => {
      const result = onlyResult(outcome);
      assert.deepEqual(messages(result), ["meh"]);
      assert.equal(result.confirmation, "confirmed");
      assert.equal(result.unconfirmedServerIds, undefined);
    },
  ],
  [
    "aux-without-primary",
    (outcome) => {
      const result = onlyResult(outcome);
      assert.equal(result.confirmation, "partial");
      assert.equal(result.primaryUnavailable, true);
      assert.ok(result.unconfirmedServerIds?.includes("typescript"));
    },
  ],
  [
    "notify-only",
    (outcome) => {
      assert.deepEqual(messages(onlyResult(outcome)), []);
      assert.equal(outcome.opensByServer.get("fake-lang"), 1);
      assert.equal(outcome.diagnosticWaitsByServer.get("fake-lang"), 0);
    },
  ],
]);

test("touchFile reports each scenario's verdict and releases every client lease", async (t) => {
  const previous = Object.entries(TUNABLES).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, TUNABLES);
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-sub-touch-")));
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  assert.deepEqual(
    TOUCH_SCENARIOS.map((scenario) => scenario.label).sort(),
    [...EXPECTATIONS.keys()].sort(),
  );
  for (const scenario of TOUCH_SCENARIOS) {
    await t.test(scenario.label, async () => {
      const outcome = await runTouchScenario(scenario, dir);
      EXPECTATIONS.get(scenario.label)?.(outcome);
      assert.equal(outcome.leasesHeld, 0);
    });
  }
});
