import { finite, type LspBoundaryValue } from "./runtime-guards.ts";
import { arr, compile, lit, obj, oneOf, str } from "@earendil-works/pi-schema";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir } from "./file-utils.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { parseSymbolKey } from "./call-graph.ts";
import type { CallGraphCacheIdentity } from "./call-graph.ts";
import { detectFileRole } from "./file-role.ts";
import { isExternalOrVendorFile } from "./path-utils.ts";
import {
  createArtifactProbeCache,
  isBuildArtifact,
  type ArtifactProbeCache,
} from "./source-filter.ts";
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

const BUILD_ARTIFACT_PROBE_BATCH = 64;

function isExcludedByRoleOrLocation(filePath: string, cwd: string): boolean {
  const fileRole = detectFileRole(filePath);
  return fileRole === "test" || fileRole === "generated" || isExternalOrVendorFile(filePath, cwd);
}

type RankedCallee = [SymbolKey, number];

type ModelComposition =
  | { kind: "complete"; model: CodebaseModel }
  | { kind: "pending"; files: string[] };

function pendingBuildArtifactFiles(
  ranked: readonly RankedCallee[],
  startIndex: number,
  cwd: string,
  verdicts: ReadonlyMap<string, boolean>,
): string[] {
  const files = new Set<string>();
  for (let i = startIndex; i < ranked.length && files.size < BUILD_ARTIFACT_PROBE_BATCH; i++) {
    const { filePath } = parseSymbolKey(ranked[i][0]);
    if (verdicts.has(filePath) || isExcludedByRoleOrLocation(filePath, cwd)) continue;
    files.add(filePath);
  }
  return [...files];
}

async function loadBuildArtifactVerdicts(
  files: readonly string[],
  verdicts: Map<string, boolean>,
  probeCache: ArtifactProbeCache,
): Promise<void> {
  for (const filePath of files) {
    verdicts.set(filePath, await isBuildArtifact(filePath, probeCache));
  }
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

function composeCodebaseModel(
  graph: FunctionCallGraph,
  cwd: string,
  budget: number,
  identity: CallGraphCacheIdentity | undefined,
  verdicts: ReadonlyMap<string, boolean>,
): ModelComposition {
  const modelIdentity = identity ?? {
    reviewGraphVersion: graph.builtAt || "call-graph-unknown",
    reviewGraphSignature: graph.builtAt || "call-graph-unknown",
  };
  const ranked: RankedCallee[] = [...graph.inDegree.entries()]
    .filter(([, score]) => score >= MIN_IN_DEGREE)
    .sort(([, a], [, b]) => b - a);

  const entries: ModelEntry[] = [];
  let totalTokens = 0;
  const seenNames = new Set<string>();

  for (const [index, [calleeKey, inDegree]] of ranked.entries()) {
    if (totalTokens >= budget) break;

    const parsedCallee = parseSymbolKey(calleeKey);
    const name = parsedCallee.symbolName ?? calleeKey;
    if (isExcludedByRoleOrLocation(parsedCallee.filePath, cwd)) continue;
    const buildArtifact = verdicts.get(parsedCallee.filePath);
    if (buildArtifact === undefined) {
      return { kind: "pending", files: pendingBuildArtifactFiles(ranked, index, cwd, verdicts) };
    }
    if (buildArtifact) continue;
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
    kind: "complete",
    model: {
      version: CODEBASE_MODEL_VERSION,
      reviewGraphVersion: modelIdentity.reviewGraphVersion,
      reviewGraphSignature: modelIdentity.reviewGraphSignature,
      generatedAt: new Date().toISOString(),
      totalSymbols: graph.inDegree.size,
      totalFiles: allFiles.size,
      entries,
      totalTokens,
    },
  };
}

export async function buildCodebaseModel(
  graph: FunctionCallGraph,
  cwd: string,
  budget = DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET,
  identity?: CallGraphCacheIdentity,
): Promise<CodebaseModel> {
  const verdicts = new Map<string, boolean>();
  const probeCache = createArtifactProbeCache();
  for (;;) {
    const composition = composeCodebaseModel(graph, cwd, budget, identity, verdicts);
    if (composition.kind === "complete") return composition.model;
    await loadBuildArtifactVerdicts(composition.files, verdicts, probeCache);
  }
}

function cacheFilePath(cwd: string): string {
  return path.join(getProjectDataDir(cwd), "cache", "codebase-model.json");
}

function metaFilePath(cwd: string): string {
  return path.join(getProjectDataDir(cwd), "cache", "codebase-model.meta.json");
}

export function saveCodebaseModel(cwd: string, model: CodebaseModel): void {
  const cacheFile = cacheFilePath(cwd);
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileAtomic(cacheFile, JSON.stringify(model));
    writeFileAtomic(
      metaFilePath(cwd),
      JSON.stringify({
        savedAt: new Date().toISOString(),
        entryCount: model.entries.length,
        totalTokens: model.totalTokens,
      }),
    );
  } catch {}
}

export function loadCodebaseModel(
  cwd: string,
  expectedIdentity: CallGraphCacheIdentity,
): CodebaseModel | undefined {
  try {
    const raw: LspBoundaryValue = JSON.parse(fs.readFileSync(cacheFilePath(cwd), "utf-8"));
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
