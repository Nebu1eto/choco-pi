import assert from "node:assert/strict";
import test from "node:test";
import {
  EXPECTED_EDIT_OUTCOMES,
  EXPECTED_MERGE_OUTCOME,
} from "./lsp-sub-edits-behavior.expected.ts";
import {
  EDIT_SCENARIOS,
  mergeScenarioOutcome,
  runEditScenario,
} from "./lsp-sub-edits-scenarios.ts";

test("applyWorkspaceEdit keeps its plan order, preflight verdicts, and disk effects", async (t) => {
  for (const scenario of EDIT_SCENARIOS) {
    await t.test(scenario.label, async () => {
      assert.deepEqual(await runEditScenario(scenario), EXPECTED_EDIT_OUTCOMES.get(scenario.label));
    });
  }
});

test("mergeWorkspaceTextEditsByPriority keeps first-server priority and conflict counting", () => {
  assert.deepEqual(mergeScenarioOutcome(), EXPECTED_MERGE_OUTCOME);
});
