import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { hasRuntimeType, isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import { getSecureTempDebugState } from "../extensions/agent-browser/lib/temp.ts";
import { createBrowserRunHarness } from "./fixtures/browser-run-harness.ts";
import { installFakeElectronApp, startSession } from "./fixtures/extension-session.ts";

const LARGE_VALUE = "large browser output ".repeat(4_000);

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function tempEntries(): Promise<string[]> {
  const { currentTempRoot } = await getSecureTempDebugState();
  if (!currentTempRoot) return [];
  const names = await readdir(currentTempRoot);
  return names.filter((name) => name !== ".pi-agent-browser-owner.json").sort();
}

test("a child session end keeps the parent's temporary files and live Electron profile", async () => {
  const harness = await createBrowserRunHarness();
  try {
    await harness.stageResponses([
      {
        match: ["get", "text"],
        stdout: JSON.stringify({ data: { result: LARGE_VALUE }, success: true }),
      },
    ]);
    const executable = await installFakeElectronApp(harness.root);
    const parent = await startSession(harness.cwd, "parent-session");
    try {
      await parent.run({ args: ["open", "https://example.test/"] });
      await parent.run({ args: ["get", "text", "body"] });
      const launch = await parent.run({
        electron: { action: "launch", executable_path: executable, handoff: "connect" },
      });
      assert.ok(isRecord(launch.details) && isRecord(launch.details.electron));
      const record = launch.details.electron.launch;
      assert.ok(isRecord(record) && hasRuntimeType(record.userDataDir, "string"));
      const parentEntries = await tempEntries();
      assert.ok(parentEntries.some((name) => name.includes("managed-restore-config")));
      assert.ok(parentEntries.some((name) => name.includes("output")));
      assert.ok(await exists(join(record.userDataDir, "DevToolsActivePort")));

      const idleChild = await startSession(harness.cwd, "idle-child");
      await idleChild.end();
      assert.deepEqual(await tempEntries(), parentEntries);

      const child = await startSession(harness.cwd, "child-session");
      await child.run({ args: ["open", "https://example.test/child"] });
      await child.run({ args: ["get", "text", "body"] });
      const sharedEntries = await tempEntries();
      assert.ok(sharedEntries.length > parentEntries.length);
      await child.end();
      assert.deepEqual(await tempEntries(), parentEntries);
      assert.ok(await exists(join(record.userDataDir, "DevToolsActivePort")));
    } finally {
      const { currentTempRoot } = await getSecureTempDebugState();
      await parent.end();
      if (currentTempRoot) assert.equal(await exists(currentTempRoot), false);
    }
  } finally {
    await harness.dispose();
  }
});
