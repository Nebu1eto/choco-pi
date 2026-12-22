import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentType } from "./types.ts";
import type { RunOptions, RunResult } from "./runner/contracts.ts";
import { createAndBindChildSession, prepareAgentResourceLoader } from "./runner/loader-setup.ts";
import { executeChildSession } from "./runner/session-execution.ts";

export {
  SUBAGENT_SCRATCH_ENTRY,
  SUBAGENT_SESSION_MARKER,
  type RunOptions,
  type ToolActivity,
} from "./runner/contracts.ts";

export { buildEffectivePrompt } from "./runner/loader-setup.ts";

export { captureMainSessionFork, type MainSessionFork } from "./runner/main-session-fork.ts";

export { resumeAgent } from "./runner/session-execution.ts";

export {
  SUBAGENT_TOOL_NAMES,
  computeChildToolGate,
  createChildToolSearchExtension,
  installExtensionToolScope,
  observedChildToolSurface,
  predictChildToolSurface,
  readOnlyToolCallBlock,
  restrictSessionToolScope,
  sameToolGuidance,
  withLiveSystemPrompt,
} from "./runner/tool-scoping.ts";

export {
  getDefaultMaxTurns,
  getGraceTurns,
  getRememberAgents,
  installRunnerTurnLimit,
  resolveAgentMaxTurns,
  setDefaultMaxTurns,
  setGraceTurns,
  setRememberAgents,
} from "./runner/turn-limit.ts";

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  const loaded = await prepareAgentResourceLoader(ctx, type, options);
  const prepared = await createAndBindChildSession(ctx, type, options, loaded);
  return executeChildSession(ctx, type, prompt, options, prepared);
}
