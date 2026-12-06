import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ensureDeferredStartup,
  registerDeferredLoader,
  scheduleDeferredStartup,
} from "../src/deferred-startup.ts";
import { deleteGlobalSlot } from "../src/symbols.ts";

const DEFERRED_STARTUP_SYMBOL = Symbol.for("choco-pi:deferred-startup/v1");

test("deferred startup runs the wave once after the macrotask and reloads cleanly", async () => {
  deleteGlobalSlot(DEFERRED_STARTUP_SYMBOL);
  const order: string[] = [];
  registerDeferredLoader(() => {
    order.push("a");
    return Promise.resolve();
  });
  registerDeferredLoader(() => {
    order.push("b");
    return Promise.resolve();
  });
  scheduleDeferredStartup();
  scheduleDeferredStartup();
  assert.deepEqual(order.slice(), []);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(order.slice(), ["a", "b"]);
  await ensureDeferredStartup();
  assert.deepEqual(order.slice(), ["a", "b"]);
  registerDeferredLoader(() => {
    order.push("c");
    return Promise.resolve();
  });
  await ensureDeferredStartup();
  assert.deepEqual(order.slice(), ["a", "b", "c"]);
  deleteGlobalSlot(DEFERRED_STARTUP_SYMBOL);
});
