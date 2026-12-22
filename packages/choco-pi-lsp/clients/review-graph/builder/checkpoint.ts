import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import * as path from "node:path";
import type { Worker } from "node:worker_threads";
import { writeFileAtomicAsync } from "../../atomic-write.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../../bounded-map.ts";
import { getProjectDataDirAsync } from "../../file-utils.ts";
import { logReviewGraph } from "../../review-graph-logger.ts";
import { pathExists } from "../../path-exists.ts";
import { resolveGitIdentityAsync } from "../git-identity.ts";
import type { ReviewGraph, ReviewGraphPersistCoverage } from "../types.ts";
import type { ReviewGraphPersistWorkerRequest } from "../persist-worker.ts";
import { reviewGraphBuilderState } from "./state.ts";
import { removeFileOwnedGraphData } from "./file-update.ts";
import { contentHashEntry } from "./graph-state.ts";
import { gunzipAsync, gzipAsync } from "./gzip-async.ts";
import {
  GRAPH_CHECKPOINT_FILENAME,
  gitStampMismatch,
  graphFromPersistedBody,
} from "./persist-load.ts";
import { isReviewGraphCheckpointData, type ReviewGraphCheckpointData } from "../graph-schemas.ts";
import { isObjectRecord, type LspBoundaryValue } from "../../runtime-guards.ts";
import {
  countRetainedSourceFiles,
  ensurePersistExitHook,
  getLivePersistWorker,
} from "./persist-worker-client.ts";
import { _checkpointGenerations, _checkpointWorkerRequests } from "./persist-queue.ts";
import { sweepStaleStageFiles } from "./persist.ts";
import { REVIEW_GRAPH_VERSION } from "./workspace-cache.ts";

const GRAPH_CHECKPOINT_EVERY_FILES_DEFAULT = 250;
const GRAPH_CHECKPOINT_MIN_INTERVAL_MS_DEFAULT = 5_000;

export function graphCheckpointEveryFiles(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_GRAPH_CHECKPOINT_EVERY_FILES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : GRAPH_CHECKPOINT_EVERY_FILES_DEFAULT;
}

export function graphCheckpointMinIntervalMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_GRAPH_CHECKPOINT_MIN_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : GRAPH_CHECKPOINT_MIN_INTERVAL_MS_DEFAULT;
}

async function reviewGraphCheckpointPath(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), "cache", GRAPH_CHECKPOINT_FILENAME);
}

function hashIgnoredIds(ignoredIds: ReadonlySet<string> | undefined): string {
  if (ignoredIds === undefined) return "unavailable";
  const joined = [...ignoredIds].sort((a, b) => a.localeCompare(b)).join("\u0000");
  return createHash("sha256").update(joined).digest("hex");
}

export async function buildReviewGraphCheckpointData(
  cwd: string,
  graph: ReviewGraph,
  processedHashes: Map<string, string>,
  targetFileCount: number,
  ignoredIds: ReadonlySet<string> | undefined,
): Promise<ReviewGraphCheckpointData> {
  const snapshot: Omit<ReviewGraphCheckpointData, "gitStamp"> = {
    version: REVIEW_GRAPH_VERSION,
    builtAt: new Date().toISOString(),
    inProgress: true,
    targetFileCount,
    processedFiles: Array.from(processedHashes.entries()),
    ignoredIdsHash: hashIgnoredIds(ignoredIds),
    nodes: Array.from(graph.nodes.entries()),
    edges: [...graph.edges],
  };
  return { ...snapshot, gitStamp: await resolveGitIdentityAsync(cwd) };
}

export async function writeReviewGraphCheckpoint(
  cwd: string,
  graph: ReviewGraph,
  processedHashes: Map<string, string>,
  targetFileCount: number,
  ignoredIds: ReadonlySet<string> | undefined,
): Promise<void> {
  const generation = (_checkpointGenerations.get(cwd) ?? 0) + 1;
  _checkpointGenerations.set(cwd, generation);
  const counts = {
    nodes: graph.nodes.size,
    edges: graph.edges.length,
    processed: processedHashes.size,
    target: targetFileCount,
  };
  let data: ReviewGraphCheckpointData;
  try {
    data = await buildReviewGraphCheckpointData(
      cwd,
      graph,
      processedHashes,
      targetFileCount,
      ignoredIds,
    );
  } catch {
    return;
  }
  const worker = reviewGraphBuilderState._workerDisabled ? undefined : await getLivePersistWorker();
  if (!worker) {
    await writeReviewGraphCheckpointOnMainThread(cwd, data, counts, generation);
    return;
  }
  await offloadCheckpoint({ cwd, data, counts, generation, worker });
}

interface CheckpointOffload {
  cwd: string;
  data: ReviewGraphCheckpointData;
  counts: { nodes: number; edges: number; processed: number; target: number };
  generation: number;
  worker: Worker;
}

async function offloadCheckpoint(offload: CheckpointOffload): Promise<void> {
  const { cwd, data, counts, generation, worker } = offload;
  const checkpointPath = await reviewGraphCheckpointPath(cwd);
  const cacheDir = path.dirname(checkpointPath);
  try {
    await mkdir(cacheDir, { recursive: true });
  } catch (err) {
    logReviewGraph({
      cwd,
      phase: "checkpoint_write_failed",
      reason: "mkdir_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (worker !== reviewGraphBuilderState._persistWorker) {
    await writeReviewGraphCheckpointOnMainThread(cwd, data, counts, generation);
    return;
  }
  sweepStaleStageFiles(cacheDir);
  ensurePersistExitHook();
  const id = ++reviewGraphBuilderState._persistWorkerRequestId;
  const stagePath = `${checkpointPath}.stage-${process.pid}-${generation}`;
  _checkpointWorkerRequests.set(id, {
    cwd,
    generation,
    checkpointPath,
    stagePath,
    ...counts,
  });
  const request: ReviewGraphPersistWorkerRequest = {
    id,
    cwd,
    generation,
    stagePath,
    data,
    elements: counts.nodes + counts.edges,
    testDelayMs:
      process.env.NODE_ENV === "test"
        ? Number(process.env.CHOCO_PI_LSP_TEST_PERSIST_WORKER_DELAY_MS) || undefined
        : undefined,
  };
  worker.postMessage(request);
  reviewGraphBuilderState._checkpointOffloadCountForTests++;
}

export async function writeReviewGraphCheckpointOnMainThread(
  cwd: string,
  data: ReviewGraphCheckpointData,
  counts: { nodes: number; edges: number; processed: number; target: number },
  generation: number | undefined,
): Promise<void> {
  try {
    const gzip = await gzipAsync(JSON.stringify(data));
    const checkpointPath = await reviewGraphCheckpointPath(cwd);
    await mkdir(path.dirname(checkpointPath), {
      recursive: true,
    });
    if (generation !== undefined && _checkpointGenerations.get(cwd) !== generation) return;
    await writeFileAtomicAsync(checkpointPath, gzip, { bestEffort: true });
    logReviewGraph({
      cwd,
      phase: "checkpoint_written",
      nodes: counts.nodes,
      edges: counts.edges,
      processed: counts.processed,
      target: counts.target,
    });
  } catch (err) {
    logReviewGraph({
      cwd,
      phase: "checkpoint_write_failed",
      reason: "sync_write_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function removeReviewGraphCheckpointFile(cwd: string): Promise<void> {
  try {
    await rm(await reviewGraphCheckpointPath(cwd), { force: true });
  } catch {}
}

export function deleteReviewGraphCheckpoint(cwd: string): void {
  _checkpointGenerations.set(cwd, (_checkpointGenerations.get(cwd) ?? 0) + 1);
  void removeReviewGraphCheckpointFile(cwd);
}

interface LoadedReviewGraphCheckpoint {
  graph: ReviewGraph;
  processedHashes: Map<string, string>;
  ignoredIdsHash: string;
  targetFileCount: number;
}

type CheckpointRead =
  | { kind: "missing" }
  | { kind: "corrupt" }
  | { kind: "parsed"; value: LspBoundaryValue };

type CheckpointDiscardReason =
  | "corrupt"
  | "version_mismatch"
  | "not_in_progress"
  | "git_stamp_mismatch";

async function readCheckpointFile(checkpointPath: string): Promise<CheckpointRead> {
  try {
    if (!(await pathExists(checkpointPath))) return { kind: "missing" };
    const value: LspBoundaryValue = JSON.parse(
      (await gunzipAsync(await readFile(checkpointPath))).toString("utf-8"),
    );
    return { kind: "parsed", value };
  } catch {
    return { kind: "corrupt" };
  }
}

function checkpointHeaderRejection(parsed: LspBoundaryValue): CheckpointDiscardReason | undefined {
  if (!isObjectRecord(parsed)) return "corrupt";
  if (parsed.version !== REVIEW_GRAPH_VERSION) return "version_mismatch";
  if (!parsed.inProgress) return "not_in_progress";
  return undefined;
}

function discardCheckpoint(cwd: string, reason: CheckpointDiscardReason): null {
  logReviewGraph({ cwd, phase: "checkpoint_discarded", reason });
  deleteReviewGraphCheckpoint(cwd);
  return null;
}

function loadedCheckpoint(data: ReviewGraphCheckpointData): LoadedReviewGraphCheckpoint {
  const totalNodes = data.nodes.length;
  const totalEdges = data.edges.length;
  const graph = graphFromPersistedBody(data, {
    partial: true,
    inProgress: true,
    cap: 0,
    totalNodes,
    totalEdges,
    persistedNodes: totalNodes,
    persistedEdges: totalEdges,
    totalFiles: data.targetFileCount,
    persistedFiles: 0,
  });
  if (graph.persistCoverage) {
    graph.persistCoverage.persistedFiles = countRetainedSourceFiles(
      graph,
      data.processedFiles.map(([filePath]) => filePath),
    );
  }
  return {
    graph,
    processedHashes: new Map(data.processedFiles),
    ignoredIdsHash: data.ignoredIdsHash,
    targetFileCount: data.targetFileCount,
  };
}

async function loadReviewGraphCheckpoint(cwd: string): Promise<LoadedReviewGraphCheckpoint | null> {
  const read = await readCheckpointFile(await reviewGraphCheckpointPath(cwd));
  if (read.kind === "missing") return null;
  if (read.kind === "corrupt") return discardCheckpoint(cwd, "corrupt");
  const rejection = checkpointHeaderRejection(read.value);
  if (rejection) return discardCheckpoint(cwd, rejection);
  const data = read.value;
  if (!isReviewGraphCheckpointData(data)) return discardCheckpoint(cwd, "corrupt");
  if (await gitStampMismatch(cwd, data.gitStamp)) {
    return discardCheckpoint(cwd, "git_stamp_mismatch");
  }
  return loadedCheckpoint(data);
}

function pruneOrphanNonFileNodes(graph: ReviewGraph): void {
  const referenced = new Set<string>();
  for (const edge of graph.edges) {
    referenced.add(edge.from);
    referenced.add(edge.to);
  }
  for (const [id, node] of graph.nodes) {
    if (!node.filePath && !referenced.has(id)) graph.nodes.delete(id);
  }
}

interface ResumedBuild {
  graph: ReviewGraph;
  fileHashes: Map<string, string>;
  remaining: string[];
}

export async function tryResumeFromCheckpoint(
  cwd: string,
  filesToBuild: string[],
  ignoredIds: ReadonlySet<string> | undefined,
): Promise<ResumedBuild | null> {
  const loaded = await loadReviewGraphCheckpoint(cwd);
  if (!loaded) return null;
  if (loaded.ignoredIdsHash !== hashIgnoredIds(ignoredIds)) {
    logReviewGraph({
      cwd,
      phase: "checkpoint_discarded",
      reason: "ignored_ids_mismatch",
      processed: loaded.processedHashes.size,
      target: filesToBuild.length,
    });
    deleteReviewGraphCheckpoint(cwd);
    return null;
  }
  const targetSet = new Set(filesToBuild);
  for (const file of loaded.processedHashes.keys()) {
    if (!targetSet.has(file)) {
      logReviewGraph({
        cwd,
        phase: "checkpoint_discarded",
        reason: "removed_file",
        processed: loaded.processedHashes.size,
        target: filesToBuild.length,
      });
      deleteReviewGraphCheckpoint(cwd);
      return null;
    }
  }
  const reusableHashes = new Map<string, string>();
  const stale: string[] = [];
  const processed = [...loaded.processedHashes];
  const currentHashes = await mapBounded(processed, FS_FAN_OUT_LIMIT, ([file]) =>
    contentHashEntry(file),
  );
  for (const [index, [file, priorHash]] of processed.entries()) {
    const currentHash = currentHashes[index];
    if (currentHash === priorHash) reusableHashes.set(file, currentHash);
    else stale.push(file);
  }
  if (reusableHashes.size === 0) {
    logReviewGraph({
      cwd,
      phase: "checkpoint_discarded",
      reason: "all_stale",
      stale: stale.length,
      target: filesToBuild.length,
    });
    deleteReviewGraphCheckpoint(cwd);
    return null;
  }
  const graph = loaded.graph;
  for (const file of stale) removeFileOwnedGraphData(graph, file);
  pruneOrphanNonFileNodes(graph);
  graph.changedSymbolsByFile = new Map();
  const remaining = filesToBuild.filter((file) => !reusableHashes.has(file));
  logReviewGraph({
    cwd,
    phase: "checkpoint_resumed",
    reused: reusableHashes.size,
    stale: stale.length,
    remaining: remaining.length,
    target: filesToBuild.length,
  });
  return { graph, fileHashes: reusableHashes, remaining };
}

export async function _readReviewGraphCheckpointForTests(cwd: string): Promise<{
  inProgress: boolean;
  processedFiles: string[];
  nodeCount: number;
  edgeCount: number;
  persistCoverage: ReviewGraphPersistCoverage | undefined;
} | null> {
  const loaded = await loadReviewGraphCheckpoint(cwd);
  if (!loaded) return null;
  return {
    inProgress: loaded.graph.persistCoverage?.inProgress === true,
    processedFiles: [...loaded.processedHashes.keys()],
    nodeCount: loaded.graph.nodes.size,
    edgeCount: loaded.graph.edges.length,
    persistCoverage: loaded.graph.persistCoverage,
  };
}
