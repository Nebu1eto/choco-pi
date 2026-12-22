import { assignOptionalProperties } from "./optional-properties.ts";
import { isFiniteNumber } from "./runtime-guards.ts";
import * as path from "node:path";
import { minimatch } from "./deps/minimatch.ts";
import { acquireWarmWordIndexAsync } from "./mcp/analyze.ts";
import { normalizeMapKey } from "./path-utils.ts";
import type { ProjectDiagnosticsSnapshot } from "./project-diagnostics/types.ts";
import { loadProjectSnapshotWithoutWordIndexAsync } from "./project-snapshot.ts";
import type { ReviewGraph } from "./review-graph/types.ts";
import {
  centralityFromReverseDeps,
  getWordIndexBuildStatus,
  type RankedFile,
  searchWordIndex,
  triggerBackgroundWordIndexBuild,
} from "./word-index.ts";

export { type ProjectReport, projectReport, renderCompactProjectReport } from "./project-report.ts";
export function scanTruncationNotice(
  snapshot: Pick<ProjectDiagnosticsSnapshot, "scanTruncated" | "filesScanned" | "treeSitterStatus">,
): string | undefined {
  if (!snapshot.scanTruncated) return undefined;
  if (snapshot.treeSitterStatus === "wasm_aborted_restart_required") {
    return (
      `⚠ Scan stopped after ${snapshot.filesScanned} complete file(s): the ` +
      "tree-sitter WASM runtime aborted. Results are partial and were not cached; " +
      "restart the choco-pi-lsp extension/MCP server to restore structural analysis."
    );
  }
  return (
    `⚠ Scan truncated at ${snapshot.filesScanned} file(s) — results are partial; ` +
    "raise maxProjectFiles in .choco-pi-lsp.json to scan fully."
  );
}

export function generatedSkipNotice(
  snapshot: Pick<ProjectDiagnosticsSnapshot, "generatedNameOnlySkips" | "generatedDirSkips">,
): string | undefined {
  const files = snapshot.generatedNameOnlySkips ?? 0;
  const dirs = snapshot.generatedDirSkips ?? 0;
  if (files === 0 && dirs === 0) return undefined;
  const parts: string[] = [];
  if (files > 0) parts.push(`${files} file(s)`);
  if (dirs > 0) parts.push(`${dirs} director${dirs === 1 ? "y" : "ies"}`);
  return (
    `ℹ ${parts.join(" and ")} excluded by generated-name heuristics with no ` +
    "confirming evidence — a real hand-written file/directory whose name " +
    "looks generated (e.g. `gen.ts`, `generated/`) can be excluded too; " +
    "pass include_generated: true to diagnostics_report " +
    "to scan without this filter if you suspect a false skip."
  );
}

export interface SymbolSearchHit {
  file: string;
  score: number;
  hits: number;
  startLine: number;
  endLine: number;
  annotations?: { fanIn: number; complexity?: number };
}

export interface SymbolSearchOptions {
  paths?: string[];
  lang?: string;
}

interface SYMBOLSEARCHLANGEXTENSIONSValues extends Readonly<Record<string, readonly string[]>> {}
const SYMBOL_SEARCH_LANG_EXTENSIONS: SYMBOLSEARCHLANGEXTENSIONSValues = {
  bash: [".sh", ".bash"],
  c: [".c", ".h"],
  cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
  csharp: [".cs"],
  css: [".css", ".scss", ".less"],
  elixir: [".ex", ".exs"],
  go: [".go"],
  haskell: [".hs", ".lhs"],
  html: [".html", ".htm"],
  java: [".java"],
  javascript: [".js", ".jsx", ".mjs", ".cjs"],
  json: [".json", ".jsonc", ".json5"],
  kotlin: [".kt", ".kts"],
  lua: [".lua"],
  nix: [".nix"],
  php: [".php"],
  python: [".py", ".pyi"],
  ruby: [".rb", ".rake", ".gemspec"],
  rust: [".rs"],
  scala: [".scala", ".sc"],
  solidity: [".sol"],
  swift: [".swift"],
  tsx: [".tsx"],
  typescript: [".ts", ".mts", ".cts"],
  yaml: [".yaml", ".yml"],
};

function fileMatchesLang(file: string, lang: string): boolean {
  const exts = SYMBOL_SEARCH_LANG_EXTENSIONS[lang];
  if (!exts) return false;
  return exts.includes(path.extname(file).toLowerCase());
}

function fileMatchesPathGlobs(file: string, cwd: string, globs: readonly string[]): boolean {
  const rel = path.relative(cwd, file).split(path.sep).join("/");
  const options = { dot: true, nocase: process.platform === "win32" };
  return globs.some((raw) => {
    const pattern = raw.split("\\").join("/");
    return minimatch(rel, pattern, options) || minimatch(rel, `${pattern}/**`, options);
  });
}

function buildSymbolSearchFileFilter(
  cwd: string,
  options: SymbolSearchOptions,
): ((file: string) => boolean) | undefined {
  const paths = options.paths?.filter((p) => p.trim().length > 0);
  const lang = options.lang?.trim();
  if (!paths?.length && !lang) return undefined;
  return (file: string) => {
    if (paths?.length && !fileMatchesPathGlobs(file, cwd, paths)) return false;
    if (lang && !fileMatchesLang(file, lang)) return false;
    return true;
  };
}

function annotateSymbolSearchHitsWithGraph(
  hits: SymbolSearchHit[],
  centrality: Map<string, number>,
  graph: ReviewGraph,
): void {
  for (const hit of hits) {
    const normalized = normalizeMapKey(path.resolve(hit.file));
    const fanIn = centrality.get(hit.file) ?? 0;
    let complexity: number | undefined;
    for (const symbolId of graph.symbolNodesByFile.get(normalized) ?? []) {
      const raw = graph.nodes.get(symbolId)?.metadata?.cyclomaticComplexity;

      if (isFiniteNumber(raw) && (complexity === undefined || raw > complexity)) {
        complexity = raw;
      }
    }
    hit.annotations = assignOptionalProperties({ fanIn }, complexity !== undefined, () => ({
      complexity,
    }));
  }
}

export interface SymbolSearchResult {
  available: boolean;
  query: string;
  results: SymbolSearchHit[];
  coverage?: { files: number; truncated: boolean };
  hint?: string;
  unavailableReason?: "building" | "refused" | "last-build-failed";
  snapshotGeneratedAt?: string;
}

function toSymbolSearchHit(result: RankedFile): SymbolSearchHit {
  const line = result.lines[0] ?? 1;
  return {
    file: result.file,
    score: result.score,
    hits: result.hits,
    startLine: line,
    endLine: line,
  };
}

function unavailableSymbolSearch(query: string, cwd: string): SymbolSearchResult {
  const priorStatus = getWordIndexBuildStatus(cwd);
  const status =
    priorStatus?.state === "refused" ? priorStatus : triggerBackgroundWordIndexBuild(cwd);
  const unavailable = (
    unavailableReason: NonNullable<SymbolSearchResult["unavailableReason"]>,
    hint: string,
  ): SymbolSearchResult => ({ available: false, query, results: [], unavailableReason, hint });
  if (priorStatus?.state === "failed") {
    return unavailable(
      "last-build-failed",
      `The last word index build failed: ${priorStatus.reason}. A retry is now running in the background.`,
    );
  }
  if (status.state === "refused") {
    return unavailable(
      "refused",
      `Word index build was refused for safety: ${status.reason}. Run symbol_search from inside a project directory.`,
    );
  }
  return unavailable(
    "building",
    "Word index is building in the background for this workspace — retry this query shortly.",
  );
}

export async function symbolSearch(
  query: string,
  cwd: string,
  limit = 20,
  options: SymbolSearchOptions = {},
): Promise<SymbolSearchResult> {
  const snapshot = await loadProjectSnapshotWithoutWordIndexAsync(cwd);
  const warmLease = await acquireWarmWordIndexAsync(cwd);
  const index = warmLease.index;
  if (!index) {
    warmLease.release();
    return unavailableSymbolSearch(query, cwd);
  }
  let centrality: Map<string, number>;
  let results: RankedFile[];
  try {
    centrality = centralityFromReverseDeps(index, snapshot?.reverseDeps, (file) =>
      normalizeMapKey(path.resolve(file)),
    );
    const fileFilter = buildSymbolSearchFileFilter(cwd, options);
    results = searchWordIndex(index, query, { limit, centrality, fileFilter });
  } finally {
    warmLease.release();
  }
  const hits = results.map(toSymbolSearchHit);

  const { getCachedReviewGraphAsync } = await import("./review-graph/builder.ts");
  const graph = await getCachedReviewGraphAsync(cwd);
  if (graph) annotateSymbolSearchHitsWithGraph(hits, centrality, graph);

  return {
    available: true,
    query,
    results: hits,
    coverage: { files: index.docCount, truncated: index.truncated === true },
    snapshotGeneratedAt: snapshot?.generatedAt,
  };
}
