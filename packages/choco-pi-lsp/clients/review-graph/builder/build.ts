import { includePropertiesWhen } from "../../optional-properties.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { FactStore } from "../../dispatch/fact-store.ts";
import { collectUntrackedIgnoredIds } from "../../git-tracked-ignore.ts";
import { logLatency } from "../../latency-logger.ts";
import { isAtOrAboveHomeDir, normalizeMapKey } from "../../path-utils.ts";
import { logTreeSitterCacheStats } from "../../tree-sitter-logger.ts";
import { logReviewGraph } from "../../review-graph-logger.ts";
import { getSharedTreeSitterClient } from "../../tree-sitter-shared.ts";
import type { ReviewGraph } from "../types.ts";
import { clearReviewGraphFileIr } from "../shared-extraction-ir.ts";
import { reviewGraphBuilderState } from "./state.ts";
import {
  _reviewGraphBuildGateForTests,
  getGraphBuildInfoForGraph,
  graphLogMetadata,
  logCwdWorktreeMismatchOnce,
  seqFastpathEnabled,
  setGraphBuildInfo,
  updateGraphBuildInfo,
  type GraphBuildInfo,
  type GraphSeqHint,
  type SeqFastpathFallback,
} from "./build-info.ts";
import {
  buildReviewGraphCheckpointData,
  deleteReviewGraphCheckpoint,
  graphCheckpointEveryFiles,
  graphCheckpointMinIntervalMs,
  tryResumeFromCheckpoint,
  writeReviewGraphCheckpoint,
  writeReviewGraphCheckpointOnMainThread,
} from "./checkpoint.ts";
import { addFileToGraph, resolveDeferredSymbolEdges } from "./file-update.ts";
import {
  cloneGraph,
  createEmptyGraph,
  sourceSignatureFromMap,
  sourceSignatureMapAsync,
} from "./graph-state.ts";
import { rebuildIndexes } from "./graph-indexes.ts";
import {
  publishReviewGraph,
  reuseGraphForChanges,
  type IncrementalCtx,
  tryIncrementalFromCache,
  trySeqFastpath,
  verifiedCacheFields,
} from "./incremental.ts";
import { upsertChangedSymbols } from "./js-ts-file.ts";
import { loadPersistedGraph, type LoadedPersistedGraph } from "./persist-load.ts";
import { graphCoverage, graphPersistMaxElements } from "./persist-worker-client.ts";
import { persistGraph } from "./persist.ts";
import {
  clearReviewGraphSizeSkip,
  getGraphSourceFiles,
  isReviewGraphSizeNearMiss,
  recordBuildAttempt,
  recordReviewGraphSizeSkip,
} from "./source-files.ts";
import {
  REVIEW_GRAPH_VERSION,
  _buildCache,
  _workspaceGraphCache,
  setWorkspaceGraph,
  touchWorkspaceGraph,
  workspaceCacheEpoch,
  type WorkspaceGraphCacheEntry,
} from "./workspace-cache.ts";

interface GraphBuildRun {
  cwd: string;
  facts: FactStore;
  seqHint: GraphSeqHint | undefined;
  buildId: number | undefined;
  normalizedCwd: string;
  cacheEpoch: number;
  normalizedChanged: string[];
  normalizedChangedSet: Set<string>;
  seqAtBuildStart: number | undefined;
  seqFastpathFallback: SeqFastpathFallback | undefined;
}

interface GraphSources {
  files: string[];
  sourceFileCount: number;
  truncated: boolean;
  maxFileCount: number;
  ignoredIds: ReadonlySet<string> | undefined;
}

interface SignedGraphSources extends GraphSources {
  fileSignatures: Map<string, string>;
  signature: string;
}

interface GraphExtraction {
  graph: ReviewGraph;
  filesToExtract: string[];
  fileHashes: Map<string, string>;
}

interface CheckpointSchedule {
  every: number;
  minIntervalMs: number;
  testStopAfter: number;
  extracted: number;
  sinceCheckpoint: number;
  lastCheckpointMs: number;
}

function upsertChangedFiles(graph: ReviewGraph, facts: FactStore, files: readonly string[]): void {
  for (const file of files) {
    upsertChangedSymbols(graph, facts, file);
  }
}

function skippedUnsafeRootGraph(facts: FactStore, normalizedChanged: string[]): ReviewGraph {
  const graph = createEmptyGraph();
  upsertChangedFiles(graph, facts, normalizedChanged);
  setGraphBuildInfo(graph, {
    reused: false,
    mode: "skipped",
    skipReason: "unsafe_root",
    graphChanged: true,
  });
  return publishReviewGraph(facts, graph);
}

function logGraphSizeSkip(cwd: string, sources: GraphSources): void {
  const { sourceFileCount, maxFileCount } = sources;
  logLatency({
    type: "phase",
    phase: "review_graph_size_skip",
    filePath: cwd,
    durationMs: 0,
    metadata: {
      cwd,
      sourceFileCount,
      maxFileCount,
      sourceFileCountLabel: `more than ${maxFileCount} files`,
      sourceFileCountTruncated: true,
    },
  });
  if (!isReviewGraphSizeNearMiss(sourceFileCount, maxFileCount)) return;
  logLatency({
    type: "phase",
    phase: "review_graph_size_near_miss",
    filePath: cwd,
    durationMs: 0,
    metadata: {
      cwd,
      maxFileCount,
      sourceFileCount,
      sourceFileCountLabel: `more than ${maxFileCount} files`,
      sourceFileCountTruncated: true,
    },
  });
}

function skippedTooManyFilesGraph(run: GraphBuildRun, sources: GraphSources): ReviewGraph {
  const graph = createEmptyGraph();
  graph.version = REVIEW_GRAPH_VERSION;
  graph.builtAt = new Date().toISOString();
  upsertChangedFiles(graph, run.facts, run.normalizedChanged);
  recordReviewGraphSizeSkip(run.cwd, sources.sourceFileCount, sources.maxFileCount);
  logGraphSizeSkip(run.cwd, sources);
  setGraphBuildInfo(graph, {
    reused: false,
    mode: "skipped",
    skipReason: "too_many_files",
    sourceFileCount: sources.sourceFileCount,
    sourceFileCountTruncated: sources.truncated || sources.files.length > sources.maxFileCount,
    maxFileCount: sources.maxFileCount,
    seqFastpathFallback: run.seqFastpathFallback,
    graphChanged: true,
  });
  return publishReviewGraph(run.facts, graph);
}

async function collectGraphSources(
  cwd: string,
  ignoredIdsPromise: Promise<ReadonlySet<string> | undefined>,
): Promise<GraphSources> {
  const collection = await getGraphSourceFiles(cwd);
  return {
    files: collection.files,
    sourceFileCount: collection.sourceFileCount,
    truncated: collection.entryBudgetExceeded,
    ignoredIds: await ignoredIdsPromise,
    maxFileCount: collection.maxFileCount,
  };
}

function incrementalContext(run: GraphBuildRun, sources: SignedGraphSources): IncrementalCtx {
  return {
    cwd: run.cwd,
    buildId: run.buildId,
    seqHint: run.seqHint !== undefined,
    mode: "incremental",
    normalizedCwd: run.normalizedCwd,
    normalizedChanged: run.normalizedChanged,
    fileSignatures: sources.fileSignatures,
    signature: sources.signature,
    facts: run.facts,
    seqAtBuildStart: run.seqAtBuildStart,
    ignoredIds: sources.ignoredIds,
  };
}

function withSeqFastpathFallback(
  run: GraphBuildRun,
  graph: ReviewGraph | undefined,
): ReviewGraph | undefined {
  if (graph) updateGraphBuildInfo(graph, { seqFastpathFallback: run.seqFastpathFallback });
  return graph;
}

function reuseMemoryCachedGraph(
  run: GraphBuildRun,
  memCached: WorkspaceGraphCacheEntry,
): ReviewGraph {
  touchWorkspaceGraph(run.normalizedCwd);
  const graph = reuseGraphForChanges(memCached.graph, run.facts, run.normalizedChanged);
  Object.assign(memCached, verifiedCacheFields(run.seqAtBuildStart));
  const generation = (memCached.buildGeneration ??=
    ++reviewGraphBuilderState._graphGenerationCounter);
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "cached",
    seqFastpathFallback: run.seqFastpathFallback,
    graphChanged: false,
  });
  graph.buildGeneration = generation;
  return publishReviewGraph(run.facts, graph);
}

async function fromMemoryCache(
  run: GraphBuildRun,
  sources: SignedGraphSources,
): Promise<ReviewGraph | undefined> {
  const memCached = sources.truncated ? undefined : _workspaceGraphCache.get(run.normalizedCwd);
  if (!memCached || memCached.graph.persistCoverage?.partial) return undefined;
  if (memCached.signature === sources.signature) return reuseMemoryCachedGraph(run, memCached);
  const incremental = await tryIncrementalFromCache(memCached, {
    ...incrementalContext(run, sources),
    cacheEpoch: run.cacheEpoch,
  });
  return withSeqFastpathFallback(run, incremental);
}

function reuseDiskCachedGraph(
  run: GraphBuildRun,
  sources: SignedGraphSources,
  diskCached: LoadedPersistedGraph,
): ReviewGraph {
  const graph = reuseGraphForChanges(diskCached.graph, run.facts, run.normalizedChanged);
  const generation = ++reviewGraphBuilderState._graphGenerationCounter;
  setWorkspaceGraph(
    run.normalizedCwd,
    {
      signature: sources.signature,
      fileSignatures: new Map(sources.fileSignatures),
      fileHashes: diskCached.fileHashes,
      graph: cloneGraph(diskCached.graph),
      buildGeneration: generation,
      ...verifiedCacheFields(run.seqAtBuildStart),
    },
    run.cacheEpoch,
  );
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "cached",
    seqFastpathFallback: run.seqFastpathFallback,
    graphChanged: false,
  });
  graph.buildGeneration = generation;
  return publishReviewGraph(run.facts, graph);
}

async function fromDiskCache(
  run: GraphBuildRun,
  sources: SignedGraphSources,
): Promise<ReviewGraph | undefined> {
  const diskCached = sources.truncated ? null : await loadPersistedGraph(run.cwd);
  if (!diskCached) return undefined;
  if (diskCached.signature === sources.signature) {
    return reuseDiskCachedGraph(run, sources, diskCached);
  }
  const incremental = await tryIncrementalFromCache(
    {
      signature: diskCached.signature,
      fileSignatures: diskCached.fileSignatures,
      fileHashes: diskCached.fileHashes,
      graph: diskCached.graph,
    },
    incrementalContext(run, sources),
  );
  return withSeqFastpathFallback(run, incremental);
}

async function readSourceForGraph(
  file: string,
  fileHashes: Map<string, string>,
): Promise<string | null> {
  try {
    const bytes = await readFile(file);
    const content = bytes.toString("utf-8");
    fileHashes.set(file, createHash("sha256").update(bytes).digest("hex"));
    return content;
  } catch {
    fileHashes.set(file, "missing");
    return null;
  }
}

function createCheckpointSchedule(): CheckpointSchedule {
  return {
    every: graphCheckpointEveryFiles(),
    minIntervalMs: graphCheckpointMinIntervalMs(),
    testStopAfter: Number(process.env.CHOCO_PI_LSP_GRAPH_CHECKPOINT_TEST_STOP_AFTER),
    extracted: 0,
    sinceCheckpoint: 0,
    lastCheckpointMs: Date.now(),
  };
}

function reachedCheckpointTestStop(schedule: CheckpointSchedule): boolean {
  const { testStopAfter } = schedule;
  return Number.isFinite(testStopAfter) && testStopAfter > 0 && schedule.extracted >= testStopAfter;
}

async function abortAtCheckpointTestStop(
  cwd: string,
  sources: GraphSources,
  extraction: GraphExtraction,
): Promise<never> {
  const { graph, fileHashes } = extraction;
  await writeReviewGraphCheckpointOnMainThread(
    cwd,
    await buildReviewGraphCheckpointData(
      cwd,
      graph,
      fileHashes,
      sources.files.length,
      sources.ignoredIds,
    ),
    {
      nodes: graph.nodes.size,
      edges: graph.edges.length,
      processed: fileHashes.size,
      target: sources.files.length,
    },
    undefined,
  );
  throw new Error("__review_graph_checkpoint_test_abort__");
}

async function writeCheckpointWhenDue(
  cwd: string,
  sources: GraphSources,
  extraction: GraphExtraction,
  schedule: CheckpointSchedule,
): Promise<void> {
  const remainingAfter = extraction.filesToExtract.length - schedule.extracted;
  if (
    schedule.sinceCheckpoint < schedule.every ||
    remainingAfter < schedule.every ||
    Date.now() - schedule.lastCheckpointMs < schedule.minIntervalMs
  ) {
    return;
  }
  await writeReviewGraphCheckpoint(
    cwd,
    extraction.graph,
    extraction.fileHashes,
    sources.files.length,
    sources.ignoredIds,
  );
  schedule.sinceCheckpoint = 0;
  schedule.lastCheckpointMs = Date.now();
}

async function extractSourceFiles(
  run: GraphBuildRun,
  sources: GraphSources,
  extraction: GraphExtraction,
  schedule: CheckpointSchedule,
): Promise<void> {
  const { graph } = extraction;
  for (const file of extraction.filesToExtract) {
    const content = await readSourceForGraph(file, extraction.fileHashes);
    await addFileToGraph(graph, run.cwd, file, run.facts, sources.ignoredIds, content);
    if (run.normalizedChangedSet.has(file)) {
      upsertChangedSymbols(graph, run.facts, file);
    }
    schedule.extracted++;
    schedule.sinceCheckpoint++;
    if (reachedCheckpointTestStop(schedule))
      await abortAtCheckpointTestStop(run.cwd, sources, extraction);
    await writeCheckpointWhenDue(run.cwd, sources, extraction, schedule);
  }
}

async function extractWithParseCacheStats(
  run: GraphBuildRun,
  sources: GraphSources,
  extraction: GraphExtraction,
): Promise<void> {
  const treeSitterClient = getSharedTreeSitterClient();
  const extractionStartedAt = Date.now();
  const schedule = createCheckpointSchedule();
  const extractAndDrainIr = async (): Promise<void> => {
    try {
      await extractSourceFiles(run, sources, extraction, schedule);
    } finally {
      clearReviewGraphFileIr(run.cwd);
    }
  };
  if (!treeSitterClient) {
    await extractAndDrainIr();
    return;
  }
  await treeSitterClient.withParseCacheMeasurement(extractAndDrainIr, (stats) => {
    logTreeSitterCacheStats({
      scope: "review_graph_full",
      filePath: run.cwd,
      fileCount: sources.files.length,
      durationMs: Date.now() - extractionStartedAt,
      stats,
    });
  });
}

async function finalizeFullGraph(
  run: GraphBuildRun,
  sources: SignedGraphSources,
  extraction: GraphExtraction,
): Promise<ReviewGraph> {
  const { graph, fileHashes } = extraction;
  resolveDeferredSymbolEdges(graph);
  graph.version = REVIEW_GRAPH_VERSION;
  graph.builtAt = new Date().toISOString();
  graph.persistCoverage = sources.truncated
    ? graphCoverage(graph, graphPersistMaxElements(), sources.sourceFileCount, true, sources.files)
    : undefined;
  deleteReviewGraphCheckpoint(run.cwd);
  const generation = ++reviewGraphBuilderState._graphGenerationCounter;
  const graphSnapshot = cloneGraph(graph);
  rebuildIndexes(graphSnapshot);
  graphSnapshot.buildGeneration = generation;
  setWorkspaceGraph(
    run.normalizedCwd,
    {
      signature: sources.signature,
      fileSignatures: new Map(sources.fileSignatures),
      fileHashes,
      graph: graphSnapshot,
      buildGeneration: generation,
      ...verifiedCacheFields(run.seqAtBuildStart),
    },
    run.cacheEpoch,
  );
  const persistReason = await persistGraph(
    run.cwd,
    sources.signature,
    sources.fileSignatures,
    fileHashes,
    graphSnapshot,
    {
      buildId: run.buildId,
      projectSeq: run.seqAtBuildStart,
      seqHint: run.seqHint !== undefined,
      mode: "full",
      sourceFileCount: sources.sourceFileCount,
      sourceFilesTruncated: sources.truncated,
    },
  );
  setGraphBuildInfo(graph, {
    reused: false,
    mode: "full",
    sourceFileCount: sources.sourceFileCount,
    sourceFileCountTruncated: sources.truncated,
    seqFastpathFallback: run.seqFastpathFallback,
    ...includePropertiesWhen(persistReason, () => ({ persistReason })),
    graphChanged: true,
  });
  graph.buildGeneration = generation;
  return publishReviewGraph(run.facts, graph);
}

async function buildFullGraph(
  run: GraphBuildRun,
  sources: SignedGraphSources,
): Promise<ReviewGraph> {
  const resumed = sources.truncated
    ? null
    : await tryResumeFromCheckpoint(run.cwd, sources.files, sources.ignoredIds);
  const extraction: GraphExtraction = {
    graph: resumed?.graph ?? createEmptyGraph(),
    filesToExtract: resumed?.remaining ?? sources.files,
    fileHashes: resumed?.fileHashes ?? new Map<string, string>(),
  };
  await extractWithParseCacheStats(run, sources, extraction);
  if (resumed) {
    for (const file of run.normalizedChangedSet) {
      if (resumed.fileHashes.has(file)) upsertChangedSymbols(extraction.graph, run.facts, file);
    }
  }
  return finalizeFullGraph(run, sources, extraction);
}

async function attemptSeqFastpath(
  run: GraphBuildRun,
  ignoredIdsPromise: Promise<ReadonlySet<string> | undefined>,
): Promise<ReviewGraph | undefined> {
  const { seqHint, seqAtBuildStart } = run;
  if (!seqHint || seqAtBuildStart === undefined || !seqFastpathEnabled()) return undefined;
  const fast = await trySeqFastpath(
    run.cwd,
    run.buildId,
    run.normalizedCwd,
    run.normalizedChanged,
    run.facts,
    seqHint,
    seqAtBuildStart,
    await ignoredIdsPromise,
    run.cacheEpoch,
  );
  if ("graph" in fast) return fast.graph;
  run.seqFastpathFallback = fast.fallback;
  return undefined;
}

async function _doBuildGraph(
  cwd: string,
  changedFiles: string[],
  facts: FactStore,
  seqHint?: GraphSeqHint,
  buildId?: number,
): Promise<ReviewGraph> {
  const normalizedCwd = normalizeMapKey(cwd);
  const cacheEpoch = workspaceCacheEpoch(normalizedCwd);
  if (_reviewGraphBuildGateForTests) await _reviewGraphBuildGateForTests();
  const normalizedChanged = changedFiles.map((file) => normalizeMapKey(file));
  const normalizedChangedSet = new Set(normalizedChanged);
  await logCwdWorktreeMismatchOnce(cwd);

  if (isAtOrAboveHomeDir(path.resolve(cwd)))
    return skippedUnsafeRootGraph(facts, normalizedChanged);

  const run: GraphBuildRun = {
    cwd,
    facts,
    seqHint,
    buildId,
    normalizedCwd,
    cacheEpoch,
    normalizedChanged,
    normalizedChangedSet,
    seqAtBuildStart: seqHint?.projectSeq(),
    seqFastpathFallback: undefined,
  };
  const ignoredIdsPromise = collectUntrackedIgnoredIds(cwd);
  const fastGraph = await attemptSeqFastpath(run, ignoredIdsPromise);
  if (fastGraph) return fastGraph;

  const sources = await collectGraphSources(cwd, ignoredIdsPromise);
  if (sources.files.length > sources.maxFileCount) return skippedTooManyFilesGraph(run, sources);
  if (!sources.truncated) clearReviewGraphSizeSkip(cwd);
  const fileSignatures = await sourceSignatureMapAsync(sources.files);
  const signed: SignedGraphSources = {
    ...sources,
    fileSignatures,
    signature: sourceSignatureFromMap(fileSignatures),
  };

  const reused = (await fromMemoryCache(run, signed)) ?? (await fromDiskCache(run, signed));
  if (reused) return reused;
  return buildFullGraph(run, signed);
}

interface BuildLogContext {
  cwd: string;
  buildId: number;
  startedAt: number;
  startedProjectSeq: number | undefined;
  seqHint: boolean;
}

function logBuildStarted(log: BuildLogContext): void {
  logReviewGraph({
    cwd: log.cwd,
    phase: "build_started",
    observability: {
      graph: {
        buildId: log.buildId,
        ...includePropertiesWhen(!(log.startedProjectSeq === undefined), () => ({
          projectSeq: log.startedProjectSeq,
        })),
        ...includePropertiesWhen(log.seqHint, () => ({ seqHint: true })),
        nodes: 0,
        edges: 0,
      },
    },
  });
}

function completedBuildMetadata(
  graph: ReviewGraph,
  buildInfo: GraphBuildInfo,
  log: BuildLogContext,
): ReturnType<typeof graphLogMetadata> {
  return graphLogMetadata(graph, {
    buildId: log.buildId,
    projectSeq: log.startedProjectSeq,
    seqHint: log.seqHint,
    mode: buildInfo.mode,
    sourceFileCount: buildInfo.sourceFileCount,
    sourceFileCountTruncated: buildInfo.sourceFileCountTruncated,
  });
}

function recordBuildOutcome(graph: ReviewGraph, log: BuildLogContext): void {
  const buildInfo = getGraphBuildInfoForGraph(graph);
  if (buildInfo.mode === "skipped") {
    const reason = buildInfo.skipReason ?? "skipped";
    recordBuildAttempt(log.cwd, "skipped", reason, log.buildId);
    logReviewGraph({
      cwd: log.cwd,
      phase: "build_skipped",
      reason,
      durationMs: Date.now() - log.startedAt,
      observability: { graph: completedBuildMetadata(graph, buildInfo, log) },
    });
    return;
  }
  const reason = buildInfo.persistReason;
  recordBuildAttempt(log.cwd, "succeeded", reason, log.buildId);
  logReviewGraph({
    cwd: log.cwd,
    phase: "build_succeeded",
    durationMs: Date.now() - log.startedAt,
    nodes: graph.nodes.size,
    edges: graph.edges.length,
    ...includePropertiesWhen(reason, () => ({ reason })),
    observability: { graph: completedBuildMetadata(graph, buildInfo, log) },
  });
}

function recordBuildFailure(cause: unknown, log: BuildLogContext): void {
  const reason = cause instanceof Error ? cause.message : String(cause);
  recordBuildAttempt(log.cwd, "failed", reason, log.buildId);
  logReviewGraph({
    cwd: log.cwd,
    phase: "build_failed",
    reason,
    durationMs: Date.now() - log.startedAt,
    error: reason,
    observability: {
      graph: {
        buildId: log.buildId,
        ...includePropertiesWhen(log.seqHint, () => ({ seqHint: true })),
        nodes: 0,
        edges: 0,
      },
    },
  });
}

export function buildOrUpdateGraph(
  cwd: string,
  changedFiles: string[],
  facts: FactStore,
  seqHint?: GraphSeqHint,
): Promise<ReviewGraph> {
  const cacheKey = `${cwd}|${[...changedFiles].sort((a, b) => a.localeCompare(b)).join(",")}`;
  const cached = _buildCache.get(cacheKey);
  if (cached) return cached;

  const startedAt = Date.now();
  const buildId = ++reviewGraphBuilderState._buildIdCounter;
  recordBuildAttempt(cwd, "running", undefined, buildId);
  const log: BuildLogContext = {
    cwd,
    buildId,
    startedAt,
    startedProjectSeq: seqHint?.projectSeq(),
    seqHint: seqHint !== undefined,
  };
  logBuildStarted(log);
  const promise = _doBuildGraph(cwd, changedFiles, facts, seqHint, buildId)
    .then((graph) => {
      recordBuildOutcome(graph, log);
      return graph;
    })
    .catch((cause: unknown) => {
      _buildCache.delete(cacheKey);
      recordBuildFailure(cause, log);
      throw cause;
    });
  _buildCache.set(cacheKey, promise);
  return promise;
}
