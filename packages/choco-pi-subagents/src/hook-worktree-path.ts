import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRuntimeMap } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { isString } from "./value-guards.ts";

const AGENT_WORKTREES_KEY = Symbol.for("choco-pi-hooks:agent-worktrees");

export function takeHookWorktree(ctx: ExtensionContext, toolCallId: string): string | undefined {
  const sessions = readGlobalSlot(AGENT_WORKTREES_KEY);
  if (!isRuntimeMap(sessions)) return undefined;
  const calls = sessions.get(ctx.sessionManager.getSessionId());
  if (!isRuntimeMap(calls)) return undefined;
  const directory = calls.get(toolCallId);
  calls.delete(toolCallId);
  return isString(directory) ? directory : undefined;
}
