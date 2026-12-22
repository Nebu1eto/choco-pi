import assert from "node:assert/strict";
import test from "node:test";
import { readStopState, STOP_CONTROL_REGISTRY_KEY } from "../src/stop-control.ts";

test("a registry with a foreign protocol reads as open epoch 0", (t) => {
  t.after(() => Reflect.deleteProperty(globalThis, STOP_CONTROL_REGISTRY_KEY));
  Object.defineProperty(globalThis, STOP_CONTROL_REGISTRY_KEY, {
    configurable: true,
    value: { protocol: "other", state: () => ({ epoch: 1, closed: true }) },
  });
  assert.deepEqual(readStopState("s"), { epoch: 0, closed: false });
});
