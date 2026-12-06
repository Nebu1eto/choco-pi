import type { TypeInfo } from "../ui/agent-mention.ts";
import { getAvailableTypes, getAgentConfig, resolveSpawnType } from "../agent-types.ts";
import {
  parseMention,
  isReservedHandle,
  stripAgentPrefix,
  resolveHandleToType,
  handleBase,
  describeMention,
} from "../mention.ts";
import type { AgentRecord } from "../types.ts";
import { isRunningStatus } from "../types.ts";
import { issueExemptTicket } from "../review-rounds.ts";
import { getOutputTranscriptDefault } from "../output-file.ts";
import { normalizeMaxTurns, getDefaultMaxTurns } from "../runner/turn-limit.ts";
import { ResumeModelError } from "../agent-manager.ts";
import { pathExists } from "../fs-async.ts";
import { runMentionClone, shouldHandleMentionCloneCompletion } from "../mention-clone.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

type Mention = NonNullable<ReturnType<typeof parseMention>>;
type MentionResolution = ReturnType<SubagentsRuntime["core"]["manager"]["resolveMention"]>;
type DormantAgent = NonNullable<
  ReturnType<SubagentsRuntime["core"]["manager"]["findDormantByHandle"]>
>;
type TombstoneEntry = Extract<NonNullable<MentionResolution>, { kind: "tombstone" }>["entry"];

interface MentionTarget {
  resolved: MentionResolution;
  dormant: DormantAgent | undefined;
  alias: string | undefined;
}

const CONTINUE: InputEventResult = { action: "continue" };
const HANDLED: InputEventResult = { action: "handled" };

function mentionsDisabled(rt: SubagentsRuntime, event: InputEvent, ctx: ExtensionContext): boolean {
  if (event.source === "extension" || !rt.preferences.isAgentMentionsEnabled()) return true;
  return ctx.mode !== "tui" && rt.preferences.getAgentMentionMode() !== "model";
}

function resolveMentionTarget(rt: SubagentsRuntime, handle: string): MentionTarget {
  const manager = rt.core.manager;
  const alias = stripAgentPrefix(handle);
  const resolved =
    manager.resolveMention(handle) ?? (alias ? manager.resolveMention(alias) : undefined);
  const dormant =
    resolved?.kind === "live"
      ? undefined
      : (manager.findDormantByHandle(handle) ??
        (alias ? manager.findDormantByHandle(alias) : undefined));
  return { resolved, dormant, alias };
}

async function resumeLiveAgent(
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  record: AgentRecord,
  message: string,
  target: string,
): Promise<InputEventResult> {
  const config = getAgentConfig(record.type);
  let resumedRecord: AgentRecord | undefined;
  try {
    resumedRecord = await rt.background.startBackgroundResume(ctx, record, message, {
      reviewTicket: issueExemptTicket("user-mention"),
      outputTranscript: config?.outputTranscript ?? getOutputTranscriptDefault(),
      maxTurns: normalizeMaxTurns(config?.maxTurns ?? getDefaultMaxTurns()),
    });
  } catch (error) {
    if (!(error instanceof ResumeModelError)) throw error;
    ctx.ui.notify(`Could not resume ${target}: ${error.message}`, "warning");
    return HANDLED;
  }
  if (resumedRecord) ctx.ui.notify(`Resuming ${target}`, "info");
  else ctx.ui.notify(`Could not resume ${target} — it is still running.`, "warning");
  return HANDLED;
}

async function mentionLiveAgent(
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  record: AgentRecord,
  mention: Mention,
): Promise<InputEventResult | undefined> {
  const target = `@${record.alias ?? record.handle ?? mention.handle}`;
  if (isRunningStatus(record.status) || record.status === "queued") {
    record.resultConsumed = false;
    rt.core.manager.journalRecord(record.id);
    rt.core.manager.steer(record.id, mention.message);
    rt.notifications.emitLifecycle("subagents:steered", {
      id: record.id,
      message: mention.message,
    });
    ctx.ui.notify(`Sent to ${target}`, "info");
    return HANDLED;
  }
  if (!record.session) return undefined;
  return resumeLiveAgent(rt, ctx, record, mention.message, target);
}

function resumeDormantMention(
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  dormant: DormantAgent,
  mention: Mention,
): InputEventResult {
  const target = `@${dormant.alias ?? dormant.handle ?? mention.handle}`;
  if (rt.core.manager.isRevivalPending(dormant.id)) {
    ctx.ui.notify(`${target} is being revived right now; try again in a moment.`, "warning");
    return HANDLED;
  }
  if (!rt.core.manager.canResumeDormant(dormant.id)) {
    ctx.ui.notify(`Could not resume ${target} \u2014 it has no saved session.`, "warning");
    return HANDLED;
  }
  const generation = rt.state.revivalGeneration;
  rt.core.manager
    .resumeDormant(dormant.id, mention.message, rt.revival.revivalContext(ctx, generation), {
      reviewTicket: issueExemptTicket("user-mention"),
    })
    .then(
      () => {
        if (generation === rt.state.revivalGeneration) ctx.ui.notify(`Resumed ${target}`, "info");
      },
      (cause: unknown) => {
        if (generation !== rt.state.revivalGeneration) return;
        ctx.ui.notify(
          `Could not resume ${target}: ${cause instanceof Error ? cause.message : String(cause)}`,
          "warning",
        );
      },
    );
  ctx.ui.notify(`Resuming ${target}\u2026`, "info");
  return HANDLED;
}

async function resumeTombstoneMention(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  entry: TombstoneEntry,
  message: string,
): Promise<InputEventResult> {
  const target = `@${entry.alias ?? entry.handle}`;
  const sessionGeneration = rt.state.revivalGeneration;
  const sessionFileExists = await pathExists(entry.sessionFile);
  if (sessionGeneration !== rt.state.revivalGeneration) return CONTINUE;
  if (!sessionFileExists) {
    rt.core.manager.dropTombstone(entry.handle);
    ctx.ui.notify(`Could not resume ${target} — its session is gone.`, "warning");
    return HANDLED;
  }

  if (!(await rt.revival.refreshAgentsForSession())) return CONTINUE;
  const dispatch = resolveSpawnType(entry.type);
  if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
    ctx.ui.notify(
      `Could not resume ${target} — the ${entry.type} agent is no longer available.`,
      "warning",
    );
    return HANDLED;
  }

  try {
    rt.registry.spawnResolved(pi, ctx, dispatch.type, message, {
      description: entry.description,
      reclaim: { handle: entry.handle, alias: entry.alias },
      resumeSessionFile: entry.sessionFile,
      isBackground: true,
      reviewTicket: issueExemptTicket("user-mention"),
    });
    ctx.ui.notify(`Resuming ${target}`, "info");
  } catch (err) {
    ctx.ui.notify(
      `Could not resume ${target}: ${err instanceof Error ? err.message : String(err)}`,
      "warning",
    );
  }
  return HANDLED;
}

function spawnMentionedType(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  type: string,
  message: string,
): void {
  rt.registry.spawnTopLevel(pi, ctx, type, message, {
    description: describeMention(message),
    isBackground: true,
    reviewTicket: issueExemptTicket("user-mention"),
  });
}

function startViaMentionClone(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  type: string,
  message: string,
): void {
  const label = `@${handleBase(type)}`;
  ctx.ui.notify(`Prompting ${label}…`, "info");
  const mentionCloneGeneration = rt.state.activeMentionCloneGeneration;
  void runMentionClone({
    ctx,
    type,
    message,
    agentTool: rt.agentTool.agentTool,
  }).then((result) => {
    if (
      !shouldHandleMentionCloneCompletion(
        mentionCloneGeneration,
        rt.state.activeMentionCloneGeneration,
      ) ||
      result.spawned
    )
      return;
    try {
      spawnMentionedType(pi, rt, ctx, type, message);
      ctx.ui.notify(`Started ${label} directly — ${result.error}`, "warning");
    } catch (err) {
      ctx.ui.notify(
        `Could not start ${label}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  });
}

function startDirectly(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  type: string,
  message: string,
): void {
  try {
    spawnMentionedType(pi, rt, ctx, type, message);
    ctx.ui.notify(`Started @${handleBase(type)}`, "info");
  } catch (err) {
    ctx.ui.notify(
      `Could not start @${handleBase(type)}: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  }
}

async function startMentionedAgent(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  mention: Mention,
  alias: string | undefined,
): Promise<InputEventResult> {
  if (!(await rt.revival.refreshAgentsForSession())) return CONTINUE;
  const type =
    resolveHandleToType(mention.handle, getAvailableTypes()) ??
    (alias ? resolveHandleToType(alias, getAvailableTypes()) : undefined);
  if (!type) return CONTINUE;
  if (rt.preferences.getAgentMentionMode() === "model") {
    startViaMentionClone(pi, rt, ctx, type, mention.message);
  } else {
    startDirectly(pi, rt, ctx, type, mention.message);
  }
  return HANDLED;
}

async function handleMentionInput(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  event: InputEvent,
  ctx: ExtensionContext,
): Promise<InputEventResult> {
  if (mentionsDisabled(rt, event, ctx)) return CONTINUE;
  const mention = parseMention(event.text);
  if (!mention) return CONTINUE;
  if (isReservedHandle(mention.handle)) {
    return {
      action: "transform",
      text: mention.message,
      ...(event.images && { images: event.images }),
    };
  }

  const { resolved, dormant, alias } = resolveMentionTarget(rt, mention.handle);
  if ((resolved || dormant) && ctx.mode !== "tui") return CONTINUE;
  if (resolved?.kind === "live") {
    const outcome = await mentionLiveAgent(rt, ctx, resolved.record, mention);
    if (outcome !== undefined) return outcome;
  }
  if (dormant !== undefined) return resumeDormantMention(rt, ctx, dormant, mention);
  if (resolved?.kind === "tombstone") {
    return resumeTombstoneMention(pi, rt, ctx, resolved.entry, mention.message);
  }
  return startMentionedAgent(pi, rt, ctx, mention, alias);
}

export function installMentionInput(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const mentionTypes = (): TypeInfo[] =>
    getAvailableTypes().map((name) => ({
      name,
      description: getAgentConfig(name)?.description ?? name,
    }));

  pi.on("input", (event, ctx) => handleMentionInput(pi, rt, event, ctx));

  return { mentionTypes };
}
