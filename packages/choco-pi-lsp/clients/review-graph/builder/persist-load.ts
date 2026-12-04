import type { LspBoundaryValue } from "../../runtime-guards.ts";
import { isPersistedGraphData, type PersistedGraphBody } from "../graph-schemas.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { constants as zlibConstants, gunzipSync } from "node:zlib";
import { getProjectDataDir } from "../../file-utils.ts";
import { resolveGitIdentity } from "../git-identity.ts";
import type { ReviewGraph, ReviewGraphPersistCoverage } from "../types.ts";
import { rebuildIndexes } from "./graph-state.ts";
import { REVIEW_GRAPH_VERSION } from "./workspace-cache.ts";

export const GRAPH_CACHE_FILENAME = "review-graph.json.gz";
export const LEGACY_GRAPH_CACHE_FILENAME = "review-graph.json";
export const GRAPH_CHECKPOINT_FILENAME = "review-graph.checkpoint.json.gz";

export type { PersistedGraphData } from "../graph-schemas.ts";

function readPersistedGraphText(cachePath: string, legacyPath: string): string {
  return fs.existsSync(cachePath)
    ? gunzipSync(fs.readFileSync(cachePath)).toString("utf-8")
    : fs.readFileSync(legacyPath, "utf-8");
}

export function gitStampMismatch(
  cwd: string,
  gitStamp: { headCommit: string; worktreeRoot: string } | undefined,
): boolean {
  if (!gitStamp) return false;
  const current = resolveGitIdentity(cwd);
  if (!current) return false;
  return (
    current.headCommit !== gitStamp.headCommit || current.worktreeRoot !== gitStamp.worktreeRoot
  );
}

export function graphFromPersistedBody(
  body: PersistedGraphBody,
  persistCoverage: ReviewGraphPersistCoverage | undefined,
): ReviewGraph {
  const graph: ReviewGraph = {
    version: body.version,
    builtAt: body.builtAt,
    nodes: new Map(body.nodes),
    edges: body.edges,
    edgesByFrom: new Map(),
    edgesByTo: new Map(),
    fileNodes: new Map(),
    symbolNodesByFile: new Map(),
    changedSymbolsByFile: new Map(),
    persistCoverage,
  };
  rebuildIndexes(graph);
  return graph;
}

export interface LoadedPersistedGraph {
  signature: string;
  fileSignatures: Map<string, string>;
  fileHashes: Map<string, string>;
  graph: ReviewGraph;
}

export function loadPersistedGraph(
  cwd: string,
  opts?: { verifyGitStamp?: boolean; allowPartial?: boolean },
): LoadedPersistedGraph | null {
  const cacheDir = path.join(getProjectDataDir(cwd), "cache");
  const cachePath = path.join(cacheDir, GRAPH_CACHE_FILENAME);
  const legacyPath = path.join(cacheDir, LEGACY_GRAPH_CACHE_FILENAME);
  try {
    const data: LspBoundaryValue = JSON.parse(readPersistedGraphText(cachePath, legacyPath));
    if (!isPersistedGraphData(data) || data.version !== REVIEW_GRAPH_VERSION) return null;
    if (data.coverage?.partial && !opts?.allowPartial) return null;
    if (opts?.verifyGitStamp && gitStampMismatch(cwd, data.gitStamp)) return null;
    const graph = graphFromPersistedBody(data, data.coverage);
    return {
      signature: data.signature,
      fileSignatures: new Map(data.fileSignatures ?? []),
      fileHashes: new Map(data.fileHashes ?? []),
      graph,
    };
  } catch {
    return null;
  }
}

const VERSION_FIELD = /"version"\s*:\s*"([^"]+)"/;

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {}
}

function gzipHeadText(fd: number): string {
  const compressed = Buffer.alloc(4096);
  const n = fs.readSync(fd, compressed, 0, compressed.length, 0);
  return gunzipSync(compressed.subarray(0, n), {
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  }).toString("utf-8");
}

function plainHeadText(fd: number): string {
  const buf = Buffer.alloc(200);
  const n = fs.readSync(fd, buf, 0, 200, 0);
  return buf.toString("utf-8", 0, n);
}

function readHeadVersion(filePath: string, headText: (fd: number) => string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const match = VERSION_FIELD.exec(headText(fd));
    return match ? match[1] : null;
  } catch {
    return null;
  } finally {
    closeQuietly(fd);
  }
}

function getPersistedReviewGraphVersion(cwd: string): string | null {
  const cacheDir = path.join(getProjectDataDir(cwd), "cache");
  const cachePath = path.join(cacheDir, GRAPH_CACHE_FILENAME);
  const legacyPath = path.join(cacheDir, LEGACY_GRAPH_CACHE_FILENAME);
  if (fs.existsSync(cachePath)) return readHeadVersion(cachePath, gzipHeadText);
  return readHeadVersion(legacyPath, plainHeadText);
}

export function isReviewGraphMigrationNeeded(cwd: string): boolean {
  const version = getPersistedReviewGraphVersion(cwd);
  return version !== null && version !== REVIEW_GRAPH_VERSION;
}
