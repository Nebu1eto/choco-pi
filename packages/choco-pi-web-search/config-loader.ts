import {
  migrateLegacySettings,
  patchChocoPiSection,
  readChocoPiSectionResult,
  type LegacyMigrationResult,
  type SettingsPatch,
  type SettingsValue,
} from "@choco-pi/shared/agent-settings";
import { isJsonObject, parseJsonValue } from "@choco-pi/shared/json";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import {
  getLegacyWebSearchConfigPaths,
  getWebSearchAgentDir,
  getWebSearchConfigLocation,
} from "./utils.ts";

export const WEB_SEARCH_SETTINGS_SECTION = "webSearch";

export type ConfigValue = null | boolean | number | string | ConfigValue[] | ConfigObject;
export interface ConfigObject {
  [key: string]: ConfigValue | undefined;
}

export function isConfigObject(value: ConfigValue | undefined): value is ConfigObject {
  return isRuntimeRecord(value);
}

export interface ConfigReadResult {
  config: ConfigObject;
  error?: Error;
}

function readFailure(message: string): ConfigReadResult {
  return { config: {}, error: new Error(message) };
}

async function readConfigSection(agentDir: string): Promise<ConfigReadResult> {
  const read = await readChocoPiSectionResult(agentDir, WEB_SEARCH_SETTINGS_SECTION);
  if (read.kind === "absent") return { config: {} };
  if (read.kind === "invalid") return readFailure(`Failed to parse ${read.diagnostic}`);
  if (isJsonObject(read.value)) return { config: read.value };
  return readFailure(
    `Failed to parse ${getWebSearchConfigLocation(agentDir)}: expected a JSON object`,
  );
}

const INITIAL_AGENT_DIR = getWebSearchAgentDir();
let cachedAgentDir = INITIAL_AGENT_DIR;
let cachedResult: ConfigReadResult = await readConfigSection(INITIAL_AGENT_DIR);
let inflightLoad: Promise<ConfigReadResult> | null = null;

export function getCachedWebSearchConfig(): ConfigObject {
  if (cachedResult.error) throw cachedResult.error;
  return cachedResult.config;
}

export async function loadWebSearchConfig(options?: {
  fresh?: boolean;
  agentDir?: string;
}): Promise<ConfigObject> {
  const targetAgentDir = options?.agentDir ?? getWebSearchAgentDir();
  if (!options?.fresh && targetAgentDir === cachedAgentDir) {
    return getCachedWebSearchConfig();
  }
  if (options?.fresh || targetAgentDir !== cachedAgentDir || !inflightLoad) {
    inflightLoad = readConfigSection(targetAgentDir).then((result) => {
      if (targetAgentDir === getWebSearchAgentDir()) {
        cachedAgentDir = targetAgentDir;
        cachedResult = result;
      }
      inflightLoad = null;
      return result;
    });
  }
  const result = await inflightLoad;
  if (result.error) throw result.error;
  return result.config;
}

export async function readWebSearchConfigStrict(agentDir?: string): Promise<ConfigObject> {
  const result = await readConfigSection(agentDir ?? getWebSearchAgentDir());
  if (result.error) throw result.error;
  return result.config;
}

export function migrateLegacyWebSearchConfig(options?: {
  agentDir?: string;
  legacyPaths?: readonly string[];
}): Promise<LegacyMigrationResult> {
  return migrateLegacySettings({
    agentDir: options?.agentDir ?? getWebSearchAgentDir(),
    section: WEB_SEARCH_SETTINGS_SECTION,
    legacyPaths: options?.legacyPaths ?? getLegacyWebSearchConfigPaths(),
    convert: (legacy) =>
      isJsonObject(legacy)
        ? { kind: "converted", value: legacy }
        : { kind: "rejected", reason: "it is not a JSON object" },
  });
}

let saveQueue: Promise<void> = Promise.resolve();

function settingsValueOf(value: ConfigValue | undefined): SettingsValue | undefined {
  return value === undefined ? undefined : parseJsonValue(JSON.stringify(value));
}

function settingsPatchOf(patch: ConfigObject, removeKeys: readonly string[] = []): SettingsPatch {
  const entries = Object.entries(patch).map(([key, value]): [string, SettingsValue | undefined] => [
    key,
    settingsValueOf(value),
  ]);
  for (const key of removeKeys) entries.push([key, undefined]);
  return Object.fromEntries(entries);
}

async function persistConfigPatch(
  patch: ConfigObject,
  removeKeys?: readonly string[],
): Promise<ConfigObject> {
  const agentDir = getWebSearchAgentDir();
  const next = await patchChocoPiSection(
    agentDir,
    WEB_SEARCH_SETTINGS_SECTION,
    settingsPatchOf(patch, removeKeys),
  );
  if (agentDir === getWebSearchAgentDir()) {
    cachedAgentDir = agentDir;
    cachedResult = { config: next };
  }
  return next;
}

export function saveWebSearchConfig(
  patch: ConfigObject,
  removeKeys?: readonly string[],
): Promise<ConfigObject> {
  const run = saveQueue.then(() => persistConfigPatch(patch, removeKeys));
  saveQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
