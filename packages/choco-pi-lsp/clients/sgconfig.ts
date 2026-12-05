import { isObjectRecord, isString } from "./runtime-guards.ts";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { load as loadYaml } from "./deps/js-yaml.ts";
import { resolvePackagePath } from "./package-root.ts";
import { pathExists } from "./path-exists.ts";
import { findLocalToolConfig, findLocalToolConfigAsync } from "./path-utils.ts";

export const SGCONFIG_NAMES = ["sgconfig.yml", "sgconfig.yaml"] as const;

export interface AstGrepRuleSource {
  dir: string;
  origin: "project" | "bundled";
  tier: "primary" | "secondary";
}

interface RuleDocument {
  raw: string;
  id?: string;
}

interface RuleFileSnapshot {
  file: string;
  relativePath: string;
  documents: RuleDocument[];
}

interface RuleSourceSnapshot extends AstGrepRuleSource {
  canonicalDir: string;
  files: RuleFileSnapshot[];
  digest: string;
}

interface RuleFileContent {
  file: string;
  content: string | undefined;
}

interface CachedBaseline {
  fingerprint: string;
  path: string;
  mergedDir: string;
}

type MergedRuleWrite =
  | { kind: "copy"; source: string; destination: string }
  | { kind: "write"; destination: string; content: string };

interface BaselineArtifacts {
  dir: string;
  file: string;
  mergedDir: string;
}

export function findLocalSgconfig(startDir: string): string | undefined {
  return findLocalToolConfig(startDir, SGCONFIG_NAMES);
}

export function findLocalSgconfigAsync(startDir: string): Promise<string | undefined> {
  return findLocalToolConfigAsync(startDir, SGCONFIG_NAMES);
}

function canonicalDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

async function canonicalDirAsync(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

function ruleSourceCandidates(
  root: string,
  packageRoot: string,
  includeProject: boolean,
): AstGrepRuleSource[] {
  const candidates: AstGrepRuleSource[] = [];
  if (includeProject) {
    candidates.push(
      {
        dir: path.join(root, "rules", "ast-grep-rules", "rules"),
        origin: "project",
        tier: "primary",
      },
      {
        dir: path.join(root, "rules", "ast-grep-rules", "coderabbit", "rules"),
        origin: "project",
        tier: "secondary",
      },
    );
  }
  candidates.push(
    {
      dir: path.join(packageRoot, "rules", "ast-grep-rules", "rules"),
      origin: "bundled",
      tier: "primary",
    },
    {
      dir: path.join(packageRoot, "rules", "ast-grep-rules", "coderabbit", "rules"),
      origin: "bundled",
      tier: "secondary",
    },
  );
  return candidates;
}

export function getAstGrepRuleSources(projectRoot = process.cwd()): AstGrepRuleSource[] {
  const root = path.resolve(projectRoot || process.cwd());
  const packageRoot = resolvePackagePath(import.meta.url);
  const includeProject = canonicalDir(root) !== canonicalDir(packageRoot);
  const seen = new Set<string>();
  return ruleSourceCandidates(root, packageRoot, includeProject).filter((source) => {
    if (!fs.existsSync(source.dir)) return false;
    const key = canonicalDir(source.dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function getAstGrepRuleSourcesAsync(
  projectRoot = process.cwd(),
): Promise<AstGrepRuleSource[]> {
  const root = path.resolve(projectRoot || process.cwd());
  const packageRoot = resolvePackagePath(import.meta.url);
  const includeProject = (await canonicalDirAsync(root)) !== (await canonicalDirAsync(packageRoot));
  const seen = new Set<string>();
  const sources: AstGrepRuleSource[] = [];
  for (const source of ruleSourceCandidates(root, packageRoot, includeProject)) {
    if (!(await pathExists(source.dir))) continue;
    const key = await canonicalDirAsync(source.dir);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
  }
  return sources;
}

export async function shippedRuleDirsInPrecedenceOrder(
  projectRoot = process.cwd(),
): Promise<string[]> {
  return (await getAstGrepRuleSourcesAsync(projectRoot)).map((source) => source.dir);
}

function isYamlFileEntry(entry: fs.Dirent): boolean {
  return entry.isFile() && /\.ya?ml$/i.test(entry.name);
}

function sortedEntries(entries: fs.Dirent[]): fs.Dirent[] {
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function collectYamlFiles(dir: string, files: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = sortedEntries(fs.readdirSync(dir, { withFileTypes: true }));
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectYamlFiles(full, files);
    else if (isYamlFileEntry(entry)) files.push(full);
  }
}

async function collectYamlFilesAsync(dir: string, files: string[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = sortedEntries(await readdir(dir, { withFileTypes: true }));
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectYamlFilesAsync(full, files);
    else if (isYamlFileEntry(entry)) files.push(full);
  }
}

function parseRuleId(raw: string): string | undefined {
  const scalar = /^id:\s*(.*?)\s*$/m.exec(raw)?.[1];
  if (!scalar) return undefined;
  const withoutComment = scalar.replace(/\s+#.*$/, "").trim();
  const unquoted =
    (withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
      ? withoutComment.slice(1, -1)
      : withoutComment;
  if (/^[A-Za-z0-9_.:-]+$/.test(unquoted)) return unquoted;

  try {
    const parsed = loadYaml(raw);

    if (!parsed || !isObjectRecord(parsed) || !("id" in parsed)) {
      return undefined;
    }
    return isString(parsed.id) ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

function parseRuleDocuments(content: string): RuleDocument[] {
  return content
    .split(/^---\s*$/m)
    .filter((document) => document.trim())
    .map((raw) => ({ raw, id: parseRuleId(raw) }));
}

const bundledSnapshots = new Map<string, RuleSourceSnapshot>();

function buildRuleSourceSnapshot(
  source: AstGrepRuleSource,
  sourceCanonicalDir: string,
  contents: readonly RuleFileContent[],
): RuleSourceSnapshot {
  const hash = createHash("sha256");
  const files: RuleSourceSnapshot["files"] = [];
  for (const { file, content } of contents) {
    const relativePath = path.relative(source.dir, file);
    hash.update(relativePath);
    hash.update("\0");
    if (content === undefined) {
      hash.update("missing");
      hash.update("\0");
      continue;
    }
    hash.update(content);
    hash.update("\0");
    files.push({ file, relativePath, documents: parseRuleDocuments(content) });
  }
  const snapshot = {
    ...source,
    canonicalDir: sourceCanonicalDir,
    files,
    digest: hash.digest("hex"),
  };
  if (source.origin === "bundled") bundledSnapshots.set(sourceCanonicalDir, snapshot);
  return snapshot;
}

function cachedBundledSnapshot(
  source: AstGrepRuleSource,
  sourceCanonicalDir: string,
): RuleSourceSnapshot | undefined {
  return source.origin === "bundled" ? bundledSnapshots.get(sourceCanonicalDir) : undefined;
}

function readRuleFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

async function readRuleFileAsync(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

function snapshotRuleSource(source: AstGrepRuleSource): RuleSourceSnapshot {
  const sourceCanonicalDir = canonicalDir(source.dir);
  const cached = cachedBundledSnapshot(source, sourceCanonicalDir);
  if (cached) return cached;
  const files: string[] = [];
  collectYamlFiles(source.dir, files);
  const contents = files.map((file) => ({ file, content: readRuleFile(file) }));
  return buildRuleSourceSnapshot(source, sourceCanonicalDir, contents);
}

async function snapshotRuleSourceAsync(source: AstGrepRuleSource): Promise<RuleSourceSnapshot> {
  const sourceCanonicalDir = await canonicalDirAsync(source.dir);
  const cached = cachedBundledSnapshot(source, sourceCanonicalDir);
  if (cached) return cached;
  const files: string[] = [];
  await collectYamlFilesAsync(source.dir, files);
  const contents = await mapBounded(files, FS_FAN_OUT_LIMIT, async (file) => ({
    file,
    content: await readRuleFileAsync(file),
  }));
  return buildRuleSourceSnapshot(source, sourceCanonicalDir, contents);
}

function sourceFingerprint(sources: RuleSourceSnapshot[]): string {
  const hash = createHash("sha256");
  for (const source of sources) {
    hash.update(source.origin);
    hash.update("\0");
    hash.update(source.tier);
    hash.update("\0");
    hash.update(source.canonicalDir);
    hash.update("\0");
    hash.update(source.digest);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function survivingDocumentsOf(
  file: RuleFileSnapshot,
  claimedByEarlierSource: ReadonlySet<string>,
  claimedThisSource: Set<string>,
): RuleDocument[] {
  return file.documents.filter((document) => {
    if (!document.id) return true;
    if (claimedByEarlierSource.has(document.id)) return false;
    claimedThisSource.add(document.id);
    return true;
  });
}

function mergedRuleWrites(sources: RuleSourceSnapshot[], mergedDir: string): MergedRuleWrite[] {
  const writes: MergedRuleWrite[] = [];
  const claimedByEarlierSource = new Set<string>();
  for (const [sourceIndex, source] of sources.entries()) {
    const claimedThisSource = new Set<string>();
    for (const [fileIndex, file] of source.files.entries()) {
      const surviving = survivingDocumentsOf(file, claimedByEarlierSource, claimedThisSource);
      if (surviving.length === 0) continue;
      const destination = path.join(
        mergedDir,
        `source${sourceIndex}-${String(fileIndex).padStart(5, "0")}.yml`,
      );
      writes.push(
        surviving.length === file.documents.length
          ? { kind: "copy", source: file.file, destination }
          : {
              kind: "write",
              destination,
              content: `${surviving.map((document) => document.raw.trim()).join("\n---\n")}\n`,
            },
      );
    }
    for (const id of claimedThisSource) claimedByEarlierSource.add(id);
  }
  return writes;
}

function materializeMergedRuleDir(sources: RuleSourceSnapshot[], mergedDir: string): void {
  fs.rmSync(mergedDir, { recursive: true, force: true });
  fs.mkdirSync(mergedDir, { recursive: true });
  for (const write of mergedRuleWrites(sources, mergedDir)) {
    if (write.kind === "copy") fs.copyFileSync(write.source, write.destination);
    else fs.writeFileSync(write.destination, write.content);
  }
}

async function applyMergedRuleWrite(write: MergedRuleWrite): Promise<void> {
  if (write.kind === "copy") await copyFile(write.source, write.destination);
  else await writeFile(write.destination, write.content);
}

async function materializeMergedRuleDirAsync(
  sources: RuleSourceSnapshot[],
  mergedDir: string,
): Promise<void> {
  await rm(mergedDir, { recursive: true, force: true });
  await mkdir(mergedDir, { recursive: true });
  await mapBounded(mergedRuleWrites(sources, mergedDir), FS_FAN_OUT_LIMIT, applyMergedRuleWrite);
}

const cachedBaselines = new Map<string, CachedBaseline>();
const baselineLoads = new Map<string, Promise<string | undefined>>();

function rootArtifactKey(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 12);
}

function baselineArtifacts(root: string): BaselineArtifacts {
  const dir = path.join(os.tmpdir(), "choco-pi-lsp-ast-grep");
  const artifactKey = rootArtifactKey(root);
  return {
    dir,
    file: path.join(dir, `baseline-${process.pid}-${artifactKey}.sgconfig.yml`),
    mergedDir: path.join(dir, `baseline-${process.pid}-${artifactKey}.rules`),
  };
}

function protectedBaselineArtifacts(artifacts: BaselineArtifacts): Set<string> {
  const protectedArtifacts = new Set<string>([artifacts.file, artifacts.mergedDir]);
  for (const baseline of cachedBaselines.values()) {
    protectedArtifacts.add(baseline.path);
    protectedArtifacts.add(baseline.mergedDir);
  }
  return protectedArtifacts;
}

function baselineConfigContent(mergedDir: string): string {
  const ruleDirForYaml = mergedDir.split(path.sep).join("/");
  return `ruleDirs:\n  - ${JSON.stringify(ruleDirForYaml)}\n`;
}

export function resolveBaselineSgconfig(projectRoot = process.cwd()): string | undefined {
  const root = canonicalDir(path.resolve(projectRoot || process.cwd()));
  const sources = getAstGrepRuleSources(root).map(snapshotRuleSource);
  if (sources.length === 0) return undefined;
  const fingerprint = sourceFingerprint(sources);
  const cached = cachedBaselines.get(root);
  if (
    cached?.fingerprint === fingerprint &&
    fs.existsSync(cached.path) &&
    fs.existsSync(cached.mergedDir)
  ) {
    return cached.path;
  }

  const artifacts = baselineArtifacts(root);
  fs.mkdirSync(artifacts.dir, { recursive: true });
  cleanupStaleBaselines(artifacts.dir, protectedBaselineArtifacts(artifacts));
  materializeMergedRuleDir(sources, artifacts.mergedDir);
  fs.writeFileSync(artifacts.file, baselineConfigContent(artifacts.mergedDir));
  cachedBaselines.set(root, { fingerprint, path: artifacts.file, mergedDir: artifacts.mergedDir });
  return artifacts.file;
}

async function isCachedBaselineCurrent(
  cached: CachedBaseline,
  fingerprint: string,
): Promise<boolean> {
  return (
    cached.fingerprint === fingerprint &&
    (await pathExists(cached.path)) &&
    (await pathExists(cached.mergedDir))
  );
}

async function buildBaselineSgconfig(root: string): Promise<string | undefined> {
  const ruleSources = await getAstGrepRuleSourcesAsync(root);
  const sources: RuleSourceSnapshot[] = [];
  for (const source of ruleSources) sources.push(await snapshotRuleSourceAsync(source));
  if (sources.length === 0) return undefined;
  const fingerprint = sourceFingerprint(sources);
  const cached = cachedBaselines.get(root);
  if (cached && (await isCachedBaselineCurrent(cached, fingerprint))) return cached.path;

  const artifacts = baselineArtifacts(root);
  await mkdir(artifacts.dir, { recursive: true });
  await cleanupStaleBaselinesAsync(artifacts.dir, protectedBaselineArtifacts(artifacts));
  await materializeMergedRuleDirAsync(sources, artifacts.mergedDir);
  await writeFile(artifacts.file, baselineConfigContent(artifacts.mergedDir));
  cachedBaselines.set(root, { fingerprint, path: artifacts.file, mergedDir: artifacts.mergedDir });
  return artifacts.file;
}

export async function resolveBaselineSgconfigAsync(
  projectRoot = process.cwd(),
): Promise<string | undefined> {
  const root = await canonicalDirAsync(path.resolve(projectRoot || process.cwd()));
  const inFlight = baselineLoads.get(root);
  if (inFlight) return inFlight;
  const load = buildBaselineSgconfig(root).finally(() => {
    if (baselineLoads.get(root) === load) baselineLoads.delete(root);
  });
  baselineLoads.set(root, load);
  return load;
}

const STALE_BASELINE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface StaleBaselineCandidate {
  full: string;
  recursive: boolean;
}

function staleBaselineCandidate(
  dir: string,
  name: string,
  keep: ReadonlySet<string>,
): StaleBaselineCandidate | undefined {
  const isConfig = /^baseline(?:-\d+(?:-[a-f0-9]+)?)?\.sgconfig\.yml$/.test(name);
  const isMergedDir = /^baseline-\d+(?:-[a-f0-9]+)?\.rules$/.test(name);
  if (!isConfig && !isMergedDir) return undefined;
  const full = path.join(dir, name);
  return keep.has(full) ? undefined : { full, recursive: isMergedDir };
}

function removeIfOlderThan(full: string, cutoff: number, recursive: boolean): void {
  try {
    if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive, force: true });
  } catch {}
}

async function removeIfOlderThanAsync(
  candidate: StaleBaselineCandidate,
  cutoff: number,
): Promise<void> {
  try {
    if ((await stat(candidate.full)).mtimeMs < cutoff) {
      await rm(candidate.full, { recursive: candidate.recursive, force: true });
    }
  } catch {}
}

function cleanupStaleBaselines(dir: string, keep: Set<string>): void {
  try {
    const cutoff = Date.now() - STALE_BASELINE_AGE_MS;
    for (const name of fs.readdirSync(dir)) {
      const candidate = staleBaselineCandidate(dir, name, keep);
      if (candidate) removeIfOlderThan(candidate.full, cutoff, candidate.recursive);
    }
  } catch {}
}

async function cleanupStaleBaselinesAsync(dir: string, keep: ReadonlySet<string>): Promise<void> {
  const cutoff = Date.now() - STALE_BASELINE_AGE_MS;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const candidates = names.flatMap((name) => staleBaselineCandidate(dir, name, keep) ?? []);
  await mapBounded(candidates, FS_FAN_OUT_LIMIT, (candidate) =>
    removeIfOlderThanAsync(candidate, cutoff),
  );
}

export function _resetBaselineSgconfigForTests(): void {
  cachedBaselines.clear();
  baselineLoads.clear();
  bundledSnapshots.clear();
}
