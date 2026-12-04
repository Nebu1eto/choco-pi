import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { goalToolResponse, toToolText, type GoalToolResponse } from "./format.ts";
import {
  hasMinimumUserRequestLength,
  MIN_USER_REQUEST_NON_WHITESPACE_CHARS,
} from "./goal-user-input-record.ts";
import { hostParams } from "./schema-bridge.ts";
import { createGoal } from "./state.ts";
import { TOOL_PROMPT_GUIDELINES } from "./prompts.ts";
import type { GoalEntrySource, GoalResult, ThreadGoal } from "./types.ts";

const emptyParams = obj({}, { open: true });

const createGoalParams = obj(
  {
    objective: str({
      description: "The user's objective, as written. Stored verbatim.",
    }),
  },
  { open: true },
);

const updateGoalParams = obj(
  {
    status: opt(
      oneOf(["complete", "paused"], {
        description:
          "complete after a passing completion audit; paused when blocked (needs reason).",
      }),
    ),
    reason: opt(
      str({ description: "Required with paused: the blocker only the user can resolve." }),
    ),
    objective: opt(
      str({ description: "New objective; only when the user explicitly asked to change it." }),
    ),
    user_request: opt(
      str({ description: "Required with objective: verbatim quote of the user's change request." }),
    ),
  },
  { open: true },
);

const EmptyParams = hostParams(emptyParams);
const CreateGoalParams = hostParams(createGoalParams);
const UpdateGoalParams = hostParams(updateGoalParams);

export interface ToolHost {
  getGoal(): ThreadGoal | null;
  setGoal(goal: ThreadGoal, source: GoalEntrySource, ctx: ExtensionContext): void;
  completeGoal(source: GoalEntrySource, ctx: ExtensionContext): GoalResult;
  pauseGoalForAgent(reason: string, ctx: ExtensionContext): GoalResult;
  amendObjectiveForAgent(objective: string, userRequest: string, ctx: ExtensionContext): GoalResult;
}

function textResult(
  goal: ThreadGoal | null,
): AgentToolResult<GoalToolResponse & { error: string | null }> {
  return {
    content: [{ type: "text", text: toToolText(goal) }],
    details: { ...goalToolResponse(goal), error: null },
  };
}

function throwToolError(message: string): never {
  throw new Error(message);
}

function requireSucceeded(result: GoalResult): ThreadGoal {
  if (!result.ok || !result.goal) {
    throwToolError(result.message);
  }
  return result.goal;
}

function settleToolResult<Result>(run: () => Result): Promise<Result> {
  return new Promise((resolve) => {
    resolve(run());
  });
}

export function registerGoalTools(pi: Pick<ExtensionAPI, "registerTool">, host: ToolHost): void {
  pi.registerTool({
    name: "get_goal",
    label: "Get goal",
    description: "Get the current goal, its status, and time used for this pi session.",
    promptSnippet: "Inspect the current goal and time used.",
    promptGuidelines: TOOL_PROMPT_GUIDELINES,
    parameters: EmptyParams,
    execute() {
      return settleToolResult(() => textResult(host.getGoal()));
    },
  });

  pi.registerTool({
    name: "create_goal",
    label: "Create goal",
    description:
      "Create a long-running goal for this pi session with the user's objective stored verbatim. Fails while a non-complete goal exists.",
    promptSnippet: "Create a long-running goal for this session.",
    promptGuidelines: TOOL_PROMPT_GUIDELINES,
    parameters: CreateGoalParams,
    executionMode: "sequential",
    execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return settleToolResult(() => {
        const goal = requireSucceeded(createGoal(host.getGoal(), params.objective));
        host.setGoal(goal, "tool", ctx);
        return textResult(goal);
      });
    },
  });

  pi.registerTool({
    name: "update_goal",
    label: "Update goal",
    description:
      "Mark the current goal complete, pause it with a reason when blocked, or change its objective when the user explicitly asked (quote them in user_request).",
    promptSnippet: "Complete, pause, or amend the current goal.",
    promptGuidelines: TOOL_PROMPT_GUIDELINES,
    parameters: UpdateGoalParams,
    executionMode: "sequential",
    execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return settleToolResult(() => {
        const { status, objective } = params;
        if (status === undefined && objective === undefined) {
          throwToolError("update_goal requires status, objective, or both.");
        }
        const reason = params.reason?.trim() ?? "";
        if (status === "paused" && reason.length === 0) {
          throwToolError(
            "status paused requires a non-empty reason naming the blocker only the user can resolve.",
          );
        }
        const userRequest = params.user_request ?? "";
        if (objective !== undefined && !hasMinimumUserRequestLength(userRequest)) {
          throwToolError(
            `objective changes require user_request: a verbatim quote (at least ${MIN_USER_REQUEST_NON_WHITESPACE_CHARS} non-whitespace characters) of the user's message explicitly asking to change the goal. Do not change the objective unless the user asked.`,
          );
        }

        let goal = host.getGoal();
        if (objective !== undefined) {
          goal = requireSucceeded(host.amendObjectiveForAgent(objective, userRequest, ctx));
        }
        if (status === "complete") {
          goal = requireSucceeded(host.completeGoal("tool", ctx));
        } else if (status === "paused") {
          goal = requireSucceeded(host.pauseGoalForAgent(reason, ctx));
        }
        return textResult(goal);
      });
    },
  });
}
