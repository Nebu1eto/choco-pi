import { access, readdir } from "node:fs/promises";
import * as path from "node:path";
import {
  CODE_KINDS,
  detectFileKind,
  DOTNET_CSHARP_ROOT_MARKERS,
  DOTNET_FSHARP_ROOT_MARKERS,
  FILE_KINDS,
  fileKindFlags,
  isKnownFileKind,
  KIND_EXTENSIONS,
  TERRAGRUNT_FILENAMES,
  type FileKind,
} from "./file-kinds.ts";
import { loadProjectIgnoreMatcher, type ProjectIgnoreMatcher } from "./file-utils.ts";
import { direntsHaveMarkerGlobMatch, normalizeFilePathLexical } from "./path-utils.ts";
import { LANGUAGE_POLICY, type ProjectLanguageProfile } from "./language-policy.ts";
import { getSourceFiles } from "./scan-utils.ts";
import { readDirEntriesSafeAsync, shouldRecurseIntoDir } from "./source-walker.ts";
import { findNearestDirWithAnyBasename } from "./workspace-topology.ts";
import { BoundedLruCache } from "./bounded-cache.ts";

export const SUPPORTED_FILE_KINDS: readonly FileKind[] = FILE_KINDS;

interface ProjectMarkersByKindValues extends Partial<Record<FileKind, readonly string[]>> {
  [kind: string]: readonly string[] | undefined;
}
const PROJECT_MARKERS_BY_KIND: ProjectMarkersByKindValues = {
  jsts: ["package.json", "tsconfig.json", "jsconfig.json"],
  python: ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg"],
  go: ["go.mod"],
  rust: ["Cargo.toml"],
  cxx: [
    "compile_commands.json",
    "compile_flags.txt",
    ".clangd",
    "CMakeLists.txt",
    "Makefile",
    "makefile",
    "meson.build",
    "build.ninja",
  ],
  ruby: ["Gemfile", "Rakefile"],
  yaml: [".yamllint", "yamllint.yaml", "yamllint.yml", "pyproject.toml"],
  sql: [".sqlfluff", "pyproject.toml"],
  php: ["composer.json", "composer.lock"],
  prisma: ["schema.prisma", "prisma/schema.prisma"],
  java: ["pom.xml", "build.gradle", ".classpath"],
  kotlin: ["build.gradle.kts", "build.gradle", "pom.xml"],
  swift: ["Package.swift"],
  dart: ["pubspec.yaml"],
  elixir: ["mix.exs"],
  cue: ["cue.mod"],
  gleam: ["gleam.toml"],
  terraform: [".terraform.lock.hcl"],
  terragrunt: TERRAGRUNT_FILENAMES,
  nix: ["flake.nix"],
  toml: ["pyproject.toml", "Cargo.toml", "taplo.toml"],
  csharp: DOTNET_CSHARP_ROOT_MARKERS,
  fsharp: DOTNET_FSHARP_ROOT_MARKERS,
};

interface RootMarkersByKindValues extends Partial<Record<FileKind, readonly string[]>> {
  [kind: string]: readonly string[] | undefined;
}
const ROOT_MARKERS_BY_KIND: RootMarkersByKindValues = {
  jsts: ["package.json", "tsconfig.json", "jsconfig.json", "pnpm-workspace.yaml"],
  python: ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"],
  go: ["go.work", "go.mod", "go.sum"],
  rust: ["Cargo.toml"],
  cxx: [
    "compile_commands.json",
    "compile_flags.txt",
    ".clangd",
    "CMakeLists.txt",
    "Makefile",
    "makefile",
    "meson.build",
    "build.ninja",
    ".git",
  ],
  ruby: ["Gemfile", "Rakefile"],
  yaml: [".yamllint", ".yamllint.yml", ".yamllint.yaml"],
  sql: [".sqlfluff", "pyproject.toml", "setup.cfg", "tox.ini"],
  php: ["composer.json", "composer.lock"],
  prisma: ["prisma/schema.prisma", "schema.prisma"],
  java: ["pom.xml", "build.gradle", ".classpath"],
  kotlin: ["build.gradle.kts", "build.gradle", "pom.xml"],
  swift: ["Package.swift"],
  dart: ["pubspec.yaml"],
  elixir: ["mix.exs"],
  cue: ["cue.mod", ".git"],
  gleam: ["gleam.toml"],
  terraform: [".terraform.lock.hcl"],
  terragrunt: TERRAGRUNT_FILENAMES,
  nix: ["flake.nix"],
  toml: ["pyproject.toml", "Cargo.toml", "taplo.toml"],
  csharp: DOTNET_CSHARP_ROOT_MARKERS,
  fsharp: DOTNET_FSHARP_ROOT_MARKERS,
};

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasProjectMarker(projectRoot: string, marker: string): Promise<boolean> {
  if (!marker.includes("*")) return pathExists(path.join(projectRoot, marker));
  try {
    return direntsHaveMarkerGlobMatch(await readdir(projectRoot, { withFileTypes: true }), marker);
  } catch {
    return false;
  }
}

async function hasAnyProjectMarker(
  projectRoot: string,
  markers: readonly string[],
): Promise<boolean> {
  for (const marker of markers) {
    if (await hasProjectMarker(projectRoot, marker)) return true;
  }
  return false;
}

async function configuredProjectKinds(projectRoot: string): Promise<FileKind[]> {
  const kinds: FileKind[] = [];
  for (const [kind, markers] of Object.entries(PROJECT_MARKERS_BY_KIND)) {
    if (!markers || !isKnownFileKind(kind)) continue;
    if (await hasAnyProjectMarker(projectRoot, markers)) kinds.push(kind);
  }
  return kinds;
}

const languageProfileCache = new BoundedLruCache<string, ProjectLanguageProfile>(32);

async function collectProfileSourceFiles(projectRoot: string): Promise<string[]> {
  try {
    return await getSourceFiles(projectRoot, true);
  } catch {
    return [];
  }
}

export async function detectProjectLanguageProfile(
  projectRoot: string,
  sourceFiles?: string[],
): Promise<ProjectLanguageProfile> {
  if (sourceFiles !== undefined) return computeProjectLanguageProfile(projectRoot, sourceFiles);
  const cached = languageProfileCache.get(normalizeFilePathLexical(projectRoot));
  if (cached) return cached;
  const files = await collectProfileSourceFiles(projectRoot);
  const result = await computeProjectLanguageProfile(projectRoot, files);
  languageProfileCache.set(normalizeFilePathLexical(projectRoot), result);
  return result;
}

async function computeProjectLanguageProfile(
  projectRoot: string,
  files: readonly string[],
): Promise<ProjectLanguageProfile> {
  const present = fileKindFlags(() => false);
  const counts: Partial<Record<FileKind, number>> = {};
  const configured: Partial<Record<FileKind, boolean>> = {};

  for (const kind of await configuredProjectKinds(projectRoot)) {
    present[kind] = true;
    configured[kind] = true;
  }

  for (const file of files) {
    const kind = detectFileKind(file);
    if (!kind) continue;
    present[kind] = true;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }

  const detectedKinds = SUPPORTED_FILE_KINDS.filter((kind) => present[kind]);

  return {
    present,
    configured,
    counts,
    detectedKinds,
  };
}

export function hasLanguage(profile: ProjectLanguageProfile, kind: FileKind): boolean {
  return profile.present[kind] ?? false;
}

export function hasAnyLanguage(
  profile: ProjectLanguageProfile,
  kinds: readonly FileKind[],
): boolean {
  return kinds.some((kind) => hasLanguage(profile, kind));
}

export function isLanguageConfigured(profile: ProjectLanguageProfile, kind: FileKind): boolean {
  return !!profile.configured[kind];
}

export function getDefaultStartupTools(profile: ProjectLanguageProfile): string[] {
  const tools = new Set<string>();

  for (const kind of Object.keys(LANGUAGE_POLICY).filter(isKnownFileKind)) {
    if (!profile.present[kind]) continue;
    const defaults = LANGUAGE_POLICY[kind].startup?.defaults ?? [];
    for (const tool of defaults) {
      if (LANGUAGE_POLICY[kind].startup?.heavyScansRequireConfig && !profile.configured[kind]) {
        continue;
      }
      tools.add(tool);
    }
  }

  return [...tools];
}

export async function resolveLanguageRootForFile(
  filePath: string,
  workspaceRoot: string,
): Promise<string> {
  const absoluteFilePath = path.resolve(filePath);
  const startDir = path.dirname(absoluteFilePath);
  const kind = detectFileKind(absoluteFilePath);
  if (!kind) return path.resolve(workspaceRoot);

  const markers = ROOT_MARKERS_BY_KIND[kind];
  if (!markers || markers.length === 0) {
    return path.resolve(workspaceRoot);
  }

  const found = await findNearestDirWithAnyBasename(startDir, markers);
  if (!found) return path.resolve(workspaceRoot);

  const workspace = path.resolve(workspaceRoot);
  const relative = path.relative(workspace, found);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return workspace;
  }

  return found;
}

export const WARMUP_SOURCE_EXTS: ReadonlySet<string> = new Set(
  SUPPORTED_FILE_KINDS.flatMap((kind) => KIND_EXTENSIONS[kind]),
);

const WARMUP_CODE_EXTS: ReadonlySet<string> = new Set(
  SUPPORTED_FILE_KINDS.filter((kind) => CODE_KINDS.has(kind)).flatMap(
    (kind) => KIND_EXTENSIONS[kind],
  ),
);

const MAX_WARMUP_SOURCE_FILES = 2000;

const MATCHED_FILES_CEILING_FACTOR = 10;

interface WarmupCollection {
  readonly maxFiles: number;
  readonly codeOut: string[];
  readonly nonCodeOut: string[];
  readonly stack: string[];
  readonly ignoreMatcher: ProjectIgnoreMatcher;
  matchedSeen: number;
}

type WarmupDirEntry = Awaited<ReturnType<typeof readDirEntriesSafeAsync>>[number];

type WarmupVisit = "skipped" | "visited" | "full";

function isWarmupCollectionFull(collection: WarmupCollection): boolean {
  return (
    collection.codeOut.length >= collection.maxFiles ||
    collection.matchedSeen >= MATCHED_FILES_CEILING_FACTOR * collection.maxFiles
  );
}

function visitWarmupFile(
  collection: WarmupCollection,
  fullPath: string,
  name: string,
): WarmupVisit {
  if (collection.ignoreMatcher.isIgnored(fullPath, false)) return "skipped";
  const ext = path.extname(name).toLowerCase();
  if (!WARMUP_SOURCE_EXTS.has(ext)) return "skipped";
  collection.matchedSeen += 1;
  const bucket = WARMUP_CODE_EXTS.has(ext) ? collection.codeOut : collection.nonCodeOut;
  if (bucket.length < collection.maxFiles) bucket.push(fullPath);
  return isWarmupCollectionFull(collection) ? "full" : "visited";
}

function visitWarmupEntry(
  collection: WarmupCollection,
  current: string,
  entry: WarmupDirEntry,
): WarmupVisit {
  const fullPath = path.join(current, entry.name);
  if (entry.isDirectory()) {
    const { ignoreMatcher } = collection;
    if (!shouldRecurseIntoDir(entry, fullPath, { ignoreMatcher, followSymlinks: true })) {
      return "skipped";
    }
    collection.stack.push(fullPath);
    return "visited";
  }
  return entry.isFile() ? visitWarmupFile(collection, fullPath, entry.name) : "visited";
}

export async function collectSourceFilesForWarmup(
  rootDir: string,
  maxFiles = MAX_WARMUP_SOURCE_FILES,
  yieldEvery = 100,
): Promise<string[]> {
  const root = path.resolve(rootDir);
  const ignoreMatcher = await loadProjectIgnoreMatcher(root);
  await ignoreMatcher.ensureTrackedIndex();
  await ignoreMatcher.loadPathChain(root);
  const collection: WarmupCollection = {
    maxFiles,
    codeOut: [],
    nonCodeOut: [],
    stack: [root],
    ignoreMatcher,
    matchedSeen: 0,
  };
  let processedSinceYield = 0;

  while (collection.stack.length > 0) {
    const current = collection.stack.pop();
    if (!current) continue;
    await ignoreMatcher.loadDirectory(current);
    for (const entry of await readDirEntriesSafeAsync(current)) {
      const visit = visitWarmupEntry(collection, current, entry);
      if (visit === "full") return [...collection.codeOut, ...collection.nonCodeOut];
      if (visit === "visited" && ++processedSinceYield % yieldEvery === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }
  return [...collection.codeOut, ...collection.nonCodeOut];
}

export async function detectProjectLanguageProfileAsync(
  projectRoot: string,
): Promise<ProjectLanguageProfile> {
  const cached = languageProfileCache.get(normalizeFilePathLexical(projectRoot));
  if (cached) return cached;
  const files = await collectSourceFilesForWarmup(projectRoot);
  const result = await computeProjectLanguageProfile(projectRoot, files);
  languageProfileCache.set(normalizeFilePathLexical(projectRoot), result);
  return result;
}
