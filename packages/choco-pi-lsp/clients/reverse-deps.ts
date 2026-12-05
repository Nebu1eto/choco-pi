import { isFiniteNumber } from "./runtime-guards.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { normalizeMapKey } from "./path-utils.ts";
import {
  loadProjectSnapshot,
  loadProjectSnapshotAsync,
  saveProjectSnapshot,
  updateProjectSnapshotAsync,
  type ProjectSnapshot,
  type ProjectSnapshotFile,
} from "./project-snapshot.ts";
import type { GraphFileImportChange } from "./review-graph/builder.ts";
import type { ReviewGraph } from "./review-graph/types.ts";

export interface ReverseDependencyIndex {
  projectRoot: string;
  generatedAt: string;
  seq?: number;
  imports: Record<string, string[]>;
  importedBy: Record<string, string[]>;
  source: "review-graph" | "project-snapshot";
}

export function rankFilesByReverseDependencyCentrality(index: ReverseDependencyIndex): string[] {
  const files = new Set([...Object.keys(index.imports), ...Object.keys(index.importedBy)]);
  return [...files].sort((a, b) => {
    const fanIn = (index.importedBy[b]?.length ?? 0) - (index.importedBy[a]?.length ?? 0);
    if (fanIn !== 0) return fanIn;
    const fanOut = (index.imports[b]?.length ?? 0) - (index.imports[a]?.length ?? 0);
    return fanOut || a.localeCompare(b);
  });
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set([...values].map((value) => normalizeMapKey(value)))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function addEdge(index: ReverseDependencyIndex, fromFile: string, toFile: string) {
  const from = normalizeMapKey(fromFile);
  const to = normalizeMapKey(toFile);
  if (from === to) return;
  (index.imports[from] ??= []).push(to);
  (index.importedBy[to] ??= []).push(from);
}

function normalizeIndex(index: ReverseDependencyIndex): ReverseDependencyIndex {
  const fileKeys = new Set([...Object.keys(index.imports), ...Object.keys(index.importedBy)]);
  const imports: Record<string, string[]> = {};
  const importedBy: Record<string, string[]> = {};
  for (const file of [...fileKeys].sort((a, b) => a.localeCompare(b))) {
    imports[file] = sortedUnique(index.imports[file] ?? []);
    importedBy[file] = sortedUnique(index.importedBy[file] ?? []);
  }
  return { ...index, imports, importedBy };
}

function filePathForNode(graph: ReviewGraph, nodeId: string): string | undefined {
  const filePath = graph.nodes.get(nodeId)?.filePath;
  return filePath ? normalizeMapKey(filePath) : undefined;
}

export function buildReverseDependencyIndexFromGraph(args: {
  cwd: string;
  graph: ReviewGraph;
  seq?: number;
}): ReverseDependencyIndex {
  const index: ReverseDependencyIndex = {
    projectRoot: normalizeMapKey(path.resolve(args.cwd)),
    generatedAt: new Date().toISOString(),
    seq: args.seq,
    imports: {},
    importedBy: {},
    source: "review-graph",
  };

  for (const filePath of args.graph.fileNodes.keys()) {
    const normalized = normalizeMapKey(filePath);
    index.imports[normalized] ??= [];
    index.importedBy[normalized] ??= [];
  }

  for (const edge of args.graph.edges) {
    if (edge.kind !== "imports") continue;
    const fromFile = filePathForNode(args.graph, edge.from);
    const toFile = filePathForNode(args.graph, edge.to);
    if (!fromFile || !toFile) continue;
    addEdge(index, fromFile, toFile);
  }

  return normalizeIndex(index);
}

export function patchReverseDependencyIndex(
  index: ReverseDependencyIndex,
  changes: readonly GraphFileImportChange[],
): ReverseDependencyIndex {
  const imports = { ...index.imports };
  const importedBy = { ...index.importedBy };

  for (const change of changes) {
    const file = normalizeMapKey(change.filePath);
    for (const target of sortedUnique(change.priorTargets)) {
      importedBy[target] = sortedUnique(
        (importedBy[target] ?? []).filter((importer) => normalizeMapKey(importer) !== file),
      );
    }
    if (change.existsAfter) {
      const newTargets = sortedUnique(change.newTargets);
      imports[file] = newTargets;
      importedBy[file] ??= [];
      for (const target of newTargets) {
        importedBy[target] = sortedUnique([...(importedBy[target] ?? []), file]);
      }
    } else {
      delete imports[file];
      delete importedBy[file];
    }
  }

  return normalizeIndex({
    ...index,
    generatedAt: new Date().toISOString(),
    imports,
    importedBy,
  });
}

function addSnapshotImports(
  index: ReverseDependencyIndex,
  fileEntries: [string, NonNullable<ProjectSnapshot["files"]>[string]][],
): void {
  for (const [filePath, file] of fileEntries) {
    const normalized = normalizeMapKey(file.path || filePath);
    index.imports[normalized] = sortedUnique(file.imports ?? []);
    index.importedBy[normalized] ??= [];
    for (const imported of index.imports[normalized]) {
      index.importedBy[imported] ??= [];
      index.importedBy[imported].push(normalized);
    }
  }
}

function mergeSnapshotReverseDeps(
  index: ReverseDependencyIndex,
  reverseDeps: NonNullable<ProjectSnapshot["reverseDeps"]>,
): void {
  for (const [filePath, importers] of Object.entries(reverseDeps)) {
    const normalized = normalizeMapKey(filePath);
    index.importedBy[normalized] = sortedUnique([
      ...(index.importedBy[normalized] ?? []),
      ...importers,
    ]);
    index.imports[normalized] ??= [];
    for (const importer of index.importedBy[normalized]) {
      index.imports[importer] ??= [];
      if (!index.imports[importer].includes(normalized)) {
        index.imports[importer].push(normalized);
      }
    }
  }
}

export function buildReverseDependencyIndexFromSnapshot(
  snapshot: ProjectSnapshot,
): ReverseDependencyIndex | null {
  const reverseDeps = snapshot.reverseDeps ?? {};
  const hasReverseDeps = Object.keys(reverseDeps).length > 0;
  const fileEntries = Object.entries(snapshot.files ?? {});
  const hasFileImports = fileEntries.some(([, file]) => Array.isArray(file.imports));
  if (!hasReverseDeps && !hasFileImports) return null;

  const index: ReverseDependencyIndex = {
    projectRoot: normalizeMapKey(snapshot.projectRoot),
    generatedAt: snapshot.generatedAt,
    seq: snapshot.seq,
    imports: {},
    importedBy: {},
    source: "project-snapshot",
  };

  addSnapshotImports(index, fileEntries);
  mergeSnapshotReverseDeps(index, reverseDeps);
  return normalizeIndex(index);
}

export function loadReverseDependencyIndexFromSnapshot(args: {
  cwd: string;
  currentProjectSeq?: number;
}): ReverseDependencyIndex | null {
  return reverseDependencyIndexAtSeq(loadProjectSnapshot(args.cwd), args.currentProjectSeq);
}

export async function loadReverseDependencyIndexFromSnapshotAsync(args: {
  cwd: string;
  currentProjectSeq?: number;
}): Promise<ReverseDependencyIndex | null> {
  return reverseDependencyIndexAtSeq(
    await loadProjectSnapshotAsync(args.cwd),
    args.currentProjectSeq,
  );
}

function reverseDependencyIndexAtSeq(
  snapshot: ProjectSnapshot | null,
  currentProjectSeq: number | undefined,
): ReverseDependencyIndex | null {
  if (!snapshot) return null;
  if (isFiniteNumber(currentProjectSeq) && snapshot.seq !== currentProjectSeq) {
    return null;
  }
  return buildReverseDependencyIndexFromSnapshot(snapshot);
}

export function getReverseDepsFromIndex(index: ReverseDependencyIndex, filePath: string): string[] {
  return sortedUnique(index.importedBy[normalizeMapKey(path.resolve(filePath))] ?? []);
}

export function getAffectedFilesFromIndex(
  index: ReverseDependencyIndex,
  filePath: string,
  depth = 1,
  maxFiles = 50,
): string[] {
  const start = normalizeMapKey(path.resolve(filePath));
  const maxDepth = Math.max(1, Math.floor(depth));
  const queue: Array<{ filePath: string; depth: number }> = [{ filePath: start, depth: 0 }];
  const seen = new Set([start]);
  const affected: string[] = [];
  while (queue.length > 0 && affected.length < maxFiles) {
    const current = queue.shift();
    if (!current || current.depth >= maxDepth) continue;
    for (const importer of getReverseDepsFromIndex(index, current.filePath)) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      affected.push(importer);
      if (affected.length >= maxFiles) break;
      queue.push({ filePath: importer, depth: current.depth + 1 });
    }
  }
  return affected;
}

function snapshotFileFor(filePath: string, imports: string[]): ProjectSnapshotFile {
  try {
    return statSnapshotFile(filePath, imports, fs.statSync(filePath));
  } catch {
    return missingSnapshotFile(filePath, imports);
  }
}

async function snapshotFileForAsync(
  filePath: string,
  imports: string[],
): Promise<ProjectSnapshotFile> {
  try {
    return statSnapshotFile(filePath, imports, await fs.promises.stat(filePath));
  } catch {
    return missingSnapshotFile(filePath, imports);
  }
}

function statSnapshotFile(
  filePath: string,
  imports: string[],
  stat: fs.Stats,
): ProjectSnapshotFile {
  return { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, imports, lastSeq: 0 };
}

function missingSnapshotFile(filePath: string, imports: string[]): ProjectSnapshotFile {
  return { path: filePath, mtimeMs: 0, size: 0, imports, lastSeq: 0 };
}

function reverseDepsOf(index: ReverseDependencyIndex): ProjectSnapshot["reverseDeps"] {
  const reverseDeps: ProjectSnapshot["reverseDeps"] = {};
  for (const [filePath, importers] of Object.entries(index.importedBy)) {
    reverseDeps[normalizeMapKey(filePath)] = sortedUnique(importers);
  }
  return reverseDeps;
}

function snapshotWithIndex(
  snapshot: ProjectSnapshot,
  files: ProjectSnapshot["files"],
  reverseDeps: ProjectSnapshot["reverseDeps"],
): ProjectSnapshot {
  return { ...snapshot, generatedAt: new Date().toISOString(), files, reverseDeps };
}

export function writeReverseDependencyIndexToSnapshot(args: {
  cwd: string;
  index: ReverseDependencyIndex;
  dbg?: (msg: string) => void;
}): boolean {
  try {
    const snapshot = loadProjectSnapshot(args.cwd);
    if (!snapshot) return false;
    const reverseDeps = reverseDepsOf(args.index);

    interface FilesValues extends Record<string, ProjectSnapshotFile> {}
    const files: FilesValues = { ...snapshot.files };
    for (const [filePath, imports] of Object.entries(args.index.imports)) {
      const normalized = normalizeMapKey(filePath);
      files[normalized] = {
        ...(files[normalized] ?? snapshotFileFor(normalized, sortedUnique(imports))),
        path: normalized,
        imports: sortedUnique(imports),
      };
    }
    saveProjectSnapshot(args.cwd, snapshotWithIndex(snapshot, files, reverseDeps));
    args.dbg?.(
      `reverse_deps: saved ${Object.keys(reverseDeps).length} entries to project snapshot`,
    );
    return true;
  } catch (err) {
    args.dbg?.(`reverse_deps: snapshot save failed: ${String(err)}`);
    return false;
  }
}

export async function writeReverseDependencyIndexToSnapshotAsync(args: {
  cwd: string;
  index: ReverseDependencyIndex;
  dbg?: (msg: string) => void;
}): Promise<boolean> {
  try {
    const reverseDeps = reverseDepsOf(args.index);
    const saved = await updateProjectSnapshotAsync(args.cwd, async (snapshot) =>
      snapshot
        ? snapshotWithIndex(snapshot, await filesWithImports(snapshot, args.index), reverseDeps)
        : null,
    );
    if (!saved) return false;
    args.dbg?.(
      `reverse_deps: saved ${Object.keys(reverseDeps).length} entries to project snapshot`,
    );
    return true;
  } catch (err) {
    args.dbg?.(`reverse_deps: snapshot save failed: ${String(err)}`);
    return false;
  }
}

async function filesWithImports(
  snapshot: ProjectSnapshot,
  index: ReverseDependencyIndex,
): Promise<ProjectSnapshot["files"]> {
  const files: ProjectSnapshot["files"] = { ...snapshot.files };
  const importEntries = Object.entries(index.imports).map(
    ([filePath, imports]) => [normalizeMapKey(filePath), sortedUnique(imports)] as const,
  );
  const baseFiles = await mapBounded(importEntries, FS_FAN_OUT_LIMIT, ([normalized, imports]) =>
    Promise.resolve(files[normalized] ?? snapshotFileForAsync(normalized, imports)),
  );
  importEntries.forEach(([normalized, imports], position) => {
    files[normalized] = { ...baseFiles[position], path: normalized, imports };
  });
  return files;
}
