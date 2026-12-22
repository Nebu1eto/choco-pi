import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { beginResultGeneration } from "../result-read.ts";
import type { ResumeResult } from "../runner/session-execution.ts";
import type { AgentRecord } from "../types.ts";
import type {
  ManagerState,
  ResumeOptions,
  RunBudgetState,
  UsageLimitDecision,
} from "./contracts.ts";
import {
  armRunBudgets,
  canParkForReset,
  cancellationForGeneration,
  isSuspendedGeneration,
  markTerminalConsumed,
  modelRefOf,
  requestCancellation,
  terminalStatusFor,
  transition,
  withUsageLimitNote,
} from "./state.ts";
import { resumeRunnerOptions, type SessionRecord } from "./resume-runner-options.ts";
import { abortOwnedChildren, removeRecord } from "./stop-cancellation.ts";
import { finishSuspendedRun } from "./suspend-revival.ts";
import {
  currentUsageDecision,
  evaluateRunUsageLimit,
  notifyUsageLimit,
  parkForReset,
} from "./usage-limit-park.ts";
import { beginRunUsage, type RunUsageReport } from "./usage-report.ts";
import { recordRunVerdict, recordsVerdict, resultWithVerdict } from "./verdict-recording.ts";

interface ForegroundResume {
  mgr: ManagerState;
  id: string;
  record: AgentRecord;
  session: AgentSession;
  prompt: string;
  options: ResumeOptions | undefined;
  generation: number;
  abortController: AbortController;
  runBudget: RunBudgetState;
  providerKey: string;
  runUsage: RunUsageReport;
}

type Cancellation = ReturnType<typeof cancellationForGeneration>;

export function startForegroundResume(
  mgr: ManagerState,
  id: string,
  record: SessionRecord,
  prompt: string,
  signal: AbortSignal | undefined,
  options: ResumeOptions | undefined,
): Promise<AgentRecord> {
  const generation = beginForegroundGeneration(mgr, record);
  const abortController = new AbortController();
  record.abortController = abortController;
  const onParentAbort = () =>
    requestCancellation(
      mgr,
      record,
      generation,
      "parent_signal",
      "Parent run was cancelled.",
      abortController,
    );
  if (signal?.aborted) onParentAbort();
  else signal?.addEventListener("abort", onParentAbort, { once: true });
  const runBudget = armRunBudgets(mgr, record, generation, options?.budgets, abortController);
  const session = record.session;
  const run: ForegroundResume = {
    mgr,
    id,
    record,
    session,
    prompt,
    options,
    generation,
    abortController,
    runBudget,
    providerKey: (session.model?.provider ?? "unknown").toLowerCase(),
    runUsage: beginRunUsage(mgr, record),
  };
  const resumePromise = runForegroundResume(run, () => {
    signal?.removeEventListener("abort", onParentAbort);
  });
  record.promise = resumePromise.then((settledRecord) => settledRecord.result ?? "");
  return resumePromise;
}

function beginForegroundGeneration(mgr: ManagerState, record: AgentRecord): number {
  const generation = beginResultGeneration(record);
  record.stoppedByUser = undefined;
  record.stoppedEpoch = undefined;
  transition(mgr, record, "running");
  record.startedAt = Date.now();
  record.completedAt = undefined;
  record.result = undefined;
  record.error = undefined;
  record.cancellation = undefined;
  return generation;
}

async function runForegroundResume(
  run: ForegroundResume,
  detachParentSignal: () => void,
): Promise<AgentRecord> {
  try {
    const result = await run.mgr.runner.resumeAgent(
      run.session,
      run.prompt,
      resumeRunnerOptions({ ...run, signal: run.abortController.signal }),
    );
    if (!(await settleForegroundResult(run, result))) return run.record;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!(await settleForegroundFailure(run, message))) return run.record;
  } finally {
    run.runBudget.controller?.dispose();
    detachParentSignal();
  }

  abortOwnedChildren(run.mgr, run.id);

  return run.record;
}

function finishedAsSuspended(run: ForegroundResume): boolean {
  if (!isSuspendedGeneration(run.mgr, run.record, run.generation)) return false;
  finishSuspendedRun(run.mgr, run.record, undefined);
  return true;
}

function abandonedForeground(run: ForegroundResume): boolean {
  if (run.record.resultGeneration !== run.generation) return true;
  if (finishedAsSuspended(run)) return true;
  if (!run.mgr.disposed) return false;
  abortOwnedChildren(run.mgr, run.id);
  removeRecord(run.mgr, run.id, run.record);
  return true;
}

function resumeOutcomeStatus(
  run: ForegroundResume,
  cancellation: Cancellation,
  result: ResumeResult,
): AgentRecord["status"] {
  return run.runBudget.forcedStatus ?? (cancellation ? "stopped" : terminalStatusFor(result));
}

async function settleForegroundResult(
  run: ForegroundResume,
  result: ResumeResult,
): Promise<boolean> {
  const { mgr, record, generation, runBudget, session } = run;
  run.runUsage.report();
  if (finishedAsSuspended(run)) return false;
  const evaluated = await evaluateRunUsageLimit(
    mgr,
    record,
    generation,
    runBudget,
    result.failure,
    run.providerKey,
    modelRefOf(session.model),
    session,
    canParkForReset(record),
    "reported",
  );
  const usageDecision = currentUsageDecision(mgr, record, generation, runBudget, evaluated);
  if (abandonedForeground(run)) return false;
  if (usageDecision?.park === true) {
    parkForegroundResume(run, result, usageDecision);
    return false;
  }
  const settling = cancellationForGeneration(record, generation);
  const verdictLine = recordsVerdict(mgr, record)
    ? await recordRunVerdict(
        mgr,
        record,
        generation,
        result.text,
        resumeOutcomeStatus(run, settling, result),
        runBudget.forcedReason ?? settling?.reason ?? result.failure,
      )
    : undefined;
  if (abandonedForeground(run)) return false;
  completeForegroundResume(run, result, usageDecision, verdictLine);
  return true;
}

function parkForegroundResume(
  run: ForegroundResume,
  result: ResumeResult,
  decision: UsageLimitDecision,
): void {
  const { mgr, record } = run;
  record.result = result.text;
  record.error = result.failure;
  abortOwnedChildren(mgr, run.id);
  parkForReset(mgr, record, run.generation, decision, run.providerKey, {
    budgets: run.options?.budgets,
  });
}

function completeForegroundResume(
  run: ForegroundResume,
  result: ResumeResult,
  usageDecision: UsageLimitDecision | undefined,
  verdictLine: string | undefined,
): void {
  const { mgr, record } = run;
  const cancellation = cancellationForGeneration(record, run.generation);
  transition(mgr, record, resumeOutcomeStatus(run, cancellation, result));
  assignForegroundError(run, result.failure, usageDecision, cancellation);
  if (usageDecision !== undefined) record.usageLimit = usageDecision.usageLimit;
  record.result = verdictLine === undefined ? result.text : `${result.text}\n\n${verdictLine}`;
  record.completedAt = Date.now();
  markTerminalConsumed(mgr, record);
  if (usageDecision !== undefined) notifyUsageLimit(mgr, record);
}

function assignForegroundError(
  run: ForegroundResume,
  failure: string | undefined,
  usageDecision: UsageLimitDecision | undefined,
  cancellation: Cancellation,
): void {
  const { record, runBudget } = run;
  if (cancellation) {
    record.error = cancellation.reason;
  }
  if (runBudget.forcedReason !== undefined) {
    record.error = runBudget.forcedReason;
    return;
  }
  if (!failure) return;
  record.error =
    usageDecision === undefined ? failure : withUsageLimitNote(failure, usageDecision.usageLimit);
}

async function settleForegroundFailure(run: ForegroundResume, message: string): Promise<boolean> {
  const { mgr, record, generation, runBudget } = run;
  run.runUsage.report();
  if (abandonedForeground(run)) return false;
  const caught = cancellationForGeneration(record, generation);
  const verdictLine = recordsVerdict(mgr, record)
    ? await recordRunVerdict(
        mgr,
        record,
        generation,
        undefined,
        runBudget.forcedStatus ?? (caught ? "stopped" : "error"),
        runBudget.forcedReason ?? caught?.reason ?? message,
      )
    : undefined;
  if (abandonedForeground(run)) return false;
  const cancellation = cancellationForGeneration(record, generation);
  transition(mgr, record, runBudget.forcedStatus ?? (cancellation ? "stopped" : "error"));
  record.error = runBudget.forcedReason ?? cancellation?.reason ?? message;
  if (verdictLine !== undefined) record.result = resultWithVerdict(record.result, verdictLine);
  record.completedAt = Date.now();
  markTerminalConsumed(mgr, record);
  return true;
}
