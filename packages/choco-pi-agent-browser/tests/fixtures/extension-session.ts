import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createEventBus,
  createExtensionRuntime,
  SessionManager,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { makeExtensionContext } from "../../../../tests/helpers/host-fixtures.ts";
import type { AgentBrowserExecuteParams } from "../../extensions/agent-browser/lib/orchestration/input-plan.ts";
import agentBrowserExtension from "../../extensions/agent-browser/lib/runtime-extension.ts";

const FAKE_ELECTRON_APP = join(dirname(fileURLToPath(import.meta.url)), "fake-electron-app.ts");

export interface TestSession {
  end: (reason?: "quit" | "reload") => Promise<void>;
  run: (params: AgentBrowserExecuteParams) => Promise<AgentToolResult<unknown>>;
}

export async function startSession(
  cwd: string,
  id: string,
  sessionManager: SessionManager = SessionManager.inMemory(cwd, { id }),
): Promise<TestSession> {
  const runtime = createExtensionRuntime();
  runtime.appendEntry = (customType, data) => {
    sessionManager.appendCustomEntry(customType, data);
  };
  const extension = await loadExtensionFromFactory(
    agentBrowserExtension,
    cwd,
    createEventBus(),
    runtime,
    "agent-browser-test",
  );
  const ctx = makeExtensionContext({ cwd, sessionManager });
  const emit = async (event: { reason: string; type: string }): Promise<void> => {
    for (const handler of extension.handlers.get(event.type) ?? []) await handler(event, ctx);
  };
  await emit({ reason: "startup", type: "session_start" });
  const tool = extension.tools.get("agent_browser");
  assert.ok(tool);
  return {
    end: (reason = "quit") => emit({ reason, type: "session_shutdown" }),
    run: (params) =>
      tool.definition.execute("call-" + id, params, undefined, undefined, {
        ...ctx,
        executeTool: () => Promise.reject(new Error("nested tools are unavailable")),
        tools: [],
      }),
  };
}

export async function installFakeElectronApp(root: string): Promise<string> {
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
