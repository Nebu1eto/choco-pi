import { createSubagentLimitsTool } from "../limits.ts";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "../nested-tools.ts";
import { createAgentMessageTool } from "../agent-message.ts";
import { opt, str, obj, num, int, bool } from "@earendil-works/pi-schema";
import { getAvailableTypes, getAgentConfig } from "../agent-types.ts";
import { describeRoleModel, isolationParam } from "../invocation-config.ts";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_TOOL_NAMES } from "../agent-runner.ts";
import { hostParams } from "../schema-bridge.ts";
import {
  WORK_TASK_PATTERN,
  isRoundGatedRole,
  scheduleUnsupportedMessage,
} from "../review-rounds.ts";
import { thinkingLevelSchema } from "../workflow.ts";
import { isWorktreeIsolationEnabled } from "../worktree.ts";
import { delegationRenderers } from "../delegation-render.ts";
import { type FleetPanelUIContext, textResult } from "./helpers.ts";
import type { SubagentsRuntime } from "./runtime.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isNonEmptyString } from "../value-guards.ts";
import {
  isRefusal,
  planAgentLaunch,
  type AgentLaunch,
  type AgentToolCall,
  type AgentToolOutcome,
  type ReviewGrant,
} from "./agent-tool-launch.ts";
import { resumeFromTool } from "./agent-tool-resume.ts";
import { spawnInBackground, spawnInForeground } from "./agent-tool-spawn.ts";

function requestedSchedule(params: { readonly schedule?: RuntimeValue }): string | undefined {
  return isNonEmptyString(params.schedule) ? params.schedule : undefined;
}

const scheduleSchemaFields = {
  schedule: opt(
    str({
      description:
        "Schedule for later; refused with run_in_background:false; incompatible with inherit_context/resume. Accepts cron, interval, +delay, or ISO.",
    }),
  ),
};

const AGENT_TOOL_GUIDELINES = [
  "Use Agent with specialized agents when the task matches an agent type's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
  "For broad codebase exploration or research, spawn Agent with an appropriate subagent_type (e.g. Explore). Otherwise read the files yourself when the target is already known.",
  "When an agent runs in the background, you will be notified on completion — do not poll or sleep waiting for it. Continue with other work instead.",
  "Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
];

function taskSchemaFields() {
  return {
    prompt: str({
      description: "The task for the agent to perform.",
    }),
    description: str({
      description: "A short (3-5 word) description of the task (shown in UI).",
    }),
    name: opt(
      str({
        description:
          "Callers SHOULD name every spawn with a distinct short kebab-case goal label: `role-goal`, one to three dash-joined words (e.g. `implementer-limits-core` or `reviewer-e2e-validation`). It becomes the alias, `@` mention, agent_message address, and fleet label. With `resume`, supplying `name` explicitly renames that existing alias; omitting `name` preserves it. Collisions are globally auto-numbered, and allowed characters are letters, digits, `_`, and `-`.",
      }),
    ),
    subagent_type: str({
      description: `Agent type. Available: ${getAvailableTypes().join(", ")}.`,
    }),
    model: opt(
      str({
        description:
          'Model as "provider/modelId" or a fuzzy name. Required for a fresh spawn unless requireExplicitModel is off; choose it per profile/model-guidance.md. Overrides the agent definition\'s model unless it sets model_locked. With resume: optional; a different model switches a usage-limited child first.',
      }),
    ),
    model_override_reason: opt(
      str({
        description:
          "Required when model is a Flagship-tier model and the role's declared model is not Flagship; state the model-guidance reason.",
      }),
    ),
    work_task: opt(
      str({
        pattern: WORK_TASK_PATTERN,
        description:
          "Stable id of the work task this review or verification belongs to (lowercase, digits, hyphens). Required for review roles (reviewer) and verification roles (verifier); reuse it for every round of the same task.",
      }),
    ),
    thinking: opt(
      thinkingLevelSchema(
        "Thinking level. Required for a fresh spawn unless requireExplicitModel is off. Overrides the agent definition's thinking unless it sets model_locked.",
      ),
    ),
  };
}

const budgetSchemaFields = {
  max_turns: opt(
    num({
      description:
        "Maximum agentic turns; applies unless the agent definition pins it. Omit for unlimited (default).",
      minimum: 1,
      maximum: Number.MAX_VALUE,
    }),
  ),
  timeout_ms: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: "Wall-clock run budget in milliseconds.",
    }),
  ),
  max_tool_calls: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: "Completed tool-call cap for this run.",
    }),
  ),
  max_tokens: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description:
        "Omit unless the user sets a budget; the first request alone costs roughly 15–25k tokens.",
    }),
  ),
  idle_timeout_ms: opt(
    int({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: "Inactivity interval before conclusion steering and watchdog stop.",
    }),
  ),
};

const runModeSchemaFields = {
  run_in_background: opt(
    bool({
      description:
        "Default true: return an ID and notify on completion. false blocks until the agent finishes; use it only when the user asks. Applies unless the agent definition pins it.",
    }),
  ),
  resume: opt(
    str({
      description:
        "Finished agent ID to resume; name optionally renames its alias; model switches it first (continue a usage-limited child on another model).",
    }),
  ),
  isolated: opt(
    bool({
      description:
        "If true, agent gets no extension/MCP tools — only built-in tools. Applies unless the agent definition pins it.",
    }),
  ),
  inherit_context: opt(
    bool({
      description:
        "If true, fork parent conversation into the agent. Default: false (fresh context). Applies unless the agent definition pins it.",
    }),
  ),
  fast_mode: opt(
    bool({
      description: "Request fast mode for this run; defaults to the parent request.",
    }),
  ),
  daybreak: opt(
    bool({
      description: "Request Daybreak for this run; defaults to the parent request.",
    }),
  ),
};

export function agentToolSchema(schedulingEnabled: boolean) {
  const scheduleParam: Partial<typeof scheduleSchemaFields> = schedulingEnabled
    ? scheduleSchemaFields
    : {};
  return obj(
    {
      ...taskSchemaFields(),
      ...budgetSchemaFields,
      ...runModeSchemaFields,
      ...isolationParam(isWorktreeIsolationEnabled()),
      ...scheduleParam,
    },
    { open: true },
  );
}

export function installAgentTools(pi: ExtensionAPI, rt: SubagentsRuntime) {
  pi.registerTool(
    createSubagentLimitsTool({
      getActiveCount: () => rt.core.manager.getActiveCount(),
      getScheduledActiveCount: () => rt.core.manager.getScheduledActiveCount(),
      getMaxConcurrent: () => rt.core.manager.getMaxConcurrent(),
      setMaxConcurrent: (value) => {
        rt.core.manager.setMaxConcurrent(value);
      },
      getMaxSubagentDepth,
      setMaxSubagentDepth,
    }),
  );

  pi.registerTool(createAgentMessageTool({ manager: rt.core.manager, pi }));

  const agentToolDescription =
    "Launch a child-safe nested subagent for bounded delegated work. Available types:\n" +
    getAvailableTypes()
      .map((name) => `- ${describeRoleModel(name, getAgentConfig(name))}`)
      .join("\n");

  const agentTool = defineTool({
    name: SUBAGENT_TOOL_NAMES.AGENT,
    label: "Agent",
    description: agentToolDescription,
    promptSnippet: "Launch a specialized subagent for a bounded task.",
    promptGuidelines: AGENT_TOOL_GUIDELINES,
    parameters: hostParams(agentToolSchema(rt.preferences.isSchedulingEnabled())),

    renderCall: delegationRenderers.renderCall,
    renderResult: delegationRenderers.renderResult,

    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      // SAFETY: Pi's UI context implements the FleetPanel UI surface consumed here.
      const fleetContext = ctx as FleetPanelUIContext;
      rt.views.fleet.setUICtx(fleetContext.ui);
      // SAFETY: choco-pi-hooks adds this internal member in PreToolUse only after a successful WorktreeCreate hook.
      const hookWorktreePath = (
        params as typeof params & {
          __choco_hook_worktree_path?: string;
        }
      ).__choco_hook_worktree_path;
      return executeAgentTool({
        pi,
        rt,
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
        hookWorktreePath,
      });
    },
  });
  pi.registerTool(agentTool);

  return { agentTool };
}

async function executeAgentTool(call: AgentToolCall): Promise<AgentToolOutcome> {
  const { rt, params, ctx } = call;
  if (!(await rt.revival.refreshAgentsForSession())) {
    return textResult("Session changed while agent definitions were loading; nothing was started.");
  }
  const launch = await planAgentLaunch(call);
  if (isRefusal(launch)) return textResult(launch.refused);

  const schedule = requestedSchedule(params);
  if (schedule !== undefined) return scheduleAgent(launch, schedule);
  if (params.resume) return resumeFromTool(launch, params.resume);

  const model = launch.model;
  await rt.core.manager.refreshProviderBlock(
    model?.provider ?? ctx.model?.provider ?? "unknown",
    ctx.sessionManager.getSessionId(),
    model !== undefined ? model.id : ctx.model?.id,
  );
  const admission = await rt.registry.admitReviewRound(
    ctx,
    launch.subagentType,
    params.work_task,
    "agent",
  );
  if (admission.kind === "refused") return textResult(admission.message);
  const review: ReviewGrant = {
    ticket: rt.registry.ticketOf(admission),
    notice: rt.registry.noticeOf(admission),
  };
  if (launch.resolved.runInBackground) return spawnInBackground(launch, review);
  return spawnInForeground(launch, review);
}

function scheduleRefusal(launch: AgentLaunch): string | undefined {
  const { rt, params } = launch.call;
  if (isRoundGatedRole(launch.subagentType)) return scheduleUnsupportedMessage(launch.subagentType);
  if (!rt.preferences.isSchedulingEnabled()) {
    return "Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.";
  }
  if (params.resume) {
    return "Cannot combine `schedule` with `resume` — schedules create fresh agents.";
  }
  if (params.inherit_context) {
    return "Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.";
  }
  if (params.run_in_background === false) {
    return "Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.";
  }
  return undefined;
}

function scheduledJobRequest(launch: AgentLaunch, schedule: string) {
  const { resolved } = launch;
  const { params } = launch.call;
  return {
    name: params.description,
    description: params.description,
    schedule,
    subagent_type: launch.requestedType,
    prompt: params.prompt,
    model: params.model,
    thinking: resolved.thinking,
    max_turns: launch.effectiveMaxTurns,
    timeout_ms: resolved.timeoutMs,
    max_tool_calls: resolved.maxToolCalls,
    max_tokens: resolved.maxTokens,
    idle_timeout_ms: resolved.idleTimeoutMs,
    isolated: resolved.isolated,
    isolation: resolved.isolation,
    fast_mode: resolved.fastMode,
    daybreak: resolved.daybreak,
  };
}

async function scheduleAgent(launch: AgentLaunch, schedule: string): Promise<AgentToolOutcome> {
  const refusal = scheduleRefusal(launch);
  if (refusal !== undefined) return textResult(refusal);
  const { rt } = launch.call;
  const scheduler = rt.scheduling.scheduler;
  const starting = rt.state.schedulerStarting;
  if (!scheduler.isActive() && starting !== undefined) await starting;
  if (!scheduler.isActive()) {
    return textResult(
      "Scheduler is not active in this session yet. Try again after the session has fully started.",
    );
  }
  try {
    const job = await scheduler.addJob(scheduledJobRequest(launch, schedule));
    const next = scheduler.getNextRun(job.id);
    return textResult(
      `${launch.fallbackNote}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
        `Next run: ${next ?? "(unknown)"}. ` +
        `Manage via /agents → Scheduled jobs.`,
    );
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err));
  }
}
