import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cloneJsonData,
  describeJsonDataViolation,
  isJsonData,
  isJsonObject,
  parseJsonValue,
  type JsonData,
} from "../src/json.ts";
import type { RuntimeValue } from "../src/runtime-values.ts";

const DEPTH = 100_000;

type Cycle = { self?: Cycle };

function deepArrayText(depth: number): string {
  return `${"[".repeat(depth)}${"]".repeat(depth)}`;
}

function deepObject(depth: number): JsonData {
  let value: JsonData = "leaf";
  for (let level = 0; level < depth; level += 1) value = { child: value };
  return value;
}

function hostValue(value: RuntimeValue): RuntimeValue {
  return value;
}

test("deep JSON parses, validates and clones without exhausting the stack", () => {
  const parsed = parseJsonValue(deepArrayText(DEPTH));
  assert.equal(isJsonData(parsed), true);
  assert.equal(isJsonData(deepObject(DEPTH)), true);
  assert.equal(JSON.stringify(cloneJsonData(parsed)), deepArrayText(DEPTH));
});

test("a deep violation is found and located without exhausting the stack", () => {
  const text = `${"[".repeat(DEPTH)}1e400${"]".repeat(DEPTH)}`;
  assert.throws(() => parseJsonValue(text), SyntaxError);
  const parsed: unknown = JSON.parse(text);
  const violation = describeJsonDataViolation(parsed);
  assert.ok(violation?.startsWith("Infinity is not a finite number at /0/0/0/"));
});

test("parseJsonValue rejects malformed text and non-finite numbers", () => {
  assert.throws(() => parseJsonValue("{"), SyntaxError);
  assert.throws(
    () => parseJsonValue('{"a":[1,-1e999]}'),
    /-Infinity is not a finite number at \/a\/1/u,
  );
  assert.deepEqual(parseJsonValue('{"__proto__":{"x":1}}'), JSON.parse('{"__proto__":{"x":1}}'));
});

test("strict JSON data rejects values JSON cannot carry", () => {
  const cyclic: Cycle = {};
  cyclic.self = cyclic;
  const holey: number[] = [];
  holey.length = 2;
  const cases: Array<[RuntimeValue, string]> = [
    [undefined, "undefined is not JSON data"],
    [{ a: undefined }, "undefined is not JSON data at /a"],
    [[1, Number.NaN], "NaN is not a finite number at /1"],
    [{ when: new Date(0) }, "Date instance is not JSON data at /when"],
    [{ run: () => 1 }, "function is not JSON data at /run"],
    [{ big: 1n }, "bigint is not JSON data at /big"],
    [{ "a/b~": [Symbol("s")] }, "symbol is not JSON data at /a~1b~0/0"],
    [cyclic, "circular reference at /self"],
    [holey, "array hole at index 0"],
  ];
  for (const [value, problem] of cases) {
    assert.equal(isJsonData(value), false);
    assert.equal(describeJsonDataViolation(value), problem);
  }
});

test("strict JSON data accepts shared references and null-prototype objects", () => {
  const shared = { x: [1, 2] };
  const bare = { y: true };
  Object.setPrototypeOf(bare, null);
  assert.equal(isJsonData({ a: shared, b: shared, bare }), true);
  assert.equal(isJsonObject(hostValue(bare)), true);
  assert.equal(isJsonObject(hostValue([bare])), false);
});
