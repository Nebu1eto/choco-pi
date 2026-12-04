import assert from "node:assert/strict";
import test from "node:test";
import { InteractiveMode, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fileCheckpoints from "../profile/extensions/file-checkpoints.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { makeExtensionAPI } from "./helpers/host-fixtures.ts";
import { isRuntimeFunction, ownPropertyValue } from "./helpers/runtime-load.ts";

const SELECTOR = "showUserMessageSelector";

function stubExtensionApi(commands: Map<string, RuntimeValue>): ExtensionAPI {
  return makeExtensionAPI({
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
  });
}

function forkSelector(): RuntimeValue {
  return ownPropertyValue(InteractiveMode.prototype, SELECTOR);
}

test("Pi still exposes the fork selector this extension redirects", () => {
  assert.ok(
    isRuntimeFunction(forkSelector()),
    "interactive mode must keep showUserMessageSelector for the /fork override to apply",
  );
});

test("the extension registers /checkpoint and /rewind and points /fork at the fork picker", (t) => {
  const original = forkSelector();
  t.after(() => {
    Reflect.set(InteractiveMode.prototype, SELECTOR, original);
    Reflect.set(InteractiveMode.prototype, "__chocoPiCheckpointPickerApplied", undefined);
  });

  const commands = new Map<string, RuntimeValue>();
  fileCheckpoints(stubExtensionApi(commands));

  assert.deepEqual([...commands.keys()], ["checkpoint", "rewind"]);
  const redirected = forkSelector();
  assert.notEqual(redirected, original);
  assert.ok(isRuntimeFunction(redirected));

  const prompts: string[] = [];
  const host = { session: { prompt: (text: string) => Promise.resolve(void prompts.push(text)) } };
  redirected.call(host);
  assert.deepEqual(prompts, ["/checkpoint fork"]);
});
