import { errorMessage } from "@choco-pi/shared/value-guards";
import { includePropertiesWhen } from "../../optional-properties.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FactStore } from "../../dispatch/fact-store.ts";
import type { FunctionSummary } from "../../dispatch/facts/function-facts.ts";
import type { ImportEntry } from "../../dispatch/facts/import-facts.ts";
import { fileContentProvider } from "../../dispatch/facts/file-content.ts";
import { featureHintMetadata } from "../../feature-hints.ts";
import { detectFileKind } from "../../file-kinds.ts";
import { detectFileRole } from "../../file-role.ts";
import { normalizeMapKey, toProjectRelativePath } from "../../path-utils.ts";
import {
  jsTsCandidatePaths,
  resolveAliasedImport,
  resolveProjectReferenceImport,
  resolveWorkspacePackageImport,
  type ImportResolution,
} from "../import-resolvers.ts";
import { buildQualifiedName } from "../../symbol-containment.ts";
import { logReviewGraph } from "../../review-graph-logger.ts";
import { buildSymbolId } from "../symbol-id.ts";
import type { ReviewGraph } from "../types.ts";
import { addEdge, addNode, escapeRegExp, makeCtx } from "./graph-state.ts";
import { CHANGED_SYMBOLS_PREFIX } from "./workspace-cache.ts";

function resolveBareImport(
  cwd: string,
  source: string,
  importResolution: ImportResolution,
): string[] {
  const aliased = resolveAliasedImport(cwd, source, importResolution.tsconfig);
  if (aliased.length) return aliased;
  const referenced = resolveProjectReferenceImport(cwd, source, importResolution.tsconfig);
  if (referenced.length) return referenced;
  return resolveWorkspacePackageImport(cwd, source, importResolution.moduleGraph);
}

function isOutsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  const escapesRoot =
    relative.startsWith("..") && (relative.length === 2 || relative.startsWith(`..${path.sep}`));
  return escapesRoot || path.isAbsolute(relative);
}

function localImportToFile(
  cwd: string,
  filePath: string,
  source: string,
  importResolution: ImportResolution,
  ignoredIds?: ReadonlySet<string>,
): string | undefined {
  if (!source.startsWith(".")) {
    return resolveBareImport(cwd, source, importResolution).find(
      (normalized) => !ignoredIds?.has(normalized),
    );
  }
  const root = path.resolve(cwd);
  for (const candidate of jsTsCandidatePaths(filePath, source)) {
    if (isOutsideRoot(root, candidate) || !fs.existsSync(candidate)) continue;
    const normalized = normalizeMapKey(candidate);
    if (ignoredIds?.has(normalized)) continue;
    return normalized;
  }
  return undefined;
}

export function upsertChangedSymbols(graph: ReviewGraph, facts: FactStore, filePath: string): void {
  if (detectFileRole(filePath) === "test") return;
  const normalized = normalizeMapKey(filePath);
  const changed = facts.getSessionFact(`${CHANGED_SYMBOLS_PREFIX}${normalized}`);
  if (changed && changed.length > 0) {
    graph.changedSymbolsByFile.set(normalized, [...changed]);
  } else {
    graph.changedSymbolsByFile.delete(normalized);
  }
}

export async function ensureReviewGraphFacts(
  filePath: string,
  cwd: string,
  facts: FactStore,
  contentOverride?: string | null,
): Promise<void> {
  const ctx = makeCtx(filePath, cwd, facts);
  if (contentOverride === undefined) {
    await fileContentProvider.run(ctx, facts);
  } else {
    facts.setFileFact(filePath, "file.content", contentOverride);
  }
  try {
    const [{ importFactProvider }, { functionFactProvider }] = await Promise.all([
      import("../../dispatch/facts/import-facts.ts"),
      import("../../dispatch/facts/function-facts.ts"),
    ]);
    await importFactProvider.run(ctx, facts);
    await functionFactProvider.run(ctx, facts);
  } catch (err) {
    logReviewGraph({
      cwd,
      phase: "build_skipped",
      reason: "structural_facts_disabled",
      error: errorMessage(err),
    });
  }
}

interface JsTsFileContext {
  normalized: string;
  hintPath: string;
  content: string;
  fileNodeId: string;
}

interface CallEdgeContext {
  graph: ReviewGraph;
  fn: FunctionSummary;
  symbolId: string;
  methodsByQualifiedName: Map<string, string[]>;
  importedNameToFile: Map<string, string>;
}

function addJsTsFileNode(graph: ReviewGraph, facts: FactStore, file: JsTsFileContext): void {
  const { normalized } = file;
  const warmCallCoverage =
    facts.getFileFact(normalized, "file.functionFactsCoverage") ?? "unavailable";
  const importCoverage = facts.getFileFact(normalized, "file.importFactsCoverage") ?? "unavailable";
  addNode(graph, {
    id: file.fileNodeId,
    kind: "file",
    language: "jsts",
    filePath: normalized,
    metadata: {
      lineCount: file.content.split("\n").length,
      extractionCoverage: {
        definitions: warmCallCoverage,
        references: warmCallCoverage,
        imports: importCoverage,
        calls: warmCallCoverage,
      },
      ...featureHintMetadata(file.hintPath),
    },
  });
}

function ensureImportedFileNode(graph: ReviewGraph, localFile: string): string {
  const targetId = `file:${localFile}`;
  if (!graph.nodes.has(targetId)) {
    addNode(graph, {
      id: targetId,
      kind: "file",
      language: detectFileKind(localFile) ?? "jsts",
      filePath: localFile,
    });
  }
  return targetId;
}

function ensureUnresolvedImportNode(graph: ReviewGraph, source: string): string {
  const kind = source.startsWith(".") ? "module" : "external";
  const targetId = `${kind}:${source}`;
  if (!graph.nodes.has(targetId)) {
    addNode(graph, {
      id: targetId,
      kind,
      language: "jsts",
      metadata: { source },
    });
  }
  return targetId;
}

function addImportEdge(
  graph: ReviewGraph,
  fileNodeId: string,
  source: string,
  localFile: string | undefined,
): void {
  const targetId = localFile
    ? ensureImportedFileNode(graph, localFile)
    : ensureUnresolvedImportNode(graph, source);
  addEdge(graph, { from: fileNodeId, to: targetId, kind: "imports" });
}

function importedNamesByFile(
  cwd: string,
  normalized: string,
  imports: ImportEntry[],
  importResolution: ImportResolution,
  ignoredIds: ReadonlySet<string> | undefined,
): Map<string, string> {
  const importedNameToFile = new Map<string, string>();
  for (const entry of imports) {
    const localFile = localImportToFile(
      cwd,
      normalized,
      entry.source,
      importResolution,
      ignoredIds,
    );
    if (!localFile) continue;
    for (const name of entry.names) importedNameToFile.set(name, localFile);
    if (entry.defaultName) importedNameToFile.set(entry.defaultName, localFile);
  }
  return importedNameToFile;
}

function isExportedBinding(content: string, name: string): boolean {
  return new RegExp(
    String.raw`export\s+(?:async\s+)?(?:function|const|let|var)\s+${escapeRegExp(name)}\b`,
  ).test(content);
}

function addFunctionSymbol(
  graph: ReviewGraph,
  file: JsTsFileContext,
  fn: FunctionSummary,
  qualifiedName: string | undefined,
): string {
  const symbolId = buildSymbolId(file.normalized, fn.name, "function", fn.line);
  addNode(graph, {
    id: symbolId,
    kind: "symbol",
    language: "jsts",
    filePath: file.normalized,
    symbolName: fn.name,
    symbolKind: "function",
    ...includePropertiesWhen(qualifiedName, () => ({ qualifiedName })),
    exported: isExportedBinding(file.content, fn.name),
    metadata: {
      line: fn.line,
      endLine: fn.endLine,
      column: fn.column,
      cyclomaticComplexity: fn.cyclomaticComplexity,
      maxNestingDepth: fn.maxNestingDepth,
      isBoundaryWrapper: fn.isBoundaryWrapper,
      isPassThroughWrapper: fn.isPassThroughWrapper,
      ...featureHintMetadata(`${fn.name} ${file.hintPath}`),
    },
  });
  addEdge(graph, { from: file.fileNodeId, to: symbolId, kind: "contains" });
  addEdge(graph, { from: file.fileNodeId, to: symbolId, kind: "defines" });
  return symbolId;
}

function addFunctionSymbols(
  graph: ReviewGraph,
  file: JsTsFileContext,
  functions: FunctionSummary[],
): Map<string, string[]> {
  const methodsByQualifiedName = new Map<string, string[]>();
  for (const fn of functions) {
    const qualifiedName = buildQualifiedName(fn.owner, fn.name);
    const symbolId = buildSymbolId(file.normalized, fn.name, "function", fn.line);
    if (qualifiedName) {
      const existing = methodsByQualifiedName.get(qualifiedName) ?? [];
      existing.push(symbolId);
      methodsByQualifiedName.set(qualifiedName, existing);
    }
    addFunctionSymbol(graph, file, fn, qualifiedName);
  }
  return methodsByQualifiedName;
}

function addAmbiguousMethodCall(
  context: CallEdgeContext,
  site: { receiver: string; method: string; callText: string; receiverClass: string },
  candidateCount: number,
): void {
  const { graph } = context;
  const qualifiedName = `${site.receiverClass}.${site.method}`;
  const qualifiedPlaceholderId = `symbol-qualified-name:${qualifiedName}`;
  if (!graph.nodes.has(qualifiedPlaceholderId)) {
    addNode(graph, {
      id: qualifiedPlaceholderId,
      kind: "symbol",
      language: "jsts",
      symbolName: site.method,
      qualifiedName,
      metadata: {
        unresolvedName: site.callText,
        ambiguousCandidates: candidateCount,
      },
    });
  }
  addEdge(graph, {
    from: context.symbolId,
    to: qualifiedPlaceholderId,
    kind: "calls",
    metadata: {
      unresolvedName: site.callText,
      receiver: site.receiver,
      receiverType: site.receiverClass,
    },
    resolution: "name-only",
  });
}

function addExternalMemberCall(context: CallEdgeContext, callText: string): void {
  const { graph } = context;
  const externalId = `external:${callText}`;
  if (!graph.nodes.has(externalId)) {
    addNode(graph, {
      id: externalId,
      kind: "external",
      language: "jsts",
      metadata: { unresolvedName: callText },
    });
  }
  addEdge(graph, {
    from: context.symbolId,
    to: externalId,
    kind: "calls",
    metadata: { unresolvedName: callText },
  });
}

function addMemberCallEdge(context: CallEdgeContext, receiver: string, method: string): string {
  const callText = `${receiver}.${method}`;
  const receiverClass = context.fn.receiverTypes?.[receiver];
  const candidates = receiverClass
    ? (context.methodsByQualifiedName.get(`${receiverClass}.${method}`) ?? [])
    : [];
  if (receiverClass && candidates.length === 1) {
    addEdge(context.graph, {
      from: context.symbolId,
      to: candidates[0],
      kind: "calls",
      metadata: {
        unresolvedName: callText,
        receiver,
        receiverType: receiverClass,
      },
      resolution: "receiver-type",
    });
    return callText;
  }
  if (receiverClass && candidates.length > 1) {
    addAmbiguousMethodCall(
      context,
      { receiver, method, callText, receiverClass },
      candidates.length,
    );
    return callText;
  }
  addExternalMemberCall(context, callText);
  return callText;
}

function addOutgoingCallEdge(context: CallEdgeContext, callee: string): void {
  const { graph } = context;
  const qualified = callee.includes(".");
  const targetId = qualified ? `external:${callee}` : `symbol-name:${callee}`;
  if (!graph.nodes.has(targetId)) {
    addNode(graph, {
      id: targetId,
      kind: qualified ? "external" : "symbol",
      language: "jsts",
      symbolName: qualified ? undefined : callee,
      metadata: { unresolvedName: callee },
    });
  }
  const importHintFile = !qualified ? context.importedNameToFile.get(callee) : undefined;
  addEdge(graph, {
    from: context.symbolId,
    to: targetId,
    kind: "calls",
    metadata: {
      unresolvedName: callee,
      ...includePropertiesWhen(importHintFile, () => ({ importHintFile })),
    },
    ...includePropertiesWhen(!qualified, () => ({ resolution: "name-only" })),
  });
}

function addFunctionCallEdges(context: CallEdgeContext): void {
  const memberCallTexts = new Set<string>();
  for (const site of context.fn.memberCallSites ?? []) {
    memberCallTexts.add(addMemberCallEdge(context, site.receiver, site.method));
  }
  for (const callee of context.fn.outgoingCalls) {
    if (memberCallTexts.has(callee)) continue;
    addOutgoingCallEdge(context, callee);
  }
}

export function addJsTsFile(
  graph: ReviewGraph,
  cwd: string,
  filePath: string,
  facts: FactStore,
  importResolution: ImportResolution,
  ignoredIds?: ReadonlySet<string>,
): void {
  const normalized = normalizeMapKey(filePath);
  const file: JsTsFileContext = {
    normalized,
    hintPath: toProjectRelativePath(normalized, cwd),
    content: facts.getFileFact(normalized, "file.content") ?? "",
    fileNodeId: `file:${normalized}`,
  };
  addJsTsFileNode(graph, facts, file);

  const imports = facts.getFileFact(normalized, "file.imports") ?? [];
  const functions = facts.getFileFact(normalized, "file.functionSummaries") ?? [];
  for (const entry of imports) {
    const localFile = localImportToFile(
      cwd,
      normalized,
      entry.source,
      importResolution,
      ignoredIds,
    );
    addImportEdge(graph, file.fileNodeId, entry.source, localFile);
  }

  const importedNameToFile = importedNamesByFile(
    cwd,
    normalized,
    imports,
    importResolution,
    ignoredIds,
  );
  const methodsByQualifiedName = addFunctionSymbols(graph, file, functions);
  for (const fn of functions) {
    addFunctionCallEdges({
      graph,
      fn,
      symbolId: buildSymbolId(normalized, fn.name, "function", fn.line),
      methodsByQualifiedName,
      importedNameToFile,
    });
  }
}
