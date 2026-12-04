import { isFunction, isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { publishedManagerEntry, type ManagerRegistryEntry } from "../../src/extension/registry.ts";

export const MANAGER_SLOT = Symbol.for("pi-subagents:manager");

const ENTRY_METHODS = [
  "waitForAll",
  "hasRunning",
  "getAllRecords",
  "stop",
  "registerShellSection",
  "spawn",
  "spawnInternal",
  "getRecord",
  "disposeSettledRecord",
  "isChildSessionContext",
  "isChildSessionId",
] as const satisfies readonly (keyof ManagerRegistryEntry)[];

export const managerSlotValue = publishedManagerEntry;

function isManagerRegistryEntry(value: RuntimeValue): value is ManagerRegistryEntry {
  return isRuntimeRecord(value) && ENTRY_METHODS.every((method) => isFunction(value[method]));
}

export function readManagerEntry(): ManagerRegistryEntry | undefined {
  const entry = managerSlotValue();
  return isManagerRegistryEntry(entry) ? entry : undefined;
}
