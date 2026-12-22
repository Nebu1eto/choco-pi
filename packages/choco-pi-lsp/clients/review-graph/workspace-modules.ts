import { isString, readObjectProperty, type LspDictionaryValue } from "../runtime-guards.ts";
import {
  manifestRecordKeys,
  manifestStringField,
  parsePackageManifest,
  type PackageManifest,
} from "../package-manifest.ts";

import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { loadProjectIgnoreMatcher, type ProjectIgnoreMatcher } from "../file-utils.ts";
import { isExcludedDirName } from "../excluded-dirs.ts";
import { normalizeMapKey } from "../path-utils.ts";
import { loadWorkspaceManifestMarkers } from "../workspace-topology.ts";

export interface WorkspaceModule {
  name: string;
  root: string;
  relativePath: string;
  entrypoints: string[];
  internalDeps: string[];
  externalDeps: string[];
}

export interface ModuleGraph {
  root: string;
  modules: Map<string, WorkspaceModule>;
  dependents: Map<string, string[]>;
}

type WorkspaceType = "pnpm" | "npm" | "cargo" | "go";

const MAX_WORKSPACE_CANDIDATES = 5_000;
const MANIFEST_READ_CONCURRENCY = 8;

async function mapManifestsInOrder<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const settled: Array<{ index: number; value: R }> = [];
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (let index = nextIndex++; index < items.length; index = nextIndex++) {
      settled.push({ index, value: await read(items[index]) });
    }
  };
  const workerCount = Math.min(MANIFEST_READ_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return settled.sort((a, b) => a.index - b.index).map((entry) => entry.value);
}

const SOURCE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".rb",
  ".cpp",
  ".c",
  ".cc",
  ".h",
  ".hpp",
]);

async function readPackageJson(filePath: string): Promise<PackageManifest | undefined> {
  try {
    return parsePackageManifest(await readFile(filePath, "utf-8"));
  } catch {
    return undefined;
  }
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

async function detectWorkspaceType(cwd: string): Promise<WorkspaceType | null> {
  const markers = await loadWorkspaceManifestMarkers(cwd);
  if (markers.hasPnpmWorkspaceYaml) return "pnpm";
  if (markers.hasGoWork) return "go";
  if (markers.hasCargoToml) {
    const content = await readTextFile(path.join(cwd, "Cargo.toml"));
    if (content?.includes("[workspace]")) return "cargo";
  }
  if (markers.hasPackageJson) {
    const pkgJson = await readPackageJson(path.join(cwd, "package.json"));
    const workspaces = normalizeWorkspacePatterns(pkgJson?.workspaces);
    if (workspaces.length > 0) return "npm";
  }
  return null;
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, "");
}

function workspacePatternList(value: LspDictionaryValue): string[] {
  const entries: readonly LspDictionaryValue[] = Array.isArray(value) ? value : [];
  return entries.filter(isString).map(stripQuotes).filter(Boolean);
}

function normalizeWorkspacePatterns(value: LspDictionaryValue): string[] {
  if (Array.isArray(value)) return workspacePatternList(value);
  return workspacePatternList(readObjectProperty(value, "packages"));
}

const WORKSPACE_MEMBER_MANIFESTS = ["package.json", "Cargo.toml", "go.mod"];

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasWorkspaceMemberManifest(root: string): Promise<boolean> {
  for (const manifest of WORKSPACE_MEMBER_MANIFESTS) {
    if (await pathExists(path.join(root, manifest))) return true;
  }
  return false;
}

async function workspaceMemberRoots(roots: readonly string[]): Promise<string[]> {
  const present = await Promise.all(roots.map((root) => hasWorkspaceMemberManifest(root)));
  return roots.filter((_root, index) => present[index]);
}

async function expandWorkspacePattern(cwd: string, pattern: string): Promise<string[]> {
  const normalized = stripQuotes(pattern.trim()).replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("!")) return [];

  const starIndex = normalized.indexOf("*");
  if (starIndex === -1) return workspaceMemberRoots([path.resolve(cwd, normalized)]);

  const prefix = normalized.slice(0, starIndex).replace(/\/$/, "");
  const baseDir = path.resolve(cwd, prefix || ".");
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const ignoreMatcher = await loadProjectIgnoreMatcher(cwd);
  await ignoreMatcher.loadPathChain(baseDir);
  await ignoreMatcher.loadDirectory(baseDir);
  const candidates = entries
    .filter((entry) => {
      const fullPath = path.join(baseDir, entry.name);
      return (
        entry.isDirectory() &&
        !isExcludedDirName(entry.name) &&
        !ignoreMatcher.isIgnored(fullPath, true)
      );
    })
    .slice(0, MAX_WORKSPACE_CANDIDATES)
    .map((entry) => path.join(baseDir, entry.name));
  return workspaceMemberRoots(candidates);
}

function depsFromPackageJson(pkgJson: PackageManifest): string[] {
  const fields = ["dependencies", "devDependencies", "peerDependencies"];
  return [...new Set(fields.flatMap((field) => manifestRecordKeys(pkgJson, field)))];
}

function extractYamlList(content: string, key: string): string[] {
  const values: string[] = [];
  let inList = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!inList) {
      if (trimmed === `${key}:`) inList = true;
      continue;
    }
    if (trimmed.startsWith("-")) {
      const value = stripQuotes(trimmed.slice(1).trim()).replace(/\/$/, "");
      if (value) values.push(value);
      continue;
    }
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) break;
  }
  return values;
}

function extractTomlArray(content: string, key: string): string[] {
  const prefix = key;
  let collecting = false;
  let buffer = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    if (!line) continue;
    if (!collecting) {
      if (!line.startsWith(prefix)) continue;
      const equalsIndex = line.indexOf("=");
      if (equalsIndex === -1 || line.slice(0, equalsIndex).trim() !== key) continue;
      const afterEquals = line.slice(equalsIndex + 1).trim();
      if (!afterEquals.startsWith("[")) continue;
      collecting = true;
      buffer += afterEquals.slice(1);
    } else {
      buffer += `,${line}`;
    }
    const closeIndex = buffer.indexOf("]");
    if (closeIndex !== -1) {
      buffer = buffer.slice(0, closeIndex);
      break;
    }
  }
  return buffer
    .split(",")
    .map((s) => stripQuotes(s.trim()))
    .filter(Boolean);
}

function extractTomlSection(content: string, section: string): string[] {
  const lines: string[] = [];
  let inSection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === `[${section}]`) {
      inSection = true;
      continue;
    }
    if (inSection && trimmed.startsWith("[") && trimmed.endsWith("]")) break;
    if (inSection) lines.push(rawLine);
  }
  return lines;
}

function extractTomlString(content: string, key: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    const equalsIndex = line.indexOf("=");
    if (equalsIndex === -1 || line.slice(0, equalsIndex).trim() !== key) continue;
    const value = line.slice(equalsIndex + 1).trim();
    const quote = value[0];
    if ((quote !== '"' && quote !== "'") || value.length < 2) return undefined;
    const endIndex = value.indexOf(quote, 1);
    return endIndex === -1 ? undefined : value.slice(1, endIndex);
  }
  return undefined;
}

async function moduleFromPackageJson(
  cwd: string,
  pkgRoot: string,
): Promise<WorkspaceModule | null> {
  const pkgJson = await readPackageJson(path.join(pkgRoot, "package.json"));
  const name = manifestStringField(pkgJson, "name");
  if (!pkgJson || !name) return null;
  const main = manifestStringField(pkgJson, "main");
  return {
    name,
    root: normalizeMapKey(pkgRoot),
    relativePath: path.relative(cwd, pkgRoot).replace(/\\/g, "/"),
    entrypoints: main ? [main] : ["index.js"],
    internalDeps: [],
    externalDeps: depsFromPackageJson(pkgJson),
  };
}

async function modulesForWorkspacePatterns(
  cwd: string,
  patterns: readonly string[],
): Promise<WorkspaceModule[]> {
  const expanded = await Promise.all(
    patterns.map((pattern) => expandWorkspacePattern(cwd, pattern)),
  );
  const modules = await mapManifestsInOrder(expanded.flat(), (pkgRoot) =>
    moduleFromPackageJson(cwd, pkgRoot),
  );
  return modules.filter((mod): mod is WorkspaceModule => mod !== null);
}

async function scanPnpmModules(cwd: string): Promise<WorkspaceModule[]> {
  const content = await readTextFile(path.join(cwd, "pnpm-workspace.yaml"));
  if (content === undefined) return [];
  return modulesForWorkspacePatterns(cwd, extractYamlList(content, "packages"));
}

async function scanNpmModules(cwd: string): Promise<WorkspaceModule[]> {
  const pkgJson = await readPackageJson(path.join(cwd, "package.json"));
  return modulesForWorkspacePatterns(cwd, normalizeWorkspacePatterns(pkgJson?.workspaces));
}

function cargoDependencyNames(content: string): string[] {
  const deps: string[] = [];
  for (const line of extractTomlSection(content, "dependencies")) {
    const depName = /^([A-Za-z0-9_-]+)\s*=/.exec(line.trim());
    if (depName) deps.push(depName[1]);
  }
  return deps;
}

async function readCargoMember(cwd: string, member: string): Promise<WorkspaceModule | undefined> {
  const pkgRoot = path.resolve(cwd, member);
  const content = await readTextFile(path.join(pkgRoot, "Cargo.toml"));
  if (content === undefined) return undefined;
  const name = extractTomlString(content, "name") ?? "";
  if (!name) return undefined;
  return {
    name,
    root: normalizeMapKey(pkgRoot),
    relativePath: path.relative(cwd, pkgRoot).replace(/\\/g, "/"),
    entrypoints: ["src/lib.rs", "src/main.rs"],
    internalDeps: [],
    externalDeps: cargoDependencyNames(content),
  };
}

async function scanCargoModules(cwd: string): Promise<WorkspaceModule[]> {
  const content = await readTextFile(path.join(cwd, "Cargo.toml"));
  if (content === undefined) return [];
  const members = extractTomlArray(content, "members");
  const modules = await mapManifestsInOrder(members, (member) => readCargoMember(cwd, member));
  return modules.filter((mod): mod is WorkspaceModule => mod !== undefined);
}

async function readGoMember(cwd: string, dir: string): Promise<WorkspaceModule | undefined> {
  const pkgRoot = path.resolve(cwd, dir);
  const content = await readTextFile(path.join(pkgRoot, "go.mod"));
  if (content === undefined) return undefined;
  const name = /^module\s+(\S+)/m.exec(content)?.[1] ?? "";
  if (!name) return undefined;
  return {
    name,
    root: normalizeMapKey(pkgRoot),
    relativePath: path.relative(cwd, pkgRoot).replace(/\\/g, "/"),
    entrypoints: ["."],
    internalDeps: [],
    externalDeps: [],
  };
}

async function scanGoModules(cwd: string): Promise<WorkspaceModule[]> {
  const content = await readTextFile(path.join(cwd, "go.work"));
  if (content === undefined) return [];
  const dirs = [...content.matchAll(/(?:^|\s)(\.\/?[^\s)]+)/gm)].map((m) => m[1]);
  const modules = await mapManifestsInOrder(dirs, (dir) => readGoMember(cwd, dir));
  return modules.filter((mod): mod is WorkspaceModule => mod !== undefined);
}

function resolveInternalDeps(modules: WorkspaceModule[]): void {
  const nameSet = new Set(modules.map((m) => m.name));
  for (const mod of modules) {
    const internal: string[] = [];
    const external: string[] = [];
    for (const dep of mod.externalDeps) {
      if (nameSet.has(dep)) internal.push(dep);
      else external.push(dep);
    }
    mod.internalDeps = internal;
    mod.externalDeps = external;
  }
}

function buildDependents(modules: WorkspaceModule[]): Map<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const mod of modules) {
    for (const dep of mod.internalDeps) {
      const list = dependents.get(dep) ?? [];
      list.push(mod.name);
      dependents.set(dep, list);
    }
  }
  return dependents;
}

let _moduleGraphCache: { cwd: string; graph: ModuleGraph } | null = null;
let moduleGraphCacheEpoch = 0;

export async function loadModuleGraph(cwd: string): Promise<ModuleGraph | null> {
  if (_moduleGraphCache?.cwd === cwd) {
    return _moduleGraphCache.graph;
  }
  const epoch = moduleGraphCacheEpoch;

  const type = await detectWorkspaceType(cwd);
  if (!type) return null;

  let modules: WorkspaceModule[] = [];
  switch (type) {
    case "pnpm":
      modules = await scanPnpmModules(cwd);
      break;
    case "npm":
      modules = await scanNpmModules(cwd);
      break;
    case "cargo":
      modules = await scanCargoModules(cwd);
      break;
    case "go":
      modules = await scanGoModules(cwd);
      break;
  }

  if (modules.length === 0) return null;

  resolveInternalDeps(modules);
  const graph: ModuleGraph = {
    root: cwd,
    modules: new Map(modules.map((m) => [m.name, m])),
    dependents: buildDependents(modules),
  };

  if (epoch === moduleGraphCacheEpoch) _moduleGraphCache = { cwd, graph };
  return graph;
}

export function clearModuleGraphCache(): void {
  moduleGraphCacheEpoch += 1;
  _moduleGraphCache = null;
  _moduleSourceFilesMemo.clear();
}

export function findModuleForPath(
  graph: ModuleGraph,
  filePath: string,
): WorkspaceModule | undefined {
  const normalized = normalizeMapKey(filePath);
  let best: WorkspaceModule | undefined;
  for (const mod of graph.modules.values()) {
    if (normalized === mod.root || normalized.startsWith(`${mod.root}/`)) {
      if (!best || mod.root.length > best.root.length) best = mod;
    }
  }
  return best;
}

export function getDownstreamModules(graph: ModuleGraph, moduleName: string): string[] {
  const downstream = new Set<string>();
  const queue = [moduleName];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dep of graph.dependents.get(current) ?? []) {
      if (!downstream.has(dep)) {
        downstream.add(dep);
        queue.push(dep);
      }
    }
  }
  return [...downstream];
}

interface ModuleSourceFilesMemoEntry {
  files: string[];
  maxFiles: number;
  dirs: Array<{ dir: string; mtimeMs: number; stampedAt: number }>;
  matcher: ProjectIgnoreMatcher;
}
const _moduleSourceFilesMemo = new Map<string, ModuleSourceFilesMemoEntry>();
const MTIME_GRANULARITY_GUARD_MS = 2_000;

async function isMemoEntryFresh(entry: ModuleSourceFilesMemoEntry): Promise<boolean> {
  const validatedAt = Date.now();
  for (const { dir, mtimeMs, stampedAt } of entry.dirs) {
    if (validatedAt - stampedAt < MTIME_GRANULARITY_GUARD_MS) return false;
    try {
      if ((await fs.promises.stat(dir)).mtimeMs !== mtimeMs) return false;
    } catch {
      return false;
    }
  }
  return true;
}

interface ModuleSourceWalk {
  readonly files: string[];
  readonly dirs: Array<{ dir: string; mtimeMs: number; stampedAt: number }>;
  readonly maxFiles: number;
  readonly ignoreMatcher: ProjectIgnoreMatcher;
  allDirsStamped: boolean;
}

async function stampModuleSourceDir(walk: ModuleSourceWalk, dir: string): Promise<void> {
  try {
    const { mtimeMs } = await fs.promises.stat(dir);
    walk.dirs.push({ dir, mtimeMs, stampedAt: Date.now() });
  } catch {
    walk.allDirsStamped = false;
  }
}

async function visitModuleSourceDir(
  walk: ModuleSourceWalk,
  dir: string,
  depth: number,
): Promise<void> {
  if (walk.files.length >= walk.maxFiles || depth > 4) return;
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await stampModuleSourceDir(walk, dir);
  await walk.ignoreMatcher.loadDirectory(dir);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (walk.files.length >= walk.maxFiles) break;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isExcludedDirName(entry.name) && !walk.ignoreMatcher.isIgnored(fullPath, true)) {
        await visitModuleSourceDir(walk, fullPath, depth + 1);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (walk.ignoreMatcher.isIgnored(fullPath, false)) continue;
    if (SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      walk.files.push(normalizeMapKey(fullPath));
    }
  }
}

export async function getModuleSourceFiles(moduleRoot: string, maxFiles = 20): Promise<string[]> {
  const root = normalizeMapKey(moduleRoot);
  const epoch = moduleGraphCacheEpoch;
  const ignoreMatcher = await loadProjectIgnoreMatcher(root);
  const cached = _moduleSourceFilesMemo.get(root);
  if (
    cached?.maxFiles === maxFiles &&
    cached.matcher === ignoreMatcher &&
    (await isMemoEntryFresh(cached))
  ) {
    return [...cached.files];
  }
  await ignoreMatcher.loadPathChain(root);
  const walk: ModuleSourceWalk = {
    files: [],
    dirs: [],
    maxFiles,
    ignoreMatcher,
    allDirsStamped: true,
  };
  await visitModuleSourceDir(walk, root, 0);
  if (walk.allDirsStamped && epoch === moduleGraphCacheEpoch) {
    _moduleSourceFilesMemo.set(root, {
      files: [...walk.files],
      maxFiles,
      dirs: walk.dirs,
      matcher: ignoreMatcher,
    });
  }
  return walk.files;
}
