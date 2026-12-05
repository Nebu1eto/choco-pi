import type { LspBoundaryValue } from "../../runtime-guards.ts";
import {
  isPersistedGraphData,
  type PersistedGraphBody,
  type PersistedGraphData,
} from "../graph-schemas.ts";
import * as fs from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { constants as zlibConstants, gunzipSync } from "node:zlib";
import { getProjectDataDir, getProjectDataDirAsync } from "../../file-utils.ts";
import { pathExists } from "../../path-exists.ts";
import { resolveGitIdentity, resolveGitIdentityAsync, type GitIdentity } from "../git-identity.ts";
import type { ReviewGraph, ReviewGraphPersistCoverage } from "../types.ts";
import { rebuildIndexes } from "./graph-state.ts";
import { REVIEW_GRAPH_VERSION } from "./workspace-cache.ts";

export const GRAPH_CACHE_FILENAME = "review-graph.json.gz";
export const LEGACY_GRAPH_CACHE_FILENAME = "review-graph.json";
export const GRAPH_CHECKPOINT_FILENAME = "review-graph.checkpoint.json.gz";

export type { PersistedGraphData } from "../graph-schemas.ts";

function readPersistedGraphTextSync(cachePath: string, legacyPath: string): string {
  return fs.existsSync(cachePath)
    ? gunzipSync(fs.readFileSync(cachePath)).toString("utf-8")
    : fs.readFileSync(legacyPath, "utf-8");
}

async function readPersistedGraphText(cachePath: string, legacyPath: string): Promise<string> {
  if (await pathExists(cachePath)) return gunzipSync(await readFile(cachePath)).toString("utf-8");
  return readFile(legacyPath, "utf-8");
}

type GitStamp = { headCommit: string; worktreeRoot: string };

function identityMismatches(current: GitIdentity | undefined, gitStamp: GitStamp): boolean {
  if (!current) return false;
  return (
    current.headCommit !== gitStamp.headCommit || current.worktreeRoot !== gitStamp.worktreeRoot
  );
}

function gitStampMismatchSync(cwd: string, gitStamp: GitStamp | undefined): boolean {
  if (!gitStamp) return false;
  return identityMismatches(resolveGitIdentity(cwd), gitStamp);
}

export async function gitStampMismatch(
  cwd: string,
  gitStamp: GitStamp | undefined,
): Promise<boolean> {
  if (!gitStamp) return false;
  return identityMismatches(await resolveGitIdentityAsync(cwd), gitStamp);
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

interface PersistedGraphLoadOptions {
  verifyGitStamp?: boolean;
  allowPartial?: boolean;
}

interface PersistedGraphPaths {
  cachePath: string;
  legacyPath: string;
}

function persistedGraphPathsIn(cacheDir: string): PersistedGraphPaths {
  return {
    cachePath: path.join(cacheDir, GRAPH_CACHE_FILENAME),
    legacyPath: path.join(cacheDir, LEGACY_GRAPH_CACHE_FILENAME),
  };
}

function persistedGraphPaths(cwd: string): PersistedGraphPaths {
  return persistedGraphPathsIn(path.join(getProjectDataDir(cwd), "cache"));
}

async function persistedGraphPathsAsync(cwd: string): Promise<PersistedGraphPaths> {
  return persistedGraphPathsIn(path.join(await getProjectDataDirAsync(cwd), "cache"));
}

function acceptedPersistedData(
  text: string,
  opts: PersistedGraphLoadOptions | undefined,
): PersistedGraphData | null {
  const data: LspBoundaryValue = JSON.parse(text);
  if (!isPersistedGraphData(data) || data.version !== REVIEW_GRAPH_VERSION) return null;
  if (data.coverage?.partial && !opts?.allowPartial) return null;
  return data;
}

function loadedGraphFrom(data: PersistedGraphData): LoadedPersistedGraph {
  return {
    signature: data.signature,
    fileSignatures: new Map(data.fileSignatures ?? []),
    fileHashes: new Map(data.fileHashes ?? []),
    graph: graphFromPersistedBody(data, data.coverage),
  };
}

export function loadPersistedGraphSync(
  cwd: string,
  opts?: PersistedGraphLoadOptions,
): LoadedPersistedGraph | null {
  const { cachePath, legacyPath } = persistedGraphPaths(cwd);
  try {
    const data = acceptedPersistedData(readPersistedGraphTextSync(cachePath, legacyPath), opts);
    if (!data) return null;
    if (opts?.verifyGitStamp && gitStampMismatchSync(cwd, data.gitStamp)) return null;
    return loadedGraphFrom(data);
  } catch {
    return null;
  }
}

export async function loadPersistedGraph(
  cwd: string,
  opts?: PersistedGraphLoadOptions,
): Promise<LoadedPersistedGraph | null> {
  const { cachePath, legacyPath } = await persistedGraphPathsAsync(cwd);
  try {
    const data = acceptedPersistedData(await readPersistedGraphText(cachePath, legacyPath), opts);
    if (!data) return null;
    if (opts?.verifyGitStamp && (await gitStampMismatch(cwd, data.gitStamp))) return null;
    return loadedGraphFrom(data);
  } catch {
    return null;
  }
}

const VERSION_FIELD = /"version"\s*:\s*"([^"]+)"/;

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (handle === undefined) return;
  try {
    await handle.close();
  } catch {}
}

async function gzipHeadText(handle: FileHandle): Promise<string> {
  const compressed = Buffer.alloc(4096);
  const { bytesRead } = await handle.read(compressed, 0, compressed.length, 0);
  return gunzipSync(compressed.subarray(0, bytesRead), {
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  }).toString("utf-8");
}

async function plainHeadText(handle: FileHandle): Promise<string> {
  const buf = Buffer.alloc(200);
  const { bytesRead } = await handle.read(buf, 0, 200, 0);
  return buf.toString("utf-8", 0, bytesRead);
}

async function readHeadVersion(
  filePath: string,
  headText: (handle: FileHandle) => Promise<string>,
): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const match = VERSION_FIELD.exec(await headText(handle));
    return match ? match[1] : null;
  } catch {
    return null;
  } finally {
    await closeQuietly(handle);
  }
}

async function getPersistedReviewGraphVersion(cwd: string): Promise<string | null> {
  const { cachePath, legacyPath } = await persistedGraphPathsAsync(cwd);
  if (await pathExists(cachePath)) return readHeadVersion(cachePath, gzipHeadText);
  return readHeadVersion(legacyPath, plainHeadText);
}

export async function isReviewGraphMigrationNeeded(cwd: string): Promise<boolean> {
  const version = await getPersistedReviewGraphVersion(cwd);
  return version !== null && version !== REVIEW_GRAPH_VERSION;
}
