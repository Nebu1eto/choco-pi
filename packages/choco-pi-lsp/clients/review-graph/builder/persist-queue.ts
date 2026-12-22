import { Worker } from "node:worker_threads";
import {
  type ReviewGraphBuildMetadata,
  type ReviewGraphPersistenceMetadata,
} from "../../review-graph-logger.ts";
import type { ReviewGraph } from "../types.ts";
import { reviewGraphBuilderState } from "./state.ts";
import { type PersistedGraphData } from "./persist-load.ts";

export interface PendingPersist {
  cacheDir: string;
  cachePath: string;
  signature: string;
  fileSignatures: Map<string, string>;
  fileHashes?: Map<string, string>;
  graph: ReviewGraph;
  gitStamp?: { headCommit: string; worktreeRoot: string };
  elementCount: number;
  generation: number;
  attemptId: number;
  graphMetadata: ReviewGraphBuildMetadata;
  persistenceMetadata: ReviewGraphPersistenceMetadata;
}

export const _pendingPersist = new Map<string, PendingPersist>();

export const _persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const _persistGenerations = new Map<string, number>();

export const _workerRequests = new Map<number, { key: string; pending: PendingPersist }>();

export const _mainThreadWrites = new Map<number, { key: string; pending: PendingPersist }>();

export const _retiredPersistWorkers = new WeakSet<Worker>();

export interface PendingCheckpointWrite {
  cwd: string;
  generation: number;
  checkpointPath: string;
  stagePath: string;
  nodes: number;
  edges: number;
  processed: number;
  target: number;
}

export const _checkpointGenerations = new Map<string, number>();

export const _checkpointWorkerRequests = new Map<number, PendingCheckpointWrite>();

export function persistedData(pending: PendingPersist): PersistedGraphData {
  return {
    version: pending.graph.version,
    builtAt: pending.graph.builtAt,
    signature: pending.signature,
    fileSignatures: Array.from(pending.fileSignatures.entries()),
    fileHashes: pending.fileHashes ? Array.from(pending.fileHashes.entries()) : undefined,
    nodes: Array.from(pending.graph.nodes.entries()),
    edges: pending.graph.edges,
    coverage: pending.graph.persistCoverage,
    gitStamp: pending.gitStamp,
  };
}

export function persistObservability(
  pending: PendingPersist,
  patch: Partial<ReviewGraphPersistenceMetadata>,
) {
  return {
    graph: pending.graphMetadata,
    persistence: { ...pending.persistenceMetadata, ...patch },
  };
}

let registeredExitHook: (() => void) | undefined;

export function isPersistExitHookRegistered(): boolean {
  return registeredExitHook !== undefined;
}

export function registerPersistExitHook(hook: () => void): void {
  if (registeredExitHook) return;
  registeredExitHook = hook;
  process.once("exit", hook);
}

export function unregisterPersistExitHook(): void {
  if (!registeredExitHook) return;
  process.off("exit", registeredExitHook);
  registeredExitHook = undefined;
}

export function settleReviewGraphPersistQueue(): void {
  if (
    _pendingPersist.size > 0 ||
    _workerRequests.size > 0 ||
    _checkpointWorkerRequests.size > 0 ||
    _mainThreadWrites.size > 0
  ) {
    return;
  }
  unregisterPersistExitHook();
  const worker = reviewGraphBuilderState._persistWorker;
  if (!worker) return;
  reviewGraphBuilderState._persistWorker = undefined;
  _retiredPersistWorkers.add(worker);
  void worker.terminate();
}
