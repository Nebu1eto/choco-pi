import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  announceLegacyProjectFile,
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  type LegacyConversion,
  type LegacyProjectNoticeDelivery,
  type LegacyProjectNoticeOutcome,
  migrateLegacySettings,
  patchChocoPiSection,
  readChocoPiSectionResult,
  type SettingsObject,
  type SettingsPatch,
  type SettingsValue,
} from "@choco-pi/shared/agent-settings";
import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  isSyntheticSettings,
  type ResolvedSyntheticConfig,
  resolveSyntheticConfig,
  SYNTHETIC_SETTING_KEYS,
  type SyntheticSettings,
} from "./config.ts";

export const SYNTHETIC_SETTINGS_SECTION = "synthetic";
const SYNTHETIC_SETTINGS_LABEL = "Synthetic";

export interface LoadedSyntheticConfig {
  config: ResolvedSyntheticConfig;
  warnings: string[];
}

export function syntheticSettingsLocation(agentDir: string): string {
  return chocoPiSectionLocation(agentDir, SYNTHETIC_SETTINGS_SECTION);
}

export function legacyGlobalSyntheticSettingsPath(agentDir: string): string {
  return join(agentDir, "extensions", "synthetic.json");
}

function knownSyntheticSettings(settings: SyntheticSettings): SettingsObject {
  const known: SettingsObject = {};
  for (const key of SYNTHETIC_SETTING_KEYS) {
    const value = settings[key];
    if (value !== undefined) known[key] = value;
  }
  return known;
}

function resolveStoredSyntheticConfig(stored: SettingsValue | undefined): ResolvedSyntheticConfig {
  return resolveSyntheticConfig(isSyntheticSettings(stored) ? stored : {});
}

export async function loadSyntheticConfig(agentDir: string): Promise<LoadedSyntheticConfig> {
  const read = await readChocoPiSectionResult(agentDir, SYNTHETIC_SETTINGS_SECTION);
  if (read.kind === "ok" && isSyntheticSettings(read.value)) {
    return { config: resolveSyntheticConfig(read.value), warnings: [] };
  }
  const config = resolveSyntheticConfig({});
  if (read.kind === "absent") return { config, warnings: [] };
  return {
    config,
    warnings: [
      `Could not read Synthetic settings at ${syntheticSettingsLocation(agentDir)}; using defaults.`,
    ],
  };
}

export async function writeSyntheticSettings(
  agentDir: string,
  update: SyntheticSettings,
): Promise<ResolvedSyntheticConfig> {
  if (!isSyntheticSettings(update)) throw new Error("Invalid Synthetic settings update");
  const proxyUrl = update.proxyUrl?.trim();
  const patch: SettingsPatch = knownSyntheticSettings({
    ...update,
    proxyUrl: proxyUrl === "" ? undefined : proxyUrl,
  });
  try {
    const stored = await patchChocoPiSection(
      agentDir,
      SYNTHETIC_SETTINGS_SECTION,
      proxyUrl === "" ? { ...patch, proxyUrl: undefined } : patch,
    );
    return resolveStoredSyntheticConfig(stored);
  } catch (error) {
    throw new Error(
      `Could not update Synthetic settings at ${syntheticSettingsLocation(agentDir)}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

export async function migrateLegacySyntheticSettings(agentDir: string): Promise<string[]> {
  const result = await migrateLegacySettings({
    agentDir,
    section: SYNTHETIC_SETTINGS_SECTION,
    legacyPaths: [legacyGlobalSyntheticSettingsPath(agentDir)],
    convert: convertLegacySyntheticSettings,
  });
  const diagnostic = formatLegacyMigrationDiagnostic(result, SYNTHETIC_SETTINGS_LABEL);
  return diagnostic === undefined ? [] : [diagnostic];
}

function convertLegacySyntheticSettings(legacy: SettingsValue): LegacyConversion {
  return isSyntheticSettings(legacy)
    ? { kind: "converted", value: knownSyntheticSettings(legacy) }
    : { kind: "rejected", reason: "it is not a valid Synthetic settings object" };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function findLegacyProjectSyntheticSettingsPath(
  cwd: string,
  home: string = homedir(),
): Promise<string | undefined> {
  const stop = resolve(home);
  let directory = resolve(cwd);
  while (directory !== stop) {
    const piDirectory = join(directory, ".pi");
    if (await isDirectory(piDirectory)) {
      const candidate = join(piDirectory, "extensions", "synthetic.json");
      return (await isFile(candidate)) ? candidate : undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

export async function announceLegacyProjectSyntheticFile(
  agentDir: string,
  cwd: string,
  delivery: LegacyProjectNoticeDelivery,
): Promise<LegacyProjectNoticeOutcome | "no-project-file"> {
  const projectFilePath = await findLegacyProjectSyntheticSettingsPath(cwd);
  if (projectFilePath === undefined) return "no-project-file";
  if (resolve(projectFilePath) === resolve(legacyGlobalSyntheticSettingsPath(agentDir))) {
    return "no-project-file";
  }
  return announceLegacyProjectFile({
    agentDir,
    section: SYNTHETIC_SETTINGS_SECTION,
    label: SYNTHETIC_SETTINGS_LABEL,
    projectFilePath,
    ...delivery,
  });
}
