import { isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isString } from "./value-guards.ts";

export function hookWorktreePathOf(params: RuntimeValue): string | undefined {
  if (!isRuntimeRecord(params)) return undefined;
  const path = params.__choco_hook_worktree_path;
  return isString(path) ? path : undefined;
}
