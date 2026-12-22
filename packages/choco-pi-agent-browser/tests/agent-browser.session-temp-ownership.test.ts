import assert from "node:assert/strict";
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createEventBus,
  createExtensionRuntime,
  SessionManager,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { makeExtensionContext } from "../../../tests/helpers/host-fixtures.ts";
import type { AgentBrowserExecuteParams } from "../extensions/agent-browser/lib/orchestration/input-plan.ts";
import { hasRuntimeType, isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import agentBrowserExtension from "../extensions/agent-browser/lib/runtime-extension.ts";
import { getSecureTempDebugState } from "../extensions/agent-browser/lib/temp.ts";
import { createBrowserRunHarness } from "./fixtures/browser-run-harness.ts";

const FAKE_ELECTRON_APP = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "fake-electron-app.ts",
);
const LARGE_VALUE = "large browser output ".repeat(4_000);

interface TestSession {
  end: () => Promise<void>;
  run: (params: AgentBrowserExecuteParams) => Promise<AgentToolResult<unknown>>;
}

async function startSession(cwd: string, id: string): Promise<TestSession> {
  const runtime = createExtensionRuntime();
  runtime.appendEntry = () => undefined;
  const extension = await loadExtensionFromFactory(
    agentBrowserExtension,
    cwd,
    createEventBus(),
    runtime,
    "agent-browser-test",
  );
  const ctx = makeExtensionContext({ cwd, sessionManager: SessionManager.inMemory(cwd, { id }) });
  const emit = async (event: { reason: string; type: string }): Promise<void> => {
    for (const handler of extension.handlers.get(event.type) ?? []) await handler(event, ctx);
  };
  await emit({ reason: "startup", type: "session_start" });
  const tool = extension.tools.get("agent_browser");
  assert.ok(tool);
  return {
    end: () => emit({ reason: "quit", type: "session_shutdown" }),
    run: (params) =>
      tool.definition.execute("call-" + id, params, undefined, undefined, {
        ...ctx,
        executeTool: () => Promise.reject(new Error("nested tools are unavailable")),
        tools: [],
      }),
  };
}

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

async function installFakeElectronApp(root: string): Promise<string> {
  const contents = join(root, "Fixture.app", "Contents");
  const binaries = join(contents, "MacOS");
  await Promise.all([
    mkdir(binaries, { recursive: true }),
    mkdir(join(contents, "Frameworks", "Electron Framework.framework"), { recursive: true }),
    mkdir(join(contents, "Resources", "app"), { recursive: true }),
    mkdir(join(contents, "resources", "app"), { recursive: true }),
  ]);
  const executable = join(binaries, "Fixture");
  await writeFile(join(binaries, "chrome_100_percent.pak"), "");
  await writeFile(
    executable,
    '#!/bin/sh\nexec "' + process.execPath + '" "' + FAKE_ELECTRON_APP + '" "$@"\n',
  );
  await chmod(executable, 0o755);
  return executable;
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
