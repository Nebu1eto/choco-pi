import {
  isObjectRecord,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";
import { compile, oneOf, type Static } from "@earendil-works/pi-schema";
import { logTreeSitterDiagnostic } from "./tree-sitter-logger.ts";
import * as fs from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { resolvePackagePath } from "./package-root.ts";
import { pathExists } from "./path-exists.ts";

const InlineTierSchema = oneOf(["blocking", "warning", "review"]);
const ConfidenceSchema = oneOf(["low", "medium", "high"]);
const isInlineTier = compile(InlineTierSchema).check;
const isConfidence = compile(ConfidenceSchema).check;

function yamlText(value: LspBoundaryValue): string {
  return String(value);
}

function parseInlineTier(value: LspBoundaryValue): Static<typeof InlineTierSchema> | undefined {
  if (!value) return undefined;
  const candidate = yamlText(value);
  return isInlineTier(candidate) ? candidate : undefined;
}

function parseConfidence(value: LspBoundaryValue): Static<typeof ConfidenceSchema> | undefined {
  if (!value) return undefined;
  const candidate = yamlText(value);
  return isConfidence(candidate) ? candidate : undefined;
}

type YamlFieldValue = string | string[] | boolean | Record<string, string>;

interface ParseYamlResultContract extends Record<string, YamlFieldValue> {}

export function isDisabledQueryDirectoryName(name: string): boolean {
  return name.endsWith("-disabled");
}

export function getQueryLanguageKey(directoryName: string): string {
  return isDisabledQueryDirectoryName(directoryName)
    ? directoryName.slice(0, -"-disabled".length)
    : directoryName;
}

const TYPESCRIPT_RULE_HEIRS = new Set(["tsx"]);

export function ruleSourceLanguages(languageId: string): string[] {
  return TYPESCRIPT_RULE_HEIRS.has(languageId) ? [languageId, "typescript"] : [languageId];
}

function ymlFilesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".yml"))
    .map((file) => path.join(dir, file));
}

async function ymlFilesInAsync(dir: string): Promise<string[]> {
  if (!(await pathExists(dir))) return [];
  return (await readdir(dir))
    .filter((file) => file.endsWith(".yml"))
    .map((file) => path.join(dir, file));
}

function ruleDirsForLanguage(languageId: string, rootDir: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  return ruleSourceLanguages(languageId).flatMap((lang) => [
    path.join(resolvedRoot, "rules", "tree-sitter-queries", lang),
    resolvePackagePath(import.meta.url, "rules", "tree-sitter-queries", lang),
  ]);
}

export function ruleFilesForLanguage(languageId: string, rootDir = process.cwd()): string[] {
  const files = new Set<string>();
  for (const ruleFile of ruleDirsForLanguage(languageId, rootDir).flatMap(ymlFilesIn)) {
    files.add(ruleFile);
  }
  return [...files];
}

export async function ruleFilesForLanguageAsync(
  languageId: string,
  rootDir = process.cwd(),
): Promise<string[]> {
  const files = new Set<string>();
  for (const dir of ruleDirsForLanguage(languageId, rootDir)) {
    for (const ruleFile of await ymlFilesInAsync(dir)) files.add(ruleFile);
  }
  return [...files];
}

export function queriesForLanguage(
  queries: Map<string, TreeSitterQuery[]>,
  languageId: string,
): TreeSitterQuery[] {
  const enabled = (langId: string): TreeSitterQuery[] =>
    (queries.get(langId) ?? []).filter((q) => !isDisabledQueryFilePath(q.filePath));
  return ruleSourceLanguages(languageId).flatMap((langId) => enabled(langId));
}

function stripInlineComment(value: string): string {
  if (value.startsWith('"') || value.startsWith("'")) return value;
  return value.replace(/\s+#.*$/, "").trim();
}

export function isDisabledQueryFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  return isDisabledQueryDirectoryName(parent);
}

export interface TreeSitterQuery {
  id: string;
  name: string;
  severity: "error" | "warning" | "info";
  category: string;
  language: string;
  message: string;
  description?: string;
  query: string;
  metavars: string[];
  post_filter?: string;

  post_filter_params?: Record<string, LspDictionaryValue>;
  predicates?: Array<{
    type: "eq" | "match" | "any-of";
    var: string;
    value: string | string[];
  }>;
  tags?: string[];
  cwe?: string[];
  owasp?: string[];
  confidence?: "low" | "medium" | "high";
  defect_class?: string;
  inline_tier?: "blocking" | "warning" | "review";
  skip_test_files?: boolean;
  ignore_paths?: string[];
  has_fix: boolean;
  fix_action?: string;
  examples?: {
    bad?: string;
    good?: string;
  };
  filePath: string;
}

function leadingIndent(line: string): number {
  return /^(\s*)/.exec(line)?.[0].length ?? 0;
}

function isWrappedIn(value: string, quote: string): boolean {
  return value.startsWith(quote) && value.endsWith(quote);
}

function unquoteNestedYamlValue(value: string): string {
  return isWrappedIn(value, '"') || isWrappedIn(value, "'") ? value.slice(1, -1) : value;
}

function parseYamlScalar(value: string): string | string[] | boolean {
  if (value.startsWith("[") && value.endsWith("]")) {
    return value
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""));
  }
  if (value === "true") return true;
  if (value === "false") return false;
  return isWrappedIn(value, '"') ? value.slice(1, -1) : value;
}

interface YamlBlock {
  items: string[];
  nested: Record<string, string>;
}

function collectYamlBlock(lines: string[], keyLineIndex: number): YamlBlock {
  const block: YamlBlock = { items: [], nested: {} };
  const baseIndent = leadingIndent(lines[keyLineIndex]);
  for (let j = keyLineIndex + 1; j < lines.length; j++) {
    const nextLine = lines[j];
    const dedented = leadingIndent(nextLine) <= baseIndent && nextLine.trim() !== "";
    if (dedented && /^\S/.test(nextLine)) break;

    const itemMatch = /^\s+-\s*(.+)$/.exec(nextLine);
    if (itemMatch) {
      const item = itemMatch[1].trim().replace(/\s*#.*$/, "");
      if (item) block.items.push(item);
      continue;
    }

    const nestedMatch = /^\s+(\w+):\s*(.+)$/.exec(nextLine);
    if (nestedMatch) block.nested[nestedMatch[1]] = unquoteNestedYamlValue(nestedMatch[2].trim());
  }
  return block;
}

function blockFieldValue(block: YamlBlock, emptyValue: string): YamlFieldValue {
  if (block.items.length > 0) return block.items;
  if (Object.keys(block.nested).length > 0) return block.nested;
  return emptyValue;
}

function parseYaml(content: string): ParseYamlResultContract {
  const result: Record<string, YamlFieldValue> = {};
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^([a-z_]+):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const value = stripInlineComment(match[2].trim());
    result[match[1]] =
      value === "" ? blockFieldValue(collectYamlBlock(lines, i), value) : parseYamlScalar(value);
  }
  return result;
}

interface YamlKeyLocation {
  line: number;
  indent: number;
  inlineValue: string;
}

function locateYamlKey(lines: string[], keyPrefix: string): YamlKeyLocation | undefined {
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith(keyPrefix)) continue;
    return {
      line: i,
      indent: lines[i].length - trimmed.length,
      inlineValue: trimmed.slice(keyPrefix.length).trim(),
    };
  }
  return undefined;
}

function blockValueLines(lines: string[], location: YamlKeyLocation, key: string): string[] {
  const valueLines: string[] = [];
  for (let i = location.line + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      valueLines.push("");
      continue;
    }
    const trimmed = line.trim();
    const isComment = trimmed.startsWith("#");
    const atKeyLevel = leadingIndent(line) <= location.indent;
    if (atKeyLevel && (/^[a-z_]+:/.test(trimmed) || isComment)) break;
    if (isComment && key !== "query") continue;
    valueLines.push(line);
  }
  return valueLines;
}

function dedentBlockLines(valueLines: string[], startIndent: number): void {
  const nonEmpty = valueLines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return;
  const minExtraIndent = Math.min(...nonEmpty.map((line) => leadingIndent(line) - startIndent));
  for (let i = 0; i < valueLines.length; i++) {
    if (valueLines[i].trim().length === 0) continue;
    valueLines[i] = valueLines[i].slice(startIndent + Math.max(0, minExtraIndent));
  }
}

function extractMultilineValue(content: string, key: string): string | null {
  const lines = content.split("\n");
  const location = locateYamlKey(lines, `${key}:`);
  if (!location) return null;
  if (location.inlineValue && location.inlineValue !== "|") return location.inlineValue;
  const valueLines = blockValueLines(lines, location, key);
  dedentBlockLines(valueLines, location.indent);
  while (valueLines.length > 0 && !valueLines[valueLines.length - 1].trim()) valueLines.pop();
  return valueLines.length > 0 ? valueLines.join("\n") : null;
}

function parseSeverity(value: LspBoundaryValue): "error" | "warning" | "info" {
  if (value === "error") return "error";
  if (value === "warning") return "warning";
  if (value === "info") return "info";
  return "warning";
}

function extractMetavars(query: string): string[] {
  const matches = query.match(/@([A-Z_][A-Z0-9_]*)/g);
  if (!matches) return [];
  return [...new Set(matches.map((m) => m.slice(1)))];
}

function optionalYamlText(value: YamlFieldValue | undefined): string | undefined {
  return value ? yamlText(value) : undefined;
}

function optionalStringList(value: YamlFieldValue | undefined): string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}

function toTreeSitterQuery(
  parsed: ParseYamlResultContract,
  content: string,
  filePath: string,
  language: string,
): TreeSitterQuery {
  const postFilterParams = parsed.post_filter_params;
  return {
    id: yamlText(parsed.id),
    name: yamlText(parsed.name || parsed.id),
    severity: parseSeverity(parsed.severity),
    category: yamlText(parsed.category || "general"),
    language: yamlText(parsed.language || language),
    message: yamlText(parsed.message || `Pattern: ${yamlText(parsed.id)}`),
    description: optionalYamlText(parsed.description),
    query: (extractMultilineValue(content, "query") ?? "") || yamlText(parsed.query),
    metavars: optionalStringList(parsed.metavars) ?? extractMetavars(yamlText(parsed.query)),
    post_filter: optionalYamlText(parsed.post_filter),
    post_filter_params: isObjectRecord(postFilterParams) ? postFilterParams : undefined,
    defect_class: optionalYamlText(parsed.defect_class),
    inline_tier: parseInlineTier(parsed.inline_tier),
    skip_test_files: parsed.skip_test_files === true,
    ignore_paths: optionalStringList(parsed.ignore_paths),
    tags: optionalStringList(parsed.tags),
    cwe: optionalStringList(parsed.cwe),
    owasp: optionalStringList(parsed.owasp),
    confidence: parseConfidence(parsed.confidence),
    has_fix: parsed.has_fix === true || parsed.has_fix === "true",
    fix_action: optionalYamlText(parsed.fix_action),
    filePath,
  };
}

function includesAny(...needles: string[]): (pattern: string) => boolean {
  return (pattern) => needles.some((needle) => pattern.includes(needle));
}

const QUERY_PATTERN_ALIASES = new Map<string, (pattern: string) => boolean>([
  ["empty-catch", includesAny("empty-catch", "catch {}")],
  ["debugger-statement", includesAny("debugger")],
  ["await-in-loop", includesAny("await-in-loop", "await")],
  ["hardcoded-secrets", includesAny("hardcoded", "api_key", "password")],
  ["dangerously-set-inner-html", includesAny("dangerously", "innerHTML")],
  ["nested-ternary", includesAny("ternary", "? :")],
  ["no-eval", (pattern) => pattern.includes("eval") && !pattern.includes("console")],
  ["deep-promise-chain", (pattern) => pattern.includes(".then") && pattern.includes(".catch")],
  ["console-statement", (pattern) => pattern.includes("console") && !pattern.includes("test")],
  ["long-parameter-list", includesAny("PARAMS")],
  ["bare-except", includesAny("bare-except", "except:")],
  ["mutable-default-arg", includesAny("mutable", "default")],
  ["wildcard-import", includesAny("wildcard", "import *")],
  ["eval-exec", includesAny("eval", "exec")],
  ["is-vs-equals", includesAny("is", "equals")],
  ["unreachable-except", includesAny("unreachable", "except")],
]);

function queryMatchesPattern(query: TreeSitterQuery, pattern: string): boolean {
  if (pattern.includes(query.id)) return true;
  return QUERY_PATTERN_ALIASES.get(query.id)?.(pattern) === true;
}

type QueriesByLanguage = Map<string, TreeSitterQuery[]>;

async function readQueryDirectoryEntries(queriesDir: string): Promise<fs.Dirent[] | undefined> {
  try {
    return await readdir(queriesDir, { withFileTypes: true });
  } catch (err) {
    if (isObjectRecord(err) && err.code === "ENOENT") return undefined;
    throw err;
  }
}

export class TreeSitterQueryLoader {
  private readonly queries: QueriesByLanguage = new Map();
  private loaded = false;
  private loadedRoot: string | null = null;
  private loadGeneration = 0;
  private readonly verbose: boolean;

  constructor(verbose = false) {
    this.verbose = verbose;
  }

  private dbg(msg: string): void {
    if (this.verbose) {
      logTreeSitterDiagnostic({
        subsystem: "query-loader",
        level: "debug",
        message: msg,
      });
    }
  }

  async loadQueries(
    rootDir = process.cwd(),
    options: { force?: boolean } = {},
  ): Promise<QueriesByLanguage> {
    const resolvedRoot = path.resolve(rootDir);
    if (!options.force && this.loaded && this.loadedRoot === resolvedRoot) {
      return this.queries;
    }
    this.loadGeneration += 1;
    const generation = this.loadGeneration;
    const loaded: QueriesByLanguage = new Map();
    const queryDirs = new Set([
      path.join(resolvedRoot, "rules", "tree-sitter-queries"),
      resolvePackagePath(import.meta.url, "rules", "tree-sitter-queries"),
    ]);
    for (const queriesDir of queryDirs) await this.loadQueryDirectory(queriesDir, loaded);
    if (generation !== this.loadGeneration) return this.queries;

    this.queries.clear();
    for (const [languageKey, languageQueries] of loaded) {
      this.queries.set(languageKey, languageQueries);
    }
    this.loaded = true;
    this.loadedRoot = resolvedRoot;
    return this.queries;
  }

  private async loadQueryDirectory(queriesDir: string, loaded: QueriesByLanguage): Promise<void> {
    const entries = await readQueryDirectoryEntries(queriesDir);
    if (!entries) {
      this.dbg(`Queries directory not found: ${queriesDir}`);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const languageKey = getQueryLanguageKey(entry.name);
      await this.loadLanguageQueries(path.join(queriesDir, entry.name), languageKey, loaded);
    }
  }

  private async loadLanguageQueries(
    langDir: string,
    languageKey: string,
    loaded: QueriesByLanguage,
  ): Promise<void> {
    const queryFiles = (await readdir(langDir)).filter((f) => f.endsWith(".yml"));
    const parsed = await Promise.all(
      queryFiles.map((file) => this.parseQueryFile(path.join(langDir, file), languageKey)),
    );
    const langQueries = loaded.get(languageKey) ?? [];
    for (const query of parsed) {
      if (query) langQueries.push(query);
    }
    if (langQueries.length > 0) {
      loaded.set(languageKey, langQueries);
      this.dbg(`Loaded ${langQueries.length} queries for ${languageKey}`);
    }
  }

  private async parseQueryFile(
    filePath: string,
    language: string,
  ): Promise<TreeSitterQuery | null> {
    try {
      const content = await readFile(filePath, "utf-8");
      const parsed = parseYaml(content);
      if (!parsed.id || !parsed.query) {
        this.dbg(`Invalid query file: ${filePath}`);
        return null;
      }
      return toTreeSitterQuery(parsed, content, filePath, language);
    } catch (err) {
      this.dbg(`Failed to parse ${filePath}: ${String(err)}`);
      return null;
    }
  }

  getQueriesForLanguage(language: string): TreeSitterQuery[] {
    const all = this.queries.get(language) ?? [];
    return all.filter((q) => !isDisabledQueryFilePath(q.filePath));
  }

  getQueryById(id: string): TreeSitterQuery | undefined {
    for (const langQueries of this.queries.values()) {
      const query = langQueries.find((q) => q.id === id);
      if (query) return query;
    }
    return undefined;
  }

  findMatchingQuery(pattern: string, language: string): TreeSitterQuery | undefined {
    return this.getQueriesForLanguage(language).find((query) =>
      queryMatchesPattern(query, pattern),
    );
  }

  getAllQueries(): TreeSitterQuery[] {
    return [...this.queries.values()].flat();
  }

  async reload(): Promise<void> {
    this.queries.clear();
    this.loaded = false;
    await this.loadQueries();
  }
}

export const queryLoader = new TreeSitterQueryLoader();
