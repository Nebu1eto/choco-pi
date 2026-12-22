import type { ResumeResult } from "../runner/session-execution.ts";
import type { AgentRecord } from "../types.ts";
import { drainQueue } from "./admission-queue.ts";
import { resumeRunnerOptions, hasSession } from "./resume-runner-options.ts";
import {
  detachRun,
  linkParentSignal,
  notifyRunComplete,
  releaseRunPoolSlot,
  runOutputCleanup,
  settleStaleRunIfSuperseded,
  type SettleableRun,
} from "./run-lifecycle.ts";
import type { ManagerState, ResumeOptions, UsageLimitDecision } from "./contracts.ts";
import {
  acquireRunSlot,
  armRunBudgets,
  canParkForReset,
  isSuspendedGeneration,
  modelRefOf,
  occupiesPoolSlot,
  publishTerminal,
  terminalStatusFor,
  transition,
  withUsageLimitNote,
} from "./state.ts";
import { abortOwnedChildren, removeRecord } from "./stop-cancellation.ts";
import { settleSuspendedResume } from "./suspend-revival.ts";
import {
  currentUsageDecision,
  evaluateRunUsageLimit,
  notifyUsageLimit,
  parkForReset,
} from "./usage-limit-park.ts";
import { beginRunUsage, type RunUsageReport } from "./usage-report.ts";
import { recordRunVerdict, recordsVerdict, resultWithVerdict } from "./verdict-recording.ts";
import { finishDeferredWorktree } from "./worktree-lifecycle.ts";

interface BackgroundResume extends SettleableRun {
  options: ResumeOptions;
  providerKey: string;
  runUsage: RunUsageReport;
}

export function startResume(
  mgr: ManagerState,
  id: string,
  record: AgentRecord,
  prompt: string,
  parentSignal: AbortSignal | undefined,
  options: ResumeOptions,
) {
  if (!hasSession(record)) return;

  transition(mgr, record, "running");
  record.startedAt = Date.now();
  const generation = record.resultGeneration ?? 1;
  const providerKey = (record.session.model?.provider ?? "unknown").toLowerCase();
  const runSlot = acquireRunSlot(mgr, id, generation, occupiesPoolSlot(record));
  const runUsage = beginRunUsage(mgr, record);
  mgr.onStart?.(record);

  const abortController = new AbortController();
  record.abortController = abortController;
  const detachParentSignal = linkParentSignal(mgr, record, generation, parentSignal);
  const runBudget = armRunBudgets(mgr, record, generation, options.budgets, abortController);
  const run: BackgroundResume = {
    mgr,
    id,
    record,
    generation,
    runSlot,
    runBudget,
    detachParentSignal,
    staleRunSettled: false,
    currentRunSettled: false,
    options,
    providerKey,
    runUsage,
  };

  try {
    options.onStarted?.();
  } catch {}

  record.promise = mgr.runner
    .resumeAgent(
      record.session,
      prompt,
      resumeRunnerOptions({ ...run, signal: abortController.signal }),
    )
    .then((result) => finishBackgroundResume(run, result))
    .catch((cause: unknown) => failBackgroundResume(run, cause));
}

async function finishBackgroundResume(
  run: BackgroundResume,
  result: ResumeResult,
): Promise<string> {
  const { mgr, record, generation, runBudget } = run;
  const { text } = result;
  try {
    run.runUsage.report();
    if (settledResumeAsSuspended(run)) return text;
    runBudget.controller?.dispose();
    const evaluated = await evaluateResumeUsageLimit(run, result.failure);
    const usageDecision = currentUsageDecision(mgr, record, generation, runBudget, evaluated);
    if (record.resultGeneration !== generation) return text;
    if (settledResumeAsSuspended(run)) return text;
    if (mgr.disposed) {
      settleBackgroundResume(run);
      return text;
    }
    if (usageDecision?.park === true) {
      parkBackgroundResume(run, result, usageDecision);
      return text;
    }
    recordBackgroundOutcome(run, result, usageDecision);
    await finishDeferredWorktree(mgr, record);
    if (record.resultGeneration !== generation) return text;
    const verdictLine = recordsVerdict(mgr, record)
      ? await recordRunVerdict(mgr, record, generation, text, record.status, record.error)
      : undefined;
    if (record.resultGeneration !== generation) return text;
    if (verdictLine !== undefined) {
      record.result = `${record.result ?? ""}\n\n${verdictLine}`;
    }
    publishTerminal(mgr, record);
    if (usageDecision !== undefined) notifyUsageLimit(mgr, record);
    settleBackgroundResume(run);
    return text;
  } finally {
    settleStaleRunIfSuperseded(run);
  }
}

async function failBackgroundResume(run: BackgroundResume, cause: unknown): Promise<string> {
  const { mgr, record, generation } = run;
  try {
    run.runUsage.report();
    if (settledResumeAsSuspended(run)) return "";
    run.runBudget.controller?.dispose();
    if (record.resultGeneration !== generation) return "";
    if (mgr.disposed) {
      settleBackgroundResume(run);
      return "";
    }
    recordFailedBackgroundOutcome(run, cause);
    await finishDeferredWorktree(mgr, record);
    if (record.resultGeneration !== generation) return "";
    const verdictLine = recordsVerdict(mgr, record)
      ? await recordRunVerdict(mgr, record, generation, undefined, record.status, record.error)
      : undefined;
    if (record.resultGeneration !== generation) return "";
    if (verdictLine !== undefined) record.result = resultWithVerdict(record.result, verdictLine);
    publishTerminal(mgr, record);
    settleBackgroundResume(run);
    return "";
  } finally {
    settleStaleRunIfSuperseded(run);
  }
}

function settledResumeAsSuspended(run: BackgroundResume): boolean {
  if (!isSuspendedGeneration(run.mgr, run.record, run.generation)) return false;
  settleSuspendedResume(
    run.mgr,
    run.id,
    run.generation,
    run.runBudget,
    () => {
      detachRun(run);
    },
    () => {
      releaseRunPoolSlot(run);
      run.currentRunSettled = true;
    },
  );
  return true;
}

function evaluateResumeUsageLimit(
  run: BackgroundResume,
  failure: string | undefined,
): Promise<UsageLimitDecision | undefined> {
  const { mgr, record, generation } = run;
  const isWakeRun = mgr.wakeRuns.get(run.id) === generation;
  return evaluateRunUsageLimit(
    mgr,
    record,
    generation,
    run.runBudget,
    failure,
    run.providerKey,
    modelRefOf(record.session?.model),
    record.session,
    !isWakeRun && canParkForReset(record),
    isWakeRun ? "exhausted" : "reported",
  );
}

function parkBackgroundResume(
  run: BackgroundResume,
  result: ResumeResult,
  decision: UsageLimitDecision,
): void {
  const { mgr, record, options } = run;
  detachRun(run);
  record.result = result.text;
  record.error = result.failure;
  abortOwnedChildren(mgr, run.id);
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  parkForReset(mgr, record, run.generation, decision, run.providerKey, {
    budgets: options.budgets,
    onToolActivity: options.onToolActivity,
    onAssistantUsage: options.onAssistantUsage,
    onCompaction: options.onCompaction,
  });
  drainQueue(mgr);
}

function recordBackgroundOutcome(
  run: BackgroundResume,
  result: ResumeResult,
  usageDecision: UsageLimitDecision | undefined,
): void {
  const { record, generation } = run;
  if (record.status !== "stopped") applyBackgroundTerminalStatus(run, result, usageDecision);
  if (usageDecision !== undefined) record.usageLimit = usageDecision.usageLimit;
  adoptCancellationReason(record, generation);
  record.result = result.text;
  record.completedAt ??= Date.now();
}

function applyBackgroundTerminalStatus(
  run: BackgroundResume,
  result: ResumeResult,
  usageDecision: UsageLimitDecision | undefined,
): void {
  const { mgr, record, runBudget } = run;
  const forcedStatus = runBudget.forcedStatus;
  if (forcedStatus !== undefined) {
    transition(mgr, record, forcedStatus);
    record.error = runBudget.forcedReason;
    return;
  }
  transition(mgr, record, terminalStatusFor(result));
  if (!result.failure) return;
  record.error =
    usageDecision === undefined
      ? result.failure
      : withUsageLimitNote(result.failure, usageDecision.usageLimit);
}

function adoptCancellationReason(record: AgentRecord, generation: number): void {
  if (record.cancellation?.generation === generation && record.error === undefined) {
    record.error = record.cancellation.reason;
  }
}

function recordFailedBackgroundOutcome(run: BackgroundResume, cause: unknown): void {
  const { mgr, record, runBudget } = run;
  if (record.status !== "stopped") {
    transition(mgr, record, runBudget.forcedStatus ?? "error");
    record.error =
      runBudget.forcedReason ?? (cause instanceof Error ? cause.message : String(cause));
  }
  adoptCancellationReason(record, run.generation);
  record.completedAt ??= Date.now();
}

function settleBackgroundResume(run: BackgroundResume): void {
  const { mgr, id, record, generation } = run;
  if (mgr.wakeRuns.get(id) === generation) mgr.wakeRuns.delete(id);
  run.runBudget.controller?.dispose();
  detachRun(run);
  runOutputCleanup(record);
  abortOwnedChildren(mgr, id);
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  if (mgr.disposed) {
    removeRecord(mgr, id, record);
    return;
  }
  notifyRunComplete(mgr, record);
  drainQueue(mgr);
}
