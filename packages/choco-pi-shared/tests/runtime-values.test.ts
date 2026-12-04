import assert from "node:assert/strict";
import { test } from "node:test";
import { isJsonObject } from "../src/json.ts";
import {
  isFiniteNumber,
  isFunction,
  isNumber,
  isRuntimeRecord,
  type RuntimeValue,
} from "../src/runtime-values.ts";
import { readGlobalSlot } from "../src/symbols.ts";

class HostSession {
  readonly id = "session-1";
  current(): string {
    return this.id;
  }
}

function hostValue(value: RuntimeValue): RuntimeValue {
  return value;
}

test("isFunction narrows an unconstrained runtime value to something callable", () => {
  const candidate = hostValue((left: number, right: number) => left + right);
  assert.ok(isFunction(candidate));
  assert.equal(candidate(2, 3), 5);
  assert.equal(isFunction(hostValue({ call: () => 1 })), false);
  assert.equal(isFunction(hostValue(null)), false);
});

test("isFunction keeps the declared callable member of a union", () => {
  const handlers: Array<string | ((text: string) => number)> = ["label", (text) => text.length];
  const lengths: number[] = [];
  for (const handler of handlers) {
    if (isFunction(handler)) lengths.push(handler("abcd"));
  }
  assert.deepEqual(lengths, [4]);
});

test("finite and general number guards differ only on NaN and the infinities", () => {
  for (const value of [0, -1.5, Number.MAX_VALUE]) {
    assert.equal(isFiniteNumber(value), true);
    assert.equal(isNumber(value), true);
  }
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(isFiniteNumber(value), false);
    assert.equal(isNumber(value), true);
  }
  assert.equal(isFiniteNumber(hostValue("1")), false);
});

test("a runtime record is any plain or class object, which is not evidence of JSON", () => {
  const session = hostValue(new HostSession());
  assert.equal(isRuntimeRecord(session), true);
  assert.equal(isJsonObject(session), false);
  assert.equal(isRuntimeRecord(hostValue([1])), false);
  assert.equal(isRuntimeRecord(hostValue(() => 1)), false);
  assert.equal(isRuntimeRecord(hostValue(null)), false);
  if (isRuntimeRecord(session)) assert.equal(session.id, "session-1");
});

test("readGlobalSlot reads own data properties by any property key", () => {
  const key = `choco-pi-test-slot-${String(process.pid)}`;
  Object.defineProperty(globalThis, key, { value: 7, configurable: true });
  try {
    assert.equal(readGlobalSlot(key), 7);
    Object.defineProperty(globalThis, key, { get: () => 8, configurable: true });
    assert.equal(readGlobalSlot(key), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, key);
  }
});
