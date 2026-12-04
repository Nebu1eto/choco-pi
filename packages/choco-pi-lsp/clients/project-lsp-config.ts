import {
  isBoolean,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";
import { arr, compile, map, num, unknown } from "@earendil-works/pi-schema";
import { logExtension } from "./extension-log.ts";
import { notifyUserDegradation } from "./user-notify.ts";
import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { toPositiveFinite } from "./env-utils.ts";
import {
  assignFlagConfigSection,
  flagConfigSectionKeys,
  GLOBAL_NON_FLAG_CONFIG_SECTIONS,
  LENS_FLAGS,
  type LensFlagSpec,
  PROJECT_FOREIGN_CONFIG_NAMESPACES,
  PROJECT_SCOPED_LENS_FLAGS,
  readFlagConfigValue,
} from "./lsp-flag-registry.ts";
import { isAtOrAboveHomeDir, walkUpDirs } from "./path-utils.ts";

type ParseRulePolicyListResultContract = { list: string[]; invalid: boolean };

const PROJECT_CONFIG_BASENAMES = [".choco-pi-lsp.json", "choco-pi-lsp.json"];

const isConfigSection = compile(map(unknown())).check;
const isPositiveFinite = compile(num({ exclusiveMinimum: 0, maximum: Number.MAX_VALUE })).check;
const isListInput = compile(arr(unknown())).check;

const PROJECT_OWN_CONFIG_KEYS = [
  "ignore",
  "rules",
  "maxProjectFiles",
  "reviewGraph",
  "helm",
] as const;

export interface PiLensProjectRuleConfig {
  threshold?: number;
  disable?: string[];
  select?: string[];
}

export interface PiLensProjectMutationConfig {
  enabled?: boolean;
}

export interface PiLensProjectReviewGraphConfig {
  maxFiles?: number;
}

const REVIEW_GRAPH_MAX_FILES_MIN = 100;
const REVIEW_GRAPH_MAX_FILES_MAX = 20_000;

export interface PiLensProjectConfig {
  ignore: string[];
  rules: Record<string, PiLensProjectRuleConfig>;
  format?: PiLensProjectMutationConfig;
  autofix?: PiLensProjectMutationConfig;
  actionableWarnings?: {
    autoFix?: PiLensProjectMutationConfig;
  };
  maxProjectFiles: number | undefined;
  reviewGraph?: PiLensProjectReviewGraphConfig;
  raw: unknown;
  configPath: string | undefined;
}

export const EMPTY_PROJECT_CONFIG: PiLensProjectConfig = {
  ignore: [],
  rules: {},
  maxProjectFiles: undefined,
  reviewGraph: undefined,
  raw: undefined,
  configPath: undefined,
};

interface ParsedProjectLensConfig {
  config: PiLensProjectConfig;
  warnings: readonly string[];
}

interface ParsedConfigCacheEntry {
  mtimeMs: number;
  size: number;
  parsed: ParsedProjectLensConfig;
}

interface DirConfigSnapshot {
  info: PiLensProjectConfigFileInfo | undefined;
  parsed: ParsedProjectLensConfig;
}

export type ProjectLensConfigText = { ok: true; text: string } | { ok: false; reason: string };

const NO_PROJECT_CONFIG: ParsedProjectLensConfig = { config: EMPTY_PROJECT_CONFIG, warnings: [] };

const parsedConfigCache = new Map<string, ParsedConfigCacheEntry>();
const dirSnapshots = new Map<string, DirConfigSnapshot>();
const committedLoadSequence = new Map<string, number>();
const warnedInvalidConfigs = new Set<string>();
let loadSequence = 0;
let cacheEpoch = 0;

export interface PiLensProjectConfigFileInfo {
  path: string;
  dir: string;
  mtimeMs: number;
  size: number;
}

/** Loads every project config from `startDir` up to the filesystem root into the snapshot that the synchronous lookups read. */
export async function loadProjectLensConfig(startDir: string): Promise<PiLensProjectConfig> {
  const resolved = path.resolve(startDir);
  await Promise.all(Array.from(walkUpDirs(resolved), (dir) => refreshDirSnapshot(dir)));
  return loadPiLensProjectConfig(resolved);
}

export function loadPiLensProjectConfig(startDir: string): PiLensProjectConfig {
  const info = findPiLensProjectConfig(startDir);
  return info ? loadPiLensConfigInDir(info.dir) : EMPTY_PROJECT_CONFIG;
}

export function resetProjectLensConfigCache(): void {
  cacheEpoch += 1;
  parsedConfigCache.clear();
  dirSnapshots.clear();
  committedLoadSequence.clear();
  warnedInvalidConfigs.clear();
}

export function findPiLensProjectConfig(startDir: string): PiLensProjectConfigFileInfo | undefined {
  for (const dir of walkUpDirs(startDir)) {
    const info = dirSnapshots.get(dir)?.info;
    if (info) return info;
  }
  return undefined;
}

export function loadPiLensConfigInDir(dir: string): PiLensProjectConfig {
  const snapshot = dirSnapshots.get(path.resolve(dir));
  if (!snapshot?.info) return EMPTY_PROJECT_CONFIG;
  const configPath = snapshot.info.path;
  for (const reason of snapshot.parsed.warnings) warnInvalidConfigOnce(configPath, reason);
  return snapshot.parsed.config;
}

export function probeProjectLensConfigFile(
  dir: string,
  exactEntryNames?: ReadonlySet<string>,
): Promise<PiLensProjectConfigFileInfo | undefined> {
  return probeConfigFile(path.resolve(dir), exactEntryNames);
}

export async function readProjectLensConfigFile(
  info: PiLensProjectConfigFileInfo,
): Promise<PiLensProjectConfig> {
  const parsed = await readParsedConfig(info);
  for (const reason of parsed.warnings) warnInvalidConfigOnce(info.path, reason);
  return parsed.config;
}

export interface NestedProjectMutationValue {
  value: boolean;
  dir: string;
}

export function findNestedProjectMutationValue(
  spec: LensFlagSpec,
  editedFilePath: string,
  projectRoot: string,
  homeDir = os.homedir(),
): NestedProjectMutationValue | undefined {
  const root = path.resolve(projectRoot);
  const start = path.dirname(path.resolve(editedFilePath));
  for (const dir of walkUpDirs(start)) {
    if (isAtOrAboveHomeDir(dir, homeDir)) break;
    const rel = path.relative(root, dir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) break;
    const config = loadPiLensConfigInDir(dir);
    const enabled = readFlagConfigValue(config, spec.configKey);
    if (enabled !== undefined) return { value: enabled, dir };
    if (dir === root) break;
  }
  return undefined;
}

async function refreshDirSnapshot(dir: string): Promise<void> {
  loadSequence += 1;
  const sequence = loadSequence;
  const epoch = cacheEpoch;
  const info = await probeConfigFile(dir);
  if (epoch !== cacheEpoch) return;
  const parsed = info ? await readParsedConfig(info) : NO_PROJECT_CONFIG;
  if (epoch !== cacheEpoch) return;
  if ((committedLoadSequence.get(dir) ?? 0) > sequence) return;
  committedLoadSequence.set(dir, sequence);
  dirSnapshots.set(dir, { info, parsed });
}

async function probeConfigFile(
  dir: string,
  exactEntryNames?: ReadonlySet<string>,
): Promise<PiLensProjectConfigFileInfo | undefined> {
  for (const name of PROJECT_CONFIG_BASENAMES) {
    if (exactEntryNames && !exactEntryNames.has(name)) continue;
    const candidate = path.join(dir, name);
    const candidateStat = await statOrUndefined(candidate);
    if (candidateStat?.isFile()) {
      return { path: candidate, dir, mtimeMs: candidateStat.mtimeMs, size: candidateStat.size };
    }
  }
  return undefined;
}

async function statOrUndefined(filePath: string): Promise<Stats | undefined> {
  try {
    return await stat(filePath);
  } catch {
    return undefined;
  }
}

async function readParsedConfig(
  info: PiLensProjectConfigFileInfo,
): Promise<ParsedProjectLensConfig> {
  const cached = parsedConfigCache.get(info.path);
  if (cached?.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.parsed;
  const epoch = cacheEpoch;
  const parsed = parseProjectConfigText(info.path, await readConfigText(info.path));
  if (epoch === cacheEpoch) {
    parsedConfigCache.set(info.path, { mtimeMs: info.mtimeMs, size: info.size, parsed });
  }
  return parsed;
}

async function readConfigText(configPath: string): Promise<ProjectLensConfigText> {
  try {
    return { ok: true, text: await readFile(configPath, "utf-8") };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "failed to read file" };
  }
}

type WarnConfig = (reason: string) => void;

function warnInvalidConfigOnce(configPath: string, reason: string): void {
  const key = `${configPath}:${reason}`;
  if (warnedInvalidConfigs.has(key)) return;
  warnedInvalidConfigs.add(key);
  const message = `ignoring invalid project config ${configPath}: ${reason}`;
  logExtension({
    subsystem: "project-lens-config",
    level: "warn",
    message,
    metadata: { configPath, reason },
  });
  notifyUserDegradation(`choco-pi-lsp: ${message}`);
}

function parseRulePolicyList(
  warn: WarnConfig,
  ruleId: string,
  key: "disable" | "select",

  value: LspBoundaryValue,
): ParseRulePolicyListResultContract {
  if (!isListInput(value)) {
    warn(`rules.${ruleId}.${key} must be an array of strings`);

    return { list: [], invalid: true };
  }
  const list: string[] = [];
  for (const entry of value) {
    if (!isString(entry)) continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) list.push(trimmed);
  }
  if (list.length === 0) {
    if (value.length > 0) {
      warn(`rules.${ruleId}.${key} must contain at least one non-empty string`);

      return { list: [], invalid: true };
    }

    return { list: [], invalid: false };
  }

  return { list, invalid: false };
}

function parseRulePolicies(
  warn: WarnConfig,
  ruleId: string,
  r: Record<string, LspBoundaryValue>,
  entry: PiLensProjectRuleConfig,
): void {
  if ("disable" in r) {
    const parsed = parseRulePolicyList(warn, ruleId, "disable", r.disable);
    if (!parsed.invalid && parsed.list.length > 0) entry.disable = parsed.list;
  }
  if ("select" in r) {
    const parsed = parseRulePolicyList(warn, ruleId, "select", r.select);
    if (!parsed.invalid && parsed.list.length > 0) entry.select = parsed.list;
  }
}

function parseProjectRule(
  warn: WarnConfig,
  ruleId: string,
  ruleCfg: LspBoundaryValue,
): PiLensProjectRuleConfig | undefined {
  if (!isConfigSection(ruleCfg)) {
    warn(`rules.${ruleId} must be an object with threshold, disable, or select; ignored`);
    return undefined;
  }
  const entry: PiLensProjectRuleConfig = {};
  if (isPositiveFinite(ruleCfg.threshold)) {
    entry.threshold = ruleCfg.threshold;
  } else if ("threshold" in ruleCfg) {
    warn(`rules.${ruleId}.threshold must be a positive finite number`);
  }
  parseRulePolicies(warn, ruleId, ruleCfg, entry);
  if (entry.threshold !== undefined || entry.disable || entry.select) return entry;
  if (!("threshold" in ruleCfg) && !("disable" in ruleCfg) && !("select" in ruleCfg)) {
    warn(`rules.${ruleId} has no recognized setting (threshold, disable, select); ignored`);
  }
  return undefined;
}

function parseProjectRules(
  warn: WarnConfig,
  rulesValue: LspBoundaryValue,
): PiLensProjectConfig["rules"] {
  const rules: PiLensProjectConfig["rules"] = {};
  if (!isConfigSection(rulesValue)) return rules;
  for (const [ruleId, ruleCfg] of Object.entries(rulesValue)) {
    const entry = parseProjectRule(warn, ruleId, ruleCfg);
    if (entry) rules[ruleId] = entry;
  }
  return rules;
}

function parseMaxProjectFiles(
  warn: WarnConfig,
  configured: boolean,
  value: LspBoundaryValue,
): number | undefined {
  if (!configured) return undefined;
  if (isPositiveFinite(value)) return value;
  warn("maxProjectFiles must be a positive finite number");
  return undefined;
}

function parseReviewGraphConfig(
  warn: WarnConfig,
  value: LspBoundaryValue,
): PiLensProjectReviewGraphConfig | undefined {
  if (value === undefined) return undefined;
  if (!isConfigSection(value)) {
    warn("reviewGraph must be an object");
    return undefined;
  }
  if (!("maxFiles" in value)) return undefined;
  const parsed = toPositiveFinite(value.maxFiles);
  if (parsed > 0) {
    return {
      maxFiles: Math.min(
        REVIEW_GRAPH_MAX_FILES_MAX,
        Math.max(REVIEW_GRAPH_MAX_FILES_MIN, Math.floor(parsed)),
      ),
    };
  }
  warn("reviewGraph.maxFiles must be a positive finite number");
  return undefined;
}

function warnUnrecognizedProjectKeys(warn: WarnConfig, keys: readonly string[]): void {
  const knownProjectKeys = new Set<string>([
    ...PROJECT_OWN_CONFIG_KEYS,
    ...flagConfigSectionKeys(PROJECT_SCOPED_LENS_FLAGS),
    ...PROJECT_FOREIGN_CONFIG_NAMESPACES,
  ]);
  const globalScopeOnlyKeys = new Set<string>(
    [...flagConfigSectionKeys(LENS_FLAGS), ...GLOBAL_NON_FLAG_CONFIG_SECTIONS].filter(
      (key) => !knownProjectKeys.has(key),
    ),
  );
  for (const key of keys) {
    if (knownProjectKeys.has(key)) continue;
    if (globalScopeOnlyKeys.has(key)) {
      warn(
        `"${key}" is a global-only choco-pi-lsp setting and is not honored in a project .choco-pi-lsp.json (set it in ~/.choco-pi-lsp/config.json or pass the matching CLI flag); ignored`,
      );
    } else {
      warn(
        `unknown key "${key}" is not a recognized choco-pi-lsp setting (check for a typo); ignored`,
      );
    }
  }
}

type ProjectMutationSections = Pick<
  PiLensProjectConfig,
  "format" | "autofix" | "actionableWarnings"
>;

function readMutationSection(section: LspDictionaryValue): PiLensProjectMutationConfig | undefined {
  if (!isObjectRecord(section)) return undefined;
  return { enabled: isBoolean(section.enabled) ? section.enabled : undefined };
}

function parseProjectMutations(
  warn: WarnConfig,
  raw: Record<string, LspDictionaryValue>,
): ProjectMutationSections {
  const sections: Record<string, LspDictionaryValue> = {};
  for (const spec of PROJECT_SCOPED_LENS_FLAGS) {
    assignFlagConfigSection(raw, sections, spec.configKey, (reason) => {
      warn(reason);
    });
  }
  const parsed: ProjectMutationSections = {};
  const format = readMutationSection(sections.format);
  if (format) parsed.format = format;
  const autofix = readMutationSection(sections.autofix);
  if (autofix) parsed.autofix = autofix;
  const actionableWarnings = sections.actionableWarnings;
  if (isObjectRecord(actionableWarnings)) {
    parsed.actionableWarnings = { autoFix: readMutationSection(actionableWarnings.autoFix) };
  }
  return parsed;
}

function parseProjectConfigText(
  configPath: string,
  text: ProjectLensConfigText,
): ParsedProjectLensConfig {
  const warnings: string[] = [];
  const warn: WarnConfig = (reason) => {
    warnings.push(reason);
  };
  return { config: parseProjectConfigBody(configPath, text, warn), warnings };
}

function parseConfigJson(text: ProjectLensConfigText, warn: WarnConfig): LspBoundaryValue {
  if (!text.ok) {
    warn(text.reason);
    return undefined;
  }
  try {
    const parsed: LspBoundaryValue = JSON.parse(text.text);
    return parsed;
  } catch (error) {
    warn(error instanceof Error ? error.message : "failed to parse JSON");
    return undefined;
  }
}

function parseProjectConfigBody(
  configPath: string,
  text: ProjectLensConfigText,
  warn: WarnConfig,
): PiLensProjectConfig {
  const raw = parseConfigJson(text, warn);
  if (raw === undefined) return EMPTY_PROJECT_CONFIG;
  if (!isConfigSection(raw)) {
    warn("top-level value must be an object");
    return EMPTY_PROJECT_CONFIG;
  }

  const obj = raw;
  const ignore = isListInput(obj.ignore) ? obj.ignore.filter((p) => isString(p)) : [];
  const mutations = parseProjectMutations(warn, obj);
  const rules = parseProjectRules(warn, obj.rules);
  const maxProjectFiles = parseMaxProjectFiles(warn, "maxProjectFiles" in obj, obj.maxProjectFiles);
  const reviewGraph = parseReviewGraphConfig(warn, obj.reviewGraph);
  warnUnrecognizedProjectKeys(warn, Object.keys(obj));

  return {
    ignore,
    rules,
    ...mutations,
    maxProjectFiles,
    reviewGraph,
    raw,
    configPath,
  };
}
