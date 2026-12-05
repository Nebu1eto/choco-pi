import { includePropertiesWhen } from "../../optional-properties.ts";
import { readFile } from "node:fs/promises";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../../bounded-map.ts";
import * as path from "node:path";
import type { FactStore } from "../../dispatch/fact-store.ts";
import { featureHintMetadata } from "../../feature-hints.ts";
import { detectFileKind } from "../../file-kinds.ts";
import { detectFileRole } from "../../file-role.ts";
import { containerNameChain, lspSymbolKindName } from "../../lsp-document-symbols.ts";
import type { LSPSymbol } from "../../lsp/client.ts";
import { normalizeMapKey, toProjectRelativePath } from "../../path-utils.ts";
import { resolveImportToFiles } from "../import-resolvers.ts";
import { buildQualifiedName, findOwnerName } from "../../symbol-containment.ts";
import { getSharedTreeSitterClient } from "../../tree-sitter-shared.ts";
import {
  type ExtractedSymbols,
  TreeSitterSymbolExtractor,
} from "../../tree-sitter-symbol-extractor.ts";
import { withTreeSitterRoot } from "../../tree-sitter-shared.ts";
import { buildSymbolId } from "../symbol-id.ts";
import type { ReviewGraph } from "../types.ts";
import type { ImportResolution } from "../import-resolvers.ts";
import type {
  ReviewGraphExtractionStatus,
  ReviewGraphStructuralIr,
} from "../shared-extraction-ir.ts";
import { ensureFileNode } from "./file-update.ts";
import { addEdge, addNode } from "./graph-state.ts";
import { ensureReviewGraphFacts } from "./js-ts-file.ts";
import { MAIN_KINDS, extractorCache } from "./workspace-cache.ts";

const TREE_SITTER_LANGUAGE_BY_KIND: ReadonlyMap<string, string> = new Map([
  ["python", "python"],
  ["go", "go"],
  ["rust", "rust"],
  ["ruby", "ruby"],
  ["java", "java"],
  ["kotlin", "kotlin"],
  ["dart", "dart"],
  ["elixir", "elixir"],
  ["csharp", "csharp"],
  ["php", "php"],
  ["swift", "swift"],
  ["lua", "lua"],
  ["ocaml", "ocaml"],
  ["zig", "zig"],
  ["shell", "bash"],
]);

function cxxLanguageFor(filePath: string | undefined): string {
  const ext = filePath ? path.extname(filePath).toLowerCase() : "";
  return ext === ".c" || ext === ".h" ? "c" : "cpp";
}

export function mapKindToTreeSitterLanguage(
  kind: string | undefined,
  filePath?: string,
): string | undefined {
  if (kind === undefined) return undefined;
  if (kind === "cxx") return cxxLanguageFor(filePath);
  return TREE_SITTER_LANGUAGE_BY_KIND.get(kind);
}

async function getExtractor(languageId: string): Promise<TreeSitterSymbolExtractor | null> {
  if (extractorCache.has(languageId)) return extractorCache.get(languageId)!;
  const client = getSharedTreeSitterClient();
  if (!client) return null;
  const extractor = new TreeSitterSymbolExtractor(languageId, client);
  const ok = await extractor.init();
  if (!ok) {
    extractorCache.set(languageId, null);
    return null;
  }
  extractorCache.set(languageId, extractor);
  return extractor;
}

export async function extractTreeSitterSymbols(
  filePath: string,
  languageId: string,
  contentOverride?: string | null,
): Promise<ExtractedSymbols> {
  const empty: ExtractedSymbols = {
    symbols: [],
    refs: [],
    imports: [],
    coverage: {
      definitions: "unavailable",
      references: "unavailable",
      imports: "unavailable",
    },
  };
  if (contentOverride === null) return empty;
  const treeSitterClient = getSharedTreeSitterClient();
  if (!treeSitterClient) return empty;
  const initialized = await treeSitterClient.init();
  if (!initialized) return empty;
  const extractor = await getExtractor(languageId);
  if (!extractor) return empty;
  const content = contentOverride ?? (await readFile(filePath, "utf-8"));
  const extracted = await treeSitterClient.withParsedTree(filePath, languageId, content, (tree) =>
    extractor.extract(tree, filePath, content),
  );
  return extracted.parsed ? extracted.value : empty;
}

interface StructuralIrCapture {
  complete: boolean;
  structural?: ReviewGraphStructuralIr;
}

function hasJsTsStructuralFacts(facts: FactStore, filePath: string): boolean {
  return (
    facts.hasFileFact(filePath, "file.imports") &&
    facts.hasFileFact(filePath, "file.reexports") &&
    facts.hasFileFact(filePath, "file.functionSummaries")
  );
}

async function captureJsTsStructuralIr(
  filePath: string,
  cwd: string,
  content: string,
  facts: FactStore,
): Promise<StructuralIrCapture> {
  if (!hasJsTsStructuralFacts(facts, filePath)) {
    await ensureReviewGraphFacts(filePath, cwd, facts, content);
  }
  const parsed = await withTreeSitterRoot(filePath, content, () => true);
  if (!parsed.parsed) return { complete: false };
  const functionCoverage: ReviewGraphExtractionStatus =
    facts.getFileFact(filePath, "file.functionFactsCoverage") ?? "unavailable";
  const importCoverage: ReviewGraphExtractionStatus =
    facts.getFileFact(filePath, "file.importFactsCoverage") ?? "unavailable";
  const coverage = {
    definitions: functionCoverage,
    references: functionCoverage,
    imports: importCoverage,
    calls: functionCoverage,
  } as const;
  if (Object.values(coverage).some((status) => status !== "complete")) {
    return { complete: false };
  }
  return {
    complete: true,
    structural: {
      kind: "jsts",
      imports: facts.getFileFact(filePath, "file.imports") ?? [],
      reexports: facts.getFileFact(filePath, "file.reexports") ?? [],
      functionSummaries: facts.getFileFact(filePath, "file.functionSummaries") ?? [],
      coverage,
    },
  };
}

async function captureTreeSitterStructuralIr(
  filePath: string,
  kind: string,
  content: string,
): Promise<StructuralIrCapture> {
  const languageId = mapKindToTreeSitterLanguage(kind, filePath);
  if (!languageId) return { complete: false };
  const client = getSharedTreeSitterClient();
  if (!client || !(await client.init())) return { complete: false };
  const extractor = await getExtractor(languageId);
  if (!extractor) return { complete: false };
  const result = await client.withParsedTree(filePath, languageId, content, (tree) =>
    extractor.extract(tree, filePath, content),
  );
  if (!result.parsed) return { complete: false };
  return {
    complete: true,
    structural: {
      kind: "tree-sitter",
      languageId,
      extracted: result.value,
    },
  };
}

export async function captureReviewGraphStructuralIr(
  filePath: string,
  cwd: string,
  content: string,
  facts: FactStore,
): Promise<StructuralIrCapture> {
  const kind = detectFileKind(filePath);
  if (!kind || !MAIN_KINDS.has(kind) || detectFileRole(filePath) === "test") {
    return { complete: true };
  }
  if (kind === "jsts") return captureJsTsStructuralIr(filePath, cwd, content, facts);
  return captureTreeSitterStructuralIr(filePath, kind, content);
}

interface SymbolKindSpecificity {
  [kind: string]: number;
}

const SYMBOL_KIND_SPECIFICITY: SymbolKindSpecificity = {
  method: 2,
  property: 2,
};

function dedupeSamePositionSymbols(
  symbols: ExtractedSymbols["symbols"],
): ExtractedSymbols["symbols"] {
  const bestByKey = new Map<string, ExtractedSymbols["symbols"][number]>();
  for (const symbol of symbols) {
    const key = `${symbol.name}0000${symbol.line}0000${symbol.column}`;
    const existing = bestByKey.get(key);
    if (!existing) {
      bestByKey.set(key, symbol);
      continue;
    }
    const existingScore = SYMBOL_KIND_SPECIFICITY[existing.kind] ?? 0;
    const candidateScore = SYMBOL_KIND_SPECIFICITY[symbol.kind] ?? 0;
    if (candidateScore > existingScore) bestByKey.set(key, symbol);
  }
  return [...bestByKey.values()];
}

interface TreeSitterFileContext {
  graph: ReviewGraph;
  cwd: string;
  filePath: string;
  normalized: string;
  hintPath: string;
  fileNodeId: string;
  languageId: string;
  importResolution: ImportResolution;
}

function addTreeSitterSymbols(
  file: TreeSitterFileContext,
  symbols: ExtractedSymbols["symbols"],
): void {
  const { graph, normalized } = file;
  const dedupedSymbols = dedupeSamePositionSymbols(symbols);
  const containers = dedupedSymbols.map((s) => ({
    name: s.name,
    startLine: s.line,
    endLine: s.endLine ?? s.line,
  }));
  for (const symbol of dedupedSymbols) {
    const symbolId = buildSymbolId(normalized, symbol.name, symbol.kind, symbol.line);
    const owner = findOwnerName(containers, symbol.line, symbol.endLine ?? symbol.line);
    const qualifiedName = buildQualifiedName(owner, symbol.name);
    addNode(graph, {
      id: symbolId,
      kind: "symbol",
      language: file.languageId,
      filePath: normalized,
      symbolName: symbol.name,
      symbolKind: symbol.kind,
      ...includePropertiesWhen(qualifiedName, () => ({ qualifiedName })),
      exported: symbol.isExported,
      metadata: {
        line: symbol.line,
        endLine: symbol.endLine,
        column: symbol.column,
        signature: symbol.signature,
        ...featureHintMetadata(`${symbol.name} ${file.hintPath}`),
      },
    });
    addEdge(graph, { from: file.fileNodeId, to: symbolId, kind: "contains" });
    addEdge(graph, { from: file.fileNodeId, to: symbolId, kind: "defines" });
  }
}

function addReferenceEdges(file: TreeSitterFileContext, refs: ExtractedSymbols["refs"]): void {
  const { graph } = file;
  for (const ref of refs) {
    const refName = ref.symbolName ?? ref.symbolId;
    const targetId = `symbol-name:${refName}`;
    if (!graph.nodes.has(targetId)) {
      addNode(graph, {
        id: targetId,
        kind: "symbol",
        language: file.languageId,
        symbolName: refName,
        metadata: { unresolvedName: refName },
      });
    }
    addEdge(graph, {
      from: file.fileNodeId,
      to: targetId,
      kind: "references",
      metadata: {
        line: ref.line,
        column: ref.column,
        referenceKind: ref.referenceKind ?? "unknown",
      },
      resolution: "name-only",
    });
  }
}

type ExtractedImport = ExtractedSymbols["imports"][number];

function addResolvedImportEdges(
  file: TreeSitterFileContext,
  imp: ExtractedImport,
  resolved: string[],
): void {
  for (const target of resolved) {
    const toNode = ensureFileNode(
      file.graph,
      target,
      file.cwd,
      mapKindToTreeSitterLanguage(detectFileKind(target), target) ?? file.languageId,
    );
    addEdge(file.graph, {
      from: file.fileNodeId,
      to: toNode,
      kind: "imports",
      metadata: { line: imp.line, source: imp.source },
    });
  }
}

function addUnresolvedImportEdge(file: TreeSitterFileContext, imp: ExtractedImport): void {
  const { graph } = file;
  const isRelative = imp.source.startsWith(".");
  const targetId = `${isRelative ? "module" : "external"}:${imp.source}`;
  if (!graph.nodes.has(targetId)) {
    addNode(graph, {
      id: targetId,
      kind: isRelative ? "module" : "external",
      language: file.languageId,
      metadata: { source: imp.source },
    });
  }
  addEdge(graph, {
    from: file.fileNodeId,
    to: targetId,
    kind: "imports",
    metadata: { line: imp.line },
  });
}

function resolveTreeSitterImports(
  context: Pick<TreeSitterFileContext, "cwd" | "filePath" | "languageId" | "importResolution">,
  imports: ExtractedSymbols["imports"],
  ignoredIds: ReadonlySet<string> | undefined,
): Promise<string[][]> {
  return mapBounded(imports, FS_FAN_OUT_LIMIT, async (imp) =>
    (
      await resolveImportToFiles(
        context.cwd,
        context.filePath,
        context.languageId,
        imp.source,
        context.importResolution,
      )
    ).filter((target) => !ignoredIds?.has(target)),
  );
}

function addTreeSitterImportEdges(
  file: TreeSitterFileContext,
  imports: ExtractedSymbols["imports"],
  resolvedImports: readonly string[][],
): void {
  for (const [index, imp] of imports.entries()) {
    const resolved = resolvedImports[index];
    if (resolved.length > 0) {
      addResolvedImportEdges(file, imp, resolved);
    } else {
      addUnresolvedImportEdge(file, imp);
    }
  }
}

export async function addTreeSitterFile(
  graph: ReviewGraph,
  cwd: string,
  filePath: string,
  languageId: string,
  extracted: ExtractedSymbols,
  importResolution: ImportResolution,
  ignoredIds?: ReadonlySet<string>,
): Promise<void> {
  const resolvedImports = await resolveTreeSitterImports(
    { cwd, filePath, languageId, importResolution },
    extracted.imports,
    ignoredIds,
  );
  const normalized = normalizeMapKey(filePath);
  const file: TreeSitterFileContext = {
    graph,
    cwd,
    filePath,
    normalized,
    hintPath: toProjectRelativePath(normalized, cwd),
    fileNodeId: `file:${normalized}`,
    languageId,
    importResolution,
  };
  addNode(graph, {
    id: file.fileNodeId,
    kind: "file",
    language: languageId,
    filePath: normalized,
    metadata: {
      ...featureHintMetadata(file.hintPath),
      extractionCoverage: extracted.coverage,
    },
  });
  addTreeSitterSymbols(file, extracted.symbols);
  addReferenceEdges(file, extracted.refs);
  addTreeSitterImportEdges(file, extracted.imports, resolvedImports);
}

export function addLspFallbackSymbols(
  graph: ReviewGraph,
  filePath: string,
  languageId: string,
  symbols: LSPSymbol[],
): number {
  const normalized = normalizeMapKey(filePath);
  const fileNodeId = `file:${normalized}`;
  let added = 0;
  const flatOwnerIds = new Map<string, string>();
  for (const symbol of symbols) {
    const range = symbol.range ?? symbol.location?.range;
    if (!range) continue;
    const kind = lspSymbolKindName(symbol.kind);
    const id = buildSymbolId(normalized, symbol.name, kind, range.start.line + 1);
    flatOwnerIds.set(symbol.name, id);
    if (symbol.containerName) {
      flatOwnerIds.set(`${symbol.containerName}.${symbol.name}`, id);
    }
  }
  const visit = (items: LSPSymbol[], parentId: string, ancestry: string[]): void => {
    for (const symbol of items) {
      const range = symbol.range ?? symbol.location?.range;
      if (!range) continue;
      const line = range.start.line + 1;
      const kind = lspSymbolKindName(symbol.kind);
      const symbolId = buildSymbolId(normalized, symbol.name, kind, line);
      const owners = ancestry.length > 0 ? ancestry : containerNameChain(symbol, symbols);
      const qualifiedName = owners.length > 0 ? [...owners, symbol.name].join(".") : undefined;
      addNode(graph, {
        id: symbolId,
        kind: "symbol",
        language: languageId,
        filePath: normalized,
        symbolName: symbol.name,
        symbolKind: kind,
        ...includePropertiesWhen(qualifiedName, () => ({ qualifiedName })),
        provenance: "lsp",
        metadata: {
          line,
          column: range.start.character,
          endLine: range.end.line + 1,
          ...featureHintMetadata(`${symbol.name} ${normalized}`),
        },
      });
      const resolvedParentId =
        ancestry.length === 0 && symbol.containerName
          ? (flatOwnerIds.get(symbol.containerName) ?? parentId)
          : parentId;
      addEdge(graph, {
        from: resolvedParentId,
        to: symbolId,
        kind: "contains",
      });
      addEdge(graph, { from: fileNodeId, to: symbolId, kind: "defines" });
      added++;
      if (symbol.children) {
        visit(symbol.children, symbolId, [...owners, symbol.name]);
      }
    }
  };
  visit(symbols, fileNodeId, []);
  return added;
}
