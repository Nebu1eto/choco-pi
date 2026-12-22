import { isFunction, type LspBoundaryValue } from "../runtime-guards.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Query, QueryCapture, QueryMatch } from "../deps/web-tree-sitter.ts";
import { recordDegradationOnce } from "../degradation-ledger.ts";
import { loadProjectIgnoreMatcher, type ProjectIgnoreMatcher } from "../file-utils.ts";
import { isExcludedDirName } from "../excluded-dirs.ts";
import { logTreeSitterDiagnostic } from "../tree-sitter-logger.ts";
import type { TreeSitterQuery } from "../tree-sitter-query-loader.ts";
import type { TreeSitterClientInternals } from "./internals.ts";
import { parseFileAndUse } from "./parse.ts";
import { applyPostFilter } from "./post-filters.ts";
import type { CaptureNodes } from "./post-filter-context.ts";
import { compileQuery, compileQueryBatch, compileRawQuery } from "./query-compiler.ts";
import { dbg } from "./runtime.ts";
import {
  TREE_SITTER_MAX_SCAN_FILES,
  describeQueryPredicateValue,
  type QueryBatch,
  type StructuralMatch,
  type TreeSitterNode,
} from "./shared.ts";

export async function structuralSearch(
  core: TreeSitterClientInternals,
  pattern: string,
  languageId: string,
  rootDir: string,
  options: {
    maxResults?: number;
    fileFilter?: (path: string) => boolean;
  } = {},
): Promise<StructuralMatch[]> {
  if (!core.initialized) {
    const ok = await core.client.init();
    if (!ok) return [];
  }

  try {
    await core.queryLoader.loadQueries(rootDir);
  } catch (err) {
    dbg(core, `Failed to load queries for ${rootDir}: ${String(err)}`);
  }

  dbg(core, `Compiling pattern: ${pattern.slice(0, 50)}...`);
  const compiled = await compileQuery(core, pattern, languageId);
  if (!compiled) {
    dbg(core, `Pattern compilation failed`);
    return [];
  }
  dbg(core, `Pattern compiled, metavars: ${compiled.metavars.join(", ")}`);

  const files = await collectFiles(rootDir, languageId, options.fileFilter);
  dbg(core, `Scanning ${files.length} files...`);

  const matches: StructuralMatch[] = [];
  const maxResults = options.maxResults ?? 50;

  for (const file of files) {
    if (matches.length >= maxResults) break;

    const fileMatches = await searchFileWithQuery(core, {
      filePath: file,
      query: compiled.query,
      languageId,
      filter: compiled,
    });
    matches.push(...fileMatches);
  }

  return matches.slice(0, maxResults);
}

export async function runQueryOnFile(
  core: TreeSitterClientInternals,
  queryDef: TreeSitterQuery,
  filePath: string,
  languageId: string,
  options: { maxResults?: number } = {},
  contentOverride?: string,
): Promise<StructuralMatch[]> {
  if (!core.initialized) {
    const ok = await core.client.init();
    if (!ok) return [];
  }

  const compiled = await compileRawQuery(
    core,
    queryDef.id,
    queryDef.query,
    queryDef.metavars,
    languageId,
    queryDef.post_filter,
    queryDef.post_filter_params,
  );
  if (!compiled) return [];

  const matches = await searchFileWithQuery(core, {
    filePath,
    query: compiled.query,
    languageId,
    filter: compiled,
    contentOverride,
  });

  const maxResults = options.maxResults ?? 50;
  return matches.slice(0, maxResults);
}

interface QueryMatchResult {
  queryDef: TreeSitterQuery;
  match: StructuralMatch;
}

export async function runQueriesOnFile(
  core: TreeSitterClientInternals,
  queryDefs: TreeSitterQuery[],
  filePath: string,
  languageId: string,
  options: { maxResults?: number } = {},
  contentOverride?: string,
): Promise<QueryMatchResult[]> {
  if (queryDefs.length === 0) return [];
  if (!core.initialized) {
    const ok = await core.client.init();
    if (!ok) return [];
  }
  const maxResults = options.maxResults ?? 50;

  const batch = await compileQueryBatch(core, queryDefs, languageId);
  if (!batch) {
    return runQueriesOneByOne(core, queryDefs, filePath, languageId, options, contentOverride);
  }

  const perQuery = new Map<number, StructuralMatch[]>();
  await parseFileAndUse(core, filePath, languageId, contentOverride, (tree) => {
    try {
      collectBatchMatches(core, batch, tree.rootNode, { filePath, maxResults, perQuery });
    } catch (err) {
      core.client.reportWasmAbort(err);
      dbg(core, `Batched query matching error: ${String(err)}`);
    }
  });

  return batch.entries.flatMap((entry, index) =>
    (perQuery.get(index) ?? []).map((match) => ({ queryDef: entry.queryDef, match })),
  );
}

async function runQueriesOneByOne(
  core: TreeSitterClientInternals,
  queryDefs: TreeSitterQuery[],
  filePath: string,
  languageId: string,
  options: { maxResults?: number },
  contentOverride: string | undefined,
): Promise<QueryMatchResult[]> {
  const results: QueryMatchResult[] = [];
  for (const queryDef of queryDefs) {
    const matches = await core.client.runQueryOnFile(
      queryDef,
      filePath,
      languageId,
      options,
      contentOverride,
    );
    for (const match of matches) results.push({ queryDef, match });
  }
  return results;
}

interface BatchMatchSink {
  filePath: string;
  maxResults: number;
  perQuery: Map<number, StructuralMatch[]>;
}

function collectBatchMatches(
  core: TreeSitterClientInternals,
  batch: QueryBatch,
  rootNode: TreeSitterNode,
  sink: BatchMatchSink,
): void {
  for (const match of batch.query.matches(rootNode)) {
    const owner = batch.ownerOfPattern[match.patternIndex];
    if (owner === undefined) continue;
    const bucket = sink.perQuery.get(owner) ?? [];
    if (bucket.length >= sink.maxResults) continue;
    const entry = batch.entries[owner];
    const accepted = acceptMatch(core, batch.query, match, entry, rootNode, sink.filePath);
    if (!accepted) continue;
    bucket.push(accepted);
    sink.perQuery.set(owner, bucket);
  }
}

interface MatchFilter {
  metavars: string[];
  postFilter?: string;
  postFilterParams?: LspBoundaryValue;
}

function metavarCaptures(match: QueryMatch, metavars: string[]): CaptureNodes {
  const captures: CaptureNodes = {};
  for (const capture of match.captures) {
    if (metavars.includes(capture.name)) {
      captures[capture.name] = capture.node;
    }
  }
  return captures;
}

function toStructuralMatch(
  filePath: string,
  firstNode: TreeSitterNode,
  captures: CaptureNodes,
): StructuralMatch {
  const textCaptures: Record<string, string> = {};
  for (const [name, node] of Object.entries(captures)) {
    textCaptures[name] = node.text;
  }
  return {
    file: filePath,
    line: firstNode.startPosition.row + 1,
    column: firstNode.startPosition.column + 1,
    matchedText: firstNode.text,
    nodeType: firstNode.type,
    captures: textCaptures,
  };
}

function acceptMatch(
  core: TreeSitterClientInternals,
  query: Query,
  match: QueryMatch,
  filter: MatchFilter,
  rootNode: TreeSitterNode,
  filePath: string,
): StructuralMatch | undefined {
  const captures = metavarCaptures(match, filter.metavars);
  if (!evaluatePredicates(core, query, match)) return undefined;
  if (
    filter.postFilter &&
    !applyPostFilter(core, filter.postFilter, filter.postFilterParams, captures, rootNode)
  ) {
    return undefined;
  }
  if (match.captures.length === 0) return undefined;
  return toStructuralMatch(filePath, match.captures[0].node, captures);
}

type TextPredicate = (captures: QueryCapture[]) => boolean;

function textPredicatesOf(query: Query): LspBoundaryValue {
  return "textPredicates" in query ? query.textPredicates : undefined;
}

function isTextPredicateList(value: LspBoundaryValue): value is TextPredicate[] {
  return Array.isArray(value) && value.every((entry) => isFunction(entry));
}

function hasValidTextPredicates(core: TreeSitterClientInternals, query: Query): boolean {
  const textPredicates = textPredicatesOf(query);
  const valid = Array.isArray(textPredicates);
  if (!valid) {
    if (!core.textPredicatesInvalidLogged) {
      core.textPredicatesInvalidLogged = true;
      logTreeSitterDiagnostic({
        subsystem: "tree-sitter-client",
        message:
          "web-tree-sitter Query.textPredicates is missing or not an array — " +
          "#match?/#eq? predicates cannot be evaluated. Failing CLOSED: matches " +
          "for this query are dropped rather than reported unfiltered.",

        metadata: { textPredicatesType: describeQueryPredicateValue(textPredicates) },
      });
    }
    recordDegradationOnce({
      kind: "query-predicates-invalid",
      subject: "web-tree-sitter",
      reason:
        "Query.textPredicates is missing or not an array — #match?/#eq? " +
        "predicates cannot be evaluated; structural matches relying on them " +
        "are dropped fail-closed",
    });
  }
  return valid;
}

function evaluatePredicates(
  core: TreeSitterClientInternals,
  query: Query,
  match: QueryMatch,
): boolean {
  if (!hasValidTextPredicates(core, query)) return false;
  const textPredicates = textPredicatesOf(query);
  const forPattern: LspBoundaryValue = Array.isArray(textPredicates)
    ? textPredicates[match.patternIndex]
    : undefined;
  if (forPattern === undefined || forPattern === null) return true;
  if (!isTextPredicateList(forPattern)) {
    throw new TypeError("web-tree-sitter text predicates are not callable");
  }
  return forPattern.every((fn) => fn(match.captures));
}

interface FileQuerySearch {
  filePath: string;
  query: Query;
  languageId: string;
  filter: MatchFilter;
  contentOverride?: string;
}

async function searchFileWithQuery(
  core: TreeSitterClientInternals,
  search: FileQuerySearch,
): Promise<StructuralMatch[]> {
  const { filePath, query, filter } = search;
  const matches: StructuralMatch[] = [];

  await parseFileAndUse(core, filePath, search.languageId, search.contentOverride, (tree) => {
    try {
      for (const match of query.matches(tree.rootNode)) {
        const accepted = acceptMatch(core, query, match, filter, tree.rootNode, filePath);
        if (accepted) matches.push(accepted);
      }

      if (matches.length > 0) {
        dbg(core, `Found ${matches.length} matches in ${path.basename(filePath)}`);
      }
    } catch (err) {
      core.client.reportWasmAbort(err);
      dbg(core, `Query matching error: ${String(err)}`);
    }
  });

  return matches;
}

interface FileCollection {
  files: string[];
  extensions: string[];
  ignoreMatcher: ProjectIgnoreMatcher;
  fileFilter?: (path: string) => boolean;
}

function isCollectedSourceFile(full: string, name: string, collection: FileCollection): boolean {
  if (!collection.extensions.some((ext) => name.endsWith(ext))) return false;
  if (collection.ignoreMatcher.isIgnored(full, false)) return false;
  return !collection.fileFilter || collection.fileFilter(full);
}

async function visitDirectoryEntry(
  full: string,
  entry: fs.Dirent,
  collection: FileCollection,
): Promise<void> {
  if (!entry.isDirectory()) {
    if (isCollectedSourceFile(full, entry.name, collection)) collection.files.push(full);
    return;
  }
  if (isExcludedDirName(entry.name)) return;
  if (collection.ignoreMatcher.isIgnored(full, true)) return;
  await scanDirectory(full, collection);
}

async function scanDirectory(directory: string, collection: FileCollection): Promise<void> {
  const { files } = collection;
  if (files.length >= TREE_SITTER_MAX_SCAN_FILES) return;
  try {
    await collection.ignoreMatcher.loadDirectory(directory);
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= TREE_SITTER_MAX_SCAN_FILES) return;
      await visitDirectoryEntry(path.join(directory, entry.name), entry, collection);
    }
  } catch {}
}

async function collectFiles(
  dir: string,
  languageId: string,
  fileFilter?: (path: string) => boolean,
): Promise<string[]> {
  const rootDir = path.resolve(dir);
  const ignoreMatcher = await loadProjectIgnoreMatcher(rootDir);
  await ignoreMatcher.loadPathChain(rootDir);
  const collection: FileCollection = {
    files: [],
    extensions: getExtensionsForLanguage(languageId),
    ignoreMatcher,
    fileFilter,
  };
  await scanDirectory(rootDir, collection);
  return collection.files;
}

function getExtensionsForLanguage(languageId: string): string[] {
  interface MappingValues extends Record<string, string[]> {}
  const mapping: MappingValues = {
    typescript: [".ts", ".mts", ".cts"],
    tsx: [".tsx"],
    javascript: [".js", ".mjs", ".cjs"],
    python: [".py"],
    rust: [".rs"],
    go: [".go"],
    java: [".java"],
    kotlin: [".kt", ".kts"],
    dart: [".dart"],
    c: [".c", ".h"],
    cpp: [".cpp", ".hpp", ".cc", ".hh"],
    elixir: [".ex", ".exs"],
    ruby: [".rb"],
  };
  return mapping[languageId] || [];
}

function regexLineMatch(file: string, lineIndex: number, match: RegExpExecArray): StructuralMatch {
  const captures: Record<string, string> = {};
  for (let j = 1; j < match.length; j++) {
    captures[`$${j}`] = match[j];
  }
  return {
    file,
    line: lineIndex + 1,
    column: match.index + 1,
    matchedText: match[0],
    captures,
  };
}

async function appendLineMatches(
  file: string,
  regex: RegExp,
  matches: StructuralMatch[],
  maxResults: number,
): Promise<void> {
  const lines = (await fs.promises.readFile(file, "utf-8")).split("\n");
  for (let i = 0; i < lines.length; i++) {
    regex.lastIndex = 0;
    const match = regex.exec(lines[i]);
    if (!match) continue;
    matches.push(regexLineMatch(file, i, match));
    if (matches.length >= maxResults) return;
  }
}

export async function regexStructuralSearch(
  pattern: string,
  files: string[],
  options: { maxResults?: number } = {},
): Promise<StructuralMatch[]> {
  const matches: StructuralMatch[] = [];
  const maxResults = options.maxResults ?? 50;

  const regexPattern = pattern
    .replace(/\\/g, "\\\\")
    .replace(/\./g, "\\.")
    .replace(/\$\$\$[A-Z_][A-Z0-9_]*/g, "(.*?)")
    .replace(/\$[A-Z_][A-Z0-9_]*/g, "([^,)]+)");

  try {
    const regex = new RegExp(regexPattern, "g");

    for (const file of files) {
      if (matches.length >= maxResults) break;
      try {
        await appendLineMatches(file, regex, matches, maxResults);
      } catch {}
    }
  } catch {}

  return matches;
}
