import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createEventBus,
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import {
  createDeferredRuntime,
  type CapturedRuntime,
} from "../extensions/agent-browser/lib/deferred-runtime.ts";

interface Host {
  readonly calls: string[];
  readonly runner: ExtensionRunner;
  readonly session: SessionManager;
  readonly use: () => Promise<CapturedRuntime>;
}

function recordingRuntime(calls: string[], failures: { starts: number }): CapturedRuntime {
  const record = (name: string) => () => {
    calls.push(name);
  };
  return {
    handlers: {
      session_start: () => {
        calls.push("start");
        if (failures.starts > 0) {
          failures.starts -= 1;
          throw new Error("restore failed");
        }
      },
      session_tree: record("tree"),
      session_shutdown: record("shutdown"),
      before_agent_start: record("prompt"),
      tool_call: record("tool_call"),
      tool_result: record("tool_result"),
    },
    tool: {
      name: "agent_browser",
      label: "Agent Browser",
      description: "fixture",
      parameters: {},
      execute: () => Promise.resolve({ content: [], details: undefined }),
    },
  };
}

async function withHost(
  body: (host: Host) => Promise<void>,
  failures = { starts: 0 },
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "agent-browser-deferred-"));
  try {
    const calls: string[] = [];
    const deferred = createDeferredRuntime(() => {
      calls.push("load");
      return Promise.resolve(recordingRuntime(calls, failures));
    });
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      agentDir: join(cwd, ".agent"),
      cwd,
      eventBus: createEventBus(),
      extensionFactories: [
        {
          name: "deferred",
          factory: (pi) => {
            pi.on("session_start", deferred.handlers.session_start);
            pi.on("session_tree", deferred.handlers.session_tree);
            pi.on("session_shutdown", deferred.handlers.session_shutdown);
            pi.on("tool_call", deferred.handlers.tool_call);
          },
        },
      ],
      noContextFiles: true,
      noExtensions: true,
      noPromptTemplates: true,
      noSkills: true,
      noThemes: true,
      settingsManager,
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      modelsStorePath: join(cwd, "models.json"),
      refreshOnCreate: false,
    });
    const session = SessionManager.inMemory(cwd);
    const runner = new ExtensionRunner(
      loaded.extensions,
      loaded.runtime,
      cwd,
      session,
      new ModelRegistry(modelRuntime),
    );
    const use = () => deferred.ready(runner.createContext());
    await body({ calls, runner, session, use });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const start = { type: "session_start", reason: "startup" } as const;
const shell = (command: string) =>
  ({ type: "tool_call", toolName: "bash", toolCallId: "1", input: { command } }) as const;

test("a session that never uses the browser never loads its runtime", async () => {
  await withHost(async ({ calls, runner }) => {
    await runner.emit(start);
    await runner.emitToolCall(shell("ls"));
    await runner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.deepEqual(calls, []);
  });
});

test("a session with browser history restores it at start", async () => {
  await withHost(async ({ calls, runner, session }) => {
    session.appendCustomEntry("agent-browser-recording-reservation", {});
    await runner.emit(start);
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.deepEqual(calls, ["load", "start", "shutdown"]);
  });
});

test("the first use runs the skipped start once, before anything else", async () => {
  await withHost(async ({ calls, runner, use }) => {
    await runner.emit(start);
    await Promise.all([use(), use(), runner.emitToolCall(shell("agent-browser open x"))]);
    assert.deepEqual(calls, ["load", "start", "tool_call"]);
  });
});

test("a failed start is retried by the next use", async () => {
  await withHost(
    async ({ calls, runner, use }) => {
      await runner.emit(start);
      await assert.rejects(use(), /restore failed/);
      await use();
      assert.deepEqual(calls, ["load", "start", "start"]);
    },
    { starts: 1 },
  );
});
