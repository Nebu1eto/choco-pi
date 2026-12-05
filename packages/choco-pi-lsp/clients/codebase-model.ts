import { finite, type LspBoundaryValue } from "./runtime-guards.ts";
import { arr, compile, lit, obj, oneOf, str } from "@earendil-works/pi-schema";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.ts";
import { parseSymbolKey } from "./call-graph.ts";
import type { CallGraphCacheIdentity } from "./call-graph.ts";
import { detectFileRole } from "./file-role.ts";
import { isExternalOrVendorFile } from "./path-utils.ts";
import { createArtifactProbeCache, isBuildArtifact } from "./source-filter.ts";
import type { FunctionCallGraph, SymbolKey } from "./call-graph.ts";

export interface ModelEntry {
  file: string;
  name: string;
  kind: "function" | "method" | "class" | "unknown";
  calls: string[];
  calledBy: string[];
  inDegree: number;
  tokens: number;
}

export interface CodebaseModel {
  version: typeof CODEBASE_MODEL_VERSION;
  reviewGraphVersion: string;
  reviewGraphSignature: string;
  generatedAt: string;
  totalSymbols: number;
  totalFiles: number;
  entries: ModelEntry[];
  totalTokens: number;
}

export const DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET = 1500;
const MAX_CALLS_PER_SYMBOL = 10;
const MIN_IN_DEGREE = 0.5;

export const CODEBASE_MODEL_VERSION = 1;

const CodebaseModelSchema = obj(
  {
    version: lit(CODEBASE_MODEL_VERSION),
    reviewGraphVersion: str({ minLength: 1 }),
    reviewGraphSignature: str({ minLength: 1 }),
    generatedAt: str(),
    totalSymbols: finite(),
    totalFiles: finite(),
    entries: arr(
      obj(
        {
          file: str(),
          name: str(),
          kind: oneOf(["function", "method", "class", "unknown"]),
          calls: arr(str()),
          calledBy: arr(str()),
          inDegree: finite(),
          tokens: finite(),
        },
        { open: true },
      ),
    ),
    totalTokens: finite(),
  },
  { open: true },
);
const isCodebaseModel = compile(CodebaseModelSchema).check;

function inferKind(symbolKey: SymbolKey): ModelEntry["kind"] {
  const parsed = parseSymbolKey(symbolKey);
  if (parsed.kind === "class") return "class";
  if (parsed.kind === "method" || parsed.symbolName?.includes(".")) return "method";
  return /^[A-Z]/.test(parsed.symbolName ?? "") ? "class" : "function";
}

function estimateTokens(entry: Omit<ModelEntry, "tokens">): number {
  const text = [entry.name, entry.file, entry.calls.join(","), entry.calledBy.join(",")].join(" ");
  return Math.ceil(text.length / 4) + 5;
}

const BUILD_ARTIFACT_PROBE_CONCURRENCY = 8;

function isExcludedByRoleOrLocation(filePath: string, cwd: string): boolean {
  const fileRole = detectFileRole(filePath);
  return fileRole === "test" || fileRole === "generated" || isExternalOrVendorFile(filePath, cwd);
}

type RankedCallee = [SymbolKey, number];

function rankCallees(graph: FunctionCallGraph): RankedCallee[] {
  return [...graph.inDegree.entries()]
    .filter(([, score]) => score >= MIN_IN_DEGREE)
    .sort(([, a], [, b]) => b - a);
}

function buildArtifactCandidates(ranked: readonly RankedCallee[], cwd: string): string[] {
  const files = new Set<string>();
  for (const [calleeKey] of ranked) {
    const { filePath } = parseSymbolKey(calleeKey);
    if (!files.has(filePath) && !isExcludedByRoleOrLocation(filePath, cwd)) files.add(filePath);
  }
  return [...files];
}

async function loadBuildArtifacts(files: readonly string[]): Promise<ReadonlySet<string>> {
  const probeCache = createArtifactProbeCache();
  const artifacts = new Set<string>();
  for (let start = 0; start < files.length; start += BUILD_ARTIFACT_PROBE_CONCURRENCY) {
    const batch = files.slice(start, start + BUILD_ARTIFACT_PROBE_CONCURRENCY);
    const verdicts = await Promise.all(
      batch.map((filePath) => isBuildArtifact(filePath, probeCache)),
    );
    batch.forEach((filePath, index) => {
      if (verdicts[index]) artifacts.add(filePath);
    });
  }
  return artifacts;
}

function relatedSymbolNames(keys: Set<string> | undefined): string[] {
  return [...(keys ?? new Set<string>())].map((k) => parseSymbolKey(k).symbolName ?? k);
}

function modelEntryDraft(
  graph: FunctionCallGraph,
  calleeKey: string,
  name: string,
  inDegree: number,
  cwd: string,
): Omit<ModelEntry, "tokens"> {
  const filePath = parseSymbolKey(calleeKey).filePath;
  return {
    file: filePath ? path.relative(cwd, filePath).replace(/\\/g, "/") : "unknown",
    name,
    kind: inferKind(calleeKey),
    calls: relatedSymbolNames(graph.callees.get(calleeKey))
      .filter(Boolean)
      .slice(0, MAX_CALLS_PER_SYMBOL),
    calledBy: relatedSymbolNames(graph.callers.get(calleeKey))
      .filter((n) => !n.startsWith("file:"))
      .slice(0, MAX_CALLS_PER_SYMBOL),
    inDegree,
  };
}

interface ModelComposition {
  graph: FunctionCallGraph;
  cwd: string;
  budget: number;
  identity: CallGraphCacheIdentity | undefined;
  ranked: readonly RankedCallee[];
  buildArtifacts: ReadonlySet<string>;
}

function composeCodebaseModel(composition: ModelComposition): CodebaseModel {
  const { graph, cwd, budget, identity, ranked, buildArtifacts } = composition;
  const modelIdentity = identity ?? {
    reviewGraphVersion: graph.builtAt || "call-graph-unknown",
    reviewGraphSignature: graph.builtAt || "call-graph-unknown",
  };
  const entries: ModelEntry[] = [];
  let totalTokens = 0;
  const seenNames = new Set<string>();

  for (const [calleeKey, inDegree] of ranked) {
    if (totalTokens >= budget) break;

    const parsedCallee = parseSymbolKey(calleeKey);
    const name = parsedCallee.symbolName ?? calleeKey;
    if (isExcludedByRoleOrLocation(parsedCallee.filePath, cwd)) continue;
    if (buildArtifacts.has(parsedCallee.filePath)) continue;
    if (seenNames.has(name)) continue;
    seenNames.add(name);

    const draft = modelEntryDraft(graph, calleeKey, name, inDegree, cwd);
    const tokens = estimateTokens(draft);

    if (totalTokens + tokens > budget) continue;

    entries.push({ ...draft, tokens });
    totalTokens += tokens;
  }

  const allFiles = new Set(
    [...graph.callers.keys(), ...graph.callees.keys()]
      .map((k) => parseSymbolKey(k).filePath)
      .filter(Boolean),
  );

  return {
    version: CODEBASE_MODEL_VERSION,
    reviewGraphVersion: modelIdentity.reviewGraphVersion,
    reviewGraphSignature: modelIdentity.reviewGraphSignature,
    generatedAt: new Date().toISOString(),
    totalSymbols: graph.inDegree.size,
    totalFiles: allFiles.size,
    entries,
    totalTokens,
  };
}

export async function buildCodebaseModel(
  graph: FunctionCallGraph,
  cwd: string,
  budget = DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET,
  identity?: CallGraphCacheIdentity,
): Promise<CodebaseModel> {
  const ranked = rankCallees(graph);
  const buildArtifacts = await loadBuildArtifacts(buildArtifactCandidates(ranked, cwd));
  return composeCodebaseModel({ graph, cwd, budget, identity, ranked, buildArtifacts });
}

interface CodebaseModelCachePaths {
  cacheFile: string;
  metaFile: string;
}

function codebaseModelCachePathsIn(dataDir: string): CodebaseModelCachePaths {
  return {
    cacheFile: path.join(dataDir, "cache", "codebase-model.json"),
    metaFile: path.join(dataDir, "cache", "codebase-model.meta.json"),
  };
}

function codebaseModelMetaJson(model: CodebaseModel): string {
  return JSON.stringify({
    savedAt: new Date().toISOString(),
    entryCount: model.entries.length,
    totalTokens: model.totalTokens,
  });
}

export function saveCodebaseModel(cwd: string, model: CodebaseModel): void {
  const { cacheFile, metaFile } = codebaseModelCachePathsIn(getProjectDataDir(cwd));
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileAtomic(cacheFile, JSON.stringify(model));
    writeFileAtomic(metaFile, codebaseModelMetaJson(model));
  } catch {}
}

export async function saveCodebaseModelAsync(cwd: string, model: CodebaseModel): Promise<void> {
  const serialized = JSON.stringify(model);
  const metaJson = codebaseModelMetaJson(model);
  try {
    const { cacheFile, metaFile } = codebaseModelCachePathsIn(await getProjectDataDirAsync(cwd));
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    await writeFileAtomicAsync(cacheFile, serialized);
    await writeFileAtomicAsync(metaFile, metaJson);
  } catch {}
}

export async function loadCodebaseModel(
  cwd: string,
  expectedIdentity: CallGraphCacheIdentity,
): Promise<CodebaseModel | undefined> {
  try {
    const { cacheFile } = codebaseModelCachePathsIn(await getProjectDataDirAsync(cwd));
    const raw: LspBoundaryValue = JSON.parse(await fsp.readFile(cacheFile, "utf-8"));
    if (!isCodebaseModel(raw)) return undefined;
    if (
      raw.reviewGraphVersion !== expectedIdentity.reviewGraphVersion ||
      raw.reviewGraphSignature !== expectedIdentity.reviewGraphSignature
    )
      return undefined;
    return raw;
  } catch {
    return undefined;
  }
}
