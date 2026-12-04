import { isStringValue } from "./validation.ts";
import type { HookEventName, HookHandler, HookOutput } from "./types.ts";

export interface ModelDecision {
  output?: HookOutput;
  modelBlock?: boolean;
}

interface ModelBlock {
  reason: string;
  continueOnBlock: boolean;
  stop: HookOutput;
  impossible: boolean;
}

type ModelBlockDecider = (block: ModelBlock) => ModelDecision;

const blockWithReason: ModelBlockDecider = ({ reason }) => ({
  output: { decision: "block", reason },
});

const ignoreBlock: ModelBlockDecider = () => ({ output: {} });

const blockStop: ModelBlockDecider = (block) =>
  block.impossible ? { output: {} } : blockWithReason(block);

const denyToolUse: ModelBlockDecider = ({ reason, continueOnBlock, stop }) => {
  const deny: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
  return { output: continueOnBlock ? deny : { ...deny, ...stop } };
};

const blockToolResult: ModelBlockDecider = ({ reason, continueOnBlock, stop }) => ({
  output: continueOnBlock ? { decision: "block", reason } : stop,
});

const blockTeammateIdle: ModelBlockDecider = ({ reason, continueOnBlock, stop }) =>
  continueOnBlock ? { output: { reason }, modelBlock: true } : { output: stop };

const blockTaskCompleted: ModelBlockDecider = ({ reason }) => ({
  output: { reason },
  modelBlock: true,
});

const MODEL_BLOCK_DECISIONS = {
  Stop: blockStop,
  SubagentStop: blockStop,
  PreToolUse: denyToolUse,
  PostToolUse: blockToolResult,
  TeammateIdle: blockTeammateIdle,
  TaskCompleted: blockTaskCompleted,
  PermissionRequest: ignoreBlock,
  PermissionDenied: ignoreBlock,
  SessionStart: blockWithReason,
  Setup: blockWithReason,
  UserPromptSubmit: blockWithReason,
  UserPromptExpansion: blockWithReason,
  PostToolUseFailure: blockWithReason,
  PostToolBatch: blockWithReason,
  Notification: blockWithReason,
  MessageDisplay: blockWithReason,
  SubagentStart: blockWithReason,
  TaskCreated: blockWithReason,
  StopFailure: blockWithReason,
  InstructionsLoaded: blockWithReason,
  ConfigChange: blockWithReason,
  CwdChanged: blockWithReason,
  DirectoryAdded: blockWithReason,
  FileChanged: blockWithReason,
  WorktreeCreate: blockWithReason,
  WorktreeRemove: blockWithReason,
  PreCompact: blockWithReason,
  PostCompact: blockWithReason,
  PreModelSwitch: blockWithReason,
  PostModelSwitch: blockWithReason,
  Elicitation: blockWithReason,
  ElicitationResult: blockWithReason,
  SessionEnd: blockWithReason,
} satisfies Record<HookEventName, ModelBlockDecider>;

export function modelOutput(
  event: HookEventName,
  handler: HookHandler,
  parsed: HookOutput | undefined,
): ModelDecision {
  if ((handler.type !== "prompt" && handler.type !== "agent") || !parsed) return { output: parsed };
  const ok = parsed.ok;
  if (ok === true) return { output: {} };
  if (ok !== false || !isStringValue(parsed.reason)) return {};
  const reason = parsed.reason;
  return MODEL_BLOCK_DECISIONS[event]({
    reason,
    continueOnBlock: handler.type === "agent" || handler.continueOnBlock === true,
    stop: { continue: false, stopReason: reason },
    impossible: handler.type === "prompt" && parsed.impossible === true,
  });
}
