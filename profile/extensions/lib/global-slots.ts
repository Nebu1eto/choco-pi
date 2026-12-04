import type { RuntimeValue } from "./runtime-values.ts";

/** Stores `value` as a writable, enumerable, configurable own property of `globalThis`, like plain assignment. */
export function writeGlobalSlot(key: PropertyKey, value: RuntimeValue): void {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}
