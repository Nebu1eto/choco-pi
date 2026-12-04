import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { formatConcurrencyCap } from "../limits.ts";
import { buildDetails, buildRecordDetails } from "../delegation-render.ts";
import { formatModelLine, resolveJoinMode } from "../invocation-config.ts";
import { nonEmptyText } from "../non-empty-text.ts";
import { streamToOutputFile } from "../output-file.ts";
import { TERMINAL_RESULT_RETRIEVAL_GUIDANCE } from "../result-read.ts";
import { getForegroundOutcomeNote, partialOutputSuffix } from "../status-note.ts";
import type { AgentRecord } from "../types.ts";
import { describeUsageLimit, formatResetAt } from "../usage-limit-seam.ts";
import {
  describeActivity,
  formatMs,
  SPINNER,
  type AgentActivity,
  type AgentDetails,
} from "../ui/agent-widget.ts";
import { createActivityTracker, formatLifetimeTokens, textResult } from "./helpers.ts";
import {
  attachTranscript,
  buildSpawnOptions,
  type AgentLaunch,
  type AgentToolOutcome,
  type ReviewGrant,
} from "./agent-tool-launch.ts";
import { isFailedStatus } from "./agent-tool-resume.ts";

type ActivityCallbacks = ReturnType<typeof createActivityTracker>["callbacks"];

async function releaseReviewTicket(launch: AgentLaunch, review: ReviewGrant): Promise<void> {
  if (review.ticket !== undefined)
    await launch.call.rt.registry.reviewRounds.release(review.ticket);
}

export async function spawnInBackground(
  launch: AgentLaunch,
  review: ReviewGrant,
): Promise<AgentToolOutcome> {
  const { pi, rt, ctx, params } = launch.call;
  const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(
    launch.effectiveMaxTurns,
  );

  let id: string;
  const origBgOnSession = bgCallbacks.onSessionCreated;
  bgCallbacks.onSessionCreated = (session: AgentSession) => {
    origBgOnSession(session);
    const rec = rt.core.manager.getRecord(id);
    if (rec?.outputFile) {
      rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
    }
  };

  try {
    id = rt.core.manager.spawn(pi, ctx, launch.subagentType, params.prompt, {
      ...buildSpawnOptions(launch, review.ticket),
      isBackground: true,
      ...bgCallbacks,
    });
  } catch (error) {
    await releaseReviewTicket(launch, review);
    throw error;
  }

  const record = rt.core.manager.getRecord(id);
  joinBackgroundBatch(launch, record, id);
  rt.agentActivity.set(id, bgState);
  rt.views.fleet.ensureTimer();
  rt.views.fleet.update();

  rt.notifications.emitLifecycle("subagents:created", {
    id,
    type: launch.subagentType,
    description: params.description,
    isBackground: true,
  });
  return backgroundStartResult(launch, review, record, id);
}

function joinBackgroundBatch(launch: AgentLaunch, record: AgentRecord | undefined, id: string) {
  const { rt, toolCallId } = launch.call;
  const joinMode = resolveJoinMode(rt.state.defaultJoinMode, true);
  if (record && joinMode) {
    record.joinMode = joinMode;
    record.toolCallId = toolCallId;
    attachTranscript(launch, record, id);
  }
  if (joinMode == null || joinMode === "async") return;
  rt.state.currentBatchAgents.push({ id, joinMode });
  if (rt.state.batchFinalizeTimer) clearTimeout(rt.state.batchFinalizeTimer);
  rt.state.batchFinalizeTimer = setTimeout(rt.background.finalizeBatch, 100);
}

function backgroundStartResult(
  launch: AgentLaunch,
  review: ReviewGrant,
  record: AgentRecord | undefined,
  id: string,
): AgentToolOutcome {
  const { rt, params } = launch.call;
  const isQueued = record?.status === "queued";
  const alias = record?.alias ?? record?.handle;
  return textResult(
    `${review.notice}${launch.fallbackNote}Agent ${isQueued ? "queued" : "started"} in background.\n` +
      `Agent ID: ${id}\n` +
      (alias === undefined ? "" : `Agent alias: @${alias}\n`) +
      `Type: ${launch.displayName}\n` +
      `Description: ${params.description}\n` +
      launch.modelLine +
      (record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
      (isQueued
        ? `Position: queued (cap ${formatConcurrencyCap(rt.core.manager.getMaxConcurrent())})\n`
        : "") +
      `\nYou will be notified when this agent completes.\n` +
      `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it messages.\n` +
      `Do not duplicate this agent's work.`,
    record
      ? buildRecordDetails(record, true)
      : {
          ...launch.detailBase,
          toolUses: 0,
          tokens: "",
          durationMs: 0,
          status: "background",
          agentId: id,
        },
  );
}

class ForegroundProgress {
  readonly state: AgentActivity;
  readonly callbacks: ActivityCallbacks;
  private readonly launch: AgentLaunch;
  private spinnerFrame = 0;
  private readonly startedAt = Date.now();
  private agentId: string | undefined;
  private readonly spinner: ReturnType<typeof setInterval>;

  constructor(launch: AgentLaunch) {
    this.launch = launch;
    const tracker = createActivityTracker(launch.effectiveMaxTurns, () => {
      this.streamUpdate();
    });
    this.state = tracker.state;
    this.callbacks = tracker.callbacks;
    const origOnSession = tracker.callbacks.onSessionCreated;
    this.callbacks.onSessionCreated = (session: AgentSession) => {
      origOnSession(session);
      this.adoptSession(session);
    };
    this.spinner = setInterval(() => {
      this.spinnerFrame++;
      this.streamUpdate();
    }, 80);
    this.streamUpdate();
  }

  stop(): void {
    clearInterval(this.spinner);
    if (!this.agentId) return;
    const { rt } = this.launch.call;
    rt.agentActivity.delete(this.agentId);
    rt.views.fleet.markFinished(this.agentId);
    rt.views.fleet.onAgentFinished(this.agentId);
  }

  private streamUpdate(): void {
    const state = this.state;
    const details: AgentDetails = {
      ...this.launch.detailBase,
      toolUses: state.toolUses,
      tokens: formatLifetimeTokens(state),
      turnCount: state.turnCount,
      maxTurns: state.maxTurns,
      durationMs: Date.now() - this.startedAt,
      status: "running",
      activity: describeActivity(state.activeTools, state.responseText),
      spinnerFrame: this.spinnerFrame % SPINNER.length,
    };
    this.launch.call.onUpdate?.({
      content: [{ type: "text", text: `${state.toolUses} tool uses...` }],
      details,
    });
  }

  private adoptSession(session: AgentSession): void {
    const { rt, ctx } = this.launch.call;
    this.trackSessionOwner(session);
    if (!this.agentId) return;
    const rec = rt.core.manager.getRecord(this.agentId);
    if (rec?.outputFile) {
      rec.outputCleanup = streamToOutputFile(session, rec.outputFile, this.agentId, ctx.cwd);
    }
  }

  private trackSessionOwner(session: AgentSession): void {
    const { rt } = this.launch.call;
    for (const agent of rt.core.manager.listAgents()) {
      if (agent.session !== session) continue;
      this.agentId = agent.id;
      rt.agentActivity.set(agent.id, this.state);
      rt.views.fleet.ensureTimer();
      rt.views.fleet.update();
      return;
    }
  }
}

export async function spawnInForeground(
  launch: AgentLaunch,
  review: ReviewGrant,
): Promise<AgentToolOutcome> {
  const { pi, rt, ctx, params, signal } = launch.call;
  const progress = new ForegroundProgress(launch);
  let record: AgentRecord;
  let fgSpawned = false;
  try {
    const fgResult = await rt.core.manager.spawnAndWait(
      pi,
      ctx,
      launch.subagentType,
      params.prompt,
      {
        ...buildSpawnOptions(launch, review.ticket),
        signal,
        ...progress.callbacks,
      },
      (fgAgentId) => {
        fgSpawned = true;
        attachTranscript(launch, rt.core.manager.getRecord(fgAgentId), fgAgentId);
      },
    );
    record = fgResult.record;
  } catch (error) {
    if (!fgSpawned) await releaseReviewTicket(launch, review);
    throw error;
  } finally {
    progress.stop();
  }
  return foregroundSpawnResult(launch, review, record, progress.state);
}

function foregroundSpawnResult(
  launch: AgentLaunch,
  review: ReviewGrant,
  record: AgentRecord,
  state: AgentActivity,
): AgentToolOutcome {
  const tokenText = formatLifetimeTokens(state);
  const details = buildDetails(launch.detailBase, record, state, { tokens: tokenText });
  const settledModelLine = record.modelProvenance
    ? `${formatModelLine(record.modelProvenance)}\n`
    : launch.modelLine;
  const prefix = `${review.notice}${launch.fallbackNote}`;

  if (record.status === "waiting_for_reset") {
    return textResult(pausedForegroundMessage(prefix, record, settledModelLine), details);
  }
  if (isFailedStatus(record.status)) {
    return textResult(
      `${prefix}${settledModelLine}Agent failed: ${record.error}${partialOutputSuffix(record)}`,
      details,
    );
  }

  const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
  const statsParts = [`${record.toolUses} tool uses`];
  if (tokenText) statsParts.push(tokenText);
  return textResult(
    `${prefix}${settledModelLine}Agent completed in ${formatMs(durationMs)} (${statsParts.join(", ")})${getForegroundOutcomeNote(record.status)}.\n\n` +
      (nonEmptyText(record.result?.trim()) ?? "No output."),
    details,
  );
}

function pausedForegroundMessage(
  prefix: string,
  record: AgentRecord,
  settledModelLine: string,
): string {
  const address = record.alias ?? record.handle ?? record.id;
  const until =
    record.usageLimit?.resetAt === undefined
      ? "the provider reports capacity again (reset time unknown)"
      : formatResetAt(record.usageLimit.resetAt);
  return (
    `${prefix}Agent paused until ${until}; result will arrive as a notification.\n` +
    `Agent ID: ${record.id}\n` +
    `Alias: @${address}\n` +
    settledModelLine +
    (record.usageLimit ? `Usage limit: ${describeUsageLimit(record.usageLimit)}\n` : "") +
    `It resumes on the same model after the reset. ${TERMINAL_RESULT_RETRIEVAL_GUIDANCE}`
  );
}
