import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { Text } from "@earendil-works/pi-tui";
import { mountingCustom } from "./test-fixtures.ts";

const SETTLE_LIMIT_MS = 1_000;

async function settledWithin<Value>(promise: Promise<Value>): Promise<Value> {
  const pending = Symbol("pending");
  const timer = new AbortController();
  const limit = delay(SETTLE_LIMIT_MS, pending, { signal: timer.signal }).catch(() => undefined);
  try {
    const outcome = await Promise.race([promise, limit]);
    if (outcome === pending) assert.fail("the custom view never settled");
    return await promise;
  } finally {
    timer.abort();
  }
}

test("a driver that throws rejects the custom view it was driving", async () => {
  const custom = mountingCustom({
    drive: () => {
      throw new Error("driver failed");
    },
  });
  await assert.rejects(settledWithin(custom(() => new Text("view"))), /driver failed/);
});

test("a factory that throws rejects the custom view", async () => {
  const custom = mountingCustom();
  await assert.rejects(
    settledWithin(
      custom(() => {
        throw new Error("factory failed");
      }),
    ),
    /factory failed/,
  );
});

test("a view finished twice reports its result once", async () => {
  const reported: RuntimeValue[] = [];
  const custom = mountingCustom({
    onDone: (result) => {
      reported.push(result);
    },
  });
  const result = await settledWithin(
    custom<string>((_tui, _theme, _keybindings, done) => {
      done("first");
      done("second");
      return new Text("view");
    }),
  );
  assert.equal(result, "first");
  assert.deepEqual(reported, ["first"]);
});
