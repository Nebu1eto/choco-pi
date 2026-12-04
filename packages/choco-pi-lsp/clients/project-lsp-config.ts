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
import * as fs from "node:fs";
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
import { findPiLensConfigMarkerInDir } from "./workspace-topology.ts";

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

interface CacheEntry {
  mtimeMs: number;
  size: number;
  config: PiLensProjectConfig;
}

interface DiscoveryCacheEntry {
  info: PiLensProjectConfigFileInfo | undefined;
  dirMtimes: Array<{ dir: string; mtimeMs: number }>;
}

const configCache = new Map<string, CacheEntry>();
const discoveryCache = new Map<string, DiscoveryCacheEntry>();
const warnedInvalidConfigs = new Set<string>();

export function loadPiLensProjectConfig(
  startDir: string,
  preloadedInfo = findPiLensProjectConfig(startDir),
): PiLensProjectConfig {
  const configInfo = preloadedInfo;
  if (!configInfo) return EMPTY_PROJECT_CONFIG;

  const cached = configCache.get(configInfo.path);
  if (cached && cached.mtimeMs === configInfo.mtimeMs && cached.size === configInfo.size) {
    return cached.config;
  }

  const config = parseConfigFile(configInfo.path);
  configCache.set(configInfo.path, {
    mtimeMs: configInfo.mtimeMs,
    size: configInfo.size,
    config,
  });
  return config;
}

export function resetProjectLensConfigCache(): void {
  configCache.clear();
  discoveryCache.clear();
  warnedInvalidConfigs.clear();
}

export interface PiLensProjectConfigFileInfo {
  path: string;
  dir: string;
  mtimeMs: number;
  size: number;
}

export function findPiLensConfigInDir(dir: string): PiLensProjectConfigFileInfo | undefined {
  const marker = findPiLensConfigMarkerInDir(dir);
  if (!marker) return undefined;
  return {
    path: marker.path,
    dir: marker.dir,
    mtimeMs: marker.mtimeMs,
    size: marker.size,
  };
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

export function loadPiLensConfigInDir(dir: string): PiLensProjectConfig {
  const info = findPiLensConfigInDir(dir);
  if (!info) return EMPTY_PROJECT_CONFIG;

  const cached = configCache.get(info.path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.config;
  }

  const config = parseConfigFile(info.path);
  configCache.set(info.path, { mtimeMs: info.mtimeMs, size: info.size, config });
  return config;
}

export function findPiLensProjectConfig(startDir: string): PiLensProjectConfigFileInfo | undefined {
  const cacheKey = path.resolve(startDir);
  const cached = discoveryCache.get(cacheKey);
  if (cached && discoveryCacheStillFresh(cached)) {
    if (!cached.info) return undefined;
    const stat = safeFileStat(cached.info.path);
    if (stat?.isFile()) return { ...cached.info, mtimeMs: stat.mtimeMs, size: stat.size };
  }

  const discovered = discoverPiLensProjectConfig(cacheKey);
  discoveryCache.set(cacheKey, discovered);
  return discovered.info;
}

function safeFileStat(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath);
  } catch {
    return undefined;
  }
}

function safeDirMtimeMs(dir: string): number {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return -1;
  }
}

function discoveryCacheStillFresh(entry: DiscoveryCacheEntry): boolean {
  return entry.dirMtimes.every((cached) => safeDirMtimeMs(cached.dir) === cached.mtimeMs);
}

function discoverPiLensProjectConfig(startDir: string): DiscoveryCacheEntry {
  const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
  for (const dir of walkUpDirs(startDir)) {
    dirMtimes.push({ dir, mtimeMs: safeDirMtimeMs(dir) });
    for (const name of PROJECT_CONFIG_BASENAMES) {
      const candidate = path.join(dir, name);
      const stat = safeFileStat(candidate);
      if (stat?.isFile()) {
        return {
          info: { path: candidate, dir, mtimeMs: stat.mtimeMs, size: stat.size },
          dirMtimes,
        };
      }
    }
  }
  return { info: undefined, dirMtimes };
}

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
  configPath: string,
  ruleId: string,
  key: "disable" | "select",

  value: LspBoundaryValue,
): ParseRulePolicyListResultContract {
  if (!isListInput(value)) {
    warnInvalidConfigOnce(configPath, `rules.${ruleId}.${key} must be an array of strings`);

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
      warnInvalidConfigOnce(
        configPath,
        `rules.${ruleId}.${key} must contain at least one non-empty string`,
      );

      return { list: [], invalid: true };
    }

    return { list: [], invalid: false };
  }

  return { list, invalid: false };
}

function readProjectConfigJson(configPath: string): LspBoundaryValue {
  try {
    const text = fs.readFileSync(configPath, "utf-8");
    const parsed: LspBoundaryValue = JSON.parse(text);
    return parsed;
  } catch (error) {
    warnInvalidConfigOnce(
      configPath,
      error instanceof Error ? error.message : "failed to parse JSON",
    );
    return undefined;
  }
}

function parseRulePolicies(
  configPath: string,
  ruleId: string,
  r: Record<string, LspBoundaryValue>,
  entry: PiLensProjectRuleConfig,
): void {
  if ("disable" in r) {
    const parsed = parseRulePolicyList(configPath, ruleId, "disable", r.disable);
    if (!parsed.invalid && parsed.list.length > 0) entry.disable = parsed.list;
  }
  if ("select" in r) {
    const parsed = parseRulePolicyList(configPath, ruleId, "select", r.select);
    if (!parsed.invalid && parsed.list.length > 0) entry.select = parsed.list;
  }
}

function parseProjectRule(
  configPath: string,
  ruleId: string,
  ruleCfg: LspBoundaryValue,
): PiLensProjectRuleConfig | undefined {
  if (!isConfigSection(ruleCfg)) {
    warnInvalidConfigOnce(
      configPath,
      `rules.${ruleId} must be an object with threshold, disable, or select; ignored`,
    );
    return undefined;
  }
  const entry: PiLensProjectRuleConfig = {};
  if (isPositiveFinite(ruleCfg.threshold)) {
    entry.threshold = ruleCfg.threshold;
  } else if ("threshold" in ruleCfg) {
    warnInvalidConfigOnce(configPath, `rules.${ruleId}.threshold must be a positive finite number`);
  }
  parseRulePolicies(configPath, ruleId, ruleCfg, entry);
  if (entry.threshold !== undefined || entry.disable || entry.select) return entry;
  if (!("threshold" in ruleCfg) && !("disable" in ruleCfg) && !("select" in ruleCfg)) {
    warnInvalidConfigOnce(
      configPath,
      `rules.${ruleId} has no recognized setting (threshold, disable, select); ignored`,
    );
  }
  return undefined;
}

function parseProjectRules(
  configPath: string,
  rulesValue: LspBoundaryValue,
): PiLensProjectConfig["rules"] {
  const rules: PiLensProjectConfig["rules"] = {};
  if (!isConfigSection(rulesValue)) return rules;
  for (const [ruleId, ruleCfg] of Object.entries(rulesValue)) {
    const entry = parseProjectRule(configPath, ruleId, ruleCfg);
    if (entry) rules[ruleId] = entry;
  }
  return rules;
}

function parseMaxProjectFiles(
  configPath: string,
  configured: boolean,
  value: LspBoundaryValue,
): number | undefined {
  if (!configured) return undefined;
  if (isPositiveFinite(value)) return value;
  warnInvalidConfigOnce(configPath, "maxProjectFiles must be a positive finite number");
  return undefined;
}

function parseReviewGraphConfig(
  configPath: string,
  value: LspBoundaryValue,
): PiLensProjectReviewGraphConfig | undefined {
  if (value === undefined) return undefined;
  if (!isConfigSection(value)) {
    warnInvalidConfigOnce(configPath, "reviewGraph must be an object");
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
  warnInvalidConfigOnce(configPath, "reviewGraph.maxFiles must be a positive finite number");
  return undefined;
}

function warnUnrecognizedProjectKeys(configPath: string, keys: readonly string[]): void {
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
      warnInvalidConfigOnce(
        configPath,
        `"${key}" is a global-only choco-pi-lsp setting and is not honored in a project .choco-pi-lsp.json (set it in ~/.choco-pi-lsp/config.json or pass the matching CLI flag); ignored`,
      );
    } else {
      warnInvalidConfigOnce(
        configPath,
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
  configPath: string,
  raw: Record<string, LspDictionaryValue>,
): ProjectMutationSections {
  const sections: Record<string, LspDictionaryValue> = {};
  for (const spec of PROJECT_SCOPED_LENS_FLAGS) {
    assignFlagConfigSection(raw, sections, spec.configKey, (reason) => {
      warnInvalidConfigOnce(configPath, reason);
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

function parseConfigFile(configPath: string): PiLensProjectConfig {
  const raw = readProjectConfigJson(configPath);
  if (raw === undefined) return EMPTY_PROJECT_CONFIG;
  if (!isConfigSection(raw)) {
    warnInvalidConfigOnce(configPath, "top-level value must be an object");
    return EMPTY_PROJECT_CONFIG;
  }

  const obj = raw;
  const ignore = isListInput(obj.ignore) ? obj.ignore.filter((p) => isString(p)) : [];
  const mutations = parseProjectMutations(configPath, obj);
  const rules = parseProjectRules(configPath, obj.rules);
  const maxProjectFiles = parseMaxProjectFiles(
    configPath,
    "maxProjectFiles" in obj,
    obj.maxProjectFiles,
  );
  const reviewGraph = parseReviewGraphConfig(configPath, obj.reviewGraph);
  warnUnrecognizedProjectKeys(configPath, Object.keys(obj));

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
