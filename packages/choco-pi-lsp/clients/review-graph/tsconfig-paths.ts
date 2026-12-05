import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, readObjectProperty, type LspDictionaryValue } from "../runtime-guards.ts";
import { manifestStringField, parsePackageManifest } from "../package-manifest.ts";
import { readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import { BoundedLruCache } from "../bounded-cache.ts";
import * as path from "node:path";
import { findGoverningTsconfigDir, loadDirectoryMarkers } from "../workspace-topology.ts";

export interface TsconfigPathMatcher {
  pattern: string;
  prefix: string;
  suffix: string;
  targets: string[];
}

export interface TsconfigImportContext {
  readonly matchers: readonly TsconfigPathMatcher[];
  readonly configPath: string | undefined;
  readonly cacheKey: string | undefined;
  readonly referencedProjects: ReadonlyMap<string, string> | undefined;
}

export const EMPTY_TSCONFIG_IMPORT_CONTEXT: TsconfigImportContext = {
  matchers: [],
  configPath: undefined,
  cacheKey: undefined,
  referencedProjects: new Map(),
};

interface TsconfigFields {
  extendsPath: string | undefined;
  referencePaths: string[];
  include: string[] | undefined;
  baseUrl: string | undefined;
  paths: Record<string, LspDictionaryValue> | undefined;
  rootDir: string | undefined;
}

interface ParsedConfig {
  baseUrl: string;
  paths?: Record<string, string[]>;
  rootDir?: string;
  include?: string[];
  references: string[];
}

const matchersCache = new BoundedLruCache<string, TsconfigPathMatcher[]>(64);
const referencesCache = new BoundedLruCache<string, ReadonlyMap<string, string>>(64);
const contextLoads = new Map<string, Promise<TsconfigImportContext>>();
const referenceLoads = new Map<string, Promise<ReadonlyMap<string, string>>>();
let contextCacheEpoch = 0;

interface JsoncScan {
  output: string;
  inString: boolean;
  escaped: boolean;
}

function consumeStringChar(scan: JsoncScan, char: string): void {
  scan.output += char;
  if (scan.escaped) scan.escaped = false;
  else if (char === "\\") scan.escaped = true;
  else if (char === '"') scan.inString = false;
}

function lineCommentEnd(content: string, start: number): number {
  let i = start;
  while (i < content.length && content[i] !== "\n") i++;
  return i;
}

function blockCommentEnd(content: string, start: number): number {
  let i = start + 2;
  while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) i++;
  return i + 1;
}

function stripJsoncComments(content: string): string {
  const scan: JsoncScan = { output: "", inString: false, escaped: false };
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (scan.inString) {
      consumeStringChar(scan, char);
      continue;
    }
    const next = content[i + 1];
    if (char === "/" && next === "/") {
      i = lineCommentEnd(content, i);
      scan.output += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i = blockCommentEnd(content, i);
      continue;
    }
    if (char === '"') scan.inString = true;
    scan.output += char;
  }
  return scan.output;
}

function parseJsonc(content: string): RuntimeValue {
  const parsed: unknown = JSON.parse(stripJsoncComments(content).replace(/,\s*([}\]])/g, "$1"));
  return parsed;
}

async function configSignature(configPath: string): Promise<string> {
  try {
    const stats = await stat(configPath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "missing";
  }
}

function stringProperty(value: LspDictionaryValue, key: string): string | undefined {
  const property = readObjectProperty(value, key);
  return isRuntimeString(property) ? property : undefined;
}

function stringArray(value: LspDictionaryValue): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry) => isRuntimeString(entry)) : undefined;
}

function referencePathsOf(references: LspDictionaryValue): string[] {
  const entries: readonly LspDictionaryValue[] = Array.isArray(references) ? references : [];
  return entries.flatMap((reference) => {
    const referencePath = stringProperty(reference, "path");
    return referencePath === undefined ? [] : [referencePath];
  });
}

async function readTsconfigFields(configPath: string): Promise<TsconfigFields | undefined> {
  let json: LspDictionaryValue;
  try {
    json = parseJsonc(await readFile(configPath, "utf8"));
  } catch {
    return undefined;
  }
  const options = readObjectProperty(json, "compilerOptions");
  const paths = readObjectProperty(options, "paths");
  return {
    extendsPath: stringProperty(json, "extends"),
    referencePaths: referencePathsOf(readObjectProperty(json, "references")),
    include: stringArray(readObjectProperty(json, "include")),
    baseUrl: stringProperty(options, "baseUrl"),
    paths: isObjectRecord(paths) ? paths : undefined,
    rootDir: stringProperty(options, "rootDir"),
  };
}

async function configDependencyPaths(configPath: string): Promise<string[]> {
  const paths = new Set<string>();
  const visit = async (currentPath: string): Promise<void> => {
    const normalized = path.resolve(currentPath);
    if (paths.has(normalized)) return;
    paths.add(normalized);
    const fields = await readTsconfigFields(normalized);
    if (!fields) return;
    const parent = fields.extendsPath ? resolveExtends(normalized, fields.extendsPath) : undefined;
    if (parent) await visit(parent);
    for (const referencePath of fields.referencePaths) {
      const referenced = await resolveReferenceConfig(normalized, referencePath);
      if (referenced) await visit(referenced);
    }
  };
  await visit(configPath);
  return [...paths].sort((a, b) => a.localeCompare(b));
}

async function dependencySignature(configPath: string): Promise<string> {
  const dependencies = await configDependencyPaths(configPath);
  const signatures = await Promise.all(
    dependencies.map((dependency) => configSignature(dependency)),
  );
  return dependencies.map((dependency, index) => `${dependency}:${signatures[index]}`).join("|");
}

function resolveExtends(configPath: string, value: string): string | undefined {
  if (!value.startsWith(".")) return undefined;
  const resolved = path.resolve(path.dirname(configPath), value);
  return resolved.toLowerCase().endsWith(".json") ? resolved : `${resolved}.json`;
}

function resolvePathTargets(paths: Record<string, LspDictionaryValue>, baseUrl: string) {
  const resolved: Record<string, string[]> = {};
  for (const [pattern, targets] of Object.entries(paths)) {
    resolved[pattern] = (stringArray(targets) ?? []).map((target) => path.resolve(baseUrl, target));
  }
  return resolved;
}

function inheritedConfig(
  normalized: string,
  fields: TsconfigFields,
  seen: Set<string>,
): Promise<ParsedConfig | undefined> {
  if (!fields.extendsPath) return Promise.resolve(undefined);
  const parentPath = resolveExtends(normalized, fields.extendsPath);
  return parentPath ? readConfig(parentPath, seen) : Promise.resolve(undefined);
}

async function readConfig(
  configPath: string,
  seen: Set<string>,
): Promise<ParsedConfig | undefined> {
  const normalized = path.resolve(configPath);
  if (seen.has(normalized)) return undefined;
  seen.add(normalized);
  const fields = await readTsconfigFields(normalized);
  if (!fields) return undefined;
  const inherited = await inheritedConfig(normalized, fields, seen);
  const configDir = path.dirname(normalized);
  const baseUrl =
    fields.baseUrl === undefined
      ? (inherited?.baseUrl ?? configDir)
      : path.resolve(configDir, fields.baseUrl);
  const paths = fields.paths ? resolvePathTargets(fields.paths, baseUrl) : inherited?.paths;
  const rootDir =
    fields.rootDir === undefined ? inherited?.rootDir : path.resolve(configDir, fields.rootDir);
  return {
    baseUrl,
    paths,
    rootDir,
    include: fields.include ?? inherited?.include,
    references: fields.referencePaths.filter((value) => value.startsWith(".")),
  };
}

async function resolveReferenceConfig(
  configPath: string,
  value: string,
): Promise<string | undefined> {
  const target = path.resolve(path.dirname(configPath), value);
  try {
    const stats = await stat(target);
    if (stats.isDirectory()) return (await loadDirectoryMarkers(target)).tsconfigPath;
    if (stats.isFile()) return target;
  } catch {
    return undefined;
  }
  return undefined;
}

function includeRoot(configDir: string, pattern: string): string | undefined {
  const wildcard = pattern.search(/[*?]/);
  const prefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  const trimmed = prefix.replace(/[\\/]+$/, "");
  if (!trimmed) return undefined;
  const resolved = path.resolve(configDir, trimmed);
  return path.extname(resolved) ? path.dirname(resolved) : resolved;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function firstSourceEntry(
  configPath: string,
  parsed: ParsedConfig,
): Promise<string | undefined> {
  const configDir = path.dirname(configPath);
  const roots = [
    ...(parsed.rootDir ? [parsed.rootDir] : []),
    ...(parsed.include ?? [])
      .map((pattern) => includeRoot(configDir, pattern))
      .filter((value): value is string => value !== undefined),
  ];
  const candidates = [
    ...roots.flatMap((root) => [path.join(root, "index.ts"), path.join(root, "index.tsx")]),
    path.join(configDir, "src", "index.ts"),
    path.join(configDir, "src", "index.tsx"),
    path.join(configDir, "index.ts"),
    path.join(configDir, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (await isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

async function readPackageName(packageJsonPath: string): Promise<string | undefined> {
  try {
    return manifestStringField(
      parsePackageManifest(await readFile(packageJsonPath, "utf8")),
      "name",
    );
  } catch {
    return undefined;
  }
}

async function referencedProjectEntry(
  referencedConfig: string,
): Promise<{ packageName: string; entry: string } | undefined> {
  const referenced = await readConfig(referencedConfig, new Set());
  if (!referenced) return undefined;
  const { packageJsonPath } = await loadDirectoryMarkers(path.dirname(referencedConfig));
  const entry = await firstSourceEntry(referencedConfig, referenced);
  const packageName = packageJsonPath && entry ? await readPackageName(packageJsonPath) : undefined;
  return entry && packageName !== undefined ? { packageName, entry } : undefined;
}

async function collectReferencedProjects(
  configPath: string,
  result: Map<string, string>,
  visited: Set<string>,
): Promise<void> {
  const normalized = path.resolve(configPath);
  if (visited.has(normalized)) return;
  visited.add(normalized);
  const parsed = await readConfig(normalized, new Set());
  if (!parsed) return;
  for (const reference of parsed.references) {
    const referencedConfig = await resolveReferenceConfig(normalized, reference);
    if (!referencedConfig) continue;
    const project = await referencedProjectEntry(referencedConfig);
    if (project && !result.has(project.packageName)) {
      result.set(project.packageName, project.entry);
    }
    await collectReferencedProjects(referencedConfig, result, visited);
  }
}

function pathMatchers(parsed: ParsedConfig | undefined): TsconfigPathMatcher[] {
  return Object.entries(parsed?.paths ?? {})
    .filter(
      (entry): entry is [string, string[]] =>
        Array.isArray(entry[1]) && entry[1].every((target) => isRuntimeString(target)),
    )
    .map(([pattern, targets]) => {
      const star = pattern.indexOf("*");
      return {
        pattern,
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        suffix: star === -1 ? "" : pattern.slice(star + 1),
        targets,
      };
    })
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

async function loadPathMatchers(
  configPath: string,
  cacheKey: string,
): Promise<TsconfigPathMatcher[]> {
  const cached = matchersCache.get(cacheKey);
  if (cached) return cached;
  const epoch = contextCacheEpoch;
  const matchers = pathMatchers(await readConfig(configPath, new Set()));
  if (epoch === contextCacheEpoch) matchersCache.set(cacheKey, matchers);
  return matchers;
}

async function computeImportContext(
  normalizedImporterDir: string,
  homeDir: string,
): Promise<TsconfigImportContext> {
  const configDir = await findGoverningTsconfigDir(normalizedImporterDir, homeDir);
  if (!configDir) return EMPTY_TSCONFIG_IMPORT_CONTEXT;
  const configPath = path.join(configDir, "tsconfig.json");
  const cacheKey = `${normalizedImporterDir}|${configPath}|${await dependencySignature(configPath)}`;
  const matchers = await loadPathMatchers(configPath, cacheKey);
  return { matchers, configPath, cacheKey, referencedProjects: undefined };
}

export function loadTsconfigImportContext(
  importerDir: string,
  homeDir = os.homedir(),
): Promise<TsconfigImportContext> {
  const normalizedImporterDir = path.resolve(importerDir);
  const loadKey = `${normalizedImporterDir}|${homeDir}`;
  const inFlight = contextLoads.get(loadKey);
  if (inFlight) return inFlight;
  const load = computeImportContext(normalizedImporterDir, homeDir).finally(() => {
    if (contextLoads.get(loadKey) === load) contextLoads.delete(loadKey);
  });
  contextLoads.set(loadKey, load);
  return load;
}

async function collectReferencedProjectMap(
  configPath: string,
  cacheKey: string,
): Promise<ReadonlyMap<string, string>> {
  const epoch = contextCacheEpoch;
  const projects = new Map<string, string>();
  await collectReferencedProjects(configPath, projects, new Set());
  if (epoch === contextCacheEpoch) referencesCache.set(cacheKey, projects);
  return projects;
}

function loadReferencedProjectMap(
  configPath: string,
  cacheKey: string,
): Promise<ReadonlyMap<string, string>> {
  const cached = referencesCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const inFlight = referenceLoads.get(cacheKey);
  if (inFlight) return inFlight;
  const load = collectReferencedProjectMap(configPath, cacheKey).finally(() => {
    if (referenceLoads.get(cacheKey) === load) referenceLoads.delete(cacheKey);
  });
  referenceLoads.set(cacheKey, load);
  return load;
}

export async function withReferencedProjects(
  context: TsconfigImportContext,
): Promise<TsconfigImportContext> {
  const { configPath, cacheKey } = context;
  if (context.referencedProjects || configPath === undefined || cacheKey === undefined) {
    return context;
  }
  return { ...context, referencedProjects: await loadReferencedProjectMap(configPath, cacheKey) };
}

export function aliasedImportTargets(specifier: string, context: TsconfigImportContext): string[] {
  for (const matcher of context.matchers) {
    if (!specifier.startsWith(matcher.prefix) || !specifier.endsWith(matcher.suffix)) continue;
    const wildcard = specifier.slice(
      matcher.prefix.length,
      specifier.length - matcher.suffix.length,
    );
    if (!matcher.pattern.includes("*") && wildcard) continue;
    return matcher.targets.map((target) => target.replaceAll("*", wildcard));
  }
  return [];
}

export function referencedProjectImportTarget(
  specifier: string,
  context: TsconfigImportContext,
): string | undefined {
  return context.referencedProjects?.get(specifier);
}

export function clearTsconfigPathsCache(): void {
  contextCacheEpoch += 1;
  contextLoads.clear();
  referenceLoads.clear();
  matchersCache.clear();
  referencesCache.clear();
}
