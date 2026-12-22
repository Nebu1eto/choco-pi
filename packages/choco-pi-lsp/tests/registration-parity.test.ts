import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import * as runtimeExtension from "../runtime-extension.ts";

const manifestCheck = compile(
  obj(
    {
      tools: arr(obj({ metadata: obj({ name: str() }, { open: true }) }, { open: true })),
      commands: arr(obj({ name: str() }, { open: true })),
      events: arr(str()),
      flags: arr(obj({ name: str() }, { open: true })),
    },
    { open: true },
  ),
);

function createRecordingHost() {
  const events: string[] = [];
  const tools: string[] = [];
  const commands: string[] = [];
  const flags: string[] = [];
  const pi = {
    on: (channel: string) => {
      events.push(channel);
      return () => {};
    },
    registerTool: (tool: { name: string }) => {
      tools.push(tool.name);
    },
    registerCommand: (name: string) => {
      commands.push(name);
    },
    registerFlag: (name: string) => {
      flags.push(name);
    },
    registerMessageRenderer: () => {},
    getFlag: () => undefined,
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
    sendMessage: () => {},
    appendEntry: () => {},
    events: { on: () => () => {}, emit: () => {} },
  };
  return { pi, events, tools, commands, flags };
}

test("the manifest lists every runtime registration, with repeated events in order", async () => {
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../registration-manifest.json", import.meta.url), "utf-8"),
  );
  assert.ok(manifestCheck.check(manifest));
  const host = createRecordingHost();
  const activate: RuntimeValue = runtimeExtension.default;
  assert.ok(isFunction(activate));
  await Promise.resolve(activate(host.pi));

  assert.deepEqual(manifest.events, host.events);
  assert.deepEqual(manifest.tools.map((tool) => tool.metadata.name).sort(), host.tools.sort());
  assert.deepEqual(manifest.commands.map((command) => command.name).sort(), host.commands.sort());
  assert.deepEqual(manifest.flags.map((flag) => flag.name).sort(), host.flags.sort());
});
