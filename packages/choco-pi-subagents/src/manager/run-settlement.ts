import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  classifyTerminalFailure,
  recordFailure,
  recordSuccess,
  retryAfterMsFromFailure,
} from "../provider-health.ts";
import type { RunResult } from "../runner/contracts.ts";
import { cleanupWorktree, type WorktreeCleanupResult } from "../worktree.ts";
import { drainQueue } from "./admission-queue.ts";
import { reopenAfterSuccess } from "./provider-recheck.ts";
import type { UsageLimitDecision } from "./contracts.ts";
import type { ModelRef } from "../model-tiers.ts";
import {
  canParkForReset,
  cancellationForGeneration,
  isSuspendedGeneration,
  lastSuccessfulRequestStart,
  markTerminalConsumed,
  modelRefOf,
  publishTerminal,
  removeHookWorktree,
  terminalStatusFor,
  transition,
  withUsageLimitNote,
} from "./state.ts";
import { abortOwnedChildren, removeRecord } from "./stop-cancellation.ts";
import {
  currentUsageDecision,
  evaluateRunUsageLimit,
  notifyUsageLimit,
  parkForReset,
} from "./usage-limit-park.ts";
import { recordRunVerdict, recordsVerdict, resultWithVerdict } from "./verdict-recording.ts";
import {
  cleanupRecordWorktree,
  keptWorktreeNotice,
  worktreeDispositionFor,
} from "./worktree-lifecycle.ts";
import {
  detachRun,
  notifyRunComplete,
  releaseRunPoolSlot,
  runOutputCleanup,
  settleStaleRunIfSuperseded,
} from "./run-lifecycle.ts";
import { settleSuspendedRun, type SpawnRun } from "./spawn-run.ts";
import type { AgentRecord } from "../types.ts";

type RecordWorktree = NonNullable<AgentRecord["worktree"]>;

type TerminalStatus = AgentRecord["status"];

export async function finishRun(run: SpawnRun, result: RunResult): Promise<string> {
  const { mgr, record, generation } = run;
  const { responseText, session, failure } = result;
  try {
    closeRunAccounting(run);
    if (settledAsSuspended(run, session)) return responseText;
    run.runBudget.controller?.dispose();
    const evaluated = result.aborted ? undefined : await evaluateUsageLimitFor(run, result);
    const usageDecision = currentUsageDecision(mgr, record, generation, run.runBudget, evaluated);
    if (settledAsSuspended(run, session)) return responseText;
    if (usageDecision?.park === true) {
      parkFinishedRun(run, result, usageDecision);
      return responseText;
    }
    let finalResult = responseText;
    const terminalStatus = terminalStatusFor(result);
    detachRun(run);
    runOutputCleanup(record);
    const worktree = record.worktree;
    if (worktree) {
      const wtResult = await releaseRunWorktree(run, worktree);
      if (supersededAfterAwait(run, session)) return responseText;
      record.worktreeResult = wtResult;
      finalResult += worktreeResultNote(run, worktree, wtResult);
    }
    const verdictLine = recordsVerdict(mgr, record)
      ? await recordRunVerdict(
          mgr,
          record,
          generation,
          responseText,
          verdictStatus(run, terminalStatus),
          verdictReason(run, failure),
        )
      : undefined;
    if (verdictLine !== undefined) finalResult = `${finalResult}\n\n${verdictLine}`;
    if (supersededAfterAwait(run, session)) return responseText;
    if (mgr.disposed) {
      record.session = session;
      discardDisposedRun(run);
      return responseText;
    }
    recordFinishedOutcome(run, result, terminalStatus, usageDecision, finalResult);
    noteFinishedRunHealth(run, result, usageDecision);
    publishTerminal(mgr, record);
    if (usageDecision !== undefined) notifyUsageLimit(mgr, record);
    deliverTerminal(run);
    return responseText;
  } finally {
    settleStaleRunIfSuperseded(run);
  }
}

export async function failRun(run: SpawnRun, cause: unknown): Promise<string> {
  const { mgr, record, generation } = run;
  try {
    closeRunAccounting(run);
    if (settledAsSuspended(run, undefined)) return "";
    run.runBudget.controller?.dispose();
    const error = cause instanceof Error ? cause.message : String(cause);
    detachRun(run);
    runOutputCleanup(record);
    const worktree = record.worktree;
    if (worktree && (await releaseFailedRunWorktree(run, worktree))) return "";
    const verdictLine = recordsVerdict(mgr, record)
      ? await recordRunVerdict(
          mgr,
          record,
          generation,
          undefined,
          verdictStatus(run, "error"),
          verdictReason(run, error),
        )
      : undefined;
    if (verdictLine !== undefined) record.result = resultWithVerdict(record.result, verdictLine);
    if (supersededAfterAwait(run, undefined)) return "";
    if (mgr.disposed) {
      discardDisposedRun(run);
      return "";
    }
    recordFailedOutcome(run, error);
    publishTerminal(mgr, record);
    deliverTerminal(run);
    return "";
  } finally {
    settleStaleRunIfSuperseded(run);
  }
}

function closeRunAccounting(run: SpawnRun): void {
  run.runUsage.report();
  if (run.mgr.wakeRuns.get(run.id) === run.generation) run.mgr.wakeRuns.delete(run.id);
}

function settledAsSuspended(run: SpawnRun, session: AgentSession | undefined): boolean {
  if (!isSuspendedGeneration(run.mgr, run.record, run.generation)) return false;
  settleSuspendedRun(run, session);
  return true;
}

function supersededAfterAwait(run: SpawnRun, session: AgentSession | undefined): boolean {
  return run.record.resultGeneration !== run.generation || settledAsSuspended(run, session);
}

function sessionModelOf(run: SpawnRun, session: AgentSession | undefined): ModelRef | undefined {
  return modelRefOf(session?.model) ?? run.runModel;
}

function evaluateUsageLimitFor(
  run: SpawnRun,
  { failure, session }: RunResult,
): Promise<UsageLimitDecision | undefined> {
  const { mgr, record, isWakeRun } = run;
  return evaluateRunUsageLimit(
    mgr,
    record,
    run.generation,
    run.runBudget,
    failure,
    run.providerKey,
    sessionModelOf(run, session),
    session ?? record.session,
    !isWakeRun && canParkForReset(record),
    isWakeRun ? "exhausted" : "reported",
  );
}

function parkFinishedRun(run: SpawnRun, result: RunResult, decision: UsageLimitDecision): void {
  const { mgr, id, record } = run;
  const { pi, options } = run.args;
  detachRun(run);
  record.session = result.session;
  record.result = result.responseText;
  record.error = result.failure;
  if (record.worktree !== undefined) {
    mgr.deferredWorktrees.set(id, () =>
      cleanupRecordWorktree(mgr, pi, record, run.baseCwd, run.customCwd, options.description),
    );
  }
  abortOwnedChildren(mgr, id);
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  parkForReset(mgr, record, run.generation, decision, run.providerKey, run.wakeResumeOptions);
  drainQueue(mgr);
}

function releaseRunWorktree(
  run: SpawnRun,
  worktree: RecordWorktree,
): WorktreeCleanupResult | Promise<WorktreeCleanupResult> {
  const disposition = worktreeDispositionFor(run.mgr, run.record, run.generation);
  if (worktree.hookManaged !== true) {
    return cleanupWorktree(run.baseCwd, worktree, run.args.options.description, disposition);
  }
  if (disposition === "retain") return { hasChanges: false, path: worktree.path, retained: true };
  return removeHookWorktree(run.args.pi, worktree.path).then(() => ({ hasChanges: false }));
}

async function releaseFailedRunWorktree(run: SpawnRun, worktree: RecordWorktree): Promise<boolean> {
  try {
    const wtResult = await releaseRunWorktree(run, worktree);
    if (supersededAfterAwait(run, undefined)) return true;
    run.record.worktreeResult = wtResult;
    if (wtResult.retained === true) {
      run.record.result = (run.record.result ?? "") + retainedNoticeFor(run, worktree, wtResult);
    }
  } catch {}
  return false;
}

function retainedNoticeFor(
  run: SpawnRun,
  worktree: RecordWorktree,
  wtResult: WorktreeCleanupResult,
): string {
  return keptWorktreeNotice(
    worktree,
    wtResult,
    cancellationForGeneration(run.record, run.generation)?.cause,
  );
}

function worktreeResultNote(
  run: SpawnRun,
  worktree: RecordWorktree,
  wtResult: WorktreeCleanupResult,
): string {
  if (wtResult.retained === true) return retainedNoticeFor(run, worktree, wtResult);
  if (!wtResult.hasChanges || !wtResult.branch) return "";
  const inRepo = run.customCwd === undefined ? "" : ` in \`${run.baseCwd}\``;
  const runInRepo = run.customCwd === undefined ? "" : ` (run in \`${run.baseCwd}\`)`;
  return `\n\n---\nChanges saved to branch \`${wtResult.branch}\`${inRepo}. Merge with: \`git merge ${wtResult.branch}\`${runInRepo}`;
}

function verdictStatus(run: SpawnRun, terminalStatus: TerminalStatus): string {
  if (run.record.status === "stopped") return "stopped";
  return run.runBudget.forcedStatus ?? terminalStatus;
}

function verdictReason(run: SpawnRun, fallback: string | undefined): string | undefined {
  return (
    run.runBudget.forcedReason ??
    cancellationForGeneration(run.record, run.generation)?.reason ??
    fallback
  );
}

function discardDisposedRun(run: SpawnRun): void {
  abortOwnedChildren(run.mgr, run.id);
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  removeRecord(run.mgr, run.id, run.record);
}

function recordFinishedOutcome(
  run: SpawnRun,
  result: RunResult,
  terminalStatus: TerminalStatus,
  usageDecision: UsageLimitDecision | undefined,
  finalResult: string,
): void {
  const { mgr, record } = run;
  if (record.status !== "stopped") {
    transition(mgr, record, run.runBudget.forcedStatus ?? terminalStatus);
  }
  assignFinishedRunError(run, result.failure, usageDecision);
  if (usageDecision !== undefined) record.usageLimit = usageDecision.usageLimit;
  record.result = finalResult;
  record.session = result.session;
  record.completedAt ??= Date.now();
}

function assignFinishedRunError(
  run: SpawnRun,
  failure: string | undefined,
  usageDecision: UsageLimitDecision | undefined,
): void {
  const { record } = run;
  if (run.runBudget.forcedReason !== undefined) {
    record.error = run.runBudget.forcedReason;
    return;
  }
  if (record.cancellation?.generation === run.generation) {
    record.error = record.cancellation.reason;
    return;
  }
  if (!failure) return;
  record.error =
    usageDecision === undefined ? failure : withUsageLimitNote(failure, usageDecision.usageLimit);
}

function recordFailedOutcome(run: SpawnRun, error: string): void {
  const { mgr, record, runBudget } = run;
  if (record.status !== "stopped") {
    transition(mgr, record, runBudget.forcedStatus ?? "error");
  }
  record.error =
    runBudget.forcedReason ??
    (record.cancellation?.generation === run.generation ? record.cancellation.reason : error);
  record.completedAt ??= Date.now();
  if (!countsTowardProviderHealth(run)) return;
  noteProviderFailure(run.providerKey, error, run.runModel?.id);
}

function countsTowardProviderHealth(run: SpawnRun): boolean {
  return (
    run.record.cancellation?.generation !== run.generation &&
    run.runBudget.forcedStatus === undefined
  );
}

function noteProviderFailure(providerKey: string, failure: string, modelId: string | undefined) {
  const kind = classifyTerminalFailure(failure);
  if (kind) recordFailure(providerKey, kind, retryAfterMsFromFailure(failure), modelId);
}

function noteFinishedRunHealth(
  run: SpawnRun,
  { session, failure, aborted }: RunResult,
  usageDecision: UsageLimitDecision | undefined,
): void {
  if (!countsTowardProviderHealth(run)) return;
  if (failure !== undefined && usageDecision === undefined) {
    noteProviderFailure(run.providerKey, failure, sessionModelOf(run, session)?.id);
    return;
  }
  if (failure !== undefined || aborted) return;
  recordSuccess(run.providerKey, sessionModelOf(run, session)?.id);
  const startedAt = lastSuccessfulRequestStart(session);
  if (startedAt === undefined) return;
  reopenAfterSuccess(
    run.mgr,
    run.mgr.usageScopes.get(run.id)?.owner,
    run.providerKey,
    startedAt,
    sessionModelOf(run, session)?.id,
  );
}

function deliverTerminal(run: SpawnRun): void {
  const { mgr, record } = run;
  abortOwnedChildren(mgr, run.id);
  if (!run.args.options.isBackground) {
    markTerminalConsumed(mgr, record);
    run.currentRunSettled = true;
    notifyRunComplete(mgr, record);
    return;
  }
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  notifyRunComplete(mgr, record);
  drainQueue(mgr);
}
