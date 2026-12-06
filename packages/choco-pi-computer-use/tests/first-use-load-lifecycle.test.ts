import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createExtensionRuntime,
  discoverAndLoadExtensions,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

const EXTENSION_PATH = fileURLToPath(new URL("../extensions/computer-use.ts", import.meta.url));

test("a session reset while a tool call is loading its runtime stops the old call", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "computer-use-first-use-"));
  try {
    const loaded = await discoverAndLoadExtensions([EXTENSION_PATH], scratch, scratch);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0];
    assert.ok(extension);
    const inspect = extension.tools.get("inspect_ui")?.definition;
    const [sessionStart] = extension.handlers.get("session_start") ?? [];
    assert.ok(inspect && sessionStart);
    const runtime = await ModelRuntime.create({
      credentials: {
        read: () => Promise.resolve(undefined),
        list: () => Promise.resolve([]),
        modify: () => Promise.resolve(undefined),
        delete: () => Promise.resolve(undefined),
      },
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const runner = new ExtensionRunner(
      [],
      createExtensionRuntime(),
      scratch,
      SessionManager.inMemory(scratch),
      new ModelRegistry(runtime),
    );
    const signal = new AbortController().signal;
    const ctx = runner.createToolContext("inspect-before-reset", signal);

    const call = inspect.execute(
      "inspect-before-reset",
      { ref: "@e1", state_id: "missing-state" },
      signal,
      undefined,
      ctx,
    );
    const restarted = sessionStart({ type: "session_start", reason: "startup" }, ctx);

    await assert.rejects(call, /inspect_ui: the Pi session ended before the call started\./);
    await restarted;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
