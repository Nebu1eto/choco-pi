import { formatConcurrencyCap } from "../limits.ts";
import { ResumeModelError } from "../agent-manager.ts";
import { buildRecordDetails } from "../delegation-render.ts";
import { nonEmptyText } from "../non-empty-text.ts";
import { TERMINAL_RESULT_RETRIEVAL_GUIDANCE } from "../result-read.ts";
import { partialOutputSuffix } from "../status-note.ts";
import { isRunningStatus, type AgentRecord } from "../types.ts";
import { describeUsageLimit, formatResetAt } from "../usage-limit-seam.ts";
import { textResult } from "./helpers.ts";
import {
  resumeModelRef,
  type AgentLaunch,
  type AgentToolOutcome,
  type ReviewGrant,
} from "./agent-tool-launch.ts";

export async function resumeFromTool(
  launch: AgentLaunch,
  resumeId: string,
): Promise<AgentToolOutcome> {
  const { rt, ctx, params, toolCallId } = launch.call;
  const existing = liveResumeCandidate(launch, resumeId);
  if (!existing) {
    const dormant = rt.revival.findTopLevelDormant(resumeId);
    if (dormant !== undefined) {
      return rt.revival.resumeDormantFromTool(
        ctx,
        dormant,
        params.prompt,
        resumeModelRef(launch),
        toolCallId,
        params.work_task,
      );
    }
  }
  if (!existing || existing.parentAgentId) return textResult(`Agent not found: "${resumeId}".`);
  const blocked = resumeBlockedMessage(existing, resumeId);
  if (blocked !== undefined) return textResult(blocked);
  const resumeAdmission = await rt.registry.admitReviewRound(
    ctx,
    existing.type,
    params.work_task,
    "agent-resume",
  );
  if (resumeAdmission.kind === "refused") return textResult(resumeAdmission.message);
  const review: ReviewGrant = {
    ticket: rt.registry.ticketOf(resumeAdmission),
    notice: rt.registry.noticeOf(resumeAdmission),
  };
  if (launch.resolved.runInBackground) {
    return resumeInBackground(launch, existing, resumeId, review);
  }
  return resumeInForeground(launch, resumeId, review);
}

function liveResumeCandidate(launch: AgentLaunch, resumeId: string): AgentRecord | undefined {
  const { rt } = launch.call;
  const existing = rt.core.manager.getRecord(resumeId);
  if (
    existing !== undefined &&
    existing.parentAgentId === undefined &&
    existing.session === undefined &&
    existing.sessionFile !== undefined &&
    rt.state.journalActive &&
    rt.core.manager.disposeSettledRecord(existing.id)
  ) {
    return undefined;
  }
  return existing;
}

function resumeBlockedMessage(existing: AgentRecord, resumeId: string): string | undefined {
  if (isRunningStatus(existing.status) || existing.status === "queued") {
    return (
      `Agent "${resumeId}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
      `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it a message mid-run.`
    );
  }
  if (existing.status === "waiting_for_reset") {
    return (
      `Agent "${resumeId}" is paused until its provider usage window resets ` +
      `(${formatResetAt(existing.usageLimit?.resetAt)}) and will resume on its own. ` +
      `To continue it on another model now, stop it with stop_subagent, then resume it with model.`
    );
  }
  if (!existing.session) return `Agent "${resumeId}" has no active session to resume.`;
  return undefined;
}

async function resumeInBackground(
  launch: AgentLaunch,
  existing: AgentRecord,
  resumeId: string,
  review: ReviewGrant,
): Promise<AgentToolOutcome> {
  const { rt, ctx, params, toolCallId } = launch.call;
  const id = existing.id;
  let record: AgentRecord | undefined;
  try {
    record = await rt.background.startBackgroundResume(ctx, existing, params.prompt, {
      reviewTicket: review.ticket,
      outputTranscript: launch.outputTranscript,
      maxTurns: params.max_turns,
      toolCallId,
      name: params.name,
      model: resumeModelRef(launch),
      fastModeRequested: params.fast_mode,
      daybreakRequested: params.daybreak,
      budgets: launch.budgets,
    });
  } catch (error) {
    if (error instanceof ResumeModelError) {
      return textResult(`Failed to resume agent "${resumeId}": ${error.message}`);
    }
    throw error;
  }
  if (!record) {
    return textResult(`${review.notice}Failed to resume agent "${resumeId}".`);
  }

  const isQueued = record.status === "queued";
  const address = record.alias ?? record.handle ?? record.id;
  return textResult(
    `${review.notice}Agent ${isQueued ? "queued" : "resumed"} in background.\n` +
      `Agent ID: ${id}\n` +
      `Alias: @${address}\n` +
      `Type: ${existing.type}\n` +
      (record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
      (isQueued
        ? `Position: queued (cap ${formatConcurrencyCap(rt.core.manager.getMaxConcurrent())})\n`
        : "") +
      `\nYou will be notified when this agent completes.\n` +
      `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it messages.`,
    buildRecordDetails(record, true, true),
  );
}

async function resumeInForeground(
  launch: AgentLaunch,
  resumeId: string,
  review: ReviewGrant,
): Promise<AgentToolOutcome> {
  const { rt, params, signal } = launch.call;
  let record: AgentRecord | undefined;
  try {
    record = await rt.core.manager.resume(resumeId, params.prompt, signal, {
      reviewTicket: review.ticket,
      maxTurns: params.max_turns,
      name: params.name,
      model: resumeModelRef(launch),
      fastModeRequested: params.fast_mode,
      daybreakRequested: params.daybreak,
      budgets: launch.budgets,
    });
  } catch (error) {
    if (error instanceof ResumeModelError) {
      if (review.ticket !== undefined) await rt.registry.reviewRounds.release(review.ticket);
      return textResult(`Failed to resume agent "${resumeId}": ${error.message}`);
    }
    throw error;
  }
  if (!record) {
    if (review.ticket !== undefined) await rt.registry.reviewRounds.release(review.ticket);
    return textResult(`Failed to resume agent "${resumeId}".`);
  }
  return foregroundResumeResult(record, review.notice);
}

function foregroundResumeResult(record: AgentRecord, notice: string): AgentToolOutcome {
  const address = record.alias ?? record.handle ?? record.id;
  const details = buildRecordDetails(record, false, true);
  if (record.status === "waiting_for_reset") {
    const until =
      record.usageLimit?.resetAt === undefined
        ? "the provider reports capacity again (reset time unknown)"
        : formatResetAt(record.usageLimit.resetAt);
    return textResult(
      `${notice}Agent alias: @${address}\nAgent paused until ${until}; result will arrive as a notification.\n` +
        `Agent ID: ${record.id}\n` +
        (record.usageLimit ? `Usage limit: ${describeUsageLimit(record.usageLimit)}\n` : "") +
        `It resumes on the same model after the reset. ${TERMINAL_RESULT_RETRIEVAL_GUIDANCE}`,
      details,
    );
  }
  if (isFailedStatus(record.status)) {
    return textResult(
      `${notice}Agent alias: @${address}\nAgent failed: ${record.error}${partialOutputSuffix(record)}`,
      details,
    );
  }
  return textResult(
    `${notice}Agent alias: @${address}\n\n${nonEmptyText(record.result?.trim()) ?? "No output."}`,
    details,
  );
}

export function isFailedStatus(status: AgentRecord["status"]): boolean {
  return status === "error" || status === "budget_exceeded" || status === "watchdog_stopped";
}
