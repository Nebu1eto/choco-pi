import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";

export type ZentuiModuleRecord = Record<string, RuntimeValue>;

export function exportsFunctions(module: ZentuiModuleRecord, names: readonly string[]): boolean {
  return names.every((name) => isFunction(module[name]));
}
