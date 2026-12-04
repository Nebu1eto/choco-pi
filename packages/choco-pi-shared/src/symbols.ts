import type { RuntimeValue } from "./runtime-values.ts";

/** Reads the own data value of the `globalThis` property `key`; accessors and inherited properties read as `undefined`. */
export function readGlobalSlot(key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(globalThis, key)?.value;
  return value;
}

export function writeGlobalSlot(key: symbol, value: RuntimeValue): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
}

export function deleteGlobalSlot(key: symbol): void {
  Reflect.deleteProperty(globalThis, key);
}
