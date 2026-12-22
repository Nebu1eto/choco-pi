import { isRuntimeMap, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import { isStringValue } from "./validation.ts";

const AGENT_WORKTREES_KEY = Symbol.for("choco-pi-hooks:agent-worktrees");

function worktreesBySession(): Map<RuntimeValue, RuntimeValue> {
  const existing = readGlobalSlot(AGENT_WORKTREES_KEY);
  if (isRuntimeMap(existing)) return existing;
  const created = new Map<RuntimeValue, RuntimeValue>();
  writeGlobalSlot(AGENT_WORKTREES_KEY, created);
  return created;
}

export function offerWorktree(sessionId: string, toolCallId: string, directory: string): void {
  const sessions = worktreesBySession();
  const calls = sessions.get(sessionId);
  if (isRuntimeMap(calls)) calls.set(toolCallId, directory);
  else sessions.set(sessionId, new Map([[toolCallId, directory]]));
}

export function withdrawWorktree(sessionId: string, toolCallId: string): string | undefined {
  const calls = worktreesBySession().get(sessionId);
  if (!isRuntimeMap(calls)) return undefined;
  const directory = calls.get(toolCallId);
  calls.delete(toolCallId);
  return isStringValue(directory) ? directory : undefined;
}

export function withdrawSessionWorktrees(sessionId: string): void {
  worktreesBySession().delete(sessionId);
}
