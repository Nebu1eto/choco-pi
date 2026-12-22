import { stat } from "node:fs/promises";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  buildJournalData,
  usageClassificationOf,
  type JournalAgentSnapshot,
} from "../revival-journal.ts";
import type { AgentRecord } from "../types.ts";
import { isRunningStatus } from "../types.ts";
import {
  REARM_RESET_GRACE_MS,
  SUSPEND_SETTLE_TIMEOUT_MS,
  SUSPEND_REASON,
  type UsageWait,
  type RevivalContext,
  type SuspendSummary,
  type QueuedFinalizer,
  type SuspendPlan,
  type SuspendPlanResult,
  type SpawnArgs,
  type RunBudgetState,
  type SpawnOptions,
  type RevivalIdentity,
  type PreparedRevival,
  type ManagerState,
} from "./contracts.ts";
import { transition, publishTerminal } from "./state.ts";
import {
  applyAdoptedWorktree,
  finishDeferredWorktreeThen,
  cleanupRecordWorktree,
} from "./worktree-lifecycle.ts";
import { accountFor } from "./provider-recheck.ts";
import {
  setRevivals,
  flushJournal,
  journalSinkFor,
  noteJournalFailure,
  writeSuspendedJournal,
  putDormant,
} from "./revival-journal.ts";
import { armUsageWake, armWakeTimer } from "./usage-limit-park.ts";
import { drainQueue } from "./admission-queue.ts";
import { spawnWith } from "./spawn-execution.ts";
import { removeRecord, abortAll } from "./stop-cancellation.ts";

export function finishSuspendedRun(
  mgr: ManagerState,
  record: AgentRecord,
  session: AgentSession | undefined,
): void {
  if (session !== undefined) record.session = session;
  if (record.outputCleanup) {
    try {
      record.outputCleanup();
    } catch {}
    record.outputCleanup = undefined;
  }
  if (mgr.agents.get(record.id) === record) {
    removeRecord(mgr, record.id, record, { suspended: true });
  }
  if (!mgr.disposed) drainQueue(mgr);
}

export function settleSuspendedResume(
  mgr: ManagerState,
  id: string,
  generation: number,
  runBudget: RunBudgetState,
  detach: () => void,
  releaseSlot: () => void,
): void {
  if (mgr.wakeRuns.get(id) === generation) mgr.wakeRuns.delete(id);
  runBudget.controller?.dispose();
  detach();
  releaseSlot();
  const record = mgr.agents.get(id);
  if (record !== undefined) finishSuspendedRun(mgr, record, undefined);
}

export function suspendNow(mgr: ManagerState): SuspendPlanResult {
  mgr.revivalEpoch++;
  flushJournal(mgr);
  const plans = planSuspension(mgr);
  for (const plan of plans) {
    writeSuspendedJournal(
      mgr,
      plan.record,
      plan.status,
      plan.wait,
      mgr.activeWaitByRequester.get(plan.record.id)?.requestId,
    );
  }

  const running: AgentRecord[] = [];
  for (const plan of plans) {
    if (suspendPlannedRecord(mgr, plan)) running.push(plan.record);
  }
  return { suspended: plans.map((plan) => plan.record), running };
}

function planSuspension(mgr: ManagerState): SuspendPlan[] {
  const plans: SuspendPlan[] = [];
  for (const record of mgr.agents.values()) {
    const plan = suspendPlanFor(mgr, record);
    if (plan !== undefined) plans.push(plan);
  }
  return plans;
}

function suspendPlanFor(mgr: ManagerState, record: AgentRecord): SuspendPlan | undefined {
  if (journalSinkFor(mgr, record) === undefined) return undefined;
  const generation = record.resultGeneration ?? 1;
  if (record.cancellation?.generation === generation) return undefined;
  if (record.status === "waiting_for_reset") {
    return { record, status: "waiting_for_reset", wait: mgr.usageWaits.get(record.id) };
  }
  if (record.status === "queued") return queuedSuspendPlan(mgr, record);
  if (isRunningStatus(record.status)) return { record, status: "interrupted" };
  return undefined;
}

function queuedSuspendPlan(mgr: ManagerState, record: AgentRecord): SuspendPlan {
  const queueEntry = mgr.queue.find((entry) => entry.id === record.id);
  if (queueEntry?.wait === undefined) return { record, status: "interrupted", queueEntry };
  return { record, status: "waiting_for_reset", wait: queueEntry.wait, queueEntry };
}

function suspendPlannedRecord(mgr: ManagerState, plan: SuspendPlan): boolean {
  const record = plan.record;
  const generation = record.resultGeneration ?? 1;
  record.cancellation = {
    generation,
    cause: "suspend",
    reason: SUSPEND_REASON,
    requestedAt: Date.now(),
  };
  transition(mgr, record, "interrupted");
  mgr.deferredWorktrees.delete(record.id);
  if (plan.queueEntry !== undefined) {
    const entry = plan.queueEntry;
    mgr.queue = mgr.queue.filter((queued) => queued !== entry);
  }
  const wait = plan.wait ?? mgr.usageWaits.get(record.id);
  disarmUsageWait(mgr, record, wait);
  if (plan.status === "interrupted" && plan.queueEntry === undefined) {
    abortSuspendedRun(mgr, record);
    return true;
  }
  if (mgr.wakeRuns.get(record.id) === generation) mgr.wakeRuns.delete(record.id);
  wait?.release(record.result ?? "");
  removeRecord(mgr, record.id, record, { suspended: true });
  return false;
}

function disarmUsageWait(mgr: ManagerState, record: AgentRecord, wait: UsageWait | undefined) {
  if (wait === undefined) return;
  if (wait.timer !== undefined) clearTimeout(wait.timer);
  wait.timer = undefined;
  mgr.usageWaits.delete(record.id);
}

function abortSuspendedRun(mgr: ManagerState, record: AgentRecord): void {
  const replyWait = mgr.activeWaitByRequester.get(record.id);
  replyWait?.settle({ kind: "cancelled", requestId: replyWait.requestId, cause: "suspend" });
  record.pendingSteers = undefined;
  record.abortController?.abort();
}

export async function suspendAll(mgr: ManagerState): Promise<SuspendSummary> {
  const { suspended, running } = suspendNow(mgr);
  const aborted = abortAll(mgr);
  const settled = new Set<string>();
  const pending = running.map((record) =>
    Promise.resolve(record.promise)
      .catch(() => undefined)
      .then(() => {
        settled.add(record.id);
      }),
  );
  if (pending.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SUSPEND_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.all(pending), bound]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return {
    suspended: suspended.map((record) => record.id),
    unsettled: running.filter((record) => !settled.has(record.id)).map((record) => record.id),
    aborted,
  };
}

export function journalRevivalFailure(
  mgr: ManagerState,
  snapshot: JournalAgentSnapshot,
  reason: string,
): void {
  const sink = mgr.journalSink;
  const failed: JournalAgentSnapshot = {
    ...snapshot,
    status: "error",
    error: reason,
    usageWait: undefined,
    steers: undefined,
  };
  if (sink !== undefined) {
    try {
      sink.append(
        buildJournalData({ rootSessionId: sink.rootSessionId, suspended: false, agent: failed }),
      );
    } catch (err) {
      noteJournalFailure(
        mgr,
        sink,
        snapshot.id,
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }
  putDormant(mgr, failed);
}

export async function fileExists(mgr: ManagerState, path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function directoryExists(mgr: ManagerState, path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export function revivalSpawnOptions(
  mgr: ManagerState,
  prepared: PreparedRevival,
  context: RevivalContext,
): SpawnOptions {
  const snapshot = prepared.snapshot;
  const saved = snapshot.options;
  const callbacks = context.callbacksFor?.(snapshot) ?? {};
  return {
    description: snapshot.description,
    model: prepared.model,
    maxTurns: saved.maxTurns,
    budgets: saved.budgets,
    thinkingLevel: saved.thinkingLevel,
    isolated: saved.isolated,
    inheritContext: prepared.claim === undefined ? saved.inheritContext : false,
    isolation: saved.isolation,
    cwd: saved.cwd,
    configCwd: saved.configCwd,
    isBackground: true,
    readOnly: saved.readOnly,
    maxSubagentDepth: saved.maxSubagentDepth,
    fastModeRequested: saved.fastModeRequested,
    daybreakRequested: saved.daybreakRequested,
    invocation:
      saved.invocation === undefined ? undefined : { ...saved.invocation, runInBackground: true },
    depth: snapshot.depth,
    parentAgentId: snapshot.parentAgentId,
    workflowId: saved.workflowId,
    workflowStepId: saved.workflowStepId,
    rootSessionId: mgr.journalSink?.rootSessionId,
    resumeSessionFile: prepared.claim?.file,
    adoptWorktree: prepared.adopt,
    onToolActivity: callbacks.onToolActivity,
    onTextDelta: callbacks.onTextDelta,
    onSessionCreated: callbacks.onSessionCreated,
    onTurnEnd: callbacks.onTurnEnd,
    onAssistantUsage: callbacks.onAssistantUsage,
    onCompaction: callbacks.onCompaction,
  };
}

export function startPreparedRevival(
  mgr: ManagerState,
  prepared: PreparedRevival,
  context: RevivalContext,
  prompt: string,
): AgentRecord {
  const snapshot = prepared.snapshot;
  const options = revivalSpawnOptions(mgr, prepared, context);
  const identity: RevivalIdentity = {
    id: snapshot.id,
    handle: snapshot.handle,
    alias: snapshot.alias,
    revivals: prepared.revivals,
    steers: prepared.claim === undefined ? prepared.steers : undefined,
    scoped: snapshot.options.scopedModels ?? [],
    outputFile: snapshot.options.outputFile,
    claim: prepared.claim,
    rearm:
      prepared.mode === "rearm" && prepared.claim !== undefined
        ? { snapshot, sessionFile: prepared.claim.file }
        : undefined,
  };
  const id = spawnWith(mgr, context.pi, context.ctx, prepared.type, prompt, options, identity);
  const record = mgr.agents.get(id);
  if (record === undefined) throw new Error(`Revived agent ${id} disappeared while starting.`);
  setRevivals(mgr, id, prepared.revivals);
  try {
    context.onRevived?.(record);
  } catch {}
  return record;
}

export function armRevivedWait(
  mgr: ManagerState,
  record: AgentRecord,
  args: SpawnArgs,
  snapshot: JournalAgentSnapshot,
  sessionFile: string,
): void {
  const saved = snapshot.usageWait;
  if (saved === undefined) throw new Error(`Agent ${record.id} has no journaled usage wait.`);
  const owner = mgr.journalSink?.rootSessionId ?? mgr.usageScopes.get(record.id)?.owner ?? "";
  const classification = usageClassificationOf(saved.classification);
  const providerKey = saved.providerKey.toLowerCase();
  const accountId = accountFor(mgr, owner, providerKey);
  let release: (value: string | PromiseLike<string>) => void = () => undefined;
  const parkedPromise = new Promise<string>((resolve) => {
    release = resolve;
  });
  record.sessionFile = sessionFile;
  mgr.sessionFileConfirmed.add(record.id);
  record.spawnPrompt = undefined;
  record.pendingSteers = undefined;
  record.isBackground = true;
  record.promise = parkedPromise;
  const resetAt = saved.resetAt ?? classification.resetAt;
  record.usageLimit = {
    provider: classification.provider,
    accountId: classification.accountId ?? accountId,
    kind: classification.kind,
    resetAt,
    status: "waiting_for_reset",
    ...(classification.scope !== undefined && { scope: classification.scope }),
  };
  const wait: UsageWait = {
    generation: record.resultGeneration ?? 1,
    owner,
    providerKey,
    accountIds: revivedAccountIds(accountId, classification.accountId),
    classification,
    resumeOptions: {
      budgets: args.options.budgets,
      onToolActivity: args.options.onToolActivity,
      onAssistantUsage: args.options.onAssistantUsage,
      onCompaction: args.options.onCompaction,
    },
    continuation: [...saved.steers],
    parkedPromise,
    release,
    revived: true,
  };
  mgr.usageWaits.set(record.id, wait);
  mgr.revivalArgs.set(record.id, args);
  deferRevivedWorktree(mgr, record, args);
  transition(mgr, record, "waiting_for_reset");
  armRevivedWake(mgr, record, wait, resetAt);
}

function revivedAccountIds(accountId: string, classifiedAccountId: string | undefined): string[] {
  if (classifiedAccountId === undefined || classifiedAccountId === accountId) return [accountId];
  return [accountId, classifiedAccountId];
}

function deferRevivedWorktree(mgr: ManagerState, record: AgentRecord, args: SpawnArgs): void {
  const adopt = args.options.adoptWorktree;
  if (adopt === undefined) return;
  applyAdoptedWorktree(mgr, record, adopt);
  const customCwd = args.options.cwd ?? undefined;
  mgr.deferredWorktrees.set(record.id, () =>
    cleanupRecordWorktree(mgr, args.pi, record, adopt.repo, customCwd, record.description),
  );
}

function armRevivedWake(
  mgr: ManagerState,
  record: AgentRecord,
  wait: UsageWait,
  resetAt: number | undefined,
): void {
  if (resetAt !== undefined && resetAt > Date.now()) {
    armUsageWake(mgr, record, wait, resetAt);
  } else {
    armWakeTimer(mgr, record, wait, REARM_RESET_GRACE_MS);
  }
}

export function startRevivedContinuation(
  mgr: ManagerState,
  id: string,
  record: AgentRecord,
  args: SpawnArgs,
  prompt: string,
  finalize: QueuedFinalizer | undefined,
): void {
  record.abortController = new AbortController();
  const deferredCleanup = mgr.deferredWorktrees.get(id);
  mgr.deferredWorktrees.delete(id);
  try {
    mgr.invokeStartAgent(id, record, {
      ...args,
      prompt,
      options: {
        ...args.options,
        resumeSessionFile: record.sessionFile,
        inheritContext: false,
      },
    });
    mgr.revivalArgs.delete(id);
  } catch (err) {
    if (deferredCleanup !== undefined) mgr.deferredWorktrees.set(id, deferredCleanup);
    transition(mgr, record, "error");
    record.error = err instanceof Error ? err.message : String(err);
    record.completedAt = Date.now();
    if (finalize === undefined) {
      finishDeferredWorktreeThen(mgr, record, () => {
        publishTerminal(mgr, record);
        if (mgr.disposed) return;
        try {
          mgr.onComplete?.(record);
        } catch {}
      });
    } else finalize(true);
  }
}

const RESUMABLE_AFTER_STOP: ReadonlySet<JournalAgentSnapshot["status"]> = new Set([
  "stopped",
  "interrupted",
  "running",
  "queued",
  "waiting_for_reset",
]);

export function isResumableAfterStop(snapshot: JournalAgentSnapshot): boolean {
  return RESUMABLE_AFTER_STOP.has(snapshot.status) && snapshot.options.sideConversation !== true;
}
