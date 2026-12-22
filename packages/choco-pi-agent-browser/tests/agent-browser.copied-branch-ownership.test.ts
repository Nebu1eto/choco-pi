import assert from "node:assert/strict";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  isElectronLaunchRecord,
  type ElectronLaunchRecord,
} from "../extensions/agent-browser/lib/electron/launch.ts";
import {
  createAgentBrowserScriptCloseArgs,
  createAgentBrowserScriptSessionName,
} from "../extensions/agent-browser/lib/input-modes/script.ts";
import { hasRuntimeType, isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import { createBrowserRunHarness, type BrowserRunHarness } from "./fixtures/browser-run-harness.ts";
import {
  installFakeElectronApp,
  startSession,
  type TestSession,
} from "./fixtures/extension-session.ts";

interface LaunchedApp {
  owner: TestSession;
  pid: number;
  record: ElectronLaunchRecord;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function branchWithLaunch(
  cwd: string,
  id: string,
  launch: Partial<ElectronLaunchRecord>,
): SessionManager {
  const manager = SessionManager.inMemory(cwd, { id });
  manager.appendMessage({ role: "user", content: "launch the app", timestamp: 0 });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "launch-call",
    toolName: "agent_browser",
    content: [{ type: "text", text: "launched" }],
    details: { args: [], electron: { action: "launch", launch } },
    isError: false,
    timestamp: 0,
  });
  return manager;
}

async function withLaunchedApp(
  use: (harness: BrowserRunHarness, app: LaunchedApp) => Promise<void>,
): Promise<void> {
  const harness = await createBrowserRunHarness();
  try {
    await harness.stageResponses([]);
    const executable = await installFakeElectronApp(harness.root);
    const owner = await startSession(harness.cwd, "owner-session");
    const launch = await owner.run({
      electron: { action: "launch", executable_path: executable, handoff: "connect" },
    });
    assert.ok(isRecord(launch.details) && isRecord(launch.details.electron));
    const record = launch.details.electron.launch;
    assert.ok(isElectronLaunchRecord(record));
    const { pid } = record;
    assert.ok(pid !== undefined);
    try {
      await use(harness, { owner, pid, record });
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await owner.end();
    }
  } finally {
    await harness.dispose();
  }
}

test("a session started from a copied branch never stops the original's Electron app", async () => {
  await withLaunchedApp(async (harness, { pid, record }) => {
    const idle = await startSession(
      harness.cwd,
      "idle-copy",
      branchWithLaunch(harness.cwd, "idle-copy", record),
    );
    await idle.end();
    assert.equal(isAlive(pid), true, "an idle copy stopped the app");

    const busy = await startSession(
      harness.cwd,
      "busy-copy",
      branchWithLaunch(harness.cwd, "busy-copy", record),
    );
    await busy.run({ args: ["open", "https://example.test/"] });
    await busy.run({ electron: { action: "cleanup", all: true } });
    assert.equal(isAlive(pid), true, "cleanup of all launches in the copy stopped the app");
    const named = await busy.run({
      electron: { action: "cleanup", launch_id: record.launchId },
    });
    assert.ok(isRecord(named.details) && hasRuntimeType(named.details.summary, "string"));
    assert.match(named.details.summary, /launched by another session/u);
    await busy.end();
    assert.equal(isAlive(pid), true, "a copy that used the browser stopped the app");
  });
});

test("resuming the launching session keeps ownership of its Electron app", async () => {
  await withLaunchedApp(async (harness, { owner, pid, record }) => {
    await owner.end("reload");
    assert.equal(isAlive(pid), true);
    const resumed = await startSession(
      harness.cwd,
      "owner-session",
      branchWithLaunch(harness.cwd, "owner-session", record),
    );
    await resumed.end();
    assert.equal(isAlive(pid), false);
  });
});

test("a launch recorded without its session is never stopped", async () => {
  await withLaunchedApp(async (harness, { owner, pid, record }) => {
    await owner.end("reload");
    const resumed = await startSession(
      harness.cwd,
      "owner-session",
      branchWithLaunch(harness.cwd, "owner-session", { ...record, ownerSessionId: undefined }),
    );
    await resumed.run({ electron: { action: "cleanup", all: true } });
    await resumed.end();
    assert.equal(isAlive(pid), true);
  });
});

test("a copied branch leaves the original's running script session open", async () => {
  const harness = await createBrowserRunHarness();
  try {
    await harness.stageResponses([]);
    const sessionName = createAgentBrowserScriptSessionName();
    const leasedBranch = (id: string): SessionManager => {
      const manager = SessionManager.inMemory(harness.cwd, { id });
      manager.appendCustomEntry("agent-browser-script-session", {
        cleanup: "active",
        closeCommandArgs: createAgentBrowserScriptCloseArgs(sessionName),
        launchAttempted: true,
        ownerSessionId: "owner-session",
        sessionName,
      });
      return manager;
    };
    const closes = async (): Promise<number> =>
      (await harness.readInvocations()).filter(
        ({ argv }) => argv.includes(sessionName) && argv.includes("close"),
      ).length;

    const copy = await startSession(harness.cwd, "copy", leasedBranch("copy"));
    await copy.end();
    assert.equal(await closes(), 0);

    const resumed = await startSession(harness.cwd, "owner-session", leasedBranch("owner-session"));
    await resumed.end();
    assert.equal(await closes(), 1);
  } finally {
    await harness.dispose();
  }
});
