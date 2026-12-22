import { includePropertiesWhen } from "../../optional-properties.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDirAsync } from "../../file-utils.ts";
import { realIsPidAlive } from "../../process-identity.ts";
import { logLatency } from "../../latency-logger.ts";
import { normalizeMapKey } from "../../path-utils.ts";
import {
  logReviewGraph,
  type ReviewGraphBuildMode,
  type ReviewGraphPersistenceMetadata,
} from "../../review-graph-logger.ts";
import { resolveGitIdentityAsync, type GitIdentity } from "../git-identity.ts";
import type { ReviewGraph, ReviewGraphPersistCoverage } from "../types.ts";
import { reviewGraphBuilderState } from "./state.ts";
import { graphLogMetadata } from "./build-info.ts";
import { GRAPH_CACHE_FILENAME } from "./persist-load.ts";
import {
  capGraphForPersist,
  ensurePersistExitHook,
  graphCoverage,
  graphPersistDebounceMs,
  graphPersistMaxElements,
  writePending,
} from "./persist-worker-client.ts";
import {
  _pendingPersist,
  _persistGenerations,
  _persistTimers,
  persistObservability,
  type PendingPersist,
} from "./persist-queue.ts";

const _sweptStageDirs = new Set<string>();
const REVIEW_GRAPH_ARTIFACT_PREFIX = "review-graph.";
const STAGE_PID_PATTERN = /\.stage-(\d+)-/;

function isStaleReviewGraphStageFile(entry: string): boolean {
  if (!entry.startsWith(REVIEW_GRAPH_ARTIFACT_PREFIX)) return false;
  const match = STAGE_PID_PATTERN.exec(entry);
  if (!match) return false;
  const pid = Number(match[1]);
  if (pid === process.pid) return false;
  return !realIsPidAlive(pid);
}

export function sweepStaleStageFiles(cacheDir: string): void {
  if (_sweptStageDirs.has(cacheDir)) return;
  _sweptStageDirs.add(cacheDir);
  fs.readdir(cacheDir, (err, entries) => {
    if (err) return;
    for (const entry of entries) {
      if (!isStaleReviewGraphStageFile(entry)) continue;
      fs.rm(path.join(cacheDir, entry), { force: true }, () => {});
    }
  });
}

export function _resetReviewGraphStageSweepForTests(): void {
  _sweptStageDirs.clear();
}

interface PersistGraphOptions {
  buildId?: number;
  projectSeq?: number;
  seqHint?: boolean;
  mode?: ReviewGraphBuildMode;
  sourceFileCount?: number;
  sourceFilesTruncated?: boolean;
  sourceFilePaths?: Iterable<string>;
}

interface PersistPlan {
  cwd: string;
  persistedGraph: ReviewGraph;
  totalElementCount: number;
  elementCount: number;
  cap: number;
  overCap: boolean;
  sourceWalkPartial: boolean;
}

interface PersistSlot {
  key: string;
  priorGeneration: number | undefined;
  existingPending: PendingPersist | undefined;
  coalesced: boolean;
  generation: number;
  attemptId: number;
}

function graphForPersist(
  cwd: string,
  graph: ReviewGraph,
  cap: number,
  coverage: {
    sourceFileCount: number;
    sourceFilesTruncated?: boolean;
    sourceFilePaths: Iterable<string>;
  },
): ReviewGraph {
  if (graph.nodes.size + graph.edges.length > cap) {
    return capGraphForPersist(cwd, graph, cap, coverage);
  }
  return {
    ...graph,
    persistCoverage: graphCoverage(
      graph,
      cap,
      coverage.sourceFileCount,
      coverage.sourceFilesTruncated,
      coverage.sourceFilePaths,
    ),
  };
}

function reportCappedPersist(plan: PersistPlan, coverage: ReviewGraphPersistCoverage): string {
  const { totalElementCount, elementCount, cap } = plan;
  logLatency({
    type: "phase",
    phase: "review_graph_persist",
    filePath: plan.cwd,
    durationMs: 0,
    metadata: {
      partial: true,
      totalElements: totalElementCount,
      persistedElements: elementCount,
      cap,
    },
  });
  return (
    `persisted partial review graph (${elementCount}/${totalElementCount} elements; ` +
    `${coverage.persistedNodes}/${coverage.totalNodes} nodes, ` +
    `${coverage.persistedEdges}/${coverage.totalEdges} edges; ${cap} cap)`
  );
}

function claimPersistSlot(cwd: string): PersistSlot {
  const key = normalizeMapKey(cwd);
  const priorGeneration = _persistGenerations.get(key);
  const existingPending = _pendingPersist.get(key);
  const existingTimer = _persistTimers.get(key);
  const generation = (priorGeneration ?? 0) + 1;
  const attemptId = ++reviewGraphBuilderState._persistAttemptId;
  const coalesced = existingPending !== undefined || existingTimer !== undefined;
  _persistGenerations.set(key, generation);
  return { key, priorGeneration, existingPending, coalesced, generation, attemptId };
}

function scheduledPersistenceMetadata(slot: PersistSlot): ReviewGraphPersistenceMetadata {
  return {
    generation: slot.generation,
    attemptId: slot.attemptId,
    status: "scheduled",
    ...includePropertiesWhen(!(slot.priorGeneration === undefined), () => ({
      supersededGeneration: slot.priorGeneration,
      coalesced: slot.coalesced,
      reason: slot.coalesced ? "debounced_coalescing" : "in_flight_supersession",
    })),
  };
}

function logSupersededPersist(slot: PersistSlot): void {
  if (!slot.existingPending) return;
  logReviewGraph({
    cwd: slot.key,
    phase: "persist_skipped",
    reason: "superseded",
    observability: persistObservability(slot.existingPending, {
      status: "superseded",
      supersededByGeneration: slot.generation,
      reason: "newer_generation_scheduled",
      workerStarted: false,
      workerCompleted: false,
    }),
  });
}

function logPersistScheduled(plan: PersistPlan, pending: PendingPersist): void {
  const observability = {
    graph: pending.graphMetadata,
    persistence: pending.persistenceMetadata,
  };
  if (plan.overCap || plan.sourceWalkPartial) {
    logReviewGraph({
      cwd: plan.cwd,
      phase: "persist_partial",
      reason: plan.overCap ? "element_cap_exceeded" : "source_walk_entry_budget",
      elements: plan.totalElementCount,
      persistedElements: plan.elementCount,
      cap: plan.cap,
      observability: { ...observability },
    });
  }
  logReviewGraph({
    cwd: plan.cwd,
    phase: "persist_scheduled",
    elements: plan.elementCount,
    cap: plan.cap,
    observability: { ...observability },
  });
}

function armPersistTimer(key: string): void {
  const debounce = graphPersistDebounceMs();
  const existing = _persistTimers.get(key);
  if (existing) clearTimeout(existing);
  if (debounce === 0) {
    writePending(key);
    return;
  }
  const timer = setTimeout(() => {
    writePending(key);
  }, debounce);
  timer.unref?.();
  _persistTimers.set(key, timer);
}

const _persistRequests = new Map<string, number>();

function claimPersistRequest(cwd: string): () => boolean {
  const key = normalizeMapKey(cwd);
  const request = (_persistRequests.get(key) ?? 0) + 1;
  _persistRequests.set(key, request);
  return () => _persistRequests.get(key) === request;
}

interface PersistTarget {
  cacheDir: string;
  cachePath: string;
  gitStamp: GitIdentity | undefined;
}

async function resolvePersistTarget(cwd: string): Promise<PersistTarget> {
  const cacheDir = path.join(await getProjectDataDirAsync(cwd), "cache");
  return {
    cacheDir,
    cachePath: path.join(cacheDir, GRAPH_CACHE_FILENAME),
    gitStamp: await resolveGitIdentityAsync(cwd),
  };
}

interface PersistContent {
  signature: string;
  fileSignatures: Map<string, string>;
  fileHashes: Map<string, string> | undefined;
  options: PersistGraphOptions;
  sourceFileCount: number;
}

function schedulePersist(plan: PersistPlan, content: PersistContent, target: PersistTarget): void {
  const { persistedGraph } = plan;
  sweepStaleStageFiles(target.cacheDir);
  const slot = claimPersistSlot(plan.cwd);
  const pending: PendingPersist = {
    cacheDir: target.cacheDir,
    cachePath: target.cachePath,
    signature: content.signature,
    fileSignatures: content.fileSignatures,
    fileHashes: content.fileHashes,
    graph: persistedGraph,
    gitStamp: target.gitStamp,
    elementCount: plan.elementCount,
    generation: slot.generation,
    attemptId: slot.attemptId,
    graphMetadata: graphLogMetadata(persistedGraph, {
      ...content.options,
      sourceFileCount: content.sourceFileCount,
      sourceFileCountTruncated: persistedGraph.persistCoverage?.sourceFilesTruncated === true,
    }),
    persistenceMetadata: scheduledPersistenceMetadata(slot),
  };
  logSupersededPersist(slot);
  _pendingPersist.set(slot.key, pending);
  logPersistScheduled(plan, pending);
  ensurePersistExitHook();
  armPersistTimer(slot.key);
}

export async function persistGraph(
  cwd: string,
  signature: string,
  fileSignatures: Map<string, string>,
  fileHashes: Map<string, string> | undefined,
  graph: ReviewGraph,
  options: PersistGraphOptions = {},
): Promise<string | undefined> {
  const totalElementCount = graph.nodes.size + graph.edges.length;
  const cap = graphPersistMaxElements();
  const sourceFileCount = options.sourceFileCount ?? fileSignatures.size;
  const persistedGraph = graphForPersist(cwd, graph, cap, {
    sourceFileCount,
    sourceFilesTruncated: options.sourceFilesTruncated,
    sourceFilePaths: options.sourceFilePaths ?? fileSignatures.keys(),
  });
  const plan: PersistPlan = {
    cwd,
    persistedGraph,
    totalElementCount,
    elementCount: persistedGraph.nodes.size + persistedGraph.edges.length,
    cap,
    overCap: totalElementCount > cap,
    sourceWalkPartial: persistedGraph.persistCoverage?.sourceFilesTruncated === true,
  };
  let persistReason: string | undefined;
  if (plan.overCap) {
    const coverage = persistedGraph.persistCoverage;
    if (!coverage) return undefined;
    persistReason = reportCappedPersist(plan, coverage);
  } else if (plan.sourceWalkPartial) {
    persistReason = "persisted partial review graph (source walk entry budget)";
  }
  const isCurrentRequest = claimPersistRequest(cwd);
  const target = await resolvePersistTarget(cwd);
  if (!isCurrentRequest()) return persistReason;
  schedulePersist(
    plan,
    { signature, fileSignatures, fileHashes, options, sourceFileCount },
    target,
  );
  return persistReason;
}
