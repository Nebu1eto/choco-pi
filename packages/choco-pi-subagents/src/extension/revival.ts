import { ensureEnabledModels } from "../enabled-models.ts";
import { nonEmptyText } from "../non-empty-text.ts";
import { type AgentActivity, getDisplayName } from "../ui/agent-widget.ts";
import type { ExtensionContext, AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAdmissionOpen, readStopState } from "@choco-pi/shared/stop-control";
import {
  type JournalAgentSnapshot,
  type JournalSnapshotWithMeta,
  buildInterruptionPrompt,
  reduceJournal,
  startupDisposition,
} from "../revival-journal.ts";
import { isResumableAfterStop } from "../manager/suspend-revival.ts";
import {
  type RevivalRunCallbacks,
  type RevivalReport,
  type RevivalContext,
  ResumeModelError,
} from "../agent-manager.ts";
import { streamToOutputFile } from "../output-file.ts";
import type { AgentRecord } from "../types.ts";
import { resolveJoinMode } from "../invocation-config.ts";
import {
  dormantResumeHint,
  TERMINAL_RESULT_RETRIEVAL_GUIDANCE,
  isDormantRunUnfinished,
  formatDormantNotRunning,
  formatDormantResultConsumed,
} from "../result-read.ts";
import { resolveSpawnType } from "../agent-types.ts";
import { formatConcurrencyCap } from "../limits.ts";
import { buildRecordDetails } from "../delegation-render.ts";
import { getStatusNote } from "../status-note.ts";
import { createActivityTracker, textResult, errorResult } from "./helpers.ts";
import type { SubagentsRuntime } from "./runtime.ts";

const REVIVAL_START_DELAY_MS = 250;

export interface ResumeTargets {
  live: AgentRecord[];
  saved: JournalSnapshotWithMeta[];
}

class RevivalController {
  private readonly pi: ExtensionAPI;
  private readonly rt: SubagentsRuntime;
  readonly revivalTrackers = new Map<string, AgentActivity>();
  private readonly stoppedResumes = new Map<string, Promise<string | undefined>>();

  constructor(pi: ExtensionAPI, rt: SubagentsRuntime) {
    this.pi = pi;
    this.rt = rt;
  }

  async refreshAgentsForSession(): Promise<boolean> {
    const generation = this.rt.state.revivalGeneration;
    const cwd = this.rt.state.currentCtx?.cwd;
    await Promise.all([
      this.rt.reloadCustomAgents(),
      cwd === undefined ? undefined : ensureEnabledModels(cwd),
    ]);
    return generation === this.rt.state.revivalGeneration;
  }

  journalEligible(ctx: ExtensionContext): boolean {
    if (!this.rt.registry.ownsManagerRegistry) return false;
    if (ctx.mode === "print" || ctx.mode === "json") return false;
    let file: string | undefined;
    try {
      file = ctx.sessionManager.getSessionFile();
    } catch {
      return false;
    }
    return file !== undefined && file.length > 0;
  }

  findTopLevelDormant(ref: string): JournalAgentSnapshot | undefined {
    const byId = this.rt.core.manager.getDormant(ref);
    if (byId !== undefined) return byId.parentAgentId === undefined ? byId : undefined;
    return this.rt.core.manager.findDormantByHandle(ref);
  }

  revivalCallbacks(snapshot: JournalAgentSnapshot, ctx: ExtensionContext): RevivalRunCallbacks {
    const { state, callbacks } = createActivityTracker(snapshot.options.maxTurns);
    const reopened = snapshot.sessionFile !== undefined;
    const onSessionCreated = (session: AgentSession): void => {
      callbacks.onSessionCreated(session);
      const record = this.rt.core.manager.getRecord(snapshot.id);
      if (record?.outputFile) {
        record.outputCleanup = streamToOutputFile(
          session,
          record.outputFile,
          snapshot.id,
          ctx.cwd,
          reopened ? session.messages.length : undefined,
        );
      }
    };
    if (snapshot.parentAgentId !== undefined) return { onSessionCreated };
    this.revivalTrackers.set(snapshot.id, state);
    return {
      onToolActivity: callbacks.onToolActivity,
      onTextDelta: callbacks.onTextDelta,
      onTurnEnd: callbacks.onTurnEnd,
      onAssistantUsage: callbacks.onAssistantUsage,
      onSessionCreated,
    };
  }

  onAgentRevived(record: AgentRecord): void {
    const state = this.revivalTrackers.get(record.id);
    this.revivalTrackers.delete(record.id);
    if (record.parentAgentId !== undefined) return;
    record.toolCallId = undefined;
    const joinMode = resolveJoinMode(this.rt.state.defaultJoinMode, true);
    if (joinMode) record.joinMode = joinMode;
    if (state !== undefined) this.rt.agentActivity.set(record.id, state);
    this.rt.views.fleet.markRunning(record.id);
    if (this.rt.state.currentCtx?.hasUI) {
      this.rt.views.fleet.ensureTimer();
      this.rt.views.fleet.update();
    }
    this.rt.notifications.emitLifecycle("subagents:created", {
      id: record.id,
      type: record.type,
      description: record.description,
      isBackground: true,
    });
  }

  deliverRevivalReport(report: RevivalReport, ctx: ExtensionContext): void {
    const name = report.handle === undefined ? report.agentId : `@${report.handle}`;
    if (report.kind === "revived" || report.kind === "rearmed") {
      if (ctx.hasUI) ctx.ui.notify(`Subagent ${name}: ${report.message}`, "info");
      return;
    }
    const label =
      report.handle === undefined ? report.agentId : `${report.agentId} (@${report.handle})`;
    const howToContinue =
      report.parentAgentId === undefined
        ? dormantResumeHint({ id: report.agentId, handle: report.handle })
        : `It belongs to agent ${report.parentAgentId}; continue that agent instead.`;
    this.sendRevivalMessage(
      `Subagent ${label} "${report.description}" was not revived after the restart ` +
        `(${report.kind}): ${report.message}\n${howToContinue}`,
    );
  }

  private sendRevivalMessage(content: string): void {
    this.pi.sendMessage(
      { customType: "subagent-revival", content, display: true },
      { deliverAs: "steer", triggerTurn: false },
    );
  }

  revivalContext(ctx: ExtensionContext, generation: number): RevivalContext {
    const revivalCwd = ctx.cwd;
    return {
      pi: this.pi,
      ctx,
      resolveType: async (type) => {
        await Promise.all([this.rt.reloadCustomAgents(), ensureEnabledModels(revivalCwd)]);
        const dispatch = resolveSpawnType(type);
        if (!dispatch.ok) return { ok: false, message: dispatch.message };
        if (dispatch.fellBackFrom !== undefined) {
          return { ok: false, message: `The ${type} agent is no longer available.` };
        }
        return { ok: true, type: dispatch.type };
      },
      callbacksFor: (snapshot) => this.revivalCallbacks(snapshot, ctx),
      onRevived: (record) => {
        if (generation === this.rt.state.revivalGeneration) this.onAgentRevived(record);
      },
      onRevivalReport: (report) => {
        if (generation === this.rt.state.revivalGeneration) this.deliverRevivalReport(report, ctx);
      },
    };
  }

  scheduleRevival(ctx: ExtensionContext, rootSessionId: string, generation: number) {
    if (this.rt.state.revivalTimer !== undefined) clearTimeout(this.rt.state.revivalTimer);
    this.rt.state.revivalTimer = setTimeout(() => {
      this.rt.state.revivalTimer = undefined;
      if (generation !== this.rt.state.revivalGeneration) return;
      if (!isAdmissionOpen(rootSessionId)) return;
      void (async () => {
        if (!(await this.refreshAgentsForSession())) return;
        if (generation !== this.rt.state.revivalGeneration || !isAdmissionOpen(rootSessionId))
          return;
        const reopenedEpoch = readStopState(rootSessionId).epoch - 1;
        this.rt.workflowResume.resumeAfterStart(ctx, rootSessionId, reopenedEpoch);
        const snapshots = reduceJournal(ctx.sessionManager.getEntries(), rootSessionId);
        await this.rt.core.manager.reviveFromJournal(
          [...snapshots.values()].filter(
            (snapshot) => !this.isWorkflowOwned(snapshot.agent, snapshots),
          ),
          this.revivalContext(ctx, generation),
          { stoppedEpoch: reopenedEpoch },
        );
      })().catch((cause: unknown) => {
        if (generation !== this.rt.state.revivalGeneration) return;
        console.error("[choco-pi-subagents] Subagent revival failed", cause);
      });
    }, REVIVAL_START_DELAY_MS);
  }

  isWorkflowOwned(
    agent: Pick<JournalAgentSnapshot, "options" | "parentAgentId">,
    snapshots: ReadonlyMap<string, JournalSnapshotWithMeta>,
  ): boolean {
    const seen = new Set<string>();
    let current: Pick<JournalAgentSnapshot, "options" | "parentAgentId"> | undefined = agent;
    while (current !== undefined) {
      if (current.options.workflowId !== undefined) return true;
      const parentId: string | undefined = current.parentAgentId;
      if (parentId === undefined || seen.has(parentId)) return false;
      seen.add(parentId);
      const live = this.rt.core.manager.getRecord(parentId);
      if (live?.workflowId !== undefined) return true;
      current = snapshots.get(parentId)?.agent;
    }
    return false;
  }

  isDescendantOf(
    agent: Pick<JournalAgentSnapshot, "parentAgentId">,
    ancestorId: string,
    snapshots: ReadonlyMap<string, JournalSnapshotWithMeta>,
  ): boolean {
    const seen = new Set<string>();
    let parentId: string | undefined = agent.parentAgentId;
    while (parentId !== undefined && !seen.has(parentId)) {
      if (parentId === ancestorId) return true;
      seen.add(parentId);
      parentId =
        snapshots.get(parentId)?.agent.parentAgentId ??
        this.rt.core.manager.getRecord(parentId)?.parentAgentId;
    }
    return false;
  }

  moveUnresumedStop(rootSessionId: string, fromEpoch: number, toEpoch: number): void {
    const manager = this.rt.core.manager;
    manager.moveUnresumedStop(rootSessionId, fromEpoch, toEpoch);
    const ctx = this.rt.state.currentCtx;
    if (!this.rt.state.journalActive || !ctx) return;
    const snapshots = reduceJournal(ctx.sessionManager.getEntries(), rootSessionId);
    manager.moveDormantStop(
      [...snapshots.values()].filter(
        ({ agent }) => agent.stoppedEpoch === fromEpoch && isResumableAfterStop(agent),
      ),
      toEpoch,
    );
  }

  private awaitsResume(record: AgentRecord, stoppedEpoch: number): boolean {
    const current = this.rt.core.manager.getRecord(record.id);
    if (current !== undefined && current !== record) return false;
    return record.status === "stopped" && record.stoppedEpoch === stoppedEpoch;
  }

  private async resumeLiveRecord(
    ctx: ExtensionContext,
    record: AgentRecord,
    prompt: string,
    stoppedEpoch: number,
  ): Promise<string | undefined> {
    const previous = this.stoppedResumes.get(record.id);
    const attempt = (async () => {
      await previous?.catch(() => undefined);
      if (!this.awaitsResume(record, stoppedEpoch)) return undefined;
      const failure = await this.startStoppedRecord(ctx, record, prompt, stoppedEpoch);
      return this.awaitsResume(record, stoppedEpoch) ? failure : undefined;
    })();
    this.stoppedResumes.set(record.id, attempt);
    try {
      return await attempt;
    } finally {
      if (this.stoppedResumes.get(record.id) === attempt) this.stoppedResumes.delete(record.id);
    }
  }

  private async startStoppedRecord(
    ctx: ExtensionContext,
    record: AgentRecord,
    prompt: string,
    stoppedEpoch: number,
  ): Promise<string | undefined> {
    const admission = await this.rt.registry.admitReviewRound(
      ctx,
      record.type,
      record.verdictTask?.workTask,
      "agent-resume",
    );
    if (admission.kind === "refused") return admission.message;
    const reviewTicket = this.rt.registry.ticketOf(admission);
    let resumed: AgentRecord | undefined;
    let failure =
      record.session === undefined
        ? "It was stopped before its session started."
        : "Its stopped run has not finished winding down.";
    try {
      resumed = await this.rt.core.manager.resumeStopped(
        record,
        stoppedEpoch,
        prompt,
        reviewTicket,
      );
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (resumed === undefined) {
      if (reviewTicket !== undefined) await this.rt.registry.reviewRounds.release(reviewTicket);
      return failure;
    }
    this.rt.views.fleet.markRunning(record.id);
    this.rt.views.fleet.update();
    return undefined;
  }

  private async resumeStoppedRecord(
    ctx: ExtensionContext,
    record: AgentRecord,
    prompt: string,
    stoppedEpoch: number,
  ): Promise<void> {
    const generation = this.rt.state.revivalGeneration;
    const failure = await this.resumeLiveRecord(ctx, record, prompt, stoppedEpoch);
    if (failure === undefined || generation !== this.rt.state.revivalGeneration) return;
    record.stoppedEpoch = undefined;
    this.rt.core.manager.journalRecord(record.id);
    const name = record.alias ?? record.handle;
    const label = name === undefined ? record.id : `${record.id} (@${name})`;
    let howToContinue = dormantResumeHint(record);
    if (record.session === undefined) howToContinue = "Start it again if it is still needed.";
    if (record.parentAgentId !== undefined) {
      howToContinue = `It belongs to agent ${record.parentAgentId}; continue that agent instead.`;
    }
    this.sendRevivalMessage(
      `Subagent ${label} "${record.description}" could not be resumed after /resume-work: ${failure}\n${howToContinue}`,
    );
  }

  reviveDescendants(
    ctx: ExtensionContext,
    parentId: string,
    stoppedEpoch: number | undefined,
  ): void {
    const root = this.rt.state.activeRootSessionId;
    if (root === undefined) return;
    const generation = this.rt.state.revivalGeneration;
    const snapshots = reduceJournal(ctx.sessionManager.getEntries(), root);
    if (stoppedEpoch !== undefined) {
      const prompt = buildInterruptionPrompt({ unclean: false, steers: [], cause: "stop" });
      for (const record of this.rt.core.manager.listAgents()) {
        if (record.stoppedEpoch !== stoppedEpoch || record.status !== "stopped") continue;
        if (!this.isDescendantOf(record, parentId, snapshots)) continue;
        void this.resumeLiveRecord(ctx, record, prompt, stoppedEpoch);
      }
    }
    const saved = [...snapshots.values()].filter(
      (snapshot) =>
        this.rt.core.manager.getRecord(snapshot.agent.id) === undefined &&
        this.isDescendantOf(snapshot.agent, parentId, snapshots),
    );
    if (saved.length === 0) return;
    this.rt.core.manager
      .reviveFromJournal(saved, this.revivalContext(ctx, generation), { stoppedEpoch })
      .catch((cause: unknown) => {
        if (generation !== this.rt.state.revivalGeneration) return;
        console.error("[choco-pi-subagents] Subagent revival failed", cause);
      });
  }

  resumeTargets(ctx: ExtensionContext, rootSessionId: string, stoppedEpoch: number) {
    const snapshots = reduceJournal(ctx.sessionManager.getEntries(), rootSessionId);
    const live = this.rt.core.manager
      .listAgents()
      .filter(
        (record) =>
          record.stoppedEpoch === stoppedEpoch &&
          record.status === "stopped" &&
          record.workflowId === undefined &&
          !record.sideConversation &&
          !this.isWorkflowOwned({ options: {}, parentAgentId: record.parentAgentId }, snapshots),
      );
    const saved = [...snapshots.values()].filter((snapshot) => {
      const agent = snapshot.agent;
      if (this.rt.core.manager.getRecord(agent.id) !== undefined) return false;
      if (this.isWorkflowOwned(agent, snapshots)) return false;
      if (agent.stoppedEpoch === stoppedEpoch) return isResumableAfterStop(agent);
      const disposition = startupDisposition(snapshot).kind;
      return disposition === "revive" || disposition === "rearm-wait";
    });
    return { live, saved };
  }

  async resumeAfterReopen(
    ctx: ExtensionContext,
    rootSessionId: string,
    acknowledged: ReadonlySet<string>,
    stoppedEpoch: number,
  ): Promise<void> {
    const generation = this.rt.state.revivalGeneration;
    const targets = this.resumeTargets(ctx, rootSessionId, stoppedEpoch);
    const live = targets.live.filter((record) => acknowledged.has(record.id));
    const saved = targets.saved.filter((snapshot) => acknowledged.has(snapshot.agent.id));
    const prompt = buildInterruptionPrompt({ unclean: false, steers: [], cause: "stop" });
    await Promise.all(
      live.map((record) => this.resumeStoppedRecord(ctx, record, prompt, stoppedEpoch)),
    );
    if (generation !== this.rt.state.revivalGeneration || saved.length === 0) return;
    if (!isAdmissionOpen(rootSessionId)) return;
    await this.rt.core.manager.reviveFromJournal(saved, this.revivalContext(ctx, generation), {
      stoppedEpoch,
    });
  }

  async resumeDormantFromTool(
    ctx: ExtensionContext,
    dormant: JournalAgentSnapshot,
    prompt: string,
    model: string | undefined,
    toolCallId: string,
    workTask: string | undefined,
  ) {
    const id = dormant.id;
    if (this.rt.core.manager.isRevivalPending(id)) {
      return textResult(
        `Agent "${id}" is being revived right now. ${TERMINAL_RESULT_RETRIEVAL_GUIDANCE}`,
      );
    }
    await this.rt.core.manager.refreshResumeProvider(id, model, ctx);
    let resumable: boolean;
    try {
      resumable = this.rt.core.manager.assertResumable(id, model, { dormant: true, ctx });
    } catch (error) {
      if (error instanceof ResumeModelError) {
        return textResult(`Failed to resume agent "${id}": ${error.message}`);
      }
      throw error;
    }
    if (!resumable) {
      return textResult(
        `Agent "${id}" has no saved session to resume (saved status: ${dormant.status}).`,
      );
    }
    const admission = await this.rt.registry.admitReviewRound(
      ctx,
      dormant.type,
      workTask,
      "agent-resume",
    );
    if (admission.kind === "refused") return textResult(admission.message);
    let record: AgentRecord;
    try {
      record = await this.rt.core.manager.resumeDormant(
        id,
        prompt,
        this.revivalContext(ctx, this.rt.state.revivalGeneration),
        {
          model,
          reviewTicket: this.rt.registry.ticketOf(admission),
        },
      );
    } catch (error) {
      if (admission.kind === "admitted")
        await this.rt.registry.reviewRounds.release(admission.ticket);
      return textResult(
        `Failed to resume agent "${id}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    record.toolCallId = toolCallId;
    const isQueued = record.status === "queued";
    const address = record.alias ?? record.handle ?? record.id;
    return textResult(
      `${this.rt.registry.noticeOf(admission)}Agent ${isQueued ? "queued" : "resumed"} in background from its saved session (it was not running: ${dormant.status}).\n` +
        `Agent ID: ${id}\n` +
        `Alias: @${address}\n` +
        `Type: ${record.type}\n` +
        (record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
        (isQueued
          ? `Position: queued (cap ${formatConcurrencyCap(this.rt.core.manager.getMaxConcurrent())})\n`
          : "") +
        `\nYou will be notified when this agent completes.\n` +
        `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it messages.`,
      buildRecordDetails(record, true, true),
    );
  }

  readDormantResult(dormant: JournalAgentSnapshot, verbose: boolean | undefined) {
    if (isDormantRunUnfinished(dormant.status)) {
      return textResult(formatDormantNotRunning(dormant));
    }
    if (dormant.resultConsumed) return errorResult(formatDormantResultConsumed(dormant));
    this.rt.core.manager.markDormantResultConsumed(dormant.id);
    this.rt.notifications.cancelNudge(dormant.id);
    let output =
      `Agent: ${dormant.id}\n` +
      `Type: ${getDisplayName(dormant.type)} | Status: ${dormant.status}${getStatusNote(dormant.status)} | Not running (saved result)\n` +
      `Description: ${dormant.description}\n\n`;
    output +=
      dormant.status === "error"
        ? `Error: ${dormant.error ?? "unknown error"}`
        : (nonEmptyText(dormant.result?.trim()) ??
          nonEmptyText(dormant.error?.trim()) ??
          "No output.");
    if (verbose && dormant.sessionFile !== undefined) {
      output += `\n\nFull conversation: ${dormant.sessionFile}`;
    }
    return textResult(output);
  }

  stopDormantAgent(ref: string, dormant: JournalAgentSnapshot) {
    if (!isDormantRunUnfinished(dormant.status)) {
      return textResult(
        `Agent "${ref}" is not running (status: ${dormant.status}); nothing to stop.` +
          (dormant.resultConsumed ? "" : " Its result is readable once with get_subagent_result."),
      );
    }
    if (this.rt.core.manager.isRevivalPending(dormant.id)) {
      return errorResult(
        `Agent "${ref}" is being revived right now; call stop_subagent again in a moment.`,
      );
    }
    if (this.rt.core.manager.stopDormant(dormant.id) === undefined) {
      return errorResult(`Failed to stop agent ${dormant.id}.`);
    }
    return textResult(
      `Agent ${dormant.id} was not running (saved status: ${dormant.status}). ` +
        "It is now marked stopped and will not be revived. Resume it later with Agent resume if needed.",
    );
  }
}

export function installRevival(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const revival = new RevivalController(pi, rt);
  return {
    journalEligible: revival.journalEligible.bind(revival),
    scheduleRevival: revival.scheduleRevival.bind(revival),
    revivalContext: revival.revivalContext.bind(revival),
    reviveDescendants: revival.reviveDescendants.bind(revival),
    moveUnresumedStop: revival.moveUnresumedStop.bind(revival),
    resumeTargets: revival.resumeTargets.bind(revival),
    resumeAfterReopen: revival.resumeAfterReopen.bind(revival),
    refreshAgentsForSession: revival.refreshAgentsForSession.bind(revival),
    revivalTrackers: revival.revivalTrackers,
    findTopLevelDormant: revival.findTopLevelDormant.bind(revival),
    resumeDormantFromTool: revival.resumeDormantFromTool.bind(revival),
    readDormantResult: revival.readDormantResult.bind(revival),
    stopDormantAgent: revival.stopDormantAgent.bind(revival),
  };
}
