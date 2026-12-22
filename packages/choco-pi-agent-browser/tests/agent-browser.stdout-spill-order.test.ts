import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import test from "node:test";

import { runAgentBrowserProcess } from "../extensions/agent-browser/lib/process.ts";
import { createBrowserRunHarness } from "./fixtures/browser-run-harness.ts";

test("large output written in small pieces reaches the spill file in order", async () => {
  const harness = await createBrowserRunHarness();
  process.env.FAKE_AGENT_BROWSER_PIECE_BYTES = "4096";
  try {
    const items = Array.from({ length: 24_000 }, (_, index) => ({
      index,
      label: "item ".repeat(8) + String(index),
    }));
    const expected = JSON.stringify({ data: { items }, success: true });
    assert.ok(expected.length > 1_500_000);
    await harness.stageResponses([{ match: ["console"], stdout: expected }]);
    let intactRuns = 0;
    for (let run = 0; run < 20; run += 1) {
      const result = await runAgentBrowserProcess({
        args: ["--json", "console"],
        cwd: harness.cwd,
      });
      assert.equal(result.spawnError, undefined);
      assert.ok(result.stdoutSpillPath);
      const spilled = await readFile(result.stdoutSpillPath, "utf8");
      await rm(result.stdoutSpillPath);
      if (spilled === expected) intactRuns += 1;
    }
    assert.equal(intactRuns, 20);
  } finally {
    delete process.env.FAKE_AGENT_BROWSER_PIECE_BYTES;
    await harness.dispose();
  }
});
