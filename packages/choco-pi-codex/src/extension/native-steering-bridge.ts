import { isNativeSteerPending } from "../providers/openai-codex/native-steering.ts";
import { isFunction, isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";

export const NATIVE_STEERING_SYMBOL: unique symbol = Symbol.for("choco-pi-codex:native-steering");

export interface NativeSteeringCandidate {
  isNativeSteerPending(sessionId: string): boolean;
}

const NATIVE_STEERING_CANDIDATE: NativeSteeringCandidate = Object.freeze({
  isNativeSteerPending,
});

function isNativeSteeringCandidate(value: RuntimeValue): value is NativeSteeringCandidate {
  return isRuntimeRecord(value) && isFunction(value.isNativeSteerPending);
}

export function registerNativeSteeringBridge(): NativeSteeringCandidate {
  const existing = readGlobalSlot(NATIVE_STEERING_SYMBOL);
  if (isNativeSteeringCandidate(existing)) return existing;
  writeGlobalSlot(NATIVE_STEERING_SYMBOL, NATIVE_STEERING_CANDIDATE);
  return NATIVE_STEERING_CANDIDATE;
}
