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

test("formatWorkingLineElapsed: seconds only", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const { formatWorkingLineElapsed } = await loadWorkingLine();
  assert.equal(formatWorkingLineElapsed(42_000), "42s");
});

test("formatWorkingLineElapsed: minutes and seconds", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const { formatWorkingLineElapsed } = await loadWorkingLine();
  assert.equal(formatWorkingLineElapsed(27 * 60_000 + 5_000), "27m 05s");
});

test(
  "formatWorkingLineElapsed: hours, minutes and seconds with single-digit padding",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { formatWorkingLineElapsed } = await loadWorkingLine();
    assert.equal(formatWorkingLineElapsed(3_661_000), "1h 01m 01s");
  },
);
