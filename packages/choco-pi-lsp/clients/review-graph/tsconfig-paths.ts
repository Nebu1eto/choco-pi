import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, readObjectProperty, type LspDictionaryValue } from "../runtime-guards.ts";
import { manifestStringField, parsePackageManifest } from "../package-manifest.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import { BoundedLruCache } from "../bounded-cache.ts";
import * as path from "node:path";
import { findGoverningTsconfigDir, getDirectoryMarkers } from "../workspace-topology.ts";

export interface TsconfigPathMatcher {
  pattern: string;
  prefix: string;
  suffix: string;
  targets: string[];
}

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

const cache = new BoundedLruCache<string, TsconfigPathMatcher[]>(64);
const referencesCache = new BoundedLruCache<string, Map<string, string>>(64);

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

function configSignature(configPath: string): string {
  try {
    const stat = fs.statSync(configPath);
    return `${stat.mtimeMs}:${stat.size}`;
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

function readTsconfigFields(configPath: string): TsconfigFields | undefined {
  let json: LspDictionaryValue;
  try {
    json = parseJsonc(fs.readFileSync(configPath, "utf8"));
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

function configDependencyPaths(configPath: string): string[] {
  const paths = new Set<string>();
  const visit = (currentPath: string): void => {
    const normalized = path.resolve(currentPath);
    if (paths.has(normalized)) return;
    paths.add(normalized);
    const fields = readTsconfigFields(normalized);
    if (!fields) return;
    const parent = fields.extendsPath ? resolveExtends(normalized, fields.extendsPath) : undefined;
    if (parent) visit(parent);
    for (const referencePath of fields.referencePaths) {
      const referenced = resolveReferenceConfig(normalized, referencePath);
      if (referenced) visit(referenced);
    }
  };
  visit(configPath);
  return [...paths].sort((a, b) => a.localeCompare(b));
}

function dependencySignature(configPath: string): string {
  return configDependencyPaths(configPath)
    .map((dependency) => `${dependency}:${configSignature(dependency)}`)
    .join("|");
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
): ParsedConfig | undefined {
  if (!fields.extendsPath) return undefined;
  const parentPath = resolveExtends(normalized, fields.extendsPath);
  return parentPath ? readConfig(parentPath, seen) : undefined;
}

function readConfig(configPath: string, seen: Set<string>): ParsedConfig | undefined {
  const normalized = path.resolve(configPath);
  if (seen.has(normalized)) return undefined;
  seen.add(normalized);
  const fields = readTsconfigFields(normalized);
  if (!fields) return undefined;
  const inherited = inheritedConfig(normalized, fields, seen);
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

function resolveReferenceConfig(configPath: string, value: string): string | undefined {
  const target = path.resolve(path.dirname(configPath), value);
  try {
    if (fs.statSync(target).isDirectory()) {
      return getDirectoryMarkers(target).tsconfigPath;
    }
    if (fs.statSync(target).isFile()) return target;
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

function firstSourceEntry(configPath: string, parsed: ParsedConfig): string | undefined {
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
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

function readPackageName(packageJsonPath: string): string | undefined {
  try {
    return manifestStringField(
      parsePackageManifest(fs.readFileSync(packageJsonPath, "utf8")),
      "name",
    );
  } catch {
    return undefined;
  }
}

function collectReferencedProjects(
  configPath: string,
  result: Map<string, string>,
  visited: Set<string>,
): void {
  const normalized = path.resolve(configPath);
  if (visited.has(normalized)) return;
  visited.add(normalized);
  const parsed = readConfig(normalized, new Set());
  if (!parsed) return;
  for (const reference of parsed.references) {
    const referencedConfig = resolveReferenceConfig(normalized, reference);
    if (!referencedConfig) continue;
    const referenced = readConfig(referencedConfig, new Set());
    if (referenced) {
      const packageJsonPath = getDirectoryMarkers(path.dirname(referencedConfig)).packageJsonPath;
      const entry = firstSourceEntry(referencedConfig, referenced);
      const packageName = packageJsonPath && entry ? readPackageName(packageJsonPath) : undefined;
      if (entry && packageName !== undefined && !result.has(packageName)) {
        result.set(packageName, entry);
      }
    }
    collectReferencedProjects(referencedConfig, result, visited);
  }
}

export function parseTsconfigPaths(cwd: string, homeDir = os.homedir()): TsconfigPathMatcher[] {
  const normalizedCwd = path.resolve(cwd);
  const configDir = findGoverningTsconfigDir(normalizedCwd, homeDir);
  const configPath = configDir ? path.join(configDir, "tsconfig.json") : "";
  const signature = configPath ? dependencySignature(configPath) : "missing";
  const key = `${normalizedCwd}|${configPath}|${signature}`;
  const cached = cache.get(key);
  if (cached) return cached;
  if (!configDir) {
    cache.set(key, []);
    return [];
  }
  const parsed = readConfig(path.join(configDir, "tsconfig.json"), new Set());
  const matchers = Object.entries(parsed?.paths ?? {})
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
  cache.set(key, matchers);
  return matchers;
}

export function aliasedImportTargets(specifier: string, importerDir: string): string[] {
  for (const matcher of parseTsconfigPaths(importerDir)) {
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
  importerDir: string,
): string | undefined {
  const normalizedImporterDir = path.resolve(importerDir);
  const governingDir = findGoverningTsconfigDir(normalizedImporterDir);
  const governingPath = governingDir ? path.join(governingDir, "tsconfig.json") : "";
  const key = `${normalizedImporterDir}|${governingPath}|${governingPath ? dependencySignature(governingPath) : "missing"}`;
  let projects = referencesCache.get(key);
  if (!projects) {
    projects = new Map();
    const configDir = governingDir;
    if (configDir) {
      collectReferencedProjects(path.join(configDir, "tsconfig.json"), projects, new Set());
    }
    referencesCache.set(key, projects);
  }
  return projects.get(specifier);
}

export function clearTsconfigPathsCache(): void {
  cache.clear();
  referencesCache.clear();
}
