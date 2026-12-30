import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  ADMISSION_CLOSED_MESSAGE,
  isAdmissionOpen,
  readStopState,
  requireAdmissionOpen,
} from "@choco-pi/shared/stop-control";
import { setSessionFastMode } from "../fast-mode-bridge.ts";
import { assignHandle, handleBase, resolveWorkflowChildAlias } from "../mention.ts";
import type { ReviewTicket } from "../review-rounds.ts";
import {
  buildInterruptionPrompt,
  CAPPED_REVIVAL_ERROR,
  type JournalAgentSnapshot,
  type JournalRunOptions,
} from "../revival-journal.ts";
import { releaseSessionFile } from "../session-file-ownership.ts";
import type { AgentRecord } from "../types.ts";
import {
  assertResumeProviderOpen,
  queueBackgroundResume,
  resolveDormantModel,
  resumeBlockedByRun,
} from "./admission-queue.ts";
import { startForegroundResume } from "./foreground-resume.ts";
import { resumeRecheck } from "./provider-recheck.ts";
import { hasSession, type SessionRecord } from "./resume-runner-options.ts";
import { getDormant } from "./revival-journal.ts";
import type {
  ManagerState,
  PrepareOutcome,
  PreparedRevival,
  ResumeOptions,
  RevivalContext,
} from "./contracts.ts";
import {
  ownsUnsettledGeneration,
  recordRoot,
  requireReviewAdmission,
  sessionRootOf,
} from "./state.ts";
import { prepareRevival } from "./revival-prepare.ts";
import { startPreparedRevival } from "./suspend-revival.ts";
import { setDaybreak, takenHandles, workflowStepAliasRoot } from "./tree-status.ts";

type VerdictTask = AgentRecord["verdictTask"];

export async function resume(
  mgr: ManagerState,
  id: string,
  prompt: string,
  signal?: AbortSignal,
  options?: ResumeOptions,
): Promise<AgentRecord | undefined> {
  const recheck = resumeRecheck(mgr, id, options?.model, undefined);
  if (recheck !== undefined) await recheck;
  const record = mgr.agents.get(id);
  if (!hasSession(record)) return undefined;
  requireAdmissionOpen(recordRoot(mgr, record));
  const verdictTask = requireReviewAdmission(record.type, options?.reviewTicket);

  if (resumeBlockedByRun(mgr, id, record)) return undefined;

  const switchTo = modelSwitchTarget(record.session, options?.model);
  if (switchTo !== undefined && !(await switchResumeModel(mgr, id, record, switchTo))) {
    return undefined;
  }
  reopenForResume(mgr, id, record);
  applyResumeRequest(mgr, id, record, options, verdictTask);

  if (options?.isBackground) {
    queueBackgroundResume(mgr, id, record, prompt, signal, options);
    return record;
  }
  return startForegroundResume(mgr, id, record, prompt, signal, options);
}

export function resumeStopped(
  mgr: ManagerState,
  record: AgentRecord,
  stoppedEpoch: number,
  prompt: string,
  reviewTicket: ReviewTicket | undefined,
): Promise<AgentRecord | undefined> {
  const isCurrent = () => record.status === "stopped" && record.stoppedEpoch === stoppedEpoch;
  return resumeCurrent(mgr, record, isCurrent, prompt, reviewTicket);
}

export async function resumeCurrent(
  mgr: ManagerState,
  record: AgentRecord,
  isCurrent: () => boolean,
  prompt: string,
  reviewTicket: ReviewTicket | undefined,
): Promise<AgentRecord | undefined> {
  const recheck = resumeRecheck(mgr, record.id, undefined, undefined);
  if (recheck !== undefined) await recheck;
  if (mgr.agents.get(record.id) !== record || !hasSession(record)) return undefined;
  if (!isCurrent()) return undefined;
  assertResumeProviderOpen(mgr, record.id, record.session);
  return resume(mgr, record.id, prompt, undefined, {
    isBackground: true,
    reviewTicket,
    preserveWorkflow: true,
  });
}

function modelSwitchTarget(session: AgentSession, model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const current = session.model;
  const sameModel = current !== undefined && model === `${current.provider}/${current.id}`;
  return sameModel ? undefined : model;
}

async function switchResumeModel(
  mgr: ManagerState,
  id: string,
  record: SessionRecord,
  model: string,
): Promise<boolean> {
  const session = record.session;
  const generation = record.resultGeneration;
  mgr.resumeReservations.add(id);
  try {
    await mgr.invokeApplyResumeModel(record, session, model);
  } finally {
    mgr.resumeReservations.delete(id);
  }
  if (
    mgr.disposed ||
    mgr.agents.get(id) !== record ||
    record.session !== session ||
    record.resultGeneration !== generation ||
    ownsUnsettledGeneration(record)
  ) {
    return false;
  }
  requireAdmissionOpen(recordRoot(mgr, record));
  recordCallerModel(record, session, model);
  return true;
}

function recordCallerModel(record: AgentRecord, session: AgentSession, model: string): void {
  if (record.modelProvenance === undefined) return;
  const switched = session.model;
  record.modelProvenance = {
    ...record.modelProvenance,
    model: switched ? `${switched.provider}/${switched.id}` : model,
    source: "caller",
    thinking: session.thinkingLevel ?? record.modelProvenance.thinking,
  };
}

function reopenForResume(mgr: ManagerState, id: string, record: SessionRecord): void {
  assertResumeProviderOpen(mgr, id, record.session);
  const resumeRoot = recordRoot(mgr, record);
  requireAdmissionOpen(resumeRoot);
  if (resumeRoot !== undefined) record.admissionEpoch = readStopState(resumeRoot).epoch;
  record.usageLimit = undefined;
  mgr.wakeRuns.delete(id);
}

function applyResumeRequest(
  mgr: ManagerState,
  id: string,
  record: SessionRecord,
  options: ResumeOptions | undefined,
  verdictTask: VerdictTask,
): void {
  if (options?.preserveWorkflow !== true) detachWorkflowFromRecord(record);
  if (options?.name !== undefined) renameForResume(mgr, record, options.name);
  if (options?.fastModeRequested !== undefined) {
    requestResumeFastMode(record, options.fastModeRequested);
  }
  if (options?.daybreakRequested !== undefined) {
    setDaybreak(mgr, id, options.daybreakRequested);
  }
  if (verdictTask !== undefined) record.verdictTask = verdictTask;
}

function detachWorkflowOptions(options: JournalRunOptions): JournalRunOptions {
  if (options.workflowId === undefined && options.workflowStepId === undefined) return options;
  return { ...options, workflowId: undefined, workflowStepId: undefined };
}

function detachWorkflowFromRecord(record: AgentRecord): void {
  record.workflowId = undefined;
  record.workflowStepId = undefined;
  if (record.runOptions !== undefined) {
    record.runOptions = detachWorkflowOptions(record.runOptions);
  }
}

function renameForResume(mgr: ManagerState, record: AgentRecord, name: string): void {
  const previousAlias = record.alias;
  const workflowStepRoot = workflowStepAliasRoot(mgr, record.parentAgentId);
  const taken = takenHandles(mgr, record.parentAgentId, record);
  const nextAlias =
    workflowStepRoot !== undefined
      ? resolveWorkflowChildAlias(workflowStepRoot, name, taken)
      : assignHandle(handleBase(name), taken);
  const ownTombstone = record.handle ? mgr.tombstones.get(record.handle) : undefined;
  if (
    ownTombstone?.id === record.id &&
    ownTombstone.handle === record.handle &&
    ownTombstone.alias === previousAlias
  ) {
    ownTombstone.alias = nextAlias;
  }
  record.alias = nextAlias;
}

function requestResumeFastMode(record: SessionRecord, requested: boolean): void {
  record.fastModeRequested = requested;
  record.fastModeSource = "explicit";
  record.fastModeRevision = (record.fastModeRevision ?? 0) + 1;
  const state = setSessionFastMode(record.session.sessionManager?.getSessionId?.(), requested);
  if (state) record.fastModeRevision = state.revision;
}

export function canResumeDormant(mgr: ManagerState, id: string): boolean {
  if (mgr.disposed || mgr.agents.has(id) || mgr.revivalReservations.has(id)) return false;
  return getDormant(mgr, id)?.sessionFile !== undefined;
}

export async function resumeDormant(
  mgr: ManagerState,
  id: string,
  prompt: string,
  context: RevivalContext,
  options?: {
    model?: string;
    reviewTicket?: ReviewTicket;
    signal?: AbortSignal;
    preserveWorkflow?: boolean;
  },
): Promise<AgentRecord> {
  const recheck = resumeRecheck(mgr, id, options?.model, context.ctx);
  if (recheck !== undefined) await recheck;
  const saved = requireResumableDormant(mgr, id);
  const dormantRoot = mgr.journalSink?.rootSessionId ?? sessionRootOf(context.ctx);
  requireAdmissionOpen(dormantRoot);
  const verdictTask = requireReviewAdmission(saved.type, options?.reviewTicket);
  const snapshot = dormantSnapshotFor(
    mgr,
    saved,
    options?.model,
    context,
    options?.preserveWorkflow === true,
  );
  const isCurrent = revivalCurrencyCheck(mgr);
  mgr.revivalReservations.add(id);
  try {
    const outcome = await prepareRevival(mgr, snapshot, "resume", undefined, 0, context, isCurrent);
    const item = preparedRevivalOf(outcome);
    requireStillDormant(mgr, id, item, dormantRoot, options?.signal);
    return startDormantResume(
      mgr,
      item,
      context,
      dormantPrompt(snapshot, item, prompt),
      verdictTask,
    );
  } finally {
    mgr.revivalReservations.delete(id);
  }
}

function requireResumableDormant(mgr: ManagerState, id: string): JournalAgentSnapshot {
  if (mgr.disposed) throw new Error("The subagent manager is shut down.");
  if (mgr.agents.has(id) || mgr.revivalReservations.has(id)) {
    throw new Error(`Agent ${id} is live; resume it directly.`);
  }
  const saved = getDormant(mgr, id);
  if (saved === undefined) throw new Error(`No saved agent ${id} in this session.`);
  return saved;
}

function dormantSnapshotFor(
  mgr: ManagerState,
  saved: JournalAgentSnapshot,
  model: string | undefined,
  context: RevivalContext,
  preserveWorkflow: boolean,
): JournalAgentSnapshot {
  const base = preserveWorkflow
    ? saved
    : { ...saved, options: detachWorkflowOptions(saved.options) };
  if (model === undefined) return base;
  const switched = resolveDormantModel(mgr, base, model, context.ctx);
  if (switched === undefined) return base;
  return { ...base, model: { provider: switched.provider, id: switched.id } };
}

function revivalCurrencyCheck(mgr: ManagerState): () => boolean {
  const sink = mgr.journalSink;
  const epoch = mgr.revivalEpoch;
  return () => !mgr.disposed && mgr.revivalEpoch === epoch && mgr.journalSink === sink;
}

function preparedRevivalOf(outcome: PrepareOutcome): PreparedRevival {
  if (outcome.kind === "stale") {
    throw new Error("Resume cancelled: the session changed or shut down.");
  }
  if (outcome.kind === "failed") throw new Error(outcome.reason);
  return outcome.prepared;
}

function releasePreparedClaim(item: PreparedRevival): void {
  if (item.claim !== undefined) releaseSessionFile(item.claim.file, item.claim.token);
}

function requireStillDormant(
  mgr: ManagerState,
  id: string,
  item: PreparedRevival,
  dormantRoot: string | undefined,
  signal: AbortSignal | undefined,
): void {
  if (signal?.aborted === true) {
    releasePreparedClaim(item);
    throw new Error("Resume cancelled before it started.");
  }
  if (mgr.agents.has(id)) {
    releasePreparedClaim(item);
    throw new Error(`Agent ${id} became live while resuming.`);
  }
  if (!isAdmissionOpen(dormantRoot)) {
    releasePreparedClaim(item);
    throw new Error(ADMISSION_CLOSED_MESSAGE);
  }
}

function dormantPrompt(snapshot: JournalAgentSnapshot, item: PreparedRevival, prompt: string) {
  if (snapshot.status !== "interrupted" && snapshot.error !== CAPPED_REVIVAL_ERROR) return prompt;
  const interruption = buildInterruptionPrompt({
    unclean: undefined,
    steers: item.steers,
    interruptedReplyRequestId: snapshot.interruptedReplyRequestId,
  });
  return `${interruption}\n\n${prompt}`;
}

function startDormantResume(
  mgr: ManagerState,
  item: PreparedRevival,
  context: RevivalContext,
  prompt: string,
  verdictTask: VerdictTask,
): AgentRecord {
  try {
    const revived = startPreparedRevival(mgr, item, context, prompt);
    if (verdictTask !== undefined) revived.verdictTask = verdictTask;
    return revived;
  } catch (err) {
    releasePreparedClaim(item);
    throw err;
  }
}
