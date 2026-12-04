import { isBoolean } from "@choco-pi/code-mode/value-guards";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { JsonObject, BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { isJsonData } from "@choco-pi/shared/json";
import { isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  agentSettingsPath,
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  type LegacyConversion,
  migrateLegacySettings,
  readChocoPiSectionResult,
  type SettingsValue,
  updateChocoPiSection,
} from "@choco-pi/shared/agent-settings";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { migrateCodexConversionConfigIfNeeded } from "./config-migration.ts";
import { configPathsAliasSameFile } from "./config-path-alias.ts";
import {
  DEFAULT_CODEX_CONVERSION_CONFIG,
  normalizeCodexConversionConfig,
  type CodexConversionConfig,
} from "./config.ts";

export const CODEX_CONVERSION_CONFIG_BASENAME = "choco-pi-codex.json";
export const CODEX_SETTINGS_SECTION = "codex";
const LEGACY_MIGRATED_SUFFIX = ".migrated";
const ALIASED_FOLDER_ERROR =
  "This folder's Codex config file is the global profile config; folder settings would overwrite it";

export interface EffectiveCodexConversionConfigOptions {
  cwd: string;
  projectTrusted: boolean;
  globalConfigPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export type CodexConversionConfigScope = "global" | "folder";

export type CodexConversionConfigWriteResult = { ok: true } | { ok: false; error: string };

export type CodexConversionConfigUpdate = (config: CodexConversionConfig) => CodexConversionConfig;

export type CodexConversionConfigCommit =
  | { ok: true; config: CodexConversionConfig }
  | { ok: false; error: string };

type SectionUpdate = (current: SettingsValue | undefined) => SettingsValue;

interface GlobalConfigSnapshot {
  agentDir: string;
  section: SettingsValue | undefined;
}

const OWNED_CONFIG_KEYS = Object.keys(DEFAULT_CODEX_CONVERSION_CONFIG);
const LEGACY_OWNED_CONFIG_KEYS = ["beta"];
const RETIRED_OWNED_CONFIG_KEYS = ["voice"];

let globalSnapshot: GlobalConfigSnapshot | undefined;
let globalSnapshotGeneration = 0;
let globalWrites: Promise<CodexConversionConfigCommit> = Promise.resolve({
  ok: true,
  config: DEFAULT_CODEX_CONVERSION_CONFIG,
});
const pendingConfigWarnings: string[] = [];
const queuedConfigWarnings = new Set<string>();
const projectConfigWrites = new Map<string, Promise<void>>();

function isRecord(value: BoundaryValue): value is JsonObject {
  return isJsonObject(value);
}

function mergeConfigDocument(existing: JsonObject, owned: JsonObject): JsonObject {
  const merged = { ...existing };
  for (const [key, value] of Object.entries(owned)) {
    const previous = merged[key];
    merged[key] =
      isRecord(previous) && isRecord(value) ? mergeConfigDocument(previous, value) : value;
  }
  return merged;
}

function isMissingFile(error: RuntimeValue): boolean {
  return isRuntimeRecord(error) && error.code === "ENOENT";
}

async function loadConfigDocument(configPath: string): Promise<BoundaryValue | undefined> {
  let text: string;
  try {
    text = await readFile(configPath, "utf-8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

async function loadMergeBase(configPath: string): Promise<JsonObject | undefined> {
  try {
    const existing = await loadConfigDocument(configPath);
    return isRecord(existing) ? existing : undefined;
  } catch {
    return undefined;
  }
}

async function writeConfigTextAtomic(configPath: string, text: string): Promise<void> {
  const temporaryPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(configPath), { recursive: true });
  try {
    await writeFile(temporaryPath, text, { encoding: "utf-8", mode: 0o600 });
    await rename(temporaryPath, configPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function writeConfigDocumentAtomic(configPath: string, document: JsonObject): Promise<void> {
  return writeConfigTextAtomic(configPath, `${JSON.stringify(document, null, 2)}\n`);
}

function serializeProjectConfigWrite<T>(configPath: string, write: () => Promise<T>): Promise<T> {
  const previous = projectConfigWrites.get(configPath) ?? Promise.resolve();
  const result = previous.then(write);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  projectConfigWrites.set(configPath, settled);
  void settled.then(() => {
    if (projectConfigWrites.get(configPath) === settled) projectConfigWrites.delete(configPath);
  });
  return result;
}

function withoutProjectOnlyConfig(config: CodexConversionConfig): CodexConversionConfig {
  return {
    ...config,
    openai: { ...config.openai, cacheKeepalive: false },
  };
}

function withoutProjectOnlyDocument(document: JsonObject): JsonObject {
  const openai = isRecord(document.openai) ? { ...document.openai } : undefined;
  if (!openai) return document;
  delete openai.cacheKeepalive;
  const next = { ...document };
  if (Object.keys(openai).length > 0) next.openai = openai;
  else delete next.openai;
  return next;
}

function configFromGlobalSection(section: BoundaryValue | undefined): CodexConversionConfig {
  if (section === undefined) return structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG);
  const migration = migrateCodexConversionConfigIfNeeded(section);
  return withoutProjectOnlyConfig(normalizeCodexConversionConfig(migration.config));
}

function ownedGlobalDocument(config: CodexConversionConfig): JsonObject {
  const normalizedConfig = normalizeCodexConversionConfig(config);
  if (!isJsonObject(normalizedConfig)) {
    throw new Error("Normalized Codex configuration is not JSON-serializable");
  }
  return withoutProjectOnlyDocument(normalizedConfig);
}

function mergedGlobalSection(base: SettingsValue | undefined, owned: JsonObject): SettingsValue {
  const merged = isRecord(base) ? mergeConfigDocument(base, owned) : owned;
  const document = { ...withoutProjectOnlyDocument(merged) };
  for (const key of LEGACY_OWNED_CONFIG_KEYS) delete document[key];
  if (!isJsonData(document)) throw new Error("Codex configuration is not JSON-serializable");
  return document;
}

function normalizedGlobalSection(section: SettingsValue | undefined): SettingsValue {
  return mergedGlobalSection(section, ownedGlobalDocument(configFromGlobalSection(section)));
}

function publishGlobalSnapshot(agentDir: string, section: SettingsValue | undefined): void {
  globalSnapshot = { agentDir, section };
  globalSnapshotGeneration += 1;
}

function snapshotSection(agentDir: string): SettingsValue | undefined {
  return globalSnapshot?.agentDir === agentDir ? globalSnapshot.section : undefined;
}

function queueConfigWarning(message: string): void {
  if (queuedConfigWarnings.has(message)) return;
  queuedConfigWarnings.add(message);
  pendingConfigWarnings.push(message);
}

export function takeCodexConversionConfigWarnings(): string[] {
  return pendingConfigWarnings.splice(0);
}

export function convertLegacyCodexConversionDocument(legacy: SettingsValue): LegacyConversion {
  if (!isRecord(legacy)) return { kind: "rejected", reason: "it is not a Codex settings object" };
  return {
    kind: "converted",
    value: mergedGlobalSection(undefined, ownedGlobalDocument(configFromGlobalSection(legacy))),
  };
}

export function getCodexConversionSettingsPath(agentDir: string = getAgentDir()): string {
  return agentSettingsPath(agentDir);
}

export function describeGlobalCodexConversionSettings(agentDir: string = getAgentDir()): string {
  return chocoPiSectionLocation(agentDir, CODEX_SETTINGS_SECTION);
}

export async function primeCodexConversionConfig(agentDir: string = getAgentDir()): Promise<void> {
  const result = await migrateLegacySettings({
    agentDir,
    section: CODEX_SETTINGS_SECTION,
    legacyPaths: [getCodexConversionConfigPath(agentDir)],
    convert: convertLegacyCodexConversionDocument,
  });
  const diagnostic = formatLegacyMigrationDiagnostic(result, "Codex");
  if (diagnostic !== undefined) queueConfigWarning(diagnostic);
  await refreshCodexConversionConfig(agentDir);
}

export async function refreshCodexConversionConfig(
  agentDir: string = getAgentDir(),
): Promise<CodexConversionConfigWriteResult> {
  await globalWrites;
  const generation = globalSnapshotGeneration;
  const read = await readChocoPiSectionResult(agentDir, CODEX_SETTINGS_SECTION);
  if (generation !== globalSnapshotGeneration) return { ok: true };
  if (read.kind === "invalid") {
    queueConfigWarning(`Codex settings unchanged: ${read.diagnostic}`);
    if (globalSnapshot?.agentDir !== agentDir) publishGlobalSnapshot(agentDir, undefined);
    return { ok: false, error: read.diagnostic };
  }
  publishGlobalSnapshot(agentDir, read.kind === "ok" ? read.value : undefined);
  return { ok: true };
}

async function commitGlobalSection(
  previousWrites: Promise<CodexConversionConfigCommit>,
  agentDir: string,
  update: SectionUpdate,
): Promise<CodexConversionConfigCommit> {
  await previousWrites;
  try {
    const stored = await updateChocoPiSection(agentDir, CODEX_SETTINGS_SECTION, update);
    publishGlobalSnapshot(agentDir, stored);
    return { ok: true, config: configFromGlobalSection(stored) };
  } catch (error) {
    const message = errorMessage(error);
    console.warn(
      `[pi-codex-conversion] Failed to write ${agentSettingsPath(agentDir)}: ${message}`,
    );
    return { ok: false, error: message };
  }
}

function enqueueGlobalCommit(
  agentDir: string,
  update: SectionUpdate,
): Promise<CodexConversionConfigCommit> {
  const commit = commitGlobalSection(globalWrites, agentDir, update);
  globalWrites = commit;
  return commit;
}

export function updateGlobalCodexConversionConfig(
  update: CodexConversionConfigUpdate,
  agentDir: string = getAgentDir(),
): Promise<CodexConversionConfigCommit> {
  return enqueueGlobalCommit(agentDir, (current) =>
    mergedGlobalSection(current, ownedGlobalDocument(update(configFromGlobalSection(current)))),
  );
}

export function replaceGlobalCodexConversionSection(
  section: SettingsValue,
  agentDir: string = getAgentDir(),
): Promise<CodexConversionConfigCommit> {
  return enqueueGlobalCommit(agentDir, () => {
    if (!isRecord(section)) throw new Error("Codex settings must be a JSON object");
    return normalizedGlobalSection(section);
  });
}

export function ensureGlobalCodexConversionSection(
  agentDir: string = getAgentDir(),
): Promise<CodexConversionConfigCommit> {
  return enqueueGlobalCommit(agentDir, (current) => current ?? normalizedGlobalSection(undefined));
}

export function readGlobalCodexConversionSection(
  agentDir: string = getAgentDir(),
): SettingsValue | undefined {
  return snapshotSection(agentDir);
}

export function getCodexConversionConfigPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, CODEX_CONVERSION_CONFIG_BASENAME);
}

export function getProjectCodexConversionConfigPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, CODEX_CONVERSION_CONFIG_BASENAME);
}

function projectConfigAliasesGlobal(cwd: string, globalConfigPath?: string): boolean {
  const projectPath = getProjectCodexConversionConfigPath(cwd);
  const legacyPath = globalConfigPath ?? getCodexConversionConfigPath();
  return (
    configPathsAliasSameFile(projectPath, legacyPath) ||
    configPathsAliasSameFile(projectPath, `${legacyPath}${LEGACY_MIGRATED_SUFFIX}`)
  );
}

function readConfigDocument(
  configPath: string,
  scope: "global" | "trusted project",
): BoundaryValue | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf-8"));
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[pi-codex-conversion] Failed to read ${scope} config ${configPath}: ${message}`);
    return undefined;
  }
}

export function readCodexConversionConfig(agentDir: string = getAgentDir()): CodexConversionConfig {
  return configFromGlobalSection(snapshotSection(agentDir));
}

export function readCodexConversionConfigFile(configPath: string): CodexConversionConfig {
  const parsed = readConfigDocument(configPath, "trusted project");
  if (parsed === undefined) return structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG);
  const migration = migrateCodexConversionConfigIfNeeded(parsed);
  return withoutProjectOnlyConfig(normalizeCodexConversionConfig(migration.config));
}

function projectDocumentOf(parsed: BoundaryValue | undefined): JsonObject | undefined {
  if (!isRecord(parsed)) return undefined;
  const migration = migrateCodexConversionConfigIfNeeded(parsed);
  return isRecord(migration.config) ? migration.config : undefined;
}

export function readProjectCodexConversionDocument(
  cwd: string,
  projectTrusted: boolean,
): JsonObject | undefined {
  if (!projectTrusted) return undefined;
  const path = getProjectCodexConversionConfigPath(cwd);
  return projectDocumentOf(readConfigDocument(path, "trusted project"));
}

async function loadProjectCodexConversionDocument(cwd: string): Promise<JsonObject | undefined> {
  const path = getProjectCodexConversionConfigPath(cwd);
  try {
    return projectDocumentOf(await loadConfigDocument(path));
  } catch (error) {
    console.warn(
      `[pi-codex-conversion] Failed to read trusted project config ${path}: ${errorMessage(error)}`,
    );
    return undefined;
  }
}

export function hasFolderCodexConversionConfig(cwd: string, projectTrusted: boolean): boolean {
  if (projectConfigAliasesGlobal(cwd)) return false;
  const project = readProjectCodexConversionDocument(cwd, projectTrusted);
  if (!project) return false;
  return [...OWNED_CONFIG_KEYS, ...LEGACY_OWNED_CONFIG_KEYS, ...RETIRED_OWNED_CONFIG_KEYS].some(
    (key) => {
      if (key !== "openai") return key in project;
      const openai = isRecord(project.openai) ? project.openai : undefined;
      return !!openai && Object.keys(openai).some((option) => option !== "cacheKeepalive");
    },
  );
}

function applyProcessOverrides(
  config: CodexConversionConfig,
  env: NodeJS.ProcessEnv,
): CodexConversionConfig {
  const fast = env.PI_CODEX_FAST?.trim().toLowerCase();
  if (fast !== "1" && fast !== "true" && fast !== "0" && fast !== "false") return config;
  return {
    ...config,
    openai: { ...config.openai, fast: fast === "1" || fast === "true" },
  };
}

export function readEffectiveCodexConversionConfig(
  options: EffectiveCodexConversionConfigOptions,
): CodexConversionConfig {
  const layered = readLayeredCodexConversionConfig(options);
  return applyProcessOverrides(layered, options.env ?? process.env);
}

function layerProjectDocument(
  project: JsonObject | undefined,
  aliasesGlobal: (project: JsonObject) => boolean,
): CodexConversionConfig {
  const global = readCodexConversionConfig();
  if (!project || !isJsonObject(global) || aliasesGlobal(project)) return global;
  return normalizeCodexConversionConfig(mergeConfigDocument(global, project));
}

export function readLayeredCodexConversionConfig(
  options: Omit<EffectiveCodexConversionConfigOptions, "env">,
): CodexConversionConfig {
  return layerProjectDocument(
    readProjectCodexConversionDocument(options.cwd, options.projectTrusted),
    () => projectConfigAliasesGlobal(options.cwd, options.globalConfigPath),
  );
}

async function loadLayeredCodexConversionConfig(
  cwd: string,
  globalConfigPath?: string,
): Promise<CodexConversionConfig> {
  return layerProjectDocument(await loadProjectCodexConversionDocument(cwd), () =>
    projectConfigAliasesGlobal(cwd, globalConfigPath),
  );
}

function withProjectCacheKeepalive(document: JsonObject, enabled: boolean): JsonObject {
  const openai = isRecord(document.openai) ? { ...document.openai } : {};
  if (enabled) openai.cacheKeepalive = true;
  else delete openai.cacheKeepalive;
  const next = { ...document };
  if (Object.keys(openai).length > 0) next.openai = openai;
  else delete next.openai;
  return next;
}

async function writeOrRemoveProjectDocument(path: string, document: JsonObject): Promise<void> {
  if (Object.keys(document).length === 0) await rm(path, { force: true });
  else await writeConfigDocumentAtomic(path, document);
}

export async function setProjectCodexCacheKeepalive(
  cwd: string,
  projectTrusted: boolean,
  enabled: boolean,
): Promise<CodexConversionConfigWriteResult> {
  if (!projectTrusted)
    return { ok: false, error: "Trust this folder before changing project cache keepalive" };
  const path = getProjectCodexConversionConfigPath(cwd);
  return serializeProjectConfigWrite(path, async () => {
    try {
      const existing = await loadConfigDocument(path);
      if (existing !== undefined && !isRecord(existing))
        return { ok: false, error: "Project config is not a JSON object" };
      await writeOrRemoveProjectDocument(path, withProjectCacheKeepalive(existing ?? {}, enabled));
      return { ok: true };
    } catch (error) {
      const message = errorMessage(error);
      console.warn(
        `[pi-codex-conversion] Failed to write project cache keepalive ${path}: ${message}`,
      );
      return { ok: false, error: message };
    }
  });
}

async function writeFolderConfig(
  cwd: string,
  config: CodexConversionConfig,
): Promise<CodexConversionConfigCommit> {
  const result = await writeCodexConversionConfigFile(
    config,
    getProjectCodexConversionConfigPath(cwd),
    true,
  );
  return result.ok ? { ok: true, config } : result;
}

export async function materializeFolderCodexConversionConfig(
  cwd: string,
  projectTrusted: boolean,
  globalConfigPath?: string,
): Promise<CodexConversionConfigCommit> {
  if (!projectTrusted)
    return { ok: false, error: "Trust this folder before enabling folder settings" };
  if (projectConfigAliasesGlobal(cwd, globalConfigPath)) {
    return { ok: false, error: ALIASED_FOLDER_ERROR };
  }
  return serializeProjectConfigWrite(getProjectCodexConversionConfigPath(cwd), async () =>
    writeFolderConfig(cwd, await loadLayeredCodexConversionConfig(cwd, globalConfigPath)),
  );
}

export async function updateFolderCodexConversionConfig(
  cwd: string,
  projectTrusted: boolean,
  update: CodexConversionConfigUpdate,
): Promise<CodexConversionConfigCommit> {
  if (!projectTrusted)
    return { ok: false, error: "Trust this folder before changing folder settings" };
  if (projectConfigAliasesGlobal(cwd)) return { ok: false, error: ALIASED_FOLDER_ERROR };
  return serializeProjectConfigWrite(getProjectCodexConversionConfigPath(cwd), async () => {
    let config: CodexConversionConfig;
    try {
      config = update(await loadLayeredCodexConversionConfig(cwd));
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    return writeFolderConfig(cwd, config);
  });
}

function withoutOwnedFolderKeys(project: JsonObject): JsonObject {
  const next = { ...project };
  for (const key of [
    ...OWNED_CONFIG_KEYS,
    ...LEGACY_OWNED_CONFIG_KEYS,
    ...RETIRED_OWNED_CONFIG_KEYS,
  ]) {
    delete next[key];
  }
  const keepalive = isRecord(project.openai) ? project.openai.cacheKeepalive : undefined;
  if (isBoolean(keepalive)) next.openai = { cacheKeepalive: keepalive };
  return next;
}

export async function clearFolderCodexConversionConfig(
  cwd: string,
  projectTrusted: boolean,
): Promise<CodexConversionConfigWriteResult> {
  if (!projectTrusted)
    return { ok: false, error: "Trust this folder before changing folder settings" };
  if (projectConfigAliasesGlobal(cwd)) return { ok: true };
  const path = getProjectCodexConversionConfigPath(cwd);
  return serializeProjectConfigWrite(path, async () => {
    const project = await loadProjectCodexConversionDocument(cwd);
    if (!project) return { ok: true };
    try {
      await writeOrRemoveProjectDocument(path, withoutOwnedFolderKeys(project));
      return { ok: true };
    } catch (error) {
      const message = errorMessage(error);
      console.warn(`[pi-codex-conversion] Failed to clear folder config ${path}: ${message}`);
      return { ok: false, error: message };
    }
  });
}

export async function writeProjectCodexConversionText(
  configPath: string,
  text: string,
): Promise<CodexConversionConfigWriteResult> {
  try {
    await writeConfigTextAtomic(configPath, text.endsWith("\n") ? text : `${text}\n`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function writeCodexConversionConfigFile(
  config: CodexConversionConfig,
  configPath: string,
  preserveProjectCacheKeepalive = false,
): Promise<CodexConversionConfigWriteResult> {
  try {
    const normalized = ownedGlobalDocument(config);
    const base = await loadMergeBase(configPath);
    let document = base ? mergeConfigDocument(base, normalized) : normalized;
    if (!preserveProjectCacheKeepalive) document = withoutProjectOnlyDocument(document);
    for (const key of LEGACY_OWNED_CONFIG_KEYS) delete document[key];
    await writeConfigDocumentAtomic(configPath, document);
    return { ok: true };
  } catch (error) {
    const message = errorMessage(error);
    console.warn(`[pi-codex-conversion] Failed to write ${configPath}: ${message}`);
    return { ok: false, error: message };
  }
}
