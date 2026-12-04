import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { NativeSteeringConnection } from "./native-steering.ts";
import type { WebSocketLike } from "./types.ts";

interface NativeRuntime {
  bySocket: WeakMap<WebSocketLike, NativeSteeringConnection>;
  byOwner: Map<string, NativeSteeringConnection>;
  asyncCalls: Map<string, Set<string>>;
}
function isNativeRuntime<Value>(value: Value): value is Value & NativeRuntime {
  return isJsonObject(value);
}
const slot = Symbol.for("choco-pi-codex:native-responses-runtime:v1");

function runtime(): NativeRuntime {
  const existing: unknown = Object.getOwnPropertyDescriptor(globalThis, slot)?.value;
  if (
    isNativeRuntime(existing) &&
    existing.bySocket instanceof WeakMap &&
    existing.byOwner instanceof Map &&
    existing.asyncCalls instanceof Map
  )
    return existing;
  const value: NativeRuntime = {
    bySocket: new WeakMap(),
    byOwner: new Map(),
    asyncCalls: new Map(),
  };
  Object.defineProperty(globalThis, slot, { configurable: true, value });
  return value;
}

export const nativeRuntime = runtime();
