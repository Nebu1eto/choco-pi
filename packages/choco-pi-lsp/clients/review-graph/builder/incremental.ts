import { includePropertiesWhen } from "../../optional-properties.ts";
import * as fs from "node:fs";
import type { FactStore } from "../../dispatch/fact-store.ts";
import { detectFileKind } from "../../file-kinds.ts";
import { detectFileRole } from "../../file-role.ts";
import { normalizeMapKey } from "../../path-utils.ts";
import type { ReviewGraphBuildMode } from "../../review-graph-logger.ts";
import type { ReviewGraph } from "../types.ts";
import { reviewGraphBuilderState } from "./state.ts";
import {
  SEQ_FASTPATH_MAX_CHANGES,
  SEQ_FASTPATH_REVERIFY_EVERY,
  SEQ_FASTPATH_REVERIFY_MS,
  setGraphBuildInfo,
  type GraphSeqHint,
  type SeqFastpathFallback,
} from "./build-info.ts";
import {
  _graphImportChanges,
  updateGraphFiles,
  type GraphFileImportChange,
} from "./file-update.ts";
import {
  cloneGraph,
  confirmContentChanged,
  contentHashEntry,
  diffSignatureMaps,
  rebuildIndexes,
  refreshGraphBuiltAt,
  sourceSignatureEntry,
  sourceSignatureFromMap,
} from "./graph-state.ts";
import { upsertChangedSymbols } from "./js-ts-file.ts";
import { persistGraph } from "./persist.ts";
import {
  MAIN_KINDS,
  _workspaceGraphCache,
  setWorkspaceGraph,
  type WorkspaceGraphCacheEntry,
} from "./workspace-cache.ts";

interface CachedGraphEntry {
  signature: string;
  fileSignatures: Map<string, string>;
  fileHashes?: Map<string, string>;
  graph: ReviewGraph;
  buildGeneration?: number;
}

export interface IncrementalCtx {
  cwd: string;
  buildId?: number;
  seqHint?: boolean;
  mode?: ReviewGraphBuildMode;
  normalizedCwd: string;
  normalizedChanged: string[];
  fileSignatures: Map<string, string>;
  signature: string;
  facts: FactStore;
  seqAtBuildStart?: number;
  ignoredIds?: ReadonlySet<string>;
  cacheEpoch?: number;
}

export function verifiedCacheFields(seqAtBuildStart: number | undefined) {
  return {
    builtAtProjectSeq: seqAtBuildStart,
    lastFullVerifyMs: Date.now(),
    fastPathSinceVerify: 0,
  };
}

export function reuseGraphForChanges(
  source: ReviewGraph,
  facts: FactStore,
  changedFiles: readonly string[],
): ReviewGraph {
  const graph = cloneGraph(source);
  rebuildIndexes(graph);
  graph.changedSymbolsByFile.clear();
  for (const file of changedFiles) {
    upsertChangedSymbols(graph, facts, file);
  }
  return graph;
}

export function publishReviewGraph(facts: FactStore, graph: ReviewGraph): ReviewGraph {
  facts.setSessionFact("session.reviewGraph", graph);
  return graph;
}

function reuseUnchangedCachedGraph(
  cached: CachedGraphEntry,
  ctx: IncrementalCtx,
  hashes: Map<string, string>,
): ReviewGraph {
  const generation = cached.buildGeneration ?? ++reviewGraphBuilderState._graphGenerationCounter;
  const graph = reuseGraphForChanges(cached.graph, ctx.facts, ctx.normalizedChanged);
  setWorkspaceGraph(
    ctx.normalizedCwd,
    {
      signature: ctx.signature,
      fileSignatures: new Map(ctx.fileSignatures),
      fileHashes: hashes,
      graph: cloneGraph(cached.graph),
      buildGeneration: generation,
      ...verifiedCacheFields(ctx.seqAtBuildStart),
    },
    ctx.cacheEpoch,
  );
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "cached",
    graphChanged: false,
  });
  graph.buildGeneration = generation;
  return publishReviewGraph(ctx.facts, graph);
}

async function applyIncrementalUpdate(
  cached: CachedGraphEntry,
  ctx: IncrementalCtx,
  filesToUpdate: string[],
  hashes: Map<string, string>,
): Promise<ReviewGraph> {
  const priorGeneration = cached.graph.buildGeneration;
  const graph = cloneGraph(cached.graph);
  const importChanges = await updateGraphFiles(
    graph,
    ctx.cwd,
    filesToUpdate,
    ctx.facts,
    ctx.ignoredIds,
  );
  refreshGraphBuiltAt(graph);
  const generation = ++reviewGraphBuilderState._graphGenerationCounter;
  graph.buildGeneration = generation;
  setWorkspaceGraph(
    ctx.normalizedCwd,
    {
      signature: ctx.signature,
      fileSignatures: new Map(ctx.fileSignatures),
      fileHashes: hashes,
      graph,
      buildGeneration: generation,
      ...verifiedCacheFields(ctx.seqAtBuildStart),
    },
    ctx.cacheEpoch,
  );
  const persistReason = persistGraph(ctx.cwd, ctx.signature, ctx.fileSignatures, hashes, graph, {
    buildId: ctx.buildId,
    projectSeq: ctx.seqAtBuildStart,
    seqHint: ctx.seqHint,
    mode: ctx.mode,
  });
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "incremental",
    ...includePropertiesWhen(persistReason, () => ({ persistReason })),
    graphChanged: true,
  });
  _graphImportChanges.set(graph, {
    fromGeneration: priorGeneration,
    changes: importChanges,
  });
  return publishReviewGraph(ctx.facts, graph);
}

export async function tryIncrementalFromCache(
  cached: CachedGraphEntry,
  ctx: IncrementalCtx,
): Promise<ReviewGraph | undefined> {
  if (cached.fileSignatures.size === 0) return undefined;
  const { added, removed, changed } = diffSignatureMaps(cached.fileSignatures, ctx.fileSignatures);
  if (removed.length > 0) return undefined;
  if (added.length === 0 && changed.length === 0) return undefined;

  const { trulyChanged, hashes } = await confirmContentChanged(changed, cached.fileHashes);
  const filesToUpdate = [...added, ...trulyChanged];
  if (filesToUpdate.length === 0) return reuseUnchangedCachedGraph(cached, ctx, hashes);

  for (const file of added) {
    hashes.set(file, contentHashEntry(file));
  }
  return applyIncrementalUpdate(cached, ctx, filesToUpdate, hashes);
}
function hasGraphKindExtension(file: string): boolean {
  const kind = detectFileKind(file);
  return !!kind && MAIN_KINDS.has(kind) && detectFileRole(file) !== "test";
}

type SeqFastpathResult = { graph: ReviewGraph } | { fallback: SeqFastpathFallback };

type SeqFastpathCandidates = { candidateFiles: string[] } | { fallback: "removed-file" };

interface SeqFastpathRun {
  cwd: string;
  buildId: number | undefined;
  normalizedCwd: string;
  normalizedChanged: string[];
  facts: FactStore;
  seqAtBuildStart: number;
  ignoredIds: ReadonlySet<string> | undefined;
  cacheEpoch: number | undefined;
  cached: WorkspaceGraphCacheEntry;
  sinceVerify: number;
  candidateFiles: string[];
  hashes: Map<string, string>;
}

function isFullVerifyDue(cached: WorkspaceGraphCacheEntry, sinceVerify: number): boolean {
  const ageMs =
    cached.lastFullVerifyMs === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() - cached.lastFullVerifyMs;
  return ageMs > SEQ_FASTPATH_REVERIFY_MS || sinceVerify >= SEQ_FASTPATH_REVERIFY_EVERY;
}

function filesChangedSinceSeq(
  seqHint: GraphSeqHint,
  baseSeq: number,
  normalizedChanged: string[],
): string[] {
  const changedSet = new Set(
    seqHint.getFilesChangedSince(baseSeq).map((file) => normalizeMapKey(file)),
  );
  for (const file of normalizedChanged) changedSet.add(file);
  return [...changedSet];
}

function isExistingFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function seqFastpathCandidates(
  changed: string[],
  knownSignatures: Map<string, string>,
): SeqFastpathCandidates {
  const candidateFiles: string[] = [];
  for (const file of changed) {
    const known = knownSignatures.has(file);
    if (!isExistingFile(file)) {
      if (known) return { fallback: "removed-file" };
      continue;
    }
    if (known || hasGraphKindExtension(file)) candidateFiles.push(file);
  }
  return { candidateFiles };
}

function signaturesWithCandidates(run: SeqFastpathRun): Map<string, string> {
  const nextSignatures = new Map(run.cached.fileSignatures);
  for (const file of run.candidateFiles) {
    nextSignatures.set(file, sourceSignatureEntry(file));
  }
  return nextSignatures;
}

function reuseSeqFastpathGraph(run: SeqFastpathRun): ReviewGraph {
  const { cached } = run;
  const graph = reuseGraphForChanges(cached.graph, run.facts, run.normalizedChanged);
  const nextSignatures = signaturesWithCandidates(run);
  cached.signature = sourceSignatureFromMap(nextSignatures);
  cached.fileSignatures = nextSignatures;
  cached.fileHashes = run.hashes;
  cached.builtAtProjectSeq = run.seqAtBuildStart;
  cached.fastPathSinceVerify = run.sinceVerify + 1;
  const generation = (cached.buildGeneration ??= ++reviewGraphBuilderState._graphGenerationCounter);
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "seq-fastpath",
    graphChanged: false,
  });
  graph.buildGeneration = generation;
  return publishReviewGraph(run.facts, graph);
}

async function applySeqFastpathUpdate(
  run: SeqFastpathRun,
  filesToUpdate: string[],
): Promise<SeqFastpathResult> {
  const { cached } = run;
  const priorGeneration = cached.graph.buildGeneration;
  const graph = cloneGraph(cached.graph);
  let importChanges: GraphFileImportChange[];
  try {
    importChanges = await updateGraphFiles(
      graph,
      run.cwd,
      filesToUpdate,
      run.facts,
      run.ignoredIds,
    );
  } catch {
    return { fallback: "stat-error" };
  }
  refreshGraphBuiltAt(graph);

  const nextSignatures = signaturesWithCandidates(run);
  const nextSignature = sourceSignatureFromMap(nextSignatures);

  const generation = ++reviewGraphBuilderState._graphGenerationCounter;
  graph.buildGeneration = generation;
  setWorkspaceGraph(
    run.normalizedCwd,
    {
      signature: nextSignature,
      fileSignatures: nextSignatures,
      fileHashes: run.hashes,
      graph,
      buildGeneration: generation,
      builtAtProjectSeq: run.seqAtBuildStart,
      lastFullVerifyMs: cached.lastFullVerifyMs,
      fastPathSinceVerify: run.sinceVerify + 1,
    },
    run.cacheEpoch,
  );
  const persistReason = persistGraph(run.cwd, nextSignature, nextSignatures, run.hashes, graph, {
    buildId: run.buildId,
    projectSeq: run.seqAtBuildStart,
    seqHint: true,
    mode: "seq-fastpath",
  });
  setGraphBuildInfo(graph, {
    reused: true,
    mode: "seq-fastpath",
    ...includePropertiesWhen(persistReason, () => ({ persistReason })),
    graphChanged: true,
  });
  _graphImportChanges.set(graph, {
    fromGeneration: priorGeneration,
    changes: importChanges,
  });
  return { graph: publishReviewGraph(run.facts, graph) };
}

export async function trySeqFastpath(
  cwd: string,
  buildId: number | undefined,
  normalizedCwd: string,
  normalizedChanged: string[],
  facts: FactStore,
  seqHint: GraphSeqHint,
  seqAtBuildStart: number,
  ignoredIds?: ReadonlySet<string>,
  cacheEpoch?: number,
): Promise<SeqFastpathResult> {
  const cached = _workspaceGraphCache.get(normalizedCwd);
  if (cached?.graph.persistCoverage?.partial) {
    return { fallback: "partial-base" };
  }
  const baseSeq = cached?.builtAtProjectSeq;
  if (cached === undefined || baseSeq === undefined) {
    return { fallback: "no-seq" };
  }

  const sinceVerify = cached.fastPathSinceVerify ?? 0;
  if (isFullVerifyDue(cached, sinceVerify)) {
    return { fallback: "verify-due" };
  }

  const changed = filesChangedSinceSeq(seqHint, baseSeq, normalizedChanged);
  if (changed.length > SEQ_FASTPATH_MAX_CHANGES) {
    return { fallback: "too-many-changes" };
  }

  const candidates = seqFastpathCandidates(changed, cached.fileSignatures);
  if ("fallback" in candidates) return candidates;

  const { trulyChanged, hashes } = await confirmContentChanged(
    candidates.candidateFiles,
    cached.fileHashes,
  );
  const run: SeqFastpathRun = {
    cwd,
    buildId,
    normalizedCwd,
    normalizedChanged,
    facts,
    seqAtBuildStart,
    ignoredIds,
    cacheEpoch,
    cached,
    sinceVerify,
    candidateFiles: candidates.candidateFiles,
    hashes,
  };
  if (trulyChanged.length === 0) return { graph: reuseSeqFastpathGraph(run) };
  return applySeqFastpathUpdate(run, trulyChanged);
}
