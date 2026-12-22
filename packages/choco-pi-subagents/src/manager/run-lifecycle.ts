import type { AgentRecord } from "../types.ts";
import { drainQueue } from "./admission-queue.ts";
import type { ManagerState, RunBudgetState, RunSlot } from "./contracts.ts";
import { releaseRunSlot, requestCancellation, transition } from "./state.ts";
import { abortOwnedChildren } from "./stop-cancellation.ts";

export interface SettleableRun {
  mgr: ManagerState;
  id: string;
  record: AgentRecord;
  generation: number;
  runSlot: RunSlot;
  runBudget: RunBudgetState;
  detachParentSignal: (() => void) | undefined;
  staleRunSettled: boolean;
  currentRunSettled: boolean;
}

export function linkParentSignal(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
  signal: AbortSignal | undefined,
): (() => void) | undefined {
  if (!signal) return undefined;
  const onParentAbort = () => {
    if (
      !requestCancellation(mgr, record, generation, "parent_signal", "Parent run was cancelled.")
    ) {
      return;
    }
    transition(mgr, record, "stopped");
    record.completedAt ??= Date.now();
  };
  if (signal.aborted) onParentAbort();
  else signal.addEventListener("abort", onParentAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onParentAbort);
  };
}

export function detachRun(run: SettleableRun): void {
  run.detachParentSignal?.();
  run.detachParentSignal = undefined;
}

export function releaseRunPoolSlot(run: SettleableRun): void {
  releaseRunSlot(run.mgr, run.id, run.runSlot);
}

export function settleStaleRunIfSuperseded(run: SettleableRun): void {
  if (run.currentRunSettled || run.record.resultGeneration === run.generation) return;
  if (run.staleRunSettled) return;
  run.staleRunSettled = true;
  run.runBudget.controller?.dispose();
  detachRun(run);
  abortOwnedChildren(run.mgr, run.id);
  releaseRunPoolSlot(run);
  drainQueue(run.mgr);
}

export function runOutputCleanup(record: AgentRecord): void {
  if (!record.outputCleanup) return;
  try {
    record.outputCleanup();
  } catch {}
  record.outputCleanup = undefined;
}

export function notifyRunComplete(mgr: ManagerState, record: AgentRecord): void {
  try {
    mgr.onComplete?.(record);
  } catch {}
}
