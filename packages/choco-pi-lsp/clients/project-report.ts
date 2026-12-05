import { assignOptionalProperties } from "./optional-properties.ts";
import { isFiniteNumber } from "./runtime-guards.ts";

import * as path from "node:path";
import { normalizeMapKey, toProjectRelativePath } from "./path-utils.ts";
import { loadProjectSnapshotWithoutWordIndexAsync } from "./project-snapshot.ts";
import type { ReviewGraph } from "./review-graph/types.ts";

type SuggestedNextResultContract = {
  tool: "module_report";
  path: string;
};
type ComputeEntryPointsResultContract = {
  entryPoints: ProjectReportEntryPoint[];
  entryPointFiles: Set<string>;
};
type ComputeDeadWeightResultContract = { files: DeadWeightFile[]; disclaimer: string };

export interface ProjectReportOptions {
  limit?: number;
  focus?: string;
  view?: "compact";
}

export interface ProjectReportTrust {
  graphBuiltAt: string;
  filesCovered: number;
  filesTotal: number;
  coverage: number;
  resolution: {
    exact: number;
    import: number;
    receiverType: number;
    nameOnly: number;
    sampleSize: number;
  };
  stale: boolean;
  lowCoverage: boolean;
  persistCoverage?: ReviewGraph["persistCoverage"];
  notes: string[];
}

export interface ProjectReportFileRef {
  suggestedNext: { tool: "module_report"; path: string };
}

export interface ProjectReportHub extends ProjectReportFileRef {
  file: string;
  fanIn: number;
  blastRadius: number;
  role?: string;
}

export interface ProjectReportEntryPoint extends ProjectReportFileRef {
  file: string;
  fanIn: number;
  fanOut: number;
}

export interface DirectoryEdge {
  from: string;
  to: string;
  count: number;
}

export interface DirectoryCycle {
  dirs: string[];
  edgeCount: number;
}

export interface LayeringViolation {
  from: string;
  to: string;
  count: number;
  dominantCount: number;
}

export interface SubsystemMap {
  directories: string[];
  edges: DirectoryEdge[];
  cycles: DirectoryCycle[];
  violations: LayeringViolation[];
}

export interface RiskHotspot extends ProjectReportFileRef {
  file: string;
  fanIn: number;
  maxComplexity: number;
  score: number;
}

export interface DeadWeightFile extends ProjectReportFileRef {
  file: string;
}

export interface ProjectReport {
  available: boolean;
  hint?: string;
  lastBuildAttempt?: {
    when: string;
    outcome: "running" | "succeeded" | "skipped" | "failed";
    reason?: string;
  };
  view?: "compact";
  trust?: ProjectReportTrust;
  hubs?: ProjectReportHub[];
  entryPoints?: ProjectReportEntryPoint[];
  subsystems?: SubsystemMap;
  riskHotspots?: RiskHotspot[];
  deadWeight?: {
    files: DeadWeightFile[];
    disclaimer: string;
  };
}

const DEFAULT_LIMIT = 10;
const STALE_THRESHOLD_MS = 15 * 60_000;
const LOW_COVERAGE_THRESHOLD = 0.8;
const DEAD_WEIGHT_DISCLAIMER =
  "Low confidence: dynamic imports, runtime registration, and test-only " +
  "reachability all produce false positives here — verify with a real " +
  "usage search (symbol_search/grep) before deleting anything listed.";

function clampLimit(limit: number | undefined): number {
  return Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
}

function toDisplayPath(p: string, projectRoot: string): string {
  return toProjectRelativePath(p, projectRoot);
}

export function _toDisplayPathForTests(p: string, projectRoot: string): string {
  return toDisplayPath(p, projectRoot);
}

function suggestedNext(displayPath: string): SuggestedNextResultContract {
  return { tool: "module_report", path: displayPath };
}

function normalizeFocus(focus: string | undefined): string[] {
  return (focus ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_.]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 3)
    .slice(0, 8);
}

function focusScore(text: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const haystack = text.toLowerCase();
  return terms.reduce((score, term) => score + (haystack.includes(term) ? 6 : 0), 0);
}

interface FileDegrees {
  fanIn: Map<string, Set<string>>;
  fanOut: Map<string, Set<string>>;
}

function buildFileDegrees(graph: ReviewGraph): FileDegrees {
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (edge.kind !== "imports") continue;
    if (edge.from === edge.to) continue;
    const fromNode = graph.nodes.get(edge.from);
    const toNode = graph.nodes.get(edge.to);
    if (fromNode?.kind !== "file") continue;
    if (toNode?.kind !== "file") continue;
    let outSet = fanOut.get(edge.from);
    if (!outSet) {
      outSet = new Set();
      fanOut.set(edge.from, outSet);
    }
    outSet.add(edge.to);
    let inSet = fanIn.get(edge.to);
    if (!inSet) {
      inSet = new Set();
      fanIn.set(edge.to, inSet);
    }
    inSet.add(edge.from);
  }
  return { fanIn, fanOut };
}

interface ResolutionCounts {
  exact: number;
  import: number;
  receiverType: number;
  nameOnly: number;
}

const RESOLUTION_COUNT_KEYS = new Map<string, keyof ResolutionCounts>([
  ["exact", "exact"],
  ["import", "import"],
  ["receiver-type", "receiverType"],
  ["name-only", "nameOnly"],
]);

function countEdgeResolutions(graph: ReviewGraph): ResolutionCounts {
  const counts: ResolutionCounts = { exact: 0, import: 0, receiverType: 0, nameOnly: 0 };
  for (const edge of graph.edges) {
    if (edge.kind !== "calls" && edge.kind !== "references") continue;
    const key =
      edge.resolution === undefined ? undefined : RESOLUTION_COUNT_KEYS.get(edge.resolution);
    if (key) counts[key] += 1;
  }
  return counts;
}

function staleGraphNote(ageMs: number): string {
  const ageMin = Math.round(ageMs / 60_000);
  return `Graph is stale: built ${ageMin}m ago. Sections below may miss recent edits — run pilens_rebuild or re-analyze to refresh.`;
}

function lowCoverageNote(
  graph: ReviewGraph,
  filesCovered: number,
  filesTotal: number,
  coverage: number,
): string {
  const p = graph.persistCoverage;
  if (!p?.partial) {
    return `Low coverage: only ${filesCovered}/${filesTotal} project files (${Math.round(coverage * 100)}%) are in the graph — whole subsystems may be invisible below.`;
  }
  const totalFiles = p.totalFiles ?? filesCovered;
  const persistedFiles = p.persistedFiles ?? filesCovered;
  if (p.sourceFilesTruncated) {
    return `Partial source walk: at least ${totalFiles} source files were represented before the visited-entry budget stopped enumeration; ${persistedFiles} files are in this graph.`;
  }
  return `Partial persisted graph: ${p.persistedNodes}/${p.totalNodes} nodes, ${p.persistedEdges}/${p.totalEdges} edges, and ${persistedFiles}/${totalFiles} files were retained under the ${p.cap}-element cap — whole subsystems may be invisible below.`;
}

async function computeTrust(graph: ReviewGraph, cwd: string): Promise<ProjectReportTrust> {
  const filesCovered = graph.fileNodes.size;
  const snapshot = await loadProjectSnapshotWithoutWordIndexAsync(cwd);
  const snapshotFileCount = snapshot ? Object.keys(snapshot.files).length : 0;
  const persistedTotal = graph.persistCoverage?.totalFiles ?? 0;
  const filesTotal = Math.max(filesCovered, snapshotFileCount, persistedTotal);
  const coverage = filesTotal > 0 ? filesCovered / filesTotal : 1;

  const counts = countEdgeResolutions(graph);
  const sampleSize = counts.exact + counts.import + counts.receiverType + counts.nameOnly;
  const frac = (n: number) => (sampleSize > 0 ? n / sampleSize : 0);

  const ageMs = Date.now() - Date.parse(graph.builtAt);
  const stale = Number.isFinite(ageMs) && ageMs > STALE_THRESHOLD_MS;
  const lowCoverage = coverage < LOW_COVERAGE_THRESHOLD || graph.persistCoverage?.partial === true;

  const notes: string[] = [];
  if (stale) notes.push(staleGraphNote(ageMs));
  if (lowCoverage) notes.push(lowCoverageNote(graph, filesCovered, filesTotal, coverage));

  return {
    graphBuiltAt: graph.builtAt,
    filesCovered,
    filesTotal,
    coverage,
    resolution: {
      exact: frac(counts.exact),
      import: frac(counts.import),
      receiverType: frac(counts.receiverType),
      nameOnly: frac(counts.nameOnly),
      sampleSize,
    },
    stale,
    lowCoverage,
    persistCoverage: graph.persistCoverage?.partial ? graph.persistCoverage : undefined,
    notes,
  };
}

function roleFor(graph: ReviewGraph, filePath: string): string | undefined {
  const symbolIds = graph.symbolNodesByFile.get(filePath) ?? [];
  const scored: Array<{ name: string; refs: number }> = [];
  for (const symbolId of symbolIds) {
    const node = graph.nodes.get(symbolId);
    if (!node || !node.exported || !node.symbolName) continue;
    const refs = (graph.edgesByTo.get(symbolId) ?? []).filter(
      (e) => e.kind === "calls" || e.kind === "references",
    ).length;
    scored.push({ name: node.qualifiedName ?? node.symbolName, refs });
  }
  scored.sort((a, b) => b.refs - a.refs);
  const top = scored.slice(0, 3).filter((s) => s.refs > 0);
  return top.length > 0 ? top.map((s) => s.name).join(", ") : undefined;
}

async function computeHubs(
  graph: ReviewGraph,
  degrees: FileDegrees,
  cwd: string,
  limit: number,
  focusTerms: string[],
): Promise<ProjectReportHub[]> {
  const { computeTransitiveImpact } = await import("./review-graph/query.ts");
  const ranked = [...graph.fileNodes.entries()]
    .map(([filePath, fileNodeId]) => ({
      filePath,
      fileNodeId,
      fanIn: degrees.fanIn.get(fileNodeId)?.size ?? 0,
    }))
    .filter((f) => f.fanIn > 0)
    .sort((a, b) => {
      const focusDelta = focusScore(a.filePath, focusTerms) - focusScore(b.filePath, focusTerms);
      if (focusDelta !== 0) return -focusDelta;
      return b.fanIn - a.fanIn || a.filePath.localeCompare(b.filePath);
    })
    .slice(0, limit);

  return ranked.map((f) => {
    const impact = computeTransitiveImpact(graph, f.filePath, { maxDepth: 3 });
    const display = toDisplayPath(f.filePath, cwd);
    return {
      file: display,
      fanIn: f.fanIn,
      blastRadius: impact.hits.length,
      role: roleFor(graph, f.filePath),
      suggestedNext: suggestedNext(display),
    };
  });
}

function computeEntryPoints(
  graph: ReviewGraph,
  degrees: FileDegrees,
  cwd: string,
  limit: number,
  focusTerms: string[],
): ComputeEntryPointsResultContract {
  const candidates = [...graph.fileNodes.entries()]
    .map(([filePath, fileNodeId]) => ({
      filePath,
      fanIn: degrees.fanIn.get(fileNodeId)?.size ?? 0,
      fanOut: degrees.fanOut.get(fileNodeId)?.size ?? 0,
    }))
    .filter((f) => f.fanIn === 0 && f.fanOut > 0)
    .sort((a, b) => {
      const focusDelta = focusScore(a.filePath, focusTerms) - focusScore(b.filePath, focusTerms);
      if (focusDelta !== 0) return -focusDelta;
      return b.fanOut - a.fanOut || a.filePath.localeCompare(b.filePath);
    });

  const entryPointFiles = new Set(candidates.map((c) => c.filePath));
  const entryPoints = candidates.slice(0, limit).map((f) => {
    const display = toDisplayPath(f.filePath, cwd);
    return {
      file: display,
      fanIn: f.fanIn,
      fanOut: f.fanOut,
      suggestedNext: suggestedNext(display),
    };
  });

  return { entryPoints, entryPointFiles };
}

const DOMINANCE_THRESHOLD = 0.4;

function directoryClusters(filePaths: string[], cwd: string): Map<string, string> {
  const segmentsOf = (filePath: string) => toDisplayPath(filePath, cwd).split("/").filter(Boolean);
  const topCounts = new Map<string, number>();
  const perFileSegments = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const segments = segmentsOf(filePath);
    perFileSegments.set(filePath, segments);
    const top = segments.length > 1 ? segments[0] : "(root)";
    topCounts.set(top, (topCounts.get(top) ?? 0) + 1);
  }
  const total = filePaths.length || 1;
  const dominant = new Set(
    [...topCounts.entries()]
      .filter(([, count]) => count / total >= DOMINANCE_THRESHOLD)
      .map(([seg]) => seg),
  );
  const clusterOf = new Map<string, string>();
  for (const filePath of filePaths) {
    const segments = perFileSegments.get(filePath) ?? [];
    if (segments.length <= 1) {
      clusterOf.set(filePath, "(root)");
      continue;
    }
    const top = segments[0];
    if (dominant.has(top) && segments.length > 2) {
      clusterOf.set(filePath, `${segments[0]}/${segments[1]}`);
    } else {
      clusterOf.set(filePath, top);
    }
  }
  return clusterOf;
}

function tarjanSCCs(nodes: string[], adjacency: Map<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      sccs.push(scc);
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) strongConnect(v);
  }
  return sccs;
}

function crossClusterEdgeCounts(
  graph: ReviewGraph,
  clusterOf: Map<string, string>,
): Map<string, number> {
  const fileNodeIdToCluster = new Map<string, string>();
  for (const [filePath, nodeId] of graph.fileNodes) {
    const cluster = clusterOf.get(filePath);
    if (cluster) fileNodeIdToCluster.set(nodeId, cluster);
  }
  const edgeCounts = new Map<string, number>();
  for (const edge of graph.edges) {
    if (edge.kind !== "imports") continue;
    const fromCluster = fileNodeIdToCluster.get(edge.from);
    const toCluster = fileNodeIdToCluster.get(edge.to);
    if (!fromCluster || !toCluster || fromCluster === toCluster) continue;
    const key = `${fromCluster}|${toCluster}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  }
  return edgeCounts;
}

function layeringViolation(edge: DirectoryEdge, reverseCount: number): LayeringViolation {
  if (edge.count < reverseCount) {
    return { from: edge.from, to: edge.to, count: edge.count, dominantCount: reverseCount };
  }
  return { from: edge.to, to: edge.from, count: reverseCount, dominantCount: edge.count };
}

function layeringViolations(
  edges: readonly DirectoryEdge[],
  edgeCounts: Map<string, number>,
): LayeringViolation[] {
  const seenPairs = new Set<string>();
  const violations: LayeringViolation[] = [];
  for (const edge of edges) {
    const pairKey = [edge.from, edge.to].sort((a, b) => a.localeCompare(b)).join("|");
    if (seenPairs.has(pairKey)) continue;
    const reverseCount = edgeCounts.get(`${edge.to}|${edge.from}`);
    if (reverseCount === undefined || reverseCount === edge.count) continue;
    seenPairs.add(pairKey);
    violations.push(layeringViolation(edge, reverseCount));
  }
  return violations.sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));
}

function directoryCycles(
  directories: readonly string[],
  edges: readonly DirectoryEdge[],
): DirectoryCycle[] {
  const adjacency = new Map<string, Set<string>>();
  for (const dir of directories) adjacency.set(dir, new Set());
  for (const edge of edges) {
    adjacency.get(edge.from)?.add(edge.to);
  }
  return tarjanSCCs([...directories], adjacency)
    .filter((scc) => scc.length > 1)
    .map((scc) => {
      const members = new Set(scc);
      const edgeCount = edges
        .filter((edge) => members.has(edge.from) && members.has(edge.to))
        .reduce((sum, edge) => sum + edge.count, 0);
      return { dirs: [...scc].sort((a, b) => a.localeCompare(b)), edgeCount };
    })
    .sort((a, b) => b.edgeCount - a.edgeCount);
}

function computeSubsystems(graph: ReviewGraph, cwd: string, limit: number): SubsystemMap {
  const clusterOf = directoryClusters([...graph.fileNodes.keys()], cwd);
  const edgeCounts = crossClusterEdgeCounts(graph, clusterOf);
  const directories = [...new Set(clusterOf.values())].sort((a, b) => a.localeCompare(b));
  const edges: DirectoryEdge[] = [...edgeCounts.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split("|");
      return { from, to, count };
    })
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));

  return {
    directories,
    edges: edges.slice(0, limit),
    cycles: directoryCycles(directories, edges).slice(0, limit),
    violations: layeringViolations(edges, edgeCounts).slice(0, limit),
  };
}

function computeRiskHotspots(
  graph: ReviewGraph,
  degrees: FileDegrees,
  cwd: string,
  limit: number,
  focusTerms: string[],
): RiskHotspot[] {
  const ranked = [...graph.fileNodes.entries()]
    .map(([filePath, fileNodeId]) => {
      const symbolIds = graph.symbolNodesByFile.get(filePath) ?? [];
      let maxComplexity = 0;
      for (const symbolId of symbolIds) {
        const complexity = graph.nodes.get(symbolId)?.metadata?.cyclomaticComplexity;

        if (isFiniteNumber(complexity) && complexity > maxComplexity) {
          maxComplexity = complexity;
        }
      }
      const fanIn = degrees.fanIn.get(fileNodeId)?.size ?? 0;
      return { filePath, fanIn, maxComplexity, score: fanIn * maxComplexity };
    })
    .filter((f) => f.score > 0)
    .sort((a, b) => {
      const focusDelta = focusScore(a.filePath, focusTerms) - focusScore(b.filePath, focusTerms);
      if (focusDelta !== 0) return -focusDelta;
      return b.score - a.score || a.filePath.localeCompare(b.filePath);
    })
    .slice(0, limit);

  return ranked.map((f) => {
    const display = toDisplayPath(f.filePath, cwd);
    return {
      file: display,
      fanIn: f.fanIn,
      maxComplexity: f.maxComplexity,
      score: f.score,
      suggestedNext: suggestedNext(display),
    };
  });
}

function computeDeadWeight(
  graph: ReviewGraph,
  degrees: FileDegrees,
  entryPointFiles: Set<string>,
  cwd: string,
  limit: number,
): ComputeDeadWeightResultContract {
  const candidates = [...graph.fileNodes.entries()]
    .filter(([filePath, nodeId]) => {
      if (entryPointFiles.has(filePath)) return false;
      const fanIn = degrees.fanIn.get(nodeId)?.size ?? 0;
      return fanIn === 0;
    })
    .map(([filePath, fileNodeId]) => ({
      filePath,
      fanOut: degrees.fanOut.get(fileNodeId)?.size ?? 0,
    }))
    .sort((a, b) => a.fanOut - b.fanOut || a.filePath.localeCompare(b.filePath))
    .slice(0, limit);

  return {
    files: candidates.map((f) => {
      const display = toDisplayPath(f.filePath, cwd);
      return { file: display, suggestedNext: suggestedNext(display) };
    }),
    disclaimer: DEAD_WEIGHT_DISCLAIMER,
  };
}

const inFlightGraphBuilds = new Set<string>();

export function _resetProjectReportBuildGuardForTests(): void {
  inFlightGraphBuilds.clear();
}

function triggerBackgroundGraphBuild(cwd: string): boolean {
  const key = normalizeMapKey(path.resolve(cwd));
  if (inFlightGraphBuilds.has(key)) return false;
  inFlightGraphBuilds.add(key);
  void (async () => {
    try {
      const { buildOrUpdateGraph } = await import("./review-graph/builder.ts");
      const { FactStore } = await import("./dispatch/fact-store.ts");
      await buildOrUpdateGraph(key, [], new FactStore());
    } catch {
    } finally {
      inFlightGraphBuilds.delete(key);
    }
  })();
  return true;
}

type ReviewGraphBuilder = typeof import("./review-graph/builder.ts");
type ReviewGraphBuildAttempt = ReturnType<ReviewGraphBuilder["getLastReviewGraphBuildAttempt"]>;

function valueOrUndefined<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

async function settledValueOrUndefined<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

function withBuildContext<T extends object>(
  report: T,
  lastBuildAttempt: ReviewGraphBuildAttempt,
  view: ProjectReportOptions["view"],
) {
  return assignOptionalProperties(
    assignOptionalProperties(report, lastBuildAttempt, () => ({ lastBuildAttempt })),
    view,
    () => ({ view }),
  );
}

function sizeSkipHint(maxFileCount: number): string {
  return (
    `review graph disabled: project has more than ${maxFileCount} files ` +
    `(cap ${maxFileCount}) — raise maxProjectFiles in .choco-pi-lsp.json ` +
    "or set CHOCO_PI_LSP_REVIEW_GRAPH_MAX_FILES; for CI/cron, run " +
    "npx choco-pi-lsp build-graph after configuring the cap"
  );
}

function missingGraphHint(lastBuildAttempt: ReviewGraphBuildAttempt, kickedOff: boolean): string {
  if (lastBuildAttempt?.outcome === "failed" || lastBuildAttempt?.outcome === "skipped") {
    return `Review graph unavailable: ${lastBuildAttempt.reason ?? lastBuildAttempt.outcome}. A retry was ${kickedOff ? "started" : "not started"}.`;
  }
  return kickedOff
    ? "No review graph cached for this workspace yet — a build was kicked off in the background; retry this call shortly."
    : "No review graph cached for this workspace yet — the background build is still running; retry this call shortly.";
}

function unavailableProjectReport(
  cwd: string,
  view: ProjectReportOptions["view"],
  builder: ReviewGraphBuilder,
): ProjectReport {
  const sizeSkip = valueOrUndefined(() => builder.getReviewGraphSizeSkipVerdict(cwd));
  if (sizeSkip) {
    return withBuildContext(
      { available: false, hint: sizeSkipHint(sizeSkip.maxFileCount) },
      builder.getLastReviewGraphBuildAttempt(cwd),
      view,
    );
  }
  const previousAttempt = builder.getLastReviewGraphBuildAttempt(cwd);
  const kickedOff = triggerBackgroundGraphBuild(cwd);
  const lastBuildAttempt = previousAttempt ?? builder.getLastReviewGraphBuildAttempt(cwd);
  return withBuildContext(
    { available: false, hint: missingGraphHint(lastBuildAttempt, kickedOff) },
    lastBuildAttempt,
    view,
  );
}

export async function projectReport(
  cwd: string,
  options?: ProjectReportOptions,
): Promise<ProjectReport> {
  const limit = clampLimit(options?.limit);
  const focusTerms = normalizeFocus(options?.focus);
  const view = options?.view;

  const builder = await import("./review-graph/builder.ts");
  const graph = await settledValueOrUndefined(() => builder.getCachedReviewGraphAsync(cwd));
  if (!graph) return unavailableProjectReport(cwd, view, builder);

  const degrees = buildFileDegrees(graph);
  const trust = await computeTrust(graph, cwd);
  const hubs = await computeHubs(graph, degrees, cwd, limit, focusTerms);
  const { entryPoints, entryPointFiles } = computeEntryPoints(
    graph,
    degrees,
    cwd,
    limit,
    focusTerms,
  );
  const subsystems = computeSubsystems(graph, cwd, limit);
  const riskHotspots = computeRiskHotspots(graph, degrees, cwd, limit, focusTerms);
  const deadWeight = computeDeadWeight(graph, degrees, entryPointFiles, cwd, limit);
  const lastBuildAttempt = builder.getLastReviewGraphBuildAttempt(cwd);

  return Object.assign(withBuildContext({ available: true }, lastBuildAttempt, view), {
    trust,
    hubs,
    entryPoints,
    subsystems,
    riskHotspots,
    deadWeight,
  });
}

function fmtPct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

function trustLines(t: ProjectReportTrust): string[] {
  const resolution =
    t.resolution.sampleSize > 0
      ? ` — resolution: exact ${fmtPct(t.resolution.exact)}, import ${fmtPct(t.resolution.import)}, receiver-type ${fmtPct(t.resolution.receiverType)}, name-only ${fmtPct(t.resolution.nameOnly)}`
      : " — no resolution-tagged edges yet";
  return [
    `TRUST: built ${t.graphBuiltAt} — ${t.filesCovered}/${t.filesTotal} files (${fmtPct(t.coverage)} coverage)` +
      resolution,
    ...t.notes.map((note) => `  ! ${note}`),
  ];
}

function hubLines(hubs: readonly ProjectReportHub[]): string[] {
  return [
    "HUBS:",
    ...hubs.map((h) => {
      const role = h.role ? ` — ${h.role}` : "";
      return `  ${h.file}${role}; ${h.fanIn} importer(s), blast_radius ${h.blastRadius}`;
    }),
  ];
}

function entryPointLines(entryPoints: readonly ProjectReportEntryPoint[]): string[] {
  return ["ENTRY POINTS:", ...entryPoints.map((e) => `  ${e.file}; fan-out ${e.fanOut}`)];
}

function subsystemLines(s: SubsystemMap): string[] {
  const lines = [
    `SUBSYSTEMS: ${s.directories.length} directories, ${s.edges.length} cross-dir edge group(s)`,
  ];
  if (s.cycles.length > 0) {
    lines.push(
      "  CYCLES:",
      ...s.cycles.map((c) => `    ${c.dirs.join(" <-> ")} (${c.edgeCount} edges)`),
    );
  }
  if (s.violations.length > 0) {
    lines.push(
      "  LAYERING VIOLATIONS:",
      ...s.violations.map(
        (v) =>
          `    ${v.from} -> ${v.to} (${v.count} edge(s), against the dominant ${v.to} -> ${v.from} direction, ${v.dominantCount} edge(s))`,
      ),
    );
  }
  return lines;
}

function riskHotspotLines(hotspots: readonly RiskHotspot[]): string[] {
  return [
    "RISK HOTSPOTS:",
    ...hotspots.map(
      (r) => `  ${r.file}; fan-in ${r.fanIn} × max complexity ${r.maxComplexity} = ${r.score}`,
    ),
  ];
}

function deadWeightLines(deadWeight: NonNullable<ProjectReport["deadWeight"]>): string[] {
  const lines = [
    `DEAD WEIGHT (${deadWeight.disclaimer}):`,
    ...deadWeight.files.map((d) => `  ${d.file}`),
  ];
  if (deadWeight.files.length === 0) lines.push("  (none found)");
  return lines;
}

export function renderCompactProjectReport(report: ProjectReport): string {
  if (!report.available) {
    return `project_report — unavailable${report.hint ? `: ${report.hint}` : ""}`;
  }
  const lines: string[] = [];
  if (report.lastBuildAttempt?.reason) lines.push(`! build: ${report.lastBuildAttempt.reason}`);
  if (report.trust) lines.push(...trustLines(report.trust));
  if (report.hubs?.length) lines.push(...hubLines(report.hubs));
  if (report.entryPoints?.length) lines.push(...entryPointLines(report.entryPoints));
  if (report.subsystems) lines.push(...subsystemLines(report.subsystems));
  if (report.riskHotspots?.length) lines.push(...riskHotspotLines(report.riskHotspots));
  if (report.deadWeight) lines.push(...deadWeightLines(report.deadWeight));
  return lines.join("\n");
}
