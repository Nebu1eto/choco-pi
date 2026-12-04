import { isRuntimeArray, type RuntimeValue } from "../guards.ts";

function isObjectValue(value: RuntimeValue): value is {} {
  return Object(value) === value;
}

export function jsonEqual(left: RuntimeValue, right: RuntimeValue): boolean {
  if (!isObjectValue(left) || !isObjectValue(right)) return left === right;
  if (isRuntimeArray(left) || isRuntimeArray(right)) {
    if (!isRuntimeArray(left) || !isRuntimeArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  const leftEntries = Object.entries(left);
  const rightEntries = new Map(Object.entries(right));
  if (leftEntries.length !== rightEntries.size) return false;
  return leftEntries.every(
    ([key, item]) => rightEntries.has(key) && jsonEqual(item, rightEntries.get(key)),
  );
}
