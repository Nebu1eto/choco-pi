import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { copyTextToClipboard, type ClipboardCopyResult } from "./clipboard.ts";
import { formatGoalSummary } from "./format.ts";
import type { GoalStartTurnStrategy } from "./recovery-machine.ts";
import { compactContinuationPrompt, objectiveUpdatedPrompt } from "./prompts.ts";
import { createGoal, updateGoalStatus } from "./state.ts";
import {
  CUSTOM_ENTRY_TYPE,
  type GoalAmendedBy,
  type GoalEntrySource,
  type GoalResult,
  type ThreadGoal,
} from "./types.ts";

export interface CommandHost {
  getGoal(): ThreadGoal | null;
  setGoal(goal: ThreadGoal, source: GoalEntrySource, ctx: GoalCommandContext): void;
  clearGoal(source: GoalEntrySource, ctx: GoalCommandContext): void;
  amendGoalObjective(
    objective: string,
    amendedBy: GoalAmendedBy,
    ctx: GoalCommandContext,
  ): GoalResult;
  cancelProviderLimitAutoResume(goalId: string, ctx: GoalCommandContext): void;
  getGoalStartTurnStrategy(): GoalStartTurnStrategy;
  resumeGoalWithContinuation(
    goalId: string,
    source: GoalEntrySource,
    ctx: GoalCommandContext,
  ): GoalResult;
}

const COMMANDS = ["pause", "resume", "resume cancel", "clear", "copy"] as const;

type CopyText = (text: string) => Promise<ClipboardCopyResult>;
type IsCurrentGeneration = () => boolean;

export type GoalCommandPi = Pick<
  ExtensionAPI,
  "on" | "registerCommand" | "sendMessage" | "sendUserMessage"
>;

export interface GoalCommandContext {
  ui: Pick<ExtensionCommandContext["ui"], "confirm" | "notify" | "setStatus">;
  isIdle(): boolean;
}

function completions(prefix: string) {
  return COMMANDS.filter((command) => command.startsWith(prefix)).map((command) => ({
    value: command,
    label: command,
    description: `goal ${command}`,
  }));
}

function queueGoalUserTurn(pi: GoalCommandPi, goal: ThreadGoal): void {
  pi.sendUserMessage(compactContinuationPrompt(goal), { deliverAs: "followUp" });
}

function queueGoalStartTurn(pi: GoalCommandPi, host: CommandHost, goal: ThreadGoal): void {
  if (host.getGoalStartTurnStrategy() === "userFollowUp") {
    queueGoalUserTurn(pi, goal);
    return;
  }
  pi.sendMessage(
    {
      customType: CUSTOM_ENTRY_TYPE,
      content: compactContinuationPrompt(goal),
      display: false,
      details: { kind: "command_start", goalId: goal.goalId },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
}

function queueObjectiveUpdatedNotice(
  pi: GoalCommandPi,
  goal: ThreadGoal,
  ctx: GoalCommandContext,
): void {
  pi.sendMessage(
    {
      customType: CUSTOM_ENTRY_TYPE,
      content: objectiveUpdatedPrompt(goal),
      display: false,
      details: { kind: "objective_updated", goalId: goal.goalId, revision: goal.revision },
    },
    { triggerTurn: ctx.isIdle(), deliverAs: "steer" },
  );
}

function setObjectiveFromCommand(
  pi: GoalCommandPi,
  host: CommandHost,
  objective: string,
  ctx: GoalCommandContext,
): void {
  const current = host.getGoal();
  if (!current || current.status === "complete") {
    const created = createGoal(current, objective);
    if (!created.ok || !created.goal) {
      ctx.ui.notify(created.message, "warning");
      return;
    }
    host.setGoal(created.goal, "command", ctx);
    queueGoalStartTurn(pi, host, created.goal);
    ctx.ui.notify("Goal set and started.");
    return;
  }

  const amended = host.amendGoalObjective(objective, "user", ctx);
  if (!amended.ok || !amended.goal) {
    ctx.ui.notify(amended.message, "warning");
    return;
  }
  if (current.status === "paused") {
    queueGoalStartTurn(pi, host, amended.goal);
  } else {
    queueObjectiveUpdatedNotice(pi, amended.goal, ctx);
  }
  ctx.ui.notify(amended.message);
}

export async function handleGoalCommand(
  pi: GoalCommandPi,
  host: CommandHost,
  args: string,
  ctx: GoalCommandContext,
  copyText: CopyText = copyTextToClipboard,
  isCurrentGeneration: IsCurrentGeneration = () => true,
): Promise<void> {
  const trimmed = args.trim();
  if (trimmed.length === 0) {
    ctx.ui.notify(formatGoalSummary(host.getGoal()));
    return;
  }

  if (trimmed === "clear") {
    const goal = host.getGoal();
    if (!goal) {
      ctx.ui.notify("No goal is set.", "warning");
      return;
    }
    host.clearGoal("command", ctx);
    ctx.ui.notify("Goal cleared.");
    return;
  }

  if (trimmed === "copy") {
    const goal = host.getGoal();
    if (!goal) {
      ctx.ui.notify("No goal is set.", "warning");
      return;
    }

    const result = await copyText(goal.objective);
    if (!isCurrentGeneration()) return;
    if (!result.ok) {
      ctx.ui.notify(
        result.message
          ? `Could not copy goal objective: ${result.message}`
          : "Could not copy goal objective.",
        "error",
      );
      return;
    }
    ctx.ui.notify("Goal objective copied.");
    return;
  }

  if (trimmed === "resume cancel") {
    const current = host.getGoal();
    if (!current) {
      ctx.ui.notify("No goal is set.", "warning");
      return;
    }
    host.cancelProviderLimitAutoResume(current.goalId, ctx);
    ctx.ui.notify("Provider-limit auto-resume canceled. Use /goal resume when ready.");
    return;
  }

  if (trimmed === "pause" || trimmed === "resume") {
    const current = host.getGoal();
    if (
      trimmed === "resume" &&
      current?.status === "active" &&
      host.getGoalStartTurnStrategy() === "userFollowUp"
    ) {
      queueGoalUserTurn(pi, current);
      ctx.ui.notify("Goal already active; queued a continuation.");
      return;
    }

    if (trimmed === "resume" && current?.status === "paused") {
      const result = host.resumeGoalWithContinuation(current.goalId, "command", ctx);
      ctx.ui.notify(result.message, result.ok ? undefined : "warning");
      return;
    }

    const result = updateGoalStatus(current, trimmed === "pause" ? "paused" : "active");
    if (!result.ok || !result.goal) {
      ctx.ui.notify(result.message, "warning");
      return;
    }
    host.setGoal(result.goal, "command", ctx);
    ctx.ui.notify(result.message);
    return;
  }

  setObjectiveFromCommand(pi, host, trimmed, ctx);
}

export function registerGoalCommand(
  pi: GoalCommandPi,
  host: CommandHost,
  copyText: CopyText = copyTextToClipboard,
): void {
  let generation = 0;
  let activeGeneration: number | undefined;

  pi.on("session_start", () => {
    activeGeneration = ++generation;
  });
  pi.on("session_shutdown", () => {
    activeGeneration = undefined;
  });

  pi.registerCommand("goal", {
    description:
      "Show or manage the current choco-pi goal; /goal <objective> sets the objective verbatim and starts it, or amends the current goal.",
    getArgumentCompletions(argumentPrefix) {
      return completions(argumentPrefix.trim());
    },
    async handler(args: string, ctx: ExtensionCommandContext) {
      const commandGeneration = activeGeneration;

      await handleGoalCommand(pi, host, args, ctx, copyText, () => {
        return commandGeneration !== undefined && commandGeneration === activeGeneration;
      });
    },
  });
}
