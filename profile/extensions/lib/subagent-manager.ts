import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { isFunction, isRuntimeRecord, type RuntimeValue } from "./runtime-values.ts";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

interface SubagentManagerEntry {
  hasRunning(): RuntimeValue;
}

function isSubagentManagerEntry(value: RuntimeValue): value is SubagentManagerEntry {
  return isRuntimeRecord(value) && isFunction(value.hasRunning);
}

export function hasRunningSubagents(): boolean {
  const entry = readGlobalSlot(MANAGER_KEY);
  if (!isSubagentManagerEntry(entry)) return false;
  try {
    return entry.hasRunning() === true;
  } catch {
    return false;
  }
}
