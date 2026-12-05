import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import {
  arr,
  bool,
  compile,
  lit,
  map,
  obj,
  oneOf,
  opt,
  str,
  tuple,
  type Static,
} from "@earendil-works/pi-schema";
import {
  finite,
  isBoolean,
  isFiniteNumber,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.ts";
import { parseSymbolKey as parseCanonicalSymbolKey } from "./review-graph/symbol-id.ts";
import { normalizeMapKey, toProjectRelativePath } from "./path-utils.ts";
import type { Symbol, SymbolRef, SymbolResolution } from "./symbol-types.ts";

export type SymbolKey = string;

export type CallGraphResolution = SymbolResolution;
export type CallGraphEvidenceKind = "calls" | "references" | "mixed";

export interface CallGraphEvidenceCoverage {
  totalEvidence: number;
  callsEvidence: number;
  referencesEvidence: number;
  eligibleEvidence: number;
  resolvedEvidence: number;
  unresolvedEvidence: number;
  typeOnlyEvidence: number;
  unsupportedEvidence: number;
  sameFileEvidence: number;
  duplicateEvidence: number;
  complete: boolean;
  languages?: Record<string, "complete" | "partial" | "unavailable">;
}

export interface ResolvedCallEdge {
  callerFile: string;
  callerSymbol?: string;
  callerKey: SymbolKey;
  callerKind?: string;
  callerLine?: number;
  callerColumn?: number;
  calleeFile: string;
  calleeSymbol: string;
  calleeKey: SymbolKey;
  calleeKind?: string;
  calleeLine?: number;
  calleeColumn?: number;
  evidenceKind?: CallGraphEvidenceKind;
  resolution?: CallGraphResolution;
  evidenceCount?: number;
  weight: number;
}

export interface FunctionCallGraph {
  callees: Map<SymbolKey, Set<SymbolKey>>;
  callers: Map<SymbolKey, Set<SymbolKey>>;
  edges: ResolvedCallEdge[];
  inDegree: Map<SymbolKey, number>;
  unresolvedRefs: number;
  totalRefs: number;
  coverage?: CallGraphEvidenceCoverage;
  builtAt: string;
}

export interface CallGraphCacheIdentity {
  reviewGraphVersion: string;
  reviewGraphSignature: string;
}

interface PersistedCallGraph {
  version: typeof CALL_GRAPH_CACHE_VERSION;
  builtAt: string;
  reviewGraphVersion?: string;
  reviewGraphSignature?: string;
  edges: ResolvedCallEdge[];
  callees: [SymbolKey, SymbolKey[]][];
  callers: [SymbolKey, SymbolKey[]][];
  inDegree: [SymbolKey, number][];
  totalRefs?: number;
  unresolvedRefs?: number;
  coverage?: CallGraphEvidenceCoverage;
}

export const CALL_GRAPH_CACHE_VERSION = 5;

const PersistedEdgeSchema = obj(
  {
    callerFile: str(),
    callerSymbol: opt(str()),
    callerKey: str(),
    callerKind: opt(str()),
    callerLine: opt(finite()),
    callerColumn: opt(finite()),
    calleeFile: str(),
    calleeSymbol: str(),
    calleeKey: str(),
    calleeKind: opt(str()),
    calleeLine: opt(finite()),
    calleeColumn: opt(finite()),
    evidenceKind: opt(oneOf(["calls", "references", "mixed"])),
    resolution: opt(oneOf(["exact", "import", "receiver-type", "name-only", "unresolved"])),
    evidenceCount: opt(finite()),
    weight: finite(),
  },
  { open: true },
);
const PersistedCoverageSchema = obj(
  {
    totalEvidence: opt(finite()),
    callsEvidence: opt(finite()),
    referencesEvidence: opt(finite()),
    eligibleEvidence: opt(finite()),
    resolvedEvidence: opt(finite()),
    unresolvedEvidence: opt(finite()),
    typeOnlyEvidence: opt(finite()),
    unsupportedEvidence: opt(finite()),
    sameFileEvidence: opt(finite()),
    duplicateEvidence: opt(finite()),
    complete: opt(bool()),
    languages: opt(map(oneOf(["complete", "partial", "unavailable"]))),
  },
  { open: true },
);
const PersistedCallGraphSchema = obj(
  {
    version: lit(CALL_GRAPH_CACHE_VERSION),
    builtAt: str(),
    reviewGraphVersion: str(),
    reviewGraphSignature: str(),
    edges: arr(PersistedEdgeSchema),
    callees: arr(tuple([str(), arr(str())])),
    callers: arr(tuple([str(), arr(str())])),
    inDegree: arr(tuple([str(), finite()])),
    totalRefs: opt(finite()),
    unresolvedRefs: opt(finite()),
    coverage: opt(PersistedCoverageSchema),
  },
  { open: true },
);
type PersistedCallGraphRecord = Static<typeof PersistedCallGraphSchema>;
const isPersistedCallGraphRecord = compile(PersistedCallGraphSchema).check;

export type ImpactSeverity = "WillBreak" | "MayBreak" | "Review";

export interface ImpactResult {
  symbolKey: SymbolKey;
  depth: number;
  severity: ImpactSeverity;
}

function severityForDepth(depth: number): ImpactSeverity {
  if (depth === 1) return "WillBreak";
  if (depth === 2) return "MayBreak";
  return "Review";
}

export function impact(
  graph: FunctionCallGraph,
  startKey: SymbolKey,
  maxDepth = 3,
  minWeight = 0.1,
): ImpactResult[] {
  const results: ImpactResult[] = [];
  const visited = new Set<SymbolKey>([startKey]);
  const queue: Array<{ key: SymbolKey; depth: number }> = [{ key: startKey, depth: 0 }];

  const edgeWeightMap = new Map<string, number>();
  for (const edge of graph.edges) {
    const edgeKey = `${edge.calleeKey}→${edge.callerKey}`;
    const existing = edgeWeightMap.get(edgeKey) ?? 0;
    edgeWeightMap.set(edgeKey, Math.max(existing, edge.weight));
  }

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth >= maxDepth) continue;

    const directCallers = graph.callers.get(item.key);
    if (!directCallers) continue;

    for (const callerKey of directCallers) {
      if (visited.has(callerKey)) continue;

      const edgeKey = `${item.key}→${callerKey}`;
      const weight = edgeWeightMap.get(edgeKey) ?? 1.0;
      if (weight < minWeight) continue;

      visited.add(callerKey);
      const depth = item.depth + 1;
      results.push({ symbolKey: callerKey, depth, severity: severityForDepth(depth) });
      queue.push({ key: callerKey, depth });
    }
  }

  return results.sort((a, b) => a.depth - b.depth || a.symbolKey.localeCompare(b.symbolKey));
}

export function parseSymbolKey(
  key: SymbolKey,
  knownFilePath?: string,
): {
  filePath: string;
  symbolName?: string;
  kind?: string;
  line?: number;
} {
  return parseCanonicalSymbolKey(key, knownFilePath);
}

export function formatImpact(results: ImpactResult[], projectRoot: string): string {
  if (results.length === 0) return "";

  const willBreak = results.filter((r) => r.severity === "WillBreak");
  const mayBreak = results.filter((r) => r.severity === "MayBreak");
  const review = results.filter((r) => r.severity === "Review");

  const parts: string[] = [];

  const label = (r: ImpactResult) => {
    const parsed = parseSymbolKey(r.symbolKey);
    const name = parsed.symbolName ?? r.symbolKey;
    const file = toProjectRelativePath(parsed.filePath, projectRoot);
    return file ? `${name} (${file})` : name;
  };

  if (willBreak.length > 0) {
    parts.push(
      willBreak
        .slice(0, 3)
        .map((r) => `${label(r)} ⚠ WillBreak`)
        .join(", "),
    );
  }
  if (mayBreak.length > 0) {
    parts.push(
      mayBreak
        .slice(0, 2)
        .map((r) => `${label(r)} MayBreak`)
        .join(", "),
    );
  }
  if (review.length > 0) {
    parts.push(`${review.length} Review caller${review.length === 1 ? "" : "s"}`);
  }

  return parts.join(" → ");
}

const STDLIB_NAMES = new Set([
  "console",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Promise",
  "Error",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "JSON",
  "Date",
  "RegExp",
  "Symbol",
  "BigInt",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "fetch",
  "URL",
  "URLSearchParams",
  "Buffer",
  "process",
  "require",
  "print",
  "len",
  "range",
  "list",
  "dict",
  "str",
  "int",
  "float",
  "bool",
  "open",
  "isinstance",
  "issubclass",
  "type",
  "super",
  "hasattr",
  "getattr",
  "setattr",
  "enumerate",
  "zip",
  "map",
  "filter",
  "sorted",
  "reversed",
  "fmt",
  "log",
  "os",
  "io",
  "err",
  "make",
  "append",
  "cap",
  "copy",
  "close",
  "delete",
  "panic",
  "recover",
  "new",
  "eprintln",
  "eprint",
  "vec",
  "Some",
  "None",
  "Ok",
  "Err",
  "Box",
  "Rc",
  "Arc",
  "Vec",
  "HashMap",
  "HashSet",
  "format",
  "System",
  "toString",
  "equals",
  "hashCode",
  "Objects",
  "this",
  "self",
  "nil",
  "null",
  "undefined",
  "true",
  "false",
]);

function buildDefIndex(allSymbols: Map<string, Symbol[]>) {
  const byName = new Map<string, SymbolKey[]>();
  const byId = new Map<SymbolKey, Symbol>();
  for (const [, symbols] of allSymbols) {
    for (const sym of symbols) {
      if (!sym.name || !sym.id) continue;
      const key: SymbolKey = sym.id;
      byId.set(key, sym);
      const existing = byName.get(sym.name) ?? [];
      if (!existing.includes(key)) existing.push(key);
      byName.set(sym.name, existing);
    }
  }
  return { byName, byId };
}

function findEnclosingSymbol(symbols: Symbol[], refLine: number): Symbol | undefined {
  let best: Symbol | undefined;
  for (const sym of symbols) {
    if (
      sym.line <= refLine &&
      (sym.endLine === undefined || refLine <= sym.endLine) &&
      (sym.kind === "function" || sym.kind === "method")
    ) {
      if (!best || sym.line > best.line) best = sym;
    }
  }
  return best;
}

type DefIndex = ReturnType<typeof buildDefIndex>;

type CoverageCounter =
  | "totalEvidence"
  | "callsEvidence"
  | "referencesEvidence"
  | "eligibleEvidence"
  | "resolvedEvidence"
  | "unresolvedEvidence"
  | "typeOnlyEvidence"
  | "unsupportedEvidence"
  | "sameFileEvidence"
  | "duplicateEvidence";

interface CallGraphBuild {
  readonly defIndex: DefIndex;
  readonly hasInputCoverage: boolean;
  readonly coverage: CallGraphEvidenceCoverage;
  readonly callees: Map<SymbolKey, Set<SymbolKey>>;
  readonly callers: Map<SymbolKey, Set<SymbolKey>>;
  readonly inDegree: Map<SymbolKey, number>;
  readonly edgeByPair: Map<string, ResolvedCallEdge>;
  unresolvedRefs: number;
  totalRefs: number;
}

interface CallerFile {
  readonly callerFile: string;
  readonly callerFileKey: string;
  readonly callerSymbols: Symbol[];
}

interface CalleeCandidate {
  callee: Symbol;
  resolution: SymbolResolution;
  candidateCount: number;
}

type CalleeResolution =
  | { kind: "unresolved" }
  | { kind: "unsupported" }
  | { kind: "candidates"; candidates: CalleeCandidate[] };

const UNRESOLVED_CALLEE: CalleeResolution = { kind: "unresolved" };
const UNSUPPORTED_CALLEE: CalleeResolution = { kind: "unsupported" };

function emptyEvidenceCoverage(): CallGraphEvidenceCoverage {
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
    complete: false,
  };
}

function canonicalizeSymbolFiles(allSymbols: Map<string, Symbol[]>): Map<string, Symbol[]> {
  const canonicalSymbols = new Map<string, Symbol[]>();
  for (const [filePath, symbols] of allSymbols) {
    canonicalSymbols.set(normalizeMapKey(filePath), symbols);
  }
  return canonicalSymbols;
}

function countOwnEvidence(build: CallGraphBuild, counter: CoverageCounter): void {
  if (!build.hasInputCoverage) build.coverage[counter] += 1;
}

function countUnresolvedReference(build: CallGraphBuild): void {
  if (build.hasInputCoverage) return;
  build.unresolvedRefs += 1;
  build.coverage.unresolvedEvidence += 1;
}

function countEvidenceKind(build: CallGraphBuild, ref: SymbolRef): void {
  countOwnEvidence(build, "totalEvidence");
  const isReference = ref.evidenceKind === "references" || ref.referenceKind === "type";
  countOwnEvidence(build, isReference ? "referencesEvidence" : "callsEvidence");
}

function resolveTargetedCallee(
  defIndex: DefIndex,
  ref: SymbolRef,
  targetId: string,
): CalleeResolution {
  const callee = defIndex.byId.get(targetId);
  if (!callee || ref.resolution === "name-only" || ref.resolution === "unresolved") {
    return UNRESOLVED_CALLEE;
  }
  return {
    kind: "candidates",
    candidates: [{ callee, resolution: ref.resolution ?? "exact", candidateCount: 1 }],
  };
}

function resolveCalleesByName(
  defIndex: DefIndex,
  file: CallerFile,
  ref: SymbolRef,
): CalleeResolution {
  const refName = ref.symbolName ?? parseSymbolKey(ref.symbolId, file.callerFile).symbolName ?? "";
  if (STDLIB_NAMES.has(refName) || !refName) return UNSUPPORTED_CALLEE;
  const defs = defIndex.byName.get(refName);
  if (!defs || defs.length === 0) return UNRESOLVED_CALLEE;
  const crossFileDefs = defs
    .map((id) => defIndex.byId.get(id))
    .filter(
      (candidate): candidate is Symbol =>
        candidate !== undefined && normalizeMapKey(candidate.filePath) !== file.callerFileKey,
    );
  if (crossFileDefs.length === 0) return UNSUPPORTED_CALLEE;
  const resolution: SymbolResolution = crossFileDefs.length === 1 ? "exact" : "name-only";
  return {
    kind: "candidates",
    candidates: crossFileDefs.map((callee) => ({
      callee,
      resolution,
      candidateCount: crossFileDefs.length,
    })),
  };
}

function resolveCallees(defIndex: DefIndex, file: CallerFile, ref: SymbolRef): CalleeResolution {
  if (ref.targetId) return resolveTargetedCallee(defIndex, ref, ref.targetId);
  return resolveCalleesByName(defIndex, file, ref);
}

function countSameFileEvidence(build: CallGraphBuild): void {
  build.coverage.sameFileEvidence += 1;
  if (!build.hasInputCoverage) return;
  build.coverage.eligibleEvidence -= 1;
  build.coverage.resolvedEvidence -= 1;
}

function mergeDuplicateEdge(build: CallGraphBuild, pairKey: string, ref: SymbolRef): boolean {
  const existing = build.edgeByPair.get(pairKey);
  if (!existing) return false;
  existing.evidenceCount = (existing.evidenceCount ?? 1) + 1;
  existing.evidenceKind =
    existing.evidenceKind === ref.evidenceKind ? existing.evidenceKind : "mixed";
  return true;
}

function addToAdjacency(
  map: Map<SymbolKey, Set<SymbolKey>>,
  key: SymbolKey,
  value: SymbolKey,
): void {
  const values = map.get(key) ?? new Set<SymbolKey>();
  values.add(value);
  map.set(key, values);
}

interface CallSite {
  readonly file: CallerFile;
  readonly ref: SymbolRef;
  readonly enclosing: Symbol | undefined;
  readonly callerKey: SymbolKey;
}

function insertCallEdge(
  build: CallGraphBuild,
  site: CallSite,
  candidate: CalleeCandidate,
  pairKey: string,
): void {
  const { enclosing, callerKey, ref } = site;
  const { callee, resolution, candidateCount } = candidate;
  const weight = ref.evidenceKind ? 1 : 1 / Math.max(1, candidateCount);
  build.edgeByPair.set(pairKey, {
    callerFile: site.file.callerFile,
    callerSymbol: enclosing?.name,
    callerKey,
    callerKind: enclosing?.kind,
    callerLine: enclosing?.line,
    callerColumn: enclosing?.column,
    calleeFile: callee.filePath,
    calleeSymbol: callee.name,
    calleeKey: callee.id,
    calleeKind: callee.kind,
    calleeLine: callee.line,
    calleeColumn: callee.column,
    evidenceKind: ref.evidenceKind,
    resolution,
    evidenceCount: 1,
    weight,
  });
  addToAdjacency(build.callees, callerKey, callee.id);
  addToAdjacency(build.callers, callee.id, callerKey);
  build.inDegree.set(callee.id, (build.inDegree.get(callee.id) ?? 0) + weight);
}

function countEdgeEvidence(
  build: CallGraphBuild,
  producedEdge: boolean,
  duplicateRef: boolean,
): void {
  if (!producedEdge) return;
  if (!build.hasInputCoverage) {
    build.coverage.eligibleEvidence += 1;
    build.coverage.resolvedEvidence += 1;
  }
  if (duplicateRef) build.coverage.duplicateEvidence += 1;
}

function callSiteFor(build: CallGraphBuild, file: CallerFile, ref: SymbolRef): CallSite {
  const caller = ref.callerSymbolId ? build.defIndex.byId.get(ref.callerSymbolId) : undefined;
  const enclosing = caller ?? findEnclosingSymbol(file.callerSymbols, ref.line);
  return { file, ref, enclosing, callerKey: enclosing?.id ?? `file:${file.callerFile}` };
}

function addCallEdges(build: CallGraphBuild, site: CallSite, candidates: CalleeCandidate[]): void {
  let producedEdge = false;
  let duplicateRef = false;
  for (const candidate of candidates) {
    if (normalizeMapKey(candidate.callee.filePath) === site.file.callerFileKey) {
      countSameFileEvidence(build);
      continue;
    }
    producedEdge = true;
    const pairKey = `${site.callerKey}\u0000${candidate.callee.id}`;
    if (mergeDuplicateEdge(build, pairKey, site.ref)) {
      duplicateRef = true;
      continue;
    }
    insertCallEdge(build, site, candidate, pairKey);
  }
  countEdgeEvidence(build, producedEdge, duplicateRef);
}

function recordReference(build: CallGraphBuild, file: CallerFile, ref: SymbolRef): void {
  build.totalRefs += 1;
  countEvidenceKind(build, ref);
  if (ref.referenceKind === "type") {
    countOwnEvidence(build, "typeOnlyEvidence");
    return;
  }
  if (ref.evidenceKind && ref.referenceKind !== "call") {
    countOwnEvidence(build, "unsupportedEvidence");
    return;
  }
  const resolved = resolveCallees(build.defIndex, file, ref);
  if (resolved.kind === "unsupported") {
    countOwnEvidence(build, "unsupportedEvidence");
    return;
  }
  const ambiguousEvidence =
    resolved.kind === "candidates" &&
    Boolean(ref.evidenceKind) &&
    resolved.candidates.some(({ resolution }) => resolution === "name-only");
  if (resolved.kind === "unresolved" || ambiguousEvidence) {
    countUnresolvedReference(build);
    return;
  }
  addCallEdges(build, callSiteFor(build, file, ref), resolved.candidates);
}

function finishCallGraph(build: CallGraphBuild, symbolFileCount: number): FunctionCallGraph {
  const { coverage, hasInputCoverage } = build;
  if (hasInputCoverage) build.totalRefs = coverage.totalEvidence;
  const languagesKnownComplete = Object.values(coverage.languages ?? {}).every(
    (status) => status === "complete",
  );
  coverage.complete =
    coverage.complete &&
    hasInputCoverage &&
    coverage.unsupportedEvidence === 0 &&
    languagesKnownComplete &&
    (symbolFileCount > 0 || coverage.totalEvidence > 0);

  return {
    callees: build.callees,
    callers: build.callers,
    inDegree: build.inDegree,
    edges: [...build.edgeByPair.values()],
    unresolvedRefs: hasInputCoverage ? coverage.unresolvedEvidence : build.unresolvedRefs,
    totalRefs: build.totalRefs,
    coverage,
    builtAt: new Date().toISOString(),
  };
}

export function buildCallGraph(
  allSymbols: Map<string, Symbol[]>,
  allRefs: Map<string, SymbolRef[]>,
  inputCoverage?: CallGraphEvidenceCoverage,
): FunctionCallGraph {
  const canonicalSymbols = canonicalizeSymbolFiles(allSymbols);
  const build: CallGraphBuild = {
    defIndex: buildDefIndex(canonicalSymbols),
    hasInputCoverage: inputCoverage !== undefined,
    coverage: inputCoverage ? { ...inputCoverage } : emptyEvidenceCoverage(),
    callees: new Map(),
    callers: new Map(),
    inDegree: new Map(),
    edgeByPair: new Map(),
    unresolvedRefs: 0,
    totalRefs: 0,
  };
  for (const [callerFile, refs] of allRefs) {
    const callerFileKey = normalizeMapKey(callerFile);
    const file: CallerFile = {
      callerFile,
      callerFileKey,
      callerSymbols: canonicalSymbols.get(callerFileKey) ?? [],
    };
    for (const ref of refs) recordReference(build, file, ref);
  }
  return finishCallGraph(build, allSymbols.size);
}

interface CallGraphCachePaths {
  cacheFile: string;
  metaFile: string;
}

function callGraphCachePathsIn(dataDir: string): CallGraphCachePaths {
  return {
    cacheFile: path.join(dataDir, "cache", "call-graph.json"),
    metaFile: path.join(dataDir, "cache", "call-graph.meta.json"),
  };
}

function persistedCallGraphOf(
  graph: FunctionCallGraph,
  identity: CallGraphCacheIdentity,
): PersistedCallGraph {
  return {
    version: CALL_GRAPH_CACHE_VERSION,
    builtAt: graph.builtAt,
    reviewGraphVersion: identity.reviewGraphVersion,
    reviewGraphSignature: identity.reviewGraphSignature,
    edges: graph.edges,
    callees: [...graph.callees.entries()].map(([k, v]) => [k, [...v]]),
    callers: [...graph.callers.entries()].map(([k, v]) => [k, [...v]]),
    inDegree: [...graph.inDegree.entries()],
    totalRefs: graph.totalRefs,
    unresolvedRefs: graph.unresolvedRefs,
    coverage: graph.coverage,
  };
}

function callGraphMetaJson(graph: FunctionCallGraph): string {
  return JSON.stringify({ savedAt: new Date().toISOString(), edgeCount: graph.edges.length });
}

export function saveCallGraph(
  cwd: string,
  graph: FunctionCallGraph,
  identity: CallGraphCacheIdentity,
): void {
  const { cacheFile, metaFile } = callGraphCachePathsIn(getProjectDataDir(cwd));
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileAtomic(cacheFile, JSON.stringify(persistedCallGraphOf(graph, identity)));
    writeFileAtomic(metaFile, callGraphMetaJson(graph));
  } catch {}
}

export async function saveCallGraphAsync(
  cwd: string,
  graph: FunctionCallGraph,
  identity: CallGraphCacheIdentity,
): Promise<void> {
  const serialized = JSON.stringify(persistedCallGraphOf(graph, identity));
  const metaJson = callGraphMetaJson(graph);
  try {
    const { cacheFile, metaFile } = callGraphCachePathsIn(await getProjectDataDirAsync(cwd));
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    await writeFileAtomicAsync(cacheFile, serialized);
    await writeFileAtomicAsync(metaFile, metaJson);
  } catch {}
}

function inferLegacyCoverage(edges: ResolvedCallEdge[]): CallGraphEvidenceCoverage {
  let weightedTotalEvidence = 0;
  let weightedReferencesEvidence = 0;
  let weightedDuplicateEvidence = 0;
  for (const edge of edges) {
    const evidenceCount = edge.evidenceCount;
    const count =
      isFiniteNumber(evidenceCount) && Number.isFinite(evidenceCount) && evidenceCount > 0
        ? Math.floor(evidenceCount)
        : 1;
    const weight = Number.isFinite(edge.weight) && edge.weight >= 0 ? edge.weight : 1;
    weightedTotalEvidence += count * weight;
    weightedDuplicateEvidence += Math.max(0, count - 1) * weight;
    if (edge.evidenceKind === "references") weightedReferencesEvidence += count * weight;
  }
  const totalEvidence = Math.max(0, Math.round(weightedTotalEvidence));
  const referencesEvidence = Math.max(0, Math.round(weightedReferencesEvidence));
  const duplicateEvidence = Math.max(0, Math.round(weightedDuplicateEvidence));
  return {
    totalEvidence,
    callsEvidence: totalEvidence - referencesEvidence,
    referencesEvidence,
    eligibleEvidence: totalEvidence,
    resolvedEvidence: totalEvidence,
    unresolvedEvidence: 0,
    typeOnlyEvidence: 0,
    unsupportedEvidence: 0,
    sameFileEvidence: 0,
    duplicateEvidence,
    complete: false,
  };
}

function loadCoverage(
  rawCoverage: Partial<CallGraphEvidenceCoverage> | undefined,
  edges: ResolvedCallEdge[],
): CallGraphEvidenceCoverage {
  const inferred = inferLegacyCoverage(edges);
  return rawCoverage
    ? {
        ...inferred,
        ...rawCoverage,
      }
    : inferred;
}

function finiteCount<T>(value: T): value is T & number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function countsMatch(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}

function nonEmptyString<T>(value: T): value is T & string {
  return isString(value) && value.trim().length > 0;
}

function enumValue<U extends string>(value: LspBoundaryValue, values: readonly U[]): value is U {
  return isString(value) && values.some((candidate) => candidate === value);
}

const EDGE_EVIDENCE_KINDS = ["calls", "references", "mixed"] as const;
const EDGE_RESOLUTIONS = ["exact", "import", "receiver-type", "name-only", "unresolved"] as const;
const LANGUAGE_COVERAGE_STATUSES = ["complete", "partial", "unavailable"] as const;
const COVERAGE_COUNTERS: readonly CoverageCounter[] = [
  "totalEvidence",
  "callsEvidence",
  "referencesEvidence",
  "eligibleEvidence",
  "resolvedEvidence",
  "unresolvedEvidence",
  "typeOnlyEvidence",
  "unsupportedEvidence",
  "sameFileEvidence",
  "duplicateEvidence",
];

type PersistedEdgeRecord = PersistedCallGraphRecord["edges"][number];

function hasValidCacheHeader(raw: PersistedCallGraphRecord): boolean {
  if (!raw || raw.version !== CALL_GRAPH_CACHE_VERSION || !nonEmptyString(raw.builtAt))
    return false;
  if (!nonEmptyString(raw.reviewGraphVersion) || !nonEmptyString(raw.reviewGraphSignature)) {
    return false;
  }
  const coverageIsRecord =
    Boolean(raw.coverage) && isObjectRecord(raw.coverage) && !Array.isArray(raw.coverage);
  if (raw.coverage !== undefined && !coverageIsRecord) return false;
  return (
    Array.isArray(raw.edges) &&
    Array.isArray(raw.callees) &&
    Array.isArray(raw.callers) &&
    Array.isArray(raw.inDegree)
  );
}

function hasValidCoverageLanguages(languages: CallGraphEvidenceCoverage["languages"]): boolean {
  if (languages === undefined) return true;
  if (!languages || !isObjectRecord(languages) || Array.isArray(languages)) return false;
  return Object.entries(languages).every(
    ([language, status]) =>
      nonEmptyString(language) && enumValue(status, LANGUAGE_COVERAGE_STATUSES),
  );
}

function classifiedEvidence(coverage: CallGraphEvidenceCoverage, resolvedEvidence: number): number {
  return (
    resolvedEvidence +
    coverage.unresolvedEvidence +
    coverage.typeOnlyEvidence +
    coverage.unsupportedEvidence +
    coverage.sameFileEvidence
  );
}

function hasConsistentCoverage(coverage: CallGraphEvidenceCoverage): boolean {
  if (!isBoolean(coverage.complete)) return false;
  if (COVERAGE_COUNTERS.some((counter) => !finiteCount(coverage[counter]))) return false;
  if (!hasValidCoverageLanguages(coverage.languages)) return false;
  if (coverage.callsEvidence + coverage.referencesEvidence !== coverage.totalEvidence) return false;
  if (coverage.resolvedEvidence > coverage.eligibleEvidence) return false;
  if (coverage.eligibleEvidence !== coverage.resolvedEvidence) return false;
  if (classifiedEvidence(coverage, coverage.resolvedEvidence) !== coverage.totalEvidence) {
    return false;
  }
  if (!coverage.complete) return true;
  if (coverage.unsupportedEvidence > 0) return false;
  return Object.values(coverage.languages ?? {}).every((status) => status === "complete");
}

function hasValidEdgeEndpoints(edge: PersistedEdgeRecord): boolean {
  return (
    Boolean(edge) &&
    isObjectRecord(edge) &&
    nonEmptyString(edge.callerKey) &&
    nonEmptyString(edge.calleeKey) &&
    nonEmptyString(edge.callerFile) &&
    nonEmptyString(edge.calleeFile) &&
    nonEmptyString(edge.calleeSymbol) &&
    isFiniteNumber(edge.weight) &&
    edge.weight > 0 &&
    edge.weight <= 1
  );
}

function isAbsentOr<T>(value: T | undefined, valid: (present: T) => boolean): boolean {
  return value === undefined || valid(value);
}

function hasValidEdgeAnnotations(edge: PersistedEdgeRecord): boolean {
  return (
    isAbsentOr(edge.callerSymbol, nonEmptyString) &&
    isAbsentOr(edge.callerKind, nonEmptyString) &&
    isAbsentOr(edge.calleeKind, nonEmptyString) &&
    isAbsentOr(edge.evidenceKind, (kind) => enumValue(kind, EDGE_EVIDENCE_KINDS)) &&
    isAbsentOr(edge.resolution, (resolution) => enumValue(resolution, EDGE_RESOLUTIONS)) &&
    isAbsentOr(edge.evidenceCount, (count) => finiteCount(count) && count >= 1)
  );
}

function edgeKeysMatchFiles(edge: PersistedEdgeRecord): boolean {
  const callerIdentity = parseCanonicalSymbolKey(edge.callerKey, edge.callerFile);
  const calleeIdentity = parseCanonicalSymbolKey(edge.calleeKey, edge.calleeFile);
  if (normalizeMapKey(callerIdentity.filePath) !== normalizeMapKey(edge.callerFile)) return false;
  if (normalizeMapKey(calleeIdentity.filePath) !== normalizeMapKey(edge.calleeFile)) return false;
  if (calleeIdentity.symbolName !== undefined && calleeIdentity.symbolName !== edge.calleeSymbol) {
    return false;
  }
  return (
    callerIdentity.symbolName === undefined ||
    edge.callerSymbol === undefined ||
    callerIdentity.symbolName === edge.callerSymbol
  );
}

interface ExpectedEdgeIndex {
  readonly callees: Map<string, Set<string>>;
  readonly callers: Map<string, Set<string>>;
  readonly inDegree: Map<string, number>;
  weightedEdgeEvidence: number;
  weightedDuplicateEvidence: number;
}

function addExpectedEdge(index: ExpectedEdgeIndex, edge: PersistedEdgeRecord): void {
  const evidenceCount = edge.evidenceCount ?? 1;
  index.weightedEdgeEvidence += evidenceCount * edge.weight;
  index.weightedDuplicateEvidence += (evidenceCount - 1) * edge.weight;
  addToAdjacency(index.callees, edge.callerKey, edge.calleeKey);
  addToAdjacency(index.callers, edge.calleeKey, edge.callerKey);
  index.inDegree.set(edge.calleeKey, (index.inDegree.get(edge.calleeKey) ?? 0) + edge.weight);
}

function indexPersistedEdges(edges: PersistedEdgeRecord[]): ExpectedEdgeIndex | undefined {
  const index: ExpectedEdgeIndex = {
    callees: new Map(),
    callers: new Map(),
    inDegree: new Map(),
    weightedEdgeEvidence: 0,
    weightedDuplicateEvidence: 0,
  };
  const pairKeys = new Set<string>();
  for (const edge of edges) {
    if (!hasValidEdgeEndpoints(edge) || !hasValidEdgeAnnotations(edge)) return undefined;
    if (!edgeKeysMatchFiles(edge)) return undefined;
    const pair = `${edge.callerKey}\u0000${edge.calleeKey}`;
    if (pairKeys.has(pair)) return undefined;
    pairKeys.add(pair);
    addExpectedEdge(index, edge);
  }
  return index;
}

function edgeEvidenceMatchesCoverage(
  index: ExpectedEdgeIndex,
  coverage: CallGraphEvidenceCoverage,
): boolean {
  return (
    countsMatch(index.weightedEdgeEvidence, coverage.resolvedEvidence) &&
    countsMatch(index.weightedDuplicateEvidence, coverage.duplicateEvidence) &&
    countsMatch(coverage.totalEvidence, classifiedEvidence(coverage, index.weightedEdgeEvidence))
  );
}

function refCountsMatchCoverage(
  raw: PersistedCallGraphRecord,
  coverage: CallGraphEvidenceCoverage,
): boolean {
  const totalRefsValid = isAbsentOr(
    raw.totalRefs,
    (totalRefs) => finiteCount(totalRefs) && totalRefs === coverage.totalEvidence,
  );
  const unresolvedRefsValid = isAbsentOr(
    raw.unresolvedRefs,
    (unresolvedRefs) =>
      finiteCount(unresolvedRefs) && unresolvedRefs === coverage.unresolvedEvidence,
  );
  return totalRefsValid && unresolvedRefsValid;
}

function readAdjacency(
  entries: readonly (readonly [string, readonly string[]])[],
): Map<string, Set<string>> | undefined {
  const result = new Map<string, Set<string>>();
  for (const [key, keys] of entries) {
    if (!nonEmptyString(key) || keys.some((value) => !nonEmptyString(value))) return undefined;
    if (new Set(keys).size !== keys.length || result.has(key)) return undefined;
    result.set(key, new Set(keys));
  }
  return result;
}

function sameAdjacency(
  actual: Map<string, Set<string>> | undefined,
  expected: Map<string, Set<string>>,
): boolean {
  if (!actual || actual.size !== expected.size) return false;
  for (const [key, values] of expected) {
    const got = actual.get(key);
    if (!got || got.size !== values.size || [...values].some((value) => !got.has(value))) {
      return false;
    }
  }
  return true;
}

function readInDegree(
  entries: PersistedCallGraphRecord["inDegree"],
): Map<string, number> | undefined {
  const result = new Map<string, number>();
  for (const entry of entries) {
    const valid =
      Array.isArray(entry) &&
      nonEmptyString(entry[0]) &&
      isFiniteNumber(entry[1]) &&
      entry[1] >= 0 &&
      !result.has(entry[0]);
    if (!valid) return undefined;
    result.set(entry[0], entry[1]);
  }
  return result;
}

function sameInDegree(
  actual: Map<string, number> | undefined,
  expected: Map<string, number>,
): boolean {
  if (!actual || actual.size !== expected.size) return false;
  for (const [key, value] of expected) {
    if (actual.get(key) !== value) return false;
  }
  return true;
}

function validatePersistedCallGraph(
  raw: PersistedCallGraphRecord,
  coverage: CallGraphEvidenceCoverage,
): boolean {
  if (!hasValidCacheHeader(raw) || !hasConsistentCoverage(coverage)) return false;
  const expected = indexPersistedEdges(raw.edges);
  if (!expected || !edgeEvidenceMatchesCoverage(expected, coverage)) return false;
  if (!refCountsMatchCoverage(raw, coverage)) return false;
  const actualCallees = readAdjacency(raw.callees);
  const actualCallers = readAdjacency(raw.callers);
  if (!actualCallees || !actualCallers) return false;
  if (!sameAdjacency(actualCallees, expected.callees)) return false;
  if (!sameAdjacency(actualCallers, expected.callers)) return false;
  return sameInDegree(readInDegree(raw.inDegree), expected.inDegree);
}

export function loadCallGraph(
  cwd: string,
  expectedIdentity?: CallGraphCacheIdentity,
):
  | {
      graph: FunctionCallGraph;
      identity: CallGraphCacheIdentity;
    }
  | undefined {
  const { cacheFile } = callGraphCachePathsIn(getProjectDataDir(cwd));
  try {
    const raw: LspBoundaryValue = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    return callGraphFromPersisted(raw, expectedIdentity);
  } catch {
    return undefined;
  }
}

export async function loadCallGraphAsync(
  cwd: string,
  expectedIdentity?: CallGraphCacheIdentity,
): Promise<LoadedCallGraph | undefined> {
  try {
    const { cacheFile } = callGraphCachePathsIn(await getProjectDataDirAsync(cwd));
    const raw: LspBoundaryValue = JSON.parse(await fsp.readFile(cacheFile, "utf-8"));
    return callGraphFromPersisted(raw, expectedIdentity);
  } catch {
    return undefined;
  }
}

interface LoadedCallGraph {
  graph: FunctionCallGraph;
  identity: CallGraphCacheIdentity;
}

function callGraphFromPersisted(
  raw: LspBoundaryValue,
  expectedIdentity: CallGraphCacheIdentity | undefined,
): LoadedCallGraph | undefined {
  if (!isPersistedCallGraphRecord(raw)) return undefined;
  const identity: CallGraphCacheIdentity = {
    reviewGraphVersion: raw.reviewGraphVersion,
    reviewGraphSignature: raw.reviewGraphSignature,
  };
  if (
    expectedIdentity &&
    (identity.reviewGraphVersion !== expectedIdentity.reviewGraphVersion ||
      identity.reviewGraphSignature !== expectedIdentity.reviewGraphSignature)
  )
    return undefined;

  const coverage = loadCoverage(raw.coverage, raw.edges);
  if (!validatePersistedCallGraph(raw, coverage)) return undefined;
  return {
    graph: {
      callees: new Map(raw.callees.map(([k, v]: [string, string[]]) => [k, new Set(v)])),
      callers: new Map(raw.callers.map(([k, v]: [string, string[]]) => [k, new Set(v)])),
      inDegree: new Map(raw.inDegree),
      edges: raw.edges,
      unresolvedRefs: raw.unresolvedRefs ?? coverage.unresolvedEvidence,
      totalRefs: raw.totalRefs ?? coverage.totalEvidence,
      coverage,
      builtAt: raw.builtAt,
    },
    identity,
  };
}
