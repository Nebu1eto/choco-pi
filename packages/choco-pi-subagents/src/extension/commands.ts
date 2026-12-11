import type {
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import { resolveBtwType } from "../ui/side-conversation.ts";
import { type RoundClass, stateUnavailableMessage, continueUsage } from "../review-rounds.ts";
import type { SubagentsRuntime } from "./runtime.ts";

type SubagentRecord = ReturnType<SubagentsRuntime["core"]["manager"]["listAgents"]>[number];

async function startBtwConversation(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  question: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!(await rt.revival.refreshAgentsForSession())) return;
  const dispatch = resolveBtwType();
  if (!dispatch.ok) {
    ctx.ui.notify(`Could not start BTW conversation: ${dispatch.message}`, "error");
    return;
  }

  try {
    const id = rt.views.sideConversations.launch(pi, ctx, dispatch.type, question);
    const record = rt.core.manager.getRecord(id);
    rt.views.fleet.ensureTimer();
    rt.views.fleet.update();
    rt.notifications.emitLifecycle("subagents:created", {
      id,
      type: dispatch.type,
      description: record?.description ?? question,
      isBackground: true,
      sideConversation: true,
    });
    const handle = record?.alias ?? record?.handle ?? id;
    const started = record?.status === "queued" ? "Queued" : "Started";
    const followUp =
      ctx.mode === "tui"
        ? "Esc dismisses without stopping it."
        : "Its answer will be posted here when it finishes.";
    ctx.ui.notify(`${started} BTW @${handle}. ${followUp}`, "info");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Could not start BTW conversation: ${reason}`, "error");
  }
}

async function chooseBtwConversation(
  records: SubagentRecord[],
  ctx: ExtensionCommandContext,
): Promise<SubagentRecord | undefined> {
  const first = records[0];
  if (records.length === 1) return first;
  const choices = records.map((record) => {
    const handle = record.alias ?? record.handle ?? record.id;
    return `@${handle} · ${record.status} · ${record.description} · ${record.id.slice(0, 8)}`;
  });
  const choice = await ctx.ui.select("BTW conversations", choices);
  if (!choice) return undefined;
  return records[choices.indexOf(choice)] ?? first;
}

async function reopenBtwConversation(
  rt: SubagentsRuntime,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const records = rt.core.manager
    .listAgents()
    .filter((record) => record.sideConversation && !record.parentAgentId);
  if (records.length === 0) {
    ctx.ui.notify("No BTW conversations. Start one with /btw <question>.", "info");
    return;
  }
  const selected = await chooseBtwConversation(records, ctx);
  if (selected === undefined) return;
  if (!selected.session) {
    ctx.ui.notify(
      `BTW conversation is ${selected.status}; its session is not available yet.`,
      "info",
    );
    return;
  }
  rt.views.sideConversations.open(selected);
}

function parseRoundCount(roundsText: string | undefined): number {
  if (roundsText === undefined) return 1;
  return /^[0-9]{1,3}$/.test(roundsText) ? Number(roundsText) : 0;
}

async function continueRounds(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  roundClass: RoundClass,
  args: string,
  ctx: ExtensionContext,
): Promise<void> {
  let rootSessionId: string;
  try {
    rootSessionId = ctx.sessionManager.getSessionId();
  } catch {
    ctx.ui.notify(stateUnavailableMessage("session unavailable", roundClass), "error");
    return;
  }
  const generation = rt.state.revivalGeneration;
  const isCurrent = () => {
    if (generation !== rt.state.revivalGeneration) return false;
    try {
      return ctx.sessionManager.getSessionId() === rootSessionId;
    } catch (error) {
      if (isStaleContextError(error)) return false;
      throw error;
    }
  };
  const parts = args
    .trim()
    .split(/\s+/)
    .filter((part) => part !== "");
  if (parts.length === 0) {
    const message = await rt.registry.reviewRounds.summary(rootSessionId, roundClass);
    if (isCurrent()) ctx.ui.notify(message, "info");
    return;
  }
  const rounds = parseRoundCount(parts[1]);
  if (parts.length > 2 || rounds === 0) {
    ctx.ui.notify(continueUsage(roundClass), "warning");
    return;
  }
  const result = await rt.registry.reviewRounds.grant(rootSessionId, parts[0], rounds, roundClass);
  if (!isCurrent()) return;
  if (result.ok) {
    pi.sendMessage(
      {
        customType: "subagent-round-grant",
        content: `User authorization: ${result.message} If previously blocked by this limit, you may retry with the same work_task. No agent was started by this grant.`,
        display: false,
      },
      { deliverAs: "steer" },
    );
  }
  ctx.ui.notify(result.message, result.ok ? "info" : "warning");
}

export function installCommands(pi: ExtensionAPI, rt: SubagentsRuntime) {
  pi.registerCommand("btw", {
    description: "Ask a parallel read-only side conversation, or reopen one",
    handler: async (args, ctx) => {
      const question = args.trim();
      if (question) await startBtwConversation(pi, rt, question, ctx);
      else await reopenBtwConversation(rt, ctx);
    },
  });

  pi.registerCommand("review-continue", {
    description:
      "Review rounds per work task, or authorize more: /review-continue [<work_task> [rounds 1-3]]",
    handler: async (args, ctx) => {
      await continueRounds(pi, rt, "review", args, ctx);
    },
  });
  pi.registerCommand("verify-continue", {
    description:
      "Verification rounds per work task, or authorize more: /verify-continue [<work_task> [rounds 1-3]]",
    handler: async (args, ctx) => {
      await continueRounds(pi, rt, "verification", args, ctx);
    },
  });

  pi.registerCommand("agents", {
    description: "Manage agents",
    handler: async (_args, ctx) => {
      await rt.agentsMenu.showAgentsMenu(ctx);
    },
  });
}
