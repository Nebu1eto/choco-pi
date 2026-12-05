import * as fs from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { minimatch } from "./deps/minimatch.ts";
import { collectTrackedFiles, getTrackedFilesSnapshot } from "./git-tracked-ignore.ts";
import { getPiLensGlobalConfigPath, loadGlobalIgnorePatterns } from "./lsp-config.ts";
import {
  normalizeEphemeralMapKey,
  normalizeFilePath,
  normalizeFilePathAsync,
} from "./path-utils.ts";
import { pathExists } from "./path-exists.ts";
import {
  findPiLensProjectConfig,
  loadPiLensProjectConfig,
  probeProjectLensConfigFile,
  readProjectLensConfigFile,
  type PiLensProjectConfigFileInfo,
} from "./project-lsp-config.ts";
import { safeSpawnAsync } from "./safe-spawn.ts";

export function getProjectDataDir(cwd: string): string {
  const localProjectDir = path.join(cwd, ".choco-pi-lsp");
  const configuredBase = process.env.PILENS_DATA_DIR?.trim();
  if (!configuredBase && fs.existsSync(localProjectDir)) {
    return localProjectDir;
  }
  return sharedProjectDataDir(configuredBase, normalizeFilePath(path.resolve(cwd)));
}

export async function getProjectDataDirAsync(cwd: string): Promise<string> {
  const localProjectDir = path.join(cwd, ".choco-pi-lsp");
  const configuredBase = process.env.PILENS_DATA_DIR?.trim();
  if (!configuredBase && (await pathExists(localProjectDir))) {
    return localProjectDir;
  }
  return sharedProjectDataDir(configuredBase, await normalizeFilePathAsync(path.resolve(cwd)));
}

function sharedProjectDataDir(configuredBase: string | undefined, normalized: string): string {
  const base = (configuredBase ?? "") || path.join(getGlobalPiLensDir(), "projects");
  const slug = normalized
    .replace(/^[a-z]:/i, "")
    .replace(/\/+/g, "-")
    .replace(/[^A-Za-z0-9-]/g, "")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return path.join(base.trim(), slug || "default");
}

export function getGlobalPiLensDir(): string {
  const override = process.env.CHOCO_PI_LSP_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".choco-pi-lsp");
}

export const EXCLUDED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".cache",
  "target",
  "out",
  ".parcel-cache",
  ".svelte-kit",
  ".nuxt",
  ".yarn",
  ".pnpm-store",
  ".gradle",
  ".next",
  ".choco-pi-lsp",
  ".pi",
  ".ruff_cache",
  ".worktrees",
  ".claude",
  ".codex",
  ".rescue",
  ".agents",
  ".gstack",
  ".superpowers",
  ".guardrails",
  ".playwright-cli",
  ".playwright-mcp",
  ".vscode",
  "venv",
  ".venv",
  "coverage",
  "__pycache__",
  ".tox",
  ".pytest_cache",
  "*.dSYM",
  "vendor",
  "third_party",
  "third-party",
  "vendors",
];

export type GitignorePatternLayer = "global" | "gitignore" | "pilens";

export interface GitignorePattern {
  pattern: string;
  negated: boolean;
  directoryOnly: boolean;
  rooted: boolean;
  hasSlash: boolean;
  layer: GitignorePatternLayer;
}

export interface ProjectIgnoreMatcher {
  rootDir: string;
  patterns: GitignorePattern[];
  ensureTrackedIndex(): Promise<void>;
  loadDirectory: (dir: string) => Promise<void>;
  loadPathChain: (filePath: string) => Promise<void>;
  loadPathChains: (filePaths: readonly string[]) => Promise<void>;
  isIgnored(filePath: string, isDirectory?: boolean): boolean;
  checkIgnored(filePath: string, isDirectory?: boolean): Promise<boolean>;
}

async function resolveGitIgnoreRoot(startDir: string): Promise<string> {
  const fallback = path.resolve(startDir);
  let current = fallback;
  while (true) {
    if (await pathExists(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return fallback;
    current = parent;
  }
}

function collapseSlashes(value: string): string {
  let out = "";
  let previousWasSlash = false;
  for (const ch of value) {
    if (ch === "/") {
      if (!previousWasSlash) out += ch;
      previousWasSlash = true;
      continue;
    }
    out += ch === "\\" ? "/" : ch;
    previousWasSlash = false;
  }
  return out;
}

function stripLeadingDotSlash(value: string): string {
  return value.startsWith("./") ? value.slice(2) : value;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function stripLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length && value[start] === "/") start += 1;
  return value.slice(start);
}

function normalizeIgnorePath(value: string): string {
  return collapseSlashes(stripLeadingDotSlash(value));
}

function stripTrailingSpaces(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === " " && value[end - 2] !== "\\") end -= 1;
  return value.slice(0, end).replace(/\\ /g, " ");
}

function parseGitignoreContent(content: string, layer: GitignorePatternLayer): GitignorePattern[] {
  const patterns: GitignorePattern[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = stripTrailingSpaces(rawLine.trimStart());
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    line = normalizeIgnorePath(line);
    if (!line) continue;

    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = stripTrailingSlashes(line);
    const rooted = line.startsWith("/");
    if (rooted) line = stripLeadingSlashes(line);
    if (!line) continue;

    patterns.push({
      pattern: line,
      negated,
      directoryOnly,
      rooted,
      hasSlash: line.includes("/"),
      layer,
    });
  }
  return patterns;
}

function expandGitignorePattern(pattern: GitignorePattern): string[] {
  const body = pattern.pattern;
  if (pattern.directoryOnly) {
    if (pattern.rooted || pattern.hasSlash) return [body, `${body}/**`];
    return [body, `${body}/**`, `**/${body}`, `**/${body}/**`];
  }
  if (pattern.rooted || pattern.hasSlash) return [body];
  return [body, `**/${body}`];
}

function matchesGitignorePattern(
  pattern: GitignorePattern,
  relativePath: string,
  isDirectory: boolean,
): boolean {
  const candidate = stripLeadingSlashes(normalizeIgnorePath(relativePath));
  if (!candidate) return false;
  const candidates = isDirectory ? [candidate, `${candidate}/`] : [candidate];
  const options = { dot: true, nocase: process.platform === "win32" };
  return expandGitignorePattern(pattern).some((expanded) => {
    if (isDirectory && expanded.endsWith("/**")) {
      const prefix = expanded.slice(0, -3);
      if (candidate === prefix || candidate.startsWith(`${prefix}/`)) return true;
    }
    return candidates.some((value) => minimatch(value, expanded, options));
  });
}

async function readGitignorePatterns(
  rootDir: string,
  layer: GitignorePatternLayer = "gitignore",
): Promise<GitignorePattern[]> {
  try {
    return parseGitignoreContent(await readFile(path.join(rootDir, ".gitignore"), "utf-8"), layer);
  } catch {
    return [];
  }
}

function isWithinRoot(rootDir: string, target: string): boolean {
  const relative = path.relative(rootDir, target);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function ancestorDirsBetween(rootDir: string, targetDir: string): string[] {
  const relative = path.relative(rootDir, targetDir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return [];
  const dirs = [rootDir];
  if (!relative) return dirs;
  let current = rootDir;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

interface FreshnessSignature {
  mtimeMs: number;
  size: number;
}

const MISSING_SIGNATURE: FreshnessSignature = { mtimeMs: -1, size: -1 };

const DIRECTORY_LOAD_CONCURRENCY = 8;

async function fileFreshnessSignature(filePath: string): Promise<FreshnessSignature> {
  try {
    const fileStat = await stat(filePath);
    return { mtimeMs: fileStat.mtimeMs, size: fileStat.size };
  } catch {
    return MISSING_SIGNATURE;
  }
}

function sameSignature(left: FreshnessSignature, right: FreshnessSignature): boolean {
  return left.mtimeMs === right.mtimeMs && left.size === right.size;
}

function globalConfigSignature(): Promise<FreshnessSignature> {
  return fileFreshnessSignature(getPiLensGlobalConfigPath());
}

function gitignoreSignature(rootDir: string): Promise<FreshnessSignature> {
  return fileFreshnessSignature(path.join(rootDir, ".gitignore"));
}

interface DirectoryListing {
  signature: FreshnessSignature;
  names: ReadonlySet<string>;
}

interface DirectoryIgnoreLayer {
  gitignore: FreshnessSignature;
  pilens: FreshnessSignature;
  listing: DirectoryListing | undefined;
  patterns: GitignorePattern[];
}

async function readDirectoryNames(dir: string): Promise<ReadonlySet<string>> {
  try {
    return new Set(await readdir(dir));
  } catch {
    return new Set();
  }
}

async function currentDirectoryListing(
  dir: string,
  previous: DirectoryListing | undefined,
): Promise<DirectoryListing> {
  const signature = await fileFreshnessSignature(dir);
  if (previous && sameSignature(previous.signature, signature)) return previous;
  return { signature, names: await readDirectoryNames(dir) };
}

interface NestedLensConfigProbe {
  info: PiLensProjectConfigFileInfo | undefined;
  listing: DirectoryListing | undefined;
}

async function probeNestedLensConfig(
  dir: string,
  previousListing: DirectoryListing | undefined,
): Promise<NestedLensConfigProbe> {
  if (!(await probeProjectLensConfigFile(dir))) return { info: undefined, listing: undefined };
  const listing = await currentDirectoryListing(dir, previousListing);
  return { info: await probeProjectLensConfigFile(dir, listing.names), listing };
}

async function loadDirectoryIgnoreLayer(
  dir: string,
  previous: DirectoryIgnoreLayer | undefined,
): Promise<DirectoryIgnoreLayer> {
  const [gitignore, pilensProbe] = await Promise.all([
    gitignoreSignature(dir),
    probeNestedLensConfig(dir, previous?.listing),
  ]);
  const pilensInfo = pilensProbe.info;
  const pilens = pilensInfo
    ? { mtimeMs: pilensInfo.mtimeMs, size: pilensInfo.size }
    : MISSING_SIGNATURE;
  if (
    previous &&
    sameSignature(previous.gitignore, gitignore) &&
    sameSignature(previous.pilens, pilens)
  ) {
    return { ...previous, listing: pilensProbe.listing };
  }
  const [gitignorePatterns, pilensConfig] = await Promise.all([
    readGitignorePatterns(dir),
    pilensInfo ? readProjectLensConfigFile(pilensInfo) : undefined,
  ]);
  const pilensIgnore = pilensConfig?.ignore ?? [];
  return {
    gitignore,
    pilens,
    listing: pilensProbe.listing,
    patterns: [...gitignorePatterns, ...parseGitignoreContent(pilensIgnore.join("\n"), "pilens")],
  };
}

async function runWithConcurrency(
  items: readonly string[],
  limit: number,
  task: (item: string) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (let index = nextIndex++; index < items.length; index = nextIndex++) {
      await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

interface DirectoryLayerStore {
  patternsForDir: (dir: string) => readonly GitignorePattern[] | undefined;
  loadDirectory: (dir: string) => Promise<void>;
  loadPathChains: (filePaths: readonly string[]) => Promise<void>;
}

function createDirectoryLayerStore(resolvedRoot: string): DirectoryLayerStore {
  const layers = new Map<string, DirectoryIgnoreLayer>();
  const pendingLoads = new Map<string, Promise<void>>();

  function loadDirectory(dir: string): Promise<void> {
    const resolvedDir = path.resolve(dir);
    if (resolvedDir === resolvedRoot || !isWithinRoot(resolvedRoot, resolvedDir)) {
      return Promise.resolve();
    }
    const pending = pendingLoads.get(resolvedDir);
    if (pending) return pending;
    const load = loadDirectoryIgnoreLayer(resolvedDir, layers.get(resolvedDir))
      .then((layer) => {
        layers.set(resolvedDir, layer);
      })
      .finally(() => {
        pendingLoads.delete(resolvedDir);
      });
    pendingLoads.set(resolvedDir, load);
    return load;
  }

  function loadPathChains(filePaths: readonly string[]): Promise<void> {
    const dirs = new Set<string>();
    for (const filePath of filePaths) {
      for (const dir of ancestorDirsBetween(resolvedRoot, path.dirname(path.resolve(filePath)))) {
        dirs.add(dir);
      }
    }
    return runWithConcurrency([...dirs], DIRECTORY_LOAD_CONCURRENCY, loadDirectory);
  }

  return {
    patternsForDir: (dir) => layers.get(dir)?.patterns,
    loadDirectory,
    loadPathChains,
  };
}

const directoryLayerStores = new Map<string, DirectoryLayerStore>();

function directoryLayerStoreForRoot(resolvedRoot: string): DirectoryLayerStore {
  const existing = directoryLayerStores.get(resolvedRoot);
  if (existing) return existing;
  const store = createDirectoryLayerStore(resolvedRoot);
  directoryLayerStores.set(resolvedRoot, store);
  return store;
}

interface IgnoreVerdict {
  ignored: boolean;
  layer: GitignorePatternLayer | undefined;
}

interface ChainVerdict {
  verdict: IgnoreVerdict;
  complete: boolean;
}

function applyIgnorePatterns(
  verdict: IgnoreVerdict,
  dirPatterns: readonly GitignorePattern[],
  normalized: string,
  isDirectory: boolean,
): IgnoreVerdict {
  let { ignored, layer } = verdict;
  for (const pattern of dirPatterns) {
    if (!matchesGitignorePattern(pattern, normalized, isDirectory)) continue;
    ignored = !pattern.negated;
    layer = pattern.layer;
  }
  return { ignored, layer };
}

function gitignoreVerdict(
  resolvedRoot: string,
  resolved: string,
  isDirectory: boolean,
  patternsForDir: (dir: string) => readonly GitignorePattern[] | undefined,
): ChainVerdict {
  const rootRelative = path.relative(resolvedRoot, resolved);
  let verdict: IgnoreVerdict = { ignored: false, layer: undefined };
  if (!rootRelative || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
    return { verdict, complete: true };
  }
  let complete = true;
  for (const dir of ancestorDirsBetween(resolvedRoot, path.dirname(resolved))) {
    const dirPatterns = patternsForDir(dir);
    if (dirPatterns === undefined) {
      complete = false;
      continue;
    }
    if (dirPatterns.length === 0) continue;
    const normalized = normalizeIgnorePath(path.relative(dir, resolved));
    verdict = applyIgnorePatterns(verdict, dirPatterns, normalized, isDirectory);
  }
  return { verdict, complete };
}

function ignoreMemoKey(resolved: string, isDirectory: boolean): string {
  return (isDirectory ? "D:" : "F:") + resolved;
}

function buildProjectIgnoreMatcher(
  resolvedRoot: string,
  patterns: GitignorePattern[],
): ProjectIgnoreMatcher {
  const layerStore = directoryLayerStoreForRoot(resolvedRoot);
  const patternsForDir = (dir: string): readonly GitignorePattern[] | undefined =>
    dir === resolvedRoot ? patterns : layerStore.patternsForDir(dir);
  const patternMemo = new Map<string, IgnoreVerdict>();

  function isTrackedAndRescued(resolved: string): boolean {
    const snapshot = getTrackedFilesSnapshot(resolvedRoot);
    if (!snapshot) return false;
    return snapshot.has(normalizeEphemeralMapKey(resolved));
  }

  function isIgnored(filePath: string, isDirectory = false): boolean {
    const resolved = path.resolve(filePath);
    const memoKey = ignoreMemoKey(resolved, isDirectory);
    let verdict = patternMemo.get(memoKey);
    if (verdict === undefined) {
      const chain = gitignoreVerdict(resolvedRoot, resolved, isDirectory, patternsForDir);
      verdict = chain.verdict;
      if (chain.complete) patternMemo.set(memoKey, verdict);
    }
    if (!verdict.ignored) return false;
    return isDirectory || verdict.layer === "pilens" || !isTrackedAndRescued(resolved);
  }

  return {
    rootDir: resolvedRoot,
    patterns,
    ensureTrackedIndex(): Promise<void> {
      return collectTrackedFiles(resolvedRoot).then(() => undefined);
    },
    loadDirectory: layerStore.loadDirectory,
    loadPathChain: (filePath) => layerStore.loadPathChains([filePath]),
    loadPathChains: layerStore.loadPathChains,
    isIgnored,
    async checkIgnored(filePath: string, isDirectory = false): Promise<boolean> {
      if (!patternMemo.has(ignoreMemoKey(path.resolve(filePath), isDirectory))) {
        await layerStore.loadPathChains([filePath]);
      }
      return isIgnored(filePath, isDirectory);
    },
  };
}

async function createProjectIgnoreMatcher(
  resolvedRoot: string,
  extraPatterns: string[],
  globalPatterns: string[],
): Promise<ProjectIgnoreMatcher> {
  const gitignorePatterns = await readGitignorePatterns(resolvedRoot, "gitignore");
  const patterns = [
    ...parseGitignoreContent(globalPatterns.join("\n"), "global"),
    ...gitignorePatterns,
    ...parseGitignoreContent(extraPatterns.join("\n"), "pilens"),
  ];
  return buildProjectIgnoreMatcher(resolvedRoot, patterns);
}

interface LensConfigSignature {
  path: string | undefined;
  signature: FreshnessSignature;
}

interface ProjectIgnoreMatcherCacheEntry {
  gitignore: FreshnessSignature;
  lensConfig: LensConfigSignature;
  globalConfig: FreshnessSignature;
  matcher: ProjectIgnoreMatcher;
}

const projectIgnoreMatcherCache = new Map<string, ProjectIgnoreMatcherCacheEntry>();
const pendingMatcherBuilds = new Map<string, Promise<ProjectIgnoreMatcher>>();
const ignoreRootByStartDir = new Map<string, string>();

function lensConfigSignature(rootDir: string): LensConfigSignature {
  const info = findPiLensProjectConfig(rootDir);
  return info
    ? { path: info.path, signature: { mtimeMs: info.mtimeMs, size: info.size } }
    : { path: undefined, signature: MISSING_SIGNATURE };
}

function isFreshMatcherEntry(
  entry: ProjectIgnoreMatcherCacheEntry,
  current: Omit<ProjectIgnoreMatcherCacheEntry, "matcher">,
): boolean {
  return (
    sameSignature(entry.gitignore, current.gitignore) &&
    entry.lensConfig.path === current.lensConfig.path &&
    sameSignature(entry.lensConfig.signature, current.lensConfig.signature) &&
    sameSignature(entry.globalConfig, current.globalConfig)
  );
}

type MatcherFreshness = Omit<ProjectIgnoreMatcherCacheEntry, "matcher">;

function matcherBuildKey(resolvedRoot: string, current: MatcherFreshness): string {
  return JSON.stringify([
    resolvedRoot,
    current.gitignore,
    current.lensConfig,
    current.globalConfig,
  ]);
}

async function buildAndPublishMatcher(
  resolvedRoot: string,
  current: MatcherFreshness,
): Promise<ProjectIgnoreMatcher> {
  const projectIgnore = loadPiLensProjectConfig(resolvedRoot).ignore;
  const matcher = await createProjectIgnoreMatcher(
    resolvedRoot,
    projectIgnore,
    await loadGlobalIgnorePatterns(),
  );
  projectIgnoreMatcherCache.set(resolvedRoot, { ...current, matcher });
  return matcher;
}

function sharedMatcherBuild(
  resolvedRoot: string,
  current: MatcherFreshness,
): Promise<ProjectIgnoreMatcher> {
  const key = matcherBuildKey(resolvedRoot, current);
  const pending = pendingMatcherBuilds.get(key);
  if (pending) return pending;
  const build = buildAndPublishMatcher(resolvedRoot, current);
  pendingMatcherBuilds.set(key, build);
  const release = () => {
    if (pendingMatcherBuilds.get(key) === build) pendingMatcherBuilds.delete(key);
  };
  build.then(release, release);
  return build;
}

export async function loadProjectIgnoreMatcher(rootDir: string): Promise<ProjectIgnoreMatcher> {
  const startDir = path.resolve(rootDir);
  const resolvedRoot = await resolveGitIgnoreRoot(startDir);
  ignoreRootByStartDir.set(startDir, resolvedRoot);
  const [gitignore, globalConfig] = await Promise.all([
    gitignoreSignature(resolvedRoot),
    globalConfigSignature(),
  ]);
  const current = { gitignore, lensConfig: lensConfigSignature(resolvedRoot), globalConfig };
  const cached = projectIgnoreMatcherCache.get(resolvedRoot);
  if (cached && isFreshMatcherEntry(cached, current)) return cached.matcher;
  return sharedMatcherBuild(resolvedRoot, current);
}

export function isPathIgnoredByLoadedProject(
  filePath: string,
  rootDir: string,
  isDirectory = false,
): boolean {
  const resolvedRoot = ignoreRootByStartDir.get(path.resolve(rootDir));
  if (resolvedRoot === undefined) return false;
  const matcher = projectIgnoreMatcherCache.get(resolvedRoot)?.matcher;
  return matcher?.isIgnored(filePath, isDirectory) === true;
}

export async function isPathIgnoredByProject(
  filePath: string,
  rootDir: string,
  isDirectory = false,
): Promise<boolean> {
  const matcher = await loadProjectIgnoreMatcher(rootDir);
  return matcher.checkIgnored(filePath, isDirectory);
}

export async function findIgnoredProjectFiles(
  filePaths: readonly string[],
  rootDir: string,
): Promise<Set<string>> {
  const matcher = await loadProjectIgnoreMatcher(rootDir);
  await matcher.loadPathChains(filePaths);
  return new Set(filePaths.filter((filePath) => matcher.isIgnored(filePath, false)));
}

const projectIgnoreGlobsCache = new Map<
  string,
  { signature: FreshnessSignature; globs: string[] }
>();

export async function loadProjectIgnoreGlobs(rootDir: string): Promise<string[]> {
  const resolvedRoot = path.resolve(rootDir);
  const signature = await gitignoreSignature(resolvedRoot);
  const cached = projectIgnoreGlobsCache.get(resolvedRoot);
  if (cached && sameSignature(cached.signature, signature)) return cached.globs;
  const globs = (await readGitignorePatterns(resolvedRoot))
    .filter((pattern) => !pattern.negated)
    .flatMap((pattern) => expandGitignorePattern(pattern));
  projectIgnoreGlobsCache.set(resolvedRoot, { signature, globs });
  return globs;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function isExcludedDirName(dirName: string, extraPatterns: string[] = []): boolean {
  const candidate = dirName.trim();
  if (!candidate) return false;

  const patterns = [...EXCLUDED_DIRS, ...extraPatterns]
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const candidateLower = candidate.toLowerCase();

  for (const pattern of patterns) {
    const patLower = pattern.toLowerCase();
    if (!patLower.includes("*") && !patLower.includes("?")) {
      if (candidateLower === patLower) return true;
      continue;
    }
    if (globToRegExp(pattern).test(candidate)) return true;
  }

  return false;
}

export function getExcludedDirGlobs(): string[] {
  return EXCLUDED_DIRS.map((dir) => `**/${dir}/**`);
}

export function getKnipIgnorePatterns(): string[] {
  return [
    ...getExcludedDirGlobs(),
    "**/*.test.ts",
    "**/*.test.tsx",
    "**/*.test.js",
    "**/*.test.jsx",
    "**/*.spec.ts",
    "**/*.spec.tsx",
    "**/*.spec.js",
    "**/*.spec.jsx",
    "**/*.poc.test.ts",
    "**/*.poc.test.tsx",
    "**/__tests__/**",
    "**/tests/**",
  ];
}

export async function detectFileChangedAfterCommand(
  filePath: string,
  command: string,
  args: string[],
  cwd: string,
  ignoreStatuses: number[] = [],
): Promise<number> {
  let before = "";
  try {
    before = await readFile(filePath, "utf-8");
  } catch {
    return 0;
  }

  const result = await safeSpawnAsync(command, args, {
    timeout: 30000,
    cwd,
  });
  if (result.error) return 0;
  if (result.status !== 0 && !ignoreStatuses.includes(result.status ?? -1)) {
    return 0;
  }

  try {
    const after = await readFile(filePath, "utf-8");
    return before !== after ? 1 : 0;
  } catch {
    return 0;
  }
}

export function isTestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return (
    normalized.includes(".test.") ||
    normalized.includes(".spec.") ||
    normalized.includes("/test/") ||
    normalized.includes("/tests/") ||
    normalized.includes("__tests__/") ||
    normalized.includes("test-utils") ||
    normalized.startsWith("test-") ||
    normalized.includes(".fixture.") ||
    normalized.includes(".mock.")
  );
}
