import { isRuntimeNumber } from "../../../tools/runtime-values.ts";
import type { CallGraphEvidenceCoverage } from "../../call-graph.ts";
import { isObjectRecord } from "../../runtime-guards.ts";
import type { ReviewGraph, ReviewGraphEdge, ReviewGraphNode } from "../types.ts";
import type { Symbol as GraphSymbol, SymbolKind, SymbolRef } from "../../symbol-types.ts";

type ExtractionStatus = "complete" | "partial" | "unavailable";
type EvidenceReferenceKind = "call" | "type" | "unknown";

const SYMBOL_KINDS: ReadonlySet<string> = new Set([
  "class",
  "interface",
  "type",
  "variable",
  "method",
  "property",
  "function",
]);

function isSymbolKind(value: string): value is SymbolKind {
  return SYMBOL_KINDS.has(value);
}

function numberMetadata(node: ReviewGraphNode | undefined, key: string): number | undefined {
  const value = node?.metadata?.[key];
  return isRuntimeNumber(value) && Number.isFinite(value) ? value : undefined;
}

function symbolKindOf(node: ReviewGraphNode): SymbolKind {
  const kind = node.symbolKind;
  return kind !== undefined && isSymbolKind(kind) ? kind : "function";
}

function emptyEvidenceCoverage(graph: ReviewGraph): CallGraphEvidenceCoverage {
  return {
    totalEvidence: 0,
    callsEvidence: 0,
    referencesEvidence: 0,
    eligibleEvidence: 0,
    resolvedEvidence: 0,
    unresolvedEvidence: 0,
    typeOnlyEvidence: 0,
    unsupportedEvidence: 0,
    sameFileEvidence: 0,
    duplicateEvidence: 0,
    complete: graph.persistCoverage?.partial !== true && graph.persistCoverage?.inProgress !== true,
    languages: {},
  };
}

function appendToList<Value>(lists: Map<string, Value[]>, key: string, value: Value): void {
  const list = lists.get(key) ?? [];
  list.push(value);
  lists.set(key, list);
}

function collectGraphSymbols(graph: ReviewGraph) {
  const allSymbols = new Map<string, GraphSymbol[]>();
  const nodeSymbols = new Map<string, GraphSymbol>();
  for (const node of graph.nodes.values()) {
    if (node.kind !== "symbol" || !node.filePath || !node.symbolName) continue;
    const sym: GraphSymbol = {
      id: node.id,
      name: node.symbolName,
      kind: symbolKindOf(node),
      filePath: node.filePath,
      line: numberMetadata(node, "line") ?? 1,
      endLine: numberMetadata(node, "endLine"),
      column: numberMetadata(node, "column") ?? 1,
      isExported: node.exported === true,
    };
    nodeSymbols.set(node.id, sym);
    appendToList(allSymbols, node.filePath, sym);
  }
  return { allSymbols, nodeSymbols };
}

function callerFileOf(
  edge: ReviewGraphEdge,
  fromNode: ReviewGraphNode | undefined,
): string | undefined {
  if (fromNode?.kind === "symbol" || fromNode?.kind === "file") return fromNode.filePath;
  return edge.from.startsWith("file:") ? edge.from.slice("file:".length) : undefined;
}

function referenceKindOf(edge: ReviewGraphEdge): EvidenceReferenceKind {
  if (edge.kind === "calls") return "call";
  const referenceKind = edge.metadata?.referenceKind;
  if (referenceKind === "call" || referenceKind === "type") return referenceKind;
  return "unknown";
}

function edgePosition(
  edge: ReviewGraphEdge,
  fromNode: ReviewGraphNode | undefined,
  key: "line" | "column",
): number {
  const value = edge.metadata?.[key];
  return isRuntimeNumber(value) ? value : (numberMetadata(fromNode, key) ?? 1);
}

function edgeTargetName(edge: ReviewGraphEdge, targetNode: ReviewGraphNode | undefined) {
  if (targetNode?.symbolName !== undefined) return targetNode.symbolName;
  return edge.to.startsWith("symbol-name:") ? edge.to.slice("symbol-name:".length) : undefined;
}

function edgeResolution(edge: ReviewGraphEdge, targetNode: ReviewGraphNode | undefined) {
  if (edge.resolution !== undefined) return edge.resolution;
  return targetNode && !targetNode.metadata?.unresolvedName ? "exact" : "unresolved";
}

function countReferenceEvidence(
  coverage: CallGraphEvidenceCoverage,
  ref: SymbolRef,
  targetSymbol: GraphSymbol | undefined,
): void {
  if (ref.referenceKind === "type") {
    coverage.typeOnlyEvidence++;
    return;
  }
  if (ref.referenceKind !== "call") {
    coverage.unsupportedEvidence++;
    return;
  }
  if (!targetSymbol || ref.resolution === "name-only" || ref.resolution === "unresolved") {
    coverage.unresolvedEvidence++;
    return;
  }
  coverage.eligibleEvidence++;
  coverage.resolvedEvidence++;
}

function refFromEdge(edge: ReviewGraphEdge, graph: ReviewGraph, callerFile: string): SymbolRef {
  const fromNode = graph.nodes.get(edge.from);
  const targetNode = graph.nodes.get(edge.to);
  const targetName = edgeTargetName(edge, targetNode);
  return {
    symbolId: targetName ? `${callerFile}:${targetName}` : edge.to,
    filePath: callerFile,
    line: edgePosition(edge, fromNode, "line"),
    column: edgePosition(edge, fromNode, "column"),
    evidenceKind: edge.kind === "calls" ? "calls" : "references",
    referenceKind: referenceKindOf(edge),
    targetId: edge.to,
    callerSymbolId: fromNode?.kind === "symbol" ? fromNode.id : undefined,
    resolution: edgeResolution(edge, targetNode),
    targetName,
    targetKind: targetNode?.symbolKind,
    targetFilePath: targetNode?.filePath,
    targetLine: numberMetadata(targetNode, "line"),
    targetColumn: numberMetadata(targetNode, "column"),
  };
}

function collectEdgeReferences(
  graph: ReviewGraph,
  nodeSymbols: ReadonlyMap<string, GraphSymbol>,
  coverage: CallGraphEvidenceCoverage,
): Map<string, SymbolRef[]> {
  const allRefs = new Map<string, SymbolRef[]>();
  for (const edge of graph.edges) {
    if (edge.kind !== "calls" && edge.kind !== "references") continue;
    coverage.totalEvidence++;
    if (edge.kind === "calls") coverage.callsEvidence++;
    else coverage.referencesEvidence++;

    const callerFile = callerFileOf(edge, graph.nodes.get(edge.from));
    if (!callerFile) {
      coverage.unsupportedEvidence++;
      continue;
    }
    const ref = refFromEdge(edge, graph, callerFile);
    appendToList(allRefs, ref.filePath, ref);
    countReferenceEvidence(coverage, ref, nodeSymbols.get(edge.to));
  }
  return allRefs;
}

function fileExtractionStatus(node: ReviewGraphNode): ExtractionStatus {
  const extraction = node.metadata?.extractionCoverage;
  const statuses = isObjectRecord(extraction) ? Object.values(extraction) : [];
  if (statuses.length === 0 || statuses.includes("unavailable")) return "unavailable";
  return statuses.includes("partial") ? "partial" : "complete";
}

function mergeExtractionStatus(
  prior: ExtractionStatus | undefined,
  status: ExtractionStatus,
): ExtractionStatus {
  if (prior === "unavailable" || status === "unavailable") return "unavailable";
  if (prior === "partial" || status === "partial") return "partial";
  return status;
}

function applyFileExtractionCoverage(
  graph: ReviewGraph,
  coverage: CallGraphEvidenceCoverage,
): void {
  const languages = coverage.languages ?? {};
  coverage.languages = languages;
  let sawRelevantFileNode = false;
  for (const node of graph.nodes.values()) {
    if (node.kind !== "file") continue;
    sawRelevantFileNode = true;
    const languageStatus = fileExtractionStatus(node);
    if (languageStatus !== "complete") coverage.complete = false;
    if (node.language) {
      languages[node.language] = mergeExtractionStatus(languages[node.language], languageStatus);
    }
  }
  if (!sawRelevantFileNode) coverage.complete = false;
}

export function extractSymbolsAndRefsFromGraph(graph: ReviewGraph) {
  const coverage = emptyEvidenceCoverage(graph);
  const { allSymbols, nodeSymbols } = collectGraphSymbols(graph);
  const allRefs = collectEdgeReferences(graph, nodeSymbols, coverage);
  applyFileExtractionCoverage(graph, coverage);
  return { allSymbols, allRefs, coverage };
}
