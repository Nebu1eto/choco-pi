import { detectFileRole } from "../file-role.ts";
import { normalizeMapKey } from "../path-utils.ts";
import type { ModuleGraph } from "./workspace-modules.ts";
import {
  findModuleForPath,
  getDownstreamModules,
  getModuleSourceFiles,
} from "./workspace-modules.ts";
import type {
  CascadeMissingNodeDiagnostic,
  ImpactCascadeResult,
  ReviewGraph,
  ReviewGraphEdge,
  ReviewGraphEdgeKind,
} from "./types.ts";

function dedupe(items: Iterable<string>): string[] {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

function filePathFromNode(graph: ReviewGraph, nodeId: string): string | undefined {
  return graph.nodes.get(nodeId)?.filePath;
}

function collectIncomingEdges(
  graph: ReviewGraph,
  nodeIds: string[],
  kind: ReviewGraphEdge["kind"],
): ReviewGraphEdge[] {
  const edges: ReviewGraphEdge[] = [];
  for (const nodeId of nodeIds) {
    for (const edge of graph.edgesByTo.get(nodeId) ?? []) {
      if (edge.kind === kind) edges.push(edge);
    }
  }
  return edges;
}

export interface ImpactHit {
  symbol: string;
  file: string;
  depth: number;
  relation: ReviewGraphEdgeKind;
}

export interface TransitiveImpactResult {
  seedFile: string;
  hits: ImpactHit[];
  truncated: boolean;
  maxDepthReached: number;
}

const DEFAULT_IMPACT_RELATIONS: ReviewGraphEdgeKind[] = ["calls", "references", "imports"];

interface ImpactFrontierNode {
  id: string;
  depth: number;
}

interface ImpactWalk {
  relations: Set<ReviewGraphEdgeKind>;
  maxHits: number;
  visited: Set<string>;
  hits: ImpactHit[];
  maxDepthReached: number;
}

function recordImpactHit(
  graph: ReviewGraph,
  edge: ReviewGraphEdge,
  hitDepth: number,
  walk: ImpactWalk,
): void {
  walk.visited.add(edge.from);
  const dependent = graph.nodes.get(edge.from);
  walk.maxDepthReached = Math.max(walk.maxDepthReached, hitDepth);
  walk.hits.push({
    symbol: dependent?.symbolName ?? "",
    file: dependent?.filePath ?? "",
    depth: hitDepth,
    relation: edge.kind,
  });
}

function visitDependents(
  graph: ReviewGraph,
  node: ImpactFrontierNode,
  walk: ImpactWalk,
  next: ImpactFrontierNode[],
): boolean {
  for (const edge of graph.edgesByTo.get(node.id) ?? []) {
    if (!walk.relations.has(edge.kind)) continue;
    if (walk.visited.has(edge.from)) continue;
    if (walk.hits.length >= walk.maxHits) return false;
    const hitDepth = node.depth + 1;
    recordImpactHit(graph, edge, hitDepth, walk);
    next.push({ id: edge.from, depth: hitDepth });
  }
  return true;
}

export function computeTransitiveImpact(
  graph: ReviewGraph,
  seedFile: string,
  options?: {
    maxDepth?: number;
    relations?: ReviewGraphEdgeKind[];
    maxHits?: number;
  },
): TransitiveImpactResult {
  const normalized = normalizeMapKey(seedFile);
  const maxDepth = Math.max(1, options?.maxDepth ?? 3);
  const seeds = [...(graph.symbolNodesByFile.get(normalized) ?? [])];
  const fileNodeId = graph.fileNodes.get(normalized);
  if (fileNodeId) seeds.push(fileNodeId);

  const walk: ImpactWalk = {
    relations: new Set(options?.relations ?? DEFAULT_IMPACT_RELATIONS),
    maxHits: Math.max(1, options?.maxHits ?? 200),
    visited: new Set<string>(seeds),
    hits: [],
    maxDepthReached: 0,
  };
  let frontier: ImpactFrontierNode[] = seeds.map((id) => ({ id, depth: 0 }));
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: ImpactFrontierNode[] = [];
    for (const node of frontier) {
      if (visitDependents(graph, node, walk, next)) continue;
      return {
        seedFile: normalized,
        hits: walk.hits,
        truncated: true,
        maxDepthReached: walk.maxDepthReached,
      };
    }
    frontier = next;
  }

  return {
    seedFile: normalized,
    hits: walk.hits,
    truncated: false,
    maxDepthReached: walk.maxDepthReached,
  };
}

function describeMissingNode(
  graph: ReviewGraph,
  normalizedFile: string,
): CascadeMissingNodeDiagnostic {
  const lastSlash = normalizedFile.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : normalizedFile.slice(0, lastSlash);
  const base = normalizedFile.slice(lastSlash + 1);
  const stem = base.replace(/\.[^./]*$/, "");

  let sameDirFileCount = 0;
  let sameDirSibling: string | undefined;
  let sameStemTwin: string | undefined;
  for (const known of graph.fileNodes.keys()) {
    const knownLastSlash = known.lastIndexOf("/");
    const knownDir = knownLastSlash === -1 ? "" : known.slice(0, knownLastSlash);
    const knownBase = known.slice(knownLastSlash + 1);
    if (knownDir === dir) {
      sameDirFileCount += 1;
      sameDirSibling ??= known;
      if (sameStemTwin === undefined && knownBase.replace(/\.[^./]*$/, "") === stem) {
        sameStemTwin = known;
      }
    }
  }

  return {
    soughtNodeId: `file:${normalizedFile}`,
    graphFileCount: graph.fileNodes.size,
    symbolNodeCount: graph.symbolNodesByFile.get(normalizedFile)?.length ?? 0,
    sameDirFileCount,
    nearestFile: sameStemTwin ?? sameDirSibling,
  };
}

function unmappedFileCascade(graph: ReviewGraph, normalizedFile: string): ImpactCascadeResult {
  const empty = {
    filePath: normalizedFile,
    changedSymbols: [],
    directImporters: [],
    directCallers: [],
    neighborFiles: [],
    riskFlags: [],
  };
  if (detectFileRole(normalizedFile) === "test") {
    return {
      ...empty,
      indeterminate: {
        reason: "excluded_by_role",
        detail: "test-role file — excluded from the review graph by design (#260)",
      },
    };
  }
  return {
    ...empty,
    indeterminate: {
      reason: "missing_node",
      diagnostic: describeMissingNode(graph, normalizedFile),
    },
  };
}

function impactedSymbolNodeIds(
  graph: ReviewGraph,
  normalizedFile: string,
  changedSymbols: string[],
): string[] {
  const fileSymbols = graph.symbolNodesByFile.get(normalizedFile) ?? [];
  const symbolNodeIds = fileSymbols.filter((nodeId) => {
    const symbolName = graph.nodes.get(nodeId)?.symbolName;
    return !changedSymbols.length || (symbolName && changedSymbols.includes(symbolName));
  });
  return symbolNodeIds.length > 0 ? symbolNodeIds : fileSymbols;
}

function filesWithIncomingEdges(
  graph: ReviewGraph,
  nodeIds: string[],
  kind: ReviewGraphEdge["kind"],
): string[] {
  return dedupe(
    collectIncomingEdges(graph, nodeIds, kind).flatMap(
      (edge) => filePathFromNode(graph, edge.from) ?? [],
    ),
  );
}

function linkedImportFiles(
  edges: ReviewGraphEdge[] | undefined,
  graph: ReviewGraph,
  endpoint: "from" | "to",
): string[] {
  return dedupe(
    (edges ?? [])
      .filter((edge) => edge.kind === "imports")
      .flatMap((edge) => filePathFromNode(graph, edge[endpoint]) ?? []),
  );
}

async function downstreamModuleFilesFor(
  moduleGraph: ModuleGraph | null | undefined,
  normalizedFile: string,
): Promise<string[]> {
  if (!moduleGraph) return [];
  const changedModule = findModuleForPath(moduleGraph, normalizedFile);
  if (!changedModule) return [];
  const files: string[] = [];
  for (const depName of getDownstreamModules(moduleGraph, changedModule.name)) {
    const depMod = moduleGraph.modules.get(depName);
    if (!depMod) continue;
    for (const file of await getModuleSourceFiles(depMod.root)) files.push(file);
  }
  return files;
}

function addSymbolRiskFlags(graph: ReviewGraph, nodeId: string, riskFlags: Set<string>): void {
  const node = graph.nodes.get(nodeId);
  if (!node) return;
  if (node.exported) riskFlags.add("exported symbol changed");
  const fanout = (graph.edgesByFrom.get(nodeId) ?? []).filter(
    (edge) => edge.kind === "calls",
  ).length;
  if (fanout >= 4) riskFlags.add("high fanout");
  const complexity = Number(node.metadata?.cyclomaticComplexity ?? 0);
  if (complexity >= 8) riskFlags.add("high complexity");
  if (node.metadata?.isBoundaryWrapper) riskFlags.add("boundary wrapper changed");
}

function cascadeRiskFlags(
  graph: ReviewGraph,
  symbolNodeIds: string[],
  importerFiles: string[],
  directImports: string[],
  downstreamFileCount: number,
): string[] {
  const riskFlags = new Set<string>();
  for (const nodeId of symbolNodeIds) addSymbolRiskFlags(graph, nodeId, riskFlags);
  if (importerFiles.some((file) => directImports.includes(file))) {
    riskFlags.add("cycle-adjacent file");
  }
  const riskFlagList = dedupe(riskFlags);
  if (downstreamFileCount > 0) {
    riskFlagList.push(`${downstreamFileCount} downstream module file(s)`);
  }
  return riskFlagList;
}

export async function computeImpactCascade(
  graph: ReviewGraph,
  changedFile: string,
  moduleGraph?: ModuleGraph | null,
): Promise<ImpactCascadeResult> {
  const normalizedFile = normalizeMapKey(changedFile);
  const fileNodeId = graph.fileNodes.get(normalizedFile);
  if (!fileNodeId) return unmappedFileCascade(graph, normalizedFile);

  const changedSymbols = graph.changedSymbolsByFile.get(normalizedFile) ?? [];
  const symbolNodeIds = impactedSymbolNodeIds(graph, normalizedFile, changedSymbols);
  const importerFiles = linkedImportFiles(graph.edgesByTo.get(fileNodeId), graph, "from");
  const directCallers = filesWithIncomingEdges(graph, symbolNodeIds, "calls");
  const callerFiles =
    directCallers.length === 0 && changedSymbols.length > 0 && importerFiles.length > 0
      ? importerFiles
      : directCallers;
  const referenceFiles = filesWithIncomingEdges(graph, symbolNodeIds, "references");

  let neighborFiles = dedupe([...importerFiles, ...callerFiles, ...referenceFiles]).filter(
    (candidate) => normalizeMapKey(candidate) !== normalizedFile,
  );
  const directImports = linkedImportFiles(graph.edgesByFrom.get(fileNodeId), graph, "to");
  const downstreamModuleFiles = await downstreamModuleFilesFor(moduleGraph, normalizedFile);
  if (downstreamModuleFiles.length > 0) {
    neighborFiles = dedupe([...neighborFiles, ...downstreamModuleFiles]);
  }
  return {
    filePath: normalizedFile,
    changedSymbols,
    directImporters: importerFiles,
    directCallers: callerFiles,
    neighborFiles,
    riskFlags: cascadeRiskFlags(
      graph,
      symbolNodeIds,
      importerFiles,
      directImports,
      downstreamModuleFiles.length,
    ),
  };
}
