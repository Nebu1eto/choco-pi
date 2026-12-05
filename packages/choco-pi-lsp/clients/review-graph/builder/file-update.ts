import { isRuntimeString } from "../../../tools/runtime-values.ts";
import { readFile } from "node:fs/promises";
import { pathExists } from "../../path-exists.ts";
import * as path from "node:path";
import type { FactStore } from "../../dispatch/fact-store.ts";
import { featureHintMetadata } from "../../feature-hints.ts";
import { detectFileKind, type FileKind } from "../../file-kinds.ts";
import { detectFileRole } from "../../file-role.ts";
import { getOpenDocumentSymbols } from "../../lsp-document-symbols.ts";
import { normalizeMapKey, toProjectRelativePath } from "../../path-utils.ts";
import { logReviewGraph } from "../../review-graph-logger.ts";
import type { ReviewGraph, ReviewGraphEdge } from "../types.ts";
import {
  getFreshReviewGraphFileIr,
  reviewGraphIrContentHash,
  type JsTsReviewGraphIr,
  type ReviewGraphStructuralIr,
} from "../shared-extraction-ir.ts";
import { addEdge, addNode, rebuildIndexes } from "./graph-state.ts";
import { addJsTsFile, ensureReviewGraphFacts, upsertChangedSymbols } from "./js-ts-file.ts";
import { loadImportResolution } from "../import-resolvers.ts";
import {
  addLspFallbackSymbols,
  addTreeSitterFile,
  extractTreeSitterSymbols,
  mapKindToTreeSitterLanguage,
} from "./tree-sitter-file.ts";
import { MAIN_KINDS } from "./workspace-cache.ts";

export function ensureFileNode(
  graph: ReviewGraph,
  filePath: string,
  cwd: string,
  languageId: string,
): string {
  const normalized = normalizeMapKey(filePath);
  const hintPath = toProjectRelativePath(normalized, cwd);
  const existing = graph.fileNodes.get(normalized);
  if (existing) return existing;
  const fileNodeId = `file:${normalized}`;
  addNode(graph, {
    id: fileNodeId,
    kind: "file",
    language: languageId,
    filePath: normalized,
    metadata: featureHintMetadata(hintPath),
  });
  return fileNodeId;
}

async function resolveCxxInclude(
  cwd: string,
  filePath: string,
  source: string,
): Promise<string | undefined> {
  const candidates = [
    path.resolve(path.dirname(filePath), source),
    path.resolve(cwd, source),
    path.resolve(cwd, "include", source),
    path.resolve(cwd, "src", source),
  ];
  const root = path.resolve(cwd);
  for (const candidate of candidates) {
    if (!candidate.startsWith(root + path.sep) && candidate !== root) continue;
    if (detectFileKind(candidate) === "cxx" && (await pathExists(candidate))) {
      return normalizeMapKey(candidate);
    }
  }
  return undefined;
}

const LOCAL_CXX_INCLUDE = /^[ \t]*#[ \t]*include[ \t]+"([^"]+)"/;

function parseLocalCxxInclude(line: string): string | undefined {
  return LOCAL_CXX_INCLUDE.exec(line)?.[1];
}

async function addCxxIncludeEdges(
  graph: ReviewGraph,
  cwd: string,
  filePath: string,
  ignoredIds?: ReadonlySet<string>,
  contentOverride?: string | null,
): Promise<void> {
  let content = contentOverride;
  if (content === undefined) {
    try {
      content = await readFile(filePath, "utf-8");
    } catch {
      return;
    }
  }
  if (content === null) return;
  const fromNode = ensureFileNode(graph, filePath, cwd, "cpp");
  for (const line of content.split(/\r?\n/)) {
    const source = parseLocalCxxInclude(line);
    if (!source) continue;
    const target = await resolveCxxInclude(cwd, filePath, source);
    if (!target || ignoredIds?.has(target)) continue;
    const languageId = mapKindToTreeSitterLanguage("cxx", target) ?? "cpp";
    const toNode = ensureFileNode(graph, target, cwd, languageId);
    addEdge(graph, {
      from: fromNode,
      to: toNode,
      kind: "imports",
      metadata: { source },
    });
  }
}

export function removeFileOwnedGraphData(graph: ReviewGraph, filePath: string): ReviewGraphEdge[] {
  const normalized = normalizeMapKey(filePath);
  const fileNodeId = `file:${normalized}`;
  const removedIds = new Set<string>();
  const removedSymbolIds = new Set<string>();
  for (const [id, node] of graph.nodes) {
    if (node.filePath !== normalized) continue;
    removedIds.add(id);
    if (node.kind === "symbol") removedSymbolIds.add(id);
  }
  if (graph.nodes.has(fileNodeId)) removedIds.add(fileNodeId);

  const preservedIncomingSymbolEdges: ReviewGraphEdge[] = [];
  graph.edges = graph.edges.filter((edge) => {
    const fromRemoved = removedIds.has(edge.from);
    const toRemoved = removedIds.has(edge.to);
    if (fromRemoved) return false;
    if (removedSymbolIds.has(edge.to)) {
      preservedIncomingSymbolEdges.push({ ...edge });
      return false;
    }
    if (toRemoved && edge.to === fileNodeId) return true;
    return !toRemoved;
  });
  for (const id of removedIds) graph.nodes.delete(id);
  return preservedIncomingSymbolEdges;
}

interface FileGraphUpdate {
  graph: ReviewGraph;
  cwd: string;
  file: string;
  facts: FactStore;
  ignoredIds: ReadonlySet<string> | undefined;
  contentOverride: string | null | undefined;
  sharedIr: ReviewGraphStructuralIr | undefined;
}

function freshStructuralIr(
  cwd: string,
  file: string,
  contentOverride: string | null | undefined,
): ReviewGraphStructuralIr | undefined {
  if (!isRuntimeString(contentOverride)) return undefined;
  const contentHash = reviewGraphIrContentHash(contentOverride);
  return contentHash ? getFreshReviewGraphFileIr(cwd, file, contentHash)?.structural : undefined;
}

function seedJsTsFactsFromIr(update: FileGraphUpdate, ir: JsTsReviewGraphIr): void {
  const { facts, file } = update;
  facts.setFileFact(file, "file.content", update.contentOverride ?? "");
  facts.setFileFact(file, "file.imports", ir.imports);
  facts.setFileFact(file, "file.reexports", ir.reexports);
  facts.setFileFact(file, "file.functionSummaries", ir.functionSummaries);
  facts.setFileFact(file, "file.functionFactsCoverage", ir.coverage.calls);
  facts.setFileFact(file, "file.importFactsCoverage", ir.coverage.imports);
}

async function addJsTsFileToGraph(update: FileGraphUpdate): Promise<void> {
  const { graph, cwd, file, facts, contentOverride, sharedIr } = update;
  const dispatchOwnsContent =
    facts.getFileFact(file, "file.content") !== undefined && contentOverride == null;
  try {
    if (sharedIr?.kind === "jsts") {
      seedJsTsFactsFromIr(update, sharedIr);
    } else {
      await ensureReviewGraphFacts(file, cwd, facts, contentOverride);
    }
    const normalized = normalizeMapKey(file);
    const imports = facts.getFileFact(normalized, "file.imports") ?? [];
    const importResolution = await loadImportResolution(
      cwd,
      "typescript",
      normalized,
      imports.map((entry) => entry.source),
    );
    await addJsTsFile(graph, cwd, file, facts, importResolution, update.ignoredIds);
  } finally {
    if (!dispatchOwnsContent) facts.deleteFileFact(file, "file.content");
  }
}

function lspFallbackReason(responded: boolean, added: number): string {
  if (!responded) return "unavailable-or-failed";
  return added > 0 ? "added" : "empty-response";
}

async function addLspSymbolFallback(update: FileGraphUpdate, languageId: string): Promise<void> {
  const lspSymbols = await getOpenDocumentSymbols(update.file);
  const added = lspSymbols
    ? addLspFallbackSymbols(update.graph, update.file, languageId, lspSymbols)
    : 0;
  logReviewGraph({
    phase: "lsp_symbol_fallback",
    cwd: update.cwd,
    reason: lspFallbackReason(!!lspSymbols, added),
    nodes: added,
  });
}

async function addTreeSitterFileToGraph(update: FileGraphUpdate, kind: FileKind): Promise<void> {
  const { graph, cwd, file, ignoredIds, contentOverride, sharedIr } = update;
  const languageId = mapKindToTreeSitterLanguage(kind, file);
  if (!languageId) return;
  const irExtracted =
    sharedIr?.kind === "tree-sitter" && sharedIr.languageId === languageId
      ? sharedIr.extracted
      : undefined;
  const extracted =
    irExtracted ?? (await extractTreeSitterSymbols(file, languageId, contentOverride));
  const importResolution = await loadImportResolution(
    cwd,
    languageId,
    file,
    extracted.imports.map((entry) => entry.source),
  );
  await addTreeSitterFile(graph, cwd, file, languageId, extracted, importResolution, ignoredIds);
  if (extracted.symbols.length === 0) {
    await addLspSymbolFallback(update, languageId);
  }
  if (kind === "cxx") {
    await addCxxIncludeEdges(graph, cwd, file, ignoredIds, contentOverride);
  }
}

export async function addFileToGraph(
  graph: ReviewGraph,
  cwd: string,
  file: string,
  facts: FactStore,
  ignoredIds?: ReadonlySet<string>,
  contentOverride?: string | null,
): Promise<void> {
  const kind = detectFileKind(file);
  if (!kind || !MAIN_KINDS.has(kind)) return;
  if (detectFileRole(file) === "test") return;
  const update: FileGraphUpdate = {
    graph,
    cwd,
    file,
    facts,
    ignoredIds,
    contentOverride,
    sharedIr: freshStructuralIr(cwd, file, contentOverride),
  };
  if (kind === "jsts") {
    await addJsTsFileToGraph(update);
    return;
  }
  await addTreeSitterFileToGraph(update, kind);
}

function restoreValidIncomingEdges(graph: ReviewGraph, edges: ReviewGraphEdge[]): void {
  const existing = new Set(
    graph.edges.map(
      (edge) =>
        `${edge.from}\u0000${edge.to}\u0000${edge.kind}\u0000${JSON.stringify(edge.metadata ?? {})}`,
    ),
  );
  for (const edge of edges) {
    if (!graph.nodes.has(edge.from) || !graph.nodes.has(edge.to)) continue;
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}\u0000${JSON.stringify(edge.metadata ?? {})}`;
    if (existing.has(key)) continue;
    graph.edges.push(edge);
    existing.add(key);
  }
}

export interface GraphFileImportChange {
  filePath: string;
  existedBefore: boolean;
  existsAfter: boolean;
  priorTargets: string[];
  newTargets: string[];
}

export interface GraphImportDelta {
  fromGeneration: number | undefined;
  changes: GraphFileImportChange[];
}

export const _graphImportChanges = new WeakMap<ReviewGraph, GraphImportDelta>();

export function getGraphImportChanges(graph: ReviewGraph): GraphImportDelta | undefined {
  return _graphImportChanges.get(graph);
}

function importTargetsForFile(graph: ReviewGraph, filePath: string): string[] {
  const normalized = normalizeMapKey(filePath);
  const fileNodeId = graph.fileNodes.get(normalized) ?? `file:${normalized}`;
  const targets = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from !== fileNodeId) continue;
    if (edge.kind !== "imports") continue;
    const target = graph.nodes.get(edge.to)?.filePath;
    if (target) targets.add(normalizeMapKey(target));
  }
  return [...targets].sort((a, b) => a.localeCompare(b));
}

export async function updateGraphFiles(
  graph: ReviewGraph,
  cwd: string,
  files: string[],
  facts: FactStore,
  ignoredIds?: ReadonlySet<string>,
): Promise<GraphFileImportChange[]> {
  const prior = files.map((file) => ({
    filePath: normalizeMapKey(file),
    existedBefore: graph.fileNodes.has(normalizeMapKey(file)),
    priorTargets: importTargetsForFile(graph, file),
  }));
  const preservedIncoming: ReviewGraphEdge[] = [];
  for (const file of files) {
    preservedIncoming.push(...removeFileOwnedGraphData(graph, file));
    await addFileToGraph(graph, cwd, file, facts, ignoredIds);
  }
  restoreValidIncomingEdges(graph, preservedIncoming);
  resolveDeferredSymbolEdges(graph, false);
  rebuildIndexes(graph);
  graph.changedSymbolsByFile.clear();
  for (const file of files) {
    upsertChangedSymbols(graph, facts, file);
  }
  return prior.map(({ filePath, existedBefore, priorTargets }) => ({
    filePath,
    existedBefore,
    existsAfter: graph.fileNodes.has(filePath),
    priorTargets,
    newTargets: importTargetsForFile(graph, filePath),
  }));
}

export function resolveDeferredSymbolEdges(graph: ReviewGraph, rebuild = true): void {
  const symbolNameToIds = new Map<string, string[]>();
  for (const node of graph.nodes.values()) {
    if (node.kind !== "symbol" || !node.symbolName) continue;
    if (node.metadata?.unresolvedName) continue;
    const ids = symbolNameToIds.get(node.symbolName) ?? [];
    ids.push(node.id);
    symbolNameToIds.set(node.symbolName, ids);
  }

  graph.edges = graph.edges.map((edge) => {
    const targetNode = graph.nodes.get(edge.to);
    if (!targetNode?.metadata?.unresolvedName) return edge;
    const candidates = symbolNameToIds.get(targetNode.symbolName ?? "") ?? [];
    const importHint = edge.metadata?.importHintFile;
    const importHintFile = isRuntimeString(importHint) ? importHint : undefined;
    if (importHintFile) {
      const scoped = candidates.filter((id) => graph.nodes.get(id)?.filePath === importHintFile);
      if (scoped.length === 1) {
        return { ...edge, to: scoped[0], resolution: "import" };
      }
    }
    if (candidates.length === 1) {
      return { ...edge, to: candidates[0], resolution: "exact" };
    }
    return edge;
  });
  if (rebuild) rebuildIndexes(graph);
}
