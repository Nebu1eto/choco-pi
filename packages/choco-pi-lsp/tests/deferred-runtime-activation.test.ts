import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isFunction,
  type RuntimeFunction,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";
import * as extensionEntry from "../index.ts";

function createFakeHost() {
  const handlers = new Map<string, RuntimeFunction>();
  const commands = new Map<string, RuntimeFunction>();
  const register = (target: Map<string, RuntimeFunction>, name: string, handler: RuntimeValue) => {
    if (isFunction(handler)) target.set(name, handler);
  };
  const pi = {
    on: (name: string, handler: RuntimeValue) => {
      register(handlers, name, handler);
    },
    registerCommand: (name: string, options: { handler: RuntimeValue }) => {
      register(commands, name, options.handler);
    },
    registerTool: () => {},
    registerFlag: () => {},
    registerMessageRenderer: () => {},
    getFlag: () => undefined,
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
    sendMessage: () => {},
    appendEntry: () => {},
    events: { on: () => () => {}, emit: () => {} },
  };
  return { pi, handlers, commands };
}

test("the deferred runtime registers every handler before forwarding to it", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-activation-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { pi, handlers, commands } = createFakeHost();
  const activate: RuntimeValue = extensionEntry.default;
  assert.ok(isFunction(activate));
  activate(pi);

  const notes: string[] = [];
  const allowEdit = commands.get("lens-allow-edit");
  assert.ok(allowEdit);
  const commandRun = allowEdit("", {
    cwd,
    ui: {
      notify: (message: string) => {
        notes.push(message);
      },
    },
  });
  assert.ok(commandRun instanceof Promise);
  await commandRun;
  assert.deepEqual(notes, ["Usage: /lens-allow-edit <path>"]);

  const context = handlers.get("context");
  assert.ok(context);
  const contextRun = context(
    { type: "context", messages: [] },
    {
      cwd,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "s", getBranch: () => [] },
    },
  );
  assert.ok(contextRun instanceof Promise);
  assert.equal(await contextRun, undefined);
});
