import { isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, readObjectProperty, type LspDictionaryValue } from "../runtime-guards.ts";
import { manifestStringField, parsePackageManifest } from "../package-manifest.ts";

import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, filterBounded } from "../bounded-map.ts";
import { normalizeMapKey } from "../path-utils.ts";
import {
  aliasedImportTargets,
  EMPTY_TSCONFIG_IMPORT_CONTEXT,
  loadTsconfigImportContext,
  referencedProjectImportTarget,
  type TsconfigImportContext,
  withReferencedProjects,
} from "./tsconfig-paths.ts";
import { loadModuleGraph, type ModuleGraph, type WorkspaceModule } from "./workspace-modules.ts";

const JS_TS_IMPORT_LANGUAGES = new Set(["typescript", "tsx", "javascript", "jsts"]);

export interface ImportResolution {
  readonly moduleGraph: ModuleGraph | null;
  readonly tsconfig: TsconfigImportContext;
}

export const NO_IMPORT_RESOLUTION: ImportResolution = {
  moduleGraph: null,
  tsconfig: EMPTY_TSCONFIG_IMPORT_CONTEXT,
};

export async function loadImportResolution(
  cwd: string,
  languageId: string,
  filePath: string,
  sources: Iterable<string>,
): Promise<ImportResolution> {
  if (!JS_TS_IMPORT_LANGUAGES.has(languageId)) return NO_IMPORT_RESOLUTION;
  const bareSources = [...sources].filter((source) => !source.startsWith("."));
  if (bareSources.length === 0) return NO_IMPORT_RESOLUTION;
  const pathContext = await loadTsconfigImportContext(path.dirname(filePath));
  const unaliased: string[] = [];
  for (const source of bareSources) {
    if ((await resolveAliasedImport(cwd, source, pathContext)).length === 0) unaliased.push(source);
  }
  if (unaliased.length === 0) return { moduleGraph: null, tsconfig: pathContext };
  const tsconfig = await withReferencedProjects(pathContext);
  let fallback = false;
  for (const source of unaliased) {
    if ((await resolveProjectReferenceImport(cwd, source, tsconfig)).length === 0) {
      fallback = true;
      break;
    }
  }
  return { moduleGraph: fallback ? await loadModuleGraph(cwd) : null, tsconfig };
}

function isWithin(cwd: string, p: string): boolean {
  const root = path.resolve(cwd);
  const rp = path.resolve(p);
  return rp === root || rp.startsWith(root + path.sep);
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function firstExistingFile(cwd: string, candidates: string[]): Promise<string[]> {
  for (const c of candidates) {
    if (isWithin(cwd, c) && (await isFile(c))) return [normalizeMapKey(c)];
  }
  return [];
}

async function sourceFilesIn(cwd: string, dir: string, ext: string): Promise<string[]> {
  if (!isWithin(cwd, dir) || !(await isDir(dir))) return [];
  try {
    return (await readdir(dir))
      .filter((n) => n.endsWith(ext))
      .map((n) => normalizeMapKey(path.join(dir, n)))
      .sort();
  } catch {
    return [];
  }
}

function resolveRelative(
  cwd: string,
  filePath: string,
  source: string,
  exts: string[],
): Promise<string[]> {
  const base = path.resolve(path.dirname(filePath), source);
  return firstExistingFile(cwd, [base, ...exts.map((e) => base + e)]);
}

async function resolveDart(cwd: string, filePath: string, source: string): Promise<string[]> {
  if (source.startsWith("package:") || source.startsWith("dart:")) return [];
  return resolveRelative(cwd, filePath, source, [".dart"]);
}

export const JS_TS_EXT_RE = /\.(mjs|cjs|mts|cts|jsx?|tsx?)$/i;

function jsTsExtensionCandidates(base: string, strippedBase: string, ext: string): string[] {
  const candidates: string[] = [];
  if (ext === ".mjs") candidates.push(`${strippedBase}.mts`);
  if (ext === ".cjs") candidates.push(`${strippedBase}.cts`);
  if (ext === ".mts") candidates.push(`${strippedBase}.mts`);
  if (ext === ".cts") candidates.push(`${strippedBase}.cts`);
  candidates.push(
    `${strippedBase}.ts`,
    `${strippedBase}.tsx`,
    `${strippedBase}.mts`,
    `${strippedBase}.cts`,
  );
  candidates.push(
    base,
    `${strippedBase}.js`,
    `${strippedBase}.jsx`,
    `${strippedBase}.mjs`,
    `${strippedBase}.cjs`,
  );
  for (const index of [
    "index.ts",
    "index.tsx",
    "index.mts",
    "index.cts",
    "index.js",
    "index.jsx",
    "index.mjs",
    "index.cjs",
  ]) {
    candidates.push(path.join(base, index));
  }
  return [...new Set(candidates)];
}

export function jsTsCandidatePaths(filePath: string, source: string): string[] {
  const base = path.resolve(path.dirname(filePath), source);
  const strippedSource = source.replace(JS_TS_EXT_RE, "");
  const strippedBase =
    strippedSource === source ? base : path.resolve(path.dirname(filePath), strippedSource);
  const ext = path.extname(source).toLowerCase();
  return jsTsExtensionCandidates(base, strippedBase, ext);
}

function findWorkspaceModuleForSpecifier(
  modules: Iterable<WorkspaceModule>,
  source: string,
): { mod: WorkspaceModule; subpath: string } | undefined {
  let best: { mod: WorkspaceModule; subpath: string } | undefined;
  for (const mod of modules) {
    let subpath: string | undefined;
    if (source === mod.name) subpath = "";
    else if (source.startsWith(`${mod.name}/`)) subpath = source.slice(mod.name.length + 1);
    if (subpath === undefined) continue;
    if (!best || mod.name.length > best.mod.name.length) best = { mod, subpath };
  }
  return best;
}

function pickExportsMain(exportsField: LspDictionaryValue): string | undefined {
  if (isRuntimeString(exportsField)) return exportsField;
  if (!isObjectRecord(exportsField)) return undefined;
  const dot = exportsField["."] ?? exportsField;
  if (isRuntimeString(dot)) return dot;
  for (const key of ["import", "require", "default"]) {
    const entry = readObjectProperty(dot, key);
    if (isRuntimeString(entry)) return entry;
  }
  return undefined;
}

async function readWorkspaceMain(pkgRoot: string): Promise<string | undefined> {
  try {
    const pkg = parsePackageManifest(await readFile(path.join(pkgRoot, "package.json"), "utf-8"));
    return (
      pickExportsMain(pkg?.exports) ??
      manifestStringField(pkg, "module") ??
      manifestStringField(pkg, "main")
    );
  } catch {
    return undefined;
  }
}

async function workspaceEntryCandidates(pkgRoot: string): Promise<string[]> {
  const main = await readWorkspaceMain(pkgRoot);
  const candidates: string[] = [];
  if (main) {
    const mainPath = path.resolve(pkgRoot, main);
    const ext = path.extname(mainPath).toLowerCase();
    const stripped = mainPath.replace(JS_TS_EXT_RE, "");
    for (const candidate of jsTsExtensionCandidates(mainPath, stripped, ext)) {
      candidates.push(candidate);
    }
  }
  for (const base of [pkgRoot, path.join(pkgRoot, "src")]) {
    candidates.push(
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
      path.join(base, "index.mts"),
      path.join(base, "index.cts"),
      path.join(base, "index.js"),
      path.join(base, "index.jsx"),
      path.join(base, "index.mjs"),
      path.join(base, "index.cjs"),
    );
  }
  return [...new Set(candidates)];
}

function workspaceSubpathCandidates(pkgRoot: string, subpath: string): string[] {
  const base = path.join(pkgRoot, subpath);
  const strippedSubpath = subpath.replace(JS_TS_EXT_RE, "");
  const strippedBase = strippedSubpath === subpath ? base : path.join(pkgRoot, strippedSubpath);
  const ext = path.extname(subpath).toLowerCase();
  return jsTsExtensionCandidates(base, strippedBase, ext);
}

export async function resolveAliasedImport(
  cwd: string,
  specifier: string,
  tsconfig: TsconfigImportContext,
): Promise<string[]> {
  for (const target of aliasedImportTargets(specifier, tsconfig)) {
    const ext = path.extname(target).toLowerCase();
    const stripped = target.replace(JS_TS_EXT_RE, "");
    const found = await firstExistingFile(cwd, jsTsExtensionCandidates(target, stripped, ext));
    if (found.length) return found;
  }
  return [];
}

export async function resolveProjectReferenceImport(
  cwd: string,
  specifier: string,
  tsconfig: TsconfigImportContext,
): Promise<string[]> {
  const target = referencedProjectImportTarget(specifier, tsconfig);
  return target ? firstExistingFile(cwd, [target]) : [];
}

export async function resolveWorkspacePackageImport(
  cwd: string,
  source: string,
  moduleGraph: ModuleGraph | null,
): Promise<string[]> {
  if (source.startsWith(".")) return [];
  if (!moduleGraph) return [];
  const match = findWorkspaceModuleForSpecifier(moduleGraph.modules.values(), source);
  if (!match) return [];
  const candidates = match.subpath
    ? workspaceSubpathCandidates(match.mod.root, match.subpath)
    : await workspaceEntryCandidates(match.mod.root);
  return firstExistingFile(cwd, candidates);
}

async function resolveJsTs(
  cwd: string,
  filePath: string,
  source: string,
  resolution: ImportResolution,
): Promise<string[]> {
  if (!source.startsWith(".")) {
    const aliased = await resolveAliasedImport(cwd, source, resolution.tsconfig);
    if (aliased.length) return aliased;
    const referenced = await resolveProjectReferenceImport(cwd, source, resolution.tsconfig);
    return referenced.length
      ? referenced
      : resolveWorkspacePackageImport(cwd, source, resolution.moduleGraph);
  }
  return firstExistingFile(cwd, jsTsCandidatePaths(filePath, source));
}

async function resolveCxx(cwd: string, filePath: string, source: string): Promise<string[]> {
  if (source.startsWith("<")) return [];
  const dir = path.dirname(path.resolve(filePath));
  return firstExistingFile(cwd, [
    path.resolve(dir, source),
    path.resolve(cwd, source),
    path.resolve(cwd, "include", source),
    path.resolve(cwd, "src", source),
  ]);
}

async function pythonRoots(cwd: string, fileDir: string): Promise<string[]> {
  let p = fileDir;
  const root = path.resolve(cwd);
  while (isWithin(cwd, p) && (await isFile(path.join(p, "__init__.py")))) {
    const parent = path.dirname(p);
    if (parent === p) break;
    p = parent;
  }
  const roots = new Set([p, root, path.join(root, "src")]);
  return filterBounded([...roots], FS_FAN_OUT_LIMIT, isDir);
}

async function resolvePython(cwd: string, filePath: string, source: string): Promise<string[]> {
  const fileDir = path.dirname(path.resolve(filePath));
  if (source.startsWith(".")) {
    const m = /^(\.+)(.*)$/.exec(source);
    if (!m) return [];
    const dots = m[1].length;
    let baseDir = fileDir;
    for (let i = 1; i < dots; i++) baseDir = path.dirname(baseDir);
    const rest = m[2] ? m[2].split(".") : [];
    const target = path.join(baseDir, ...rest);
    return firstExistingFile(cwd, [`${target}.py`, path.join(target, "__init__.py")]);
  }
  const parts = source.split(".");
  for (const root of await pythonRoots(cwd, fileDir)) {
    const target = path.join(root, ...parts);
    const found = await firstExistingFile(cwd, [`${target}.py`, path.join(target, "__init__.py")]);
    if (found.length) return found;
  }
  return [];
}

async function findGoModule(
  cwd: string,
  filePath: string,
): Promise<{ moduleDir: string; modulePath: string } | null> {
  let dir = path.dirname(path.resolve(filePath));
  const root = path.resolve(cwd);
  while (true) {
    try {
      const content = await readFile(path.join(dir, "go.mod"), "utf-8");
      const m = /^\s*module\s+(\S+)/m.exec(content);
      if (m) return { moduleDir: dir, modulePath: m[1] };
    } catch {}
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir || !isWithin(cwd, parent)) break;
    dir = parent;
  }
  return null;
}

async function resolveGo(cwd: string, filePath: string, source: string): Promise<string[]> {
  const mod = await findGoModule(cwd, filePath);
  if (!mod) return [];
  if (source !== mod.modulePath && !source.startsWith(`${mod.modulePath}/`)) {
    return [];
  }
  const rel = source === mod.modulePath ? "" : source.slice(mod.modulePath.length + 1);
  return sourceFilesIn(cwd, path.join(mod.moduleDir, rel), ".go");
}

function javaSourceRoots(cwd: string, filePath: string): Promise<string[]> {
  const root = path.resolve(cwd);
  const roots = new Set<string>();
  for (const c of ["src/main/java", "src/test/java", "src", ""]) {
    roots.add(path.join(root, c));
  }
  let p = path.dirname(path.resolve(filePath));
  while (true) {
    roots.add(p);
    if (p === root) break;
    const parent = path.dirname(p);
    if (parent === p || !isWithin(cwd, parent)) break;
    p = parent;
  }
  return filterBounded([...roots], FS_FAN_OUT_LIMIT, isDir);
}

async function resolveJava(cwd: string, filePath: string, source: string): Promise<string[]> {
  const parts = source.split(".");
  for (const root of await javaSourceRoots(cwd, filePath)) {
    const asFile = await firstExistingFile(cwd, [`${path.join(root, ...parts)}.java`]);
    if (asFile.length) return asFile;
    const asPkg = await sourceFilesIn(cwd, path.join(root, ...parts), ".java");
    if (asPkg.length) return asPkg;
    if (parts.length > 1) {
      const dropLast = await firstExistingFile(cwd, [
        `${path.join(root, ...parts.slice(0, -1))}.java`,
      ]);
      if (dropLast.length) return dropLast;
    }
  }
  return [];
}

export async function resolveImportToFiles(
  cwd: string,
  filePath: string,
  languageId: string,
  source: string,
  resolution: ImportResolution,
): Promise<string[]> {
  switch (languageId) {
    case "typescript":
    case "tsx":
    case "javascript":
    case "jsts":
      return resolveJsTs(cwd, filePath, source, resolution);
    case "c":
    case "cpp":
      return resolveCxx(cwd, filePath, source);
    case "ruby":
      return resolveRelative(cwd, filePath, source, [".rb"]);
    case "zig":
      return resolveRelative(cwd, filePath, source, [".zig"]);
    case "bash":
      return resolveRelative(cwd, filePath, source, [".sh", ".bash"]);
    case "dart":
      return resolveDart(cwd, filePath, source);
    case "python":
      return resolvePython(cwd, filePath, source);
    case "go":
      return resolveGo(cwd, filePath, source);
    case "java":
      return resolveJava(cwd, filePath, source);
    default:
      return [];
  }
}
