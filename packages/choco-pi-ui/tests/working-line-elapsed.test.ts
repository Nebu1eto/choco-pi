import assert from "node:assert/strict";
import test from "node:test";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

type WorkingLineModule = {
  formatWorkingLineElapsed: (durationMs: number) => string;
};

function isWorkingLineModule(
  module: ZentuiModuleRecord,
): module is ZentuiModuleRecord & WorkingLineModule {
  return exportsFunctions(module, ["formatWorkingLineElapsed"]);
}

async function loadWorkingLine(): Promise<WorkingLineModule> {
  const module = await loadZentuiModule("working-line.js");
  assert.ok(isWorkingLineModule(module), "working-line.js exports formatWorkingLineElapsed");
  return module;
}

test(
  "formatWorkingLineElapsed pads single-digit minutes and seconds below the largest unit",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { formatWorkingLineElapsed } = await loadWorkingLine();
    const cases = [
      { durationMs: 42_000, expected: "42s" },
      { durationMs: 27 * 60_000 + 5_000, expected: "27m 05s" },
      { durationMs: 3_661_000, expected: "1h 01m 01s" },
    ];
    for (const { durationMs, expected } of cases) {
      assert.equal(formatWorkingLineElapsed(durationMs), expected, `durationMs: ${durationMs}`);
    }
  },
);
