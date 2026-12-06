import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AgentSettingsInvalidError,
  chocoPiSectionLocation,
  type LegacyConversion,
  type LegacyMigrationResult,
  migrateLegacySettings,
  readChocoPiSectionResult,
  type SettingsObject,
  type SettingsValue,
  updateChocoPiSection,
} from "@choco-pi/shared/agent-settings";
import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";

import { anthropicNativeEnabled } from "../anthropic/capability.ts";
import {
  backgroundCompactionSidecarValidator,
  type BackgroundCompactionSettings,
  DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
} from "./contract.ts";

const BACKGROUND_COMPACTION_SETTINGS_FILE = "background-compaction.json";
export const BACKGROUND_COMPACTION_SETTINGS_SECTION = "backgroundCompaction";
export const BACKGROUND_COMPACTION_SETTINGS_LABEL = "background compaction";

export const TEXT_BACKEND_SETTING_ID = "text";
export const ANTHROPIC_BACKEND_SETTING_ID = "anthropic-native";
export const CODEX_BACKEND_SETTING_ID = "codex-native-v2";
export const XAI_BACKEND_SETTING_ID = "xai-native";

const PROFILE_SETTINGS_PATH = fileURLToPath(
  new URL(`../../../../profile/extensions/${BACKGROUND_COMPACTION_SETTINGS_FILE}`, import.meta.url),
);

const LANE_SWITCH_KEYS = [
  "enabled",
  "text",
  "codexNative",
  "anthropicNative",
  "xaiNative",
] as const;

export interface LoadedBackgroundSettings {
  readonly settings: Readonly<BackgroundCompactionSettings>;
  readonly source: string | undefined;
  readonly diagnostic: string | undefined;
}

export interface SettingsLocation {
  readonly cwd: string;
  readonly agentDir: string;
  readonly projectTrusted: boolean;
}

export function backgroundSettingsSectionLocation(agentDir: string): string {
  return chocoPiSectionLocation(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION);
}

export function backgroundSettingsPaths(location: SettingsLocation): string[] {
  return fileSettingsPaths(location.agentDir);
}

function fileSettingsPaths(agentDir: string): string[] {
  return [globalBackgroundSettingsPath(agentDir), PROFILE_SETTINGS_PATH];
}

export function globalBackgroundSettingsPath(agentDir: string): string {
  return join(agentDir, "extensions", BACKGROUND_COMPACTION_SETTINGS_FILE);
}

export function projectBackgroundSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "extensions", BACKGROUND_COMPACTION_SETTINGS_FILE);
}

export async function settingsFileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export function migrateGlobalBackgroundSettings(agentDir: string): Promise<LegacyMigrationResult> {
  return migrateLegacySettings({
    agentDir,
    section: BACKGROUND_COMPACTION_SETTINGS_SECTION,
    legacyPaths: [globalBackgroundSettingsPath(agentDir)],
    convert: convertLegacyBackgroundSettings,
  });
}

function convertLegacyBackgroundSettings(legacy: SettingsValue): LegacyConversion {
  return backgroundCompactionSidecarValidator.check(legacy)
    ? { kind: "converted", value: legacy }
    : { kind: "rejected", reason: sidecarViolation(legacy) };
}

export async function writeGlobalBackgroundEnabled(
  agentDir: string,
  enabled: boolean,
): Promise<void> {
  await updateGlobalSidecar(agentDir, (current) => {
    const next: SettingsObject = { ...current, enabled };
    const anyBackendOn =
      current?.text === true ||
      current?.anthropicNative === true ||
      current?.codexNative === true ||
      current?.xaiNative === true;
    if (enabled && !anyBackendOn && current?.text === undefined) next.text = true;
    return next;
  });
}

export interface VendorCompactionModes {
  readonly openaiServerSide: boolean;
  readonly anthropicServerSide: boolean;
  readonly xaiServerSide: boolean;
}

export interface BackgroundLaneSwitches {
  readonly text: true;
  readonly codexNative: boolean;
  readonly anthropicNative: boolean;
  readonly xaiNative: boolean;
}

export function deriveBackgroundLanes(modes: VendorCompactionModes): BackgroundLaneSwitches {
  return {
    text: true,
    codexNative: modes.openaiServerSide,
    anthropicNative: modes.anthropicServerSide,
    xaiNative: modes.xaiServerSide,
  };
}

export function withDerivedDefaultLanes(
  loaded: LoadedBackgroundSettings,
  lanes: BackgroundLaneSwitches,
): LoadedBackgroundSettings {
  if (loaded.source !== undefined || loaded.diagnostic !== undefined) return loaded;
  return { ...loaded, settings: { ...loaded.settings, ...lanes } };
}

export class SidecarRefusedError extends Error {
  override name = "SidecarRefusedError";
}

export interface GlobalBackgroundUpdate {
  readonly enabled?: boolean | undefined;
  readonly lanes: BackgroundLaneSwitches;
  readonly onlyIfExists?: boolean | undefined;
}

export async function writeGlobalBackgroundSettings(
  agentDir: string,
  update: GlobalBackgroundUpdate,
): Promise<boolean> {
  if (update.onlyIfExists === true && !(await globalBackgroundSettingsMayExist(agentDir))) {
    return false;
  }
  let changed = false;
  await updateGlobalSidecar(agentDir, (existing) => {
    if (existing === undefined && update.onlyIfExists === true) return undefined;
    const next: SettingsObject = {
      ...existing,
      text: update.lanes.text,
      codexNative: update.lanes.codexNative,
      anthropicNative: update.lanes.anthropicNative,
      xaiNative: update.lanes.xaiNative,
    };
    if (update.enabled !== undefined) next.enabled = update.enabled;
    if (existing !== undefined && LANE_SWITCH_KEYS.every((key) => existing[key] === next[key])) {
      return existing;
    }
    changed = true;
    return next;
  });
  return changed;
}

async function globalBackgroundSettingsMayExist(agentDir: string): Promise<boolean> {
  if (await settingsFileExists(globalBackgroundSettingsPath(agentDir))) return true;
  const read = await readChocoPiSectionResult(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION);
  return read.kind !== "absent";
}

async function updateGlobalSidecar(
  agentDir: string,
  change: (current: SettingsObject | undefined) => SettingsObject | undefined,
): Promise<void> {
  const location = backgroundSettingsSectionLocation(agentDir);
  try {
    const migration = await migrateGlobalBackgroundSettings(agentDir);
    if (migration.kind === "legacy-invalid") {
      throw new SidecarRefusedError(
        `${migration.legacyPath} was not moved to ${location} (${migration.reason}); it was not changed`,
      );
    }
    if (migration.kind === "failed") {
      throw new SidecarRefusedError(`${migration.reason}; ${location} was not changed`);
    }
    await updateChocoPiSection(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION, (current) => {
      if (current === undefined) return change(undefined);
      const existing = jsonObjectOf(current);
      if (existing === undefined || !backgroundCompactionSidecarValidator.check(existing)) {
        throw new SidecarRefusedError(`${location} failed validation; it was not changed`);
      }
      return change(existing);
    });
  } catch (error) {
    if (error instanceof AgentSettingsInvalidError) {
      throw new SidecarRefusedError(`${error.message}; it was not changed`, { cause: error });
    }
    throw error;
  }
}

function defaults(): BackgroundCompactionSettings {
  return { ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS };
}

function disabled(source: string | undefined, diagnostic: string): LoadedBackgroundSettings {
  return { settings: { ...defaults(), enabled: false }, source, diagnostic };
}

export function crossFieldProblem(settings: BackgroundCompactionSettings): string | undefined {
  if (settings.hysteresis >= settings.prepareAt) {
    return "hysteresis must be lower than prepareAt";
  }
  if (settings.maxOutputTokens > settings.maxInputTokens) {
    return "maxOutputTokens must not exceed maxInputTokens";
  }
  if (settings.maxQueued < settings.maxConcurrent) {
    return "maxQueued must be at least maxConcurrent";
  }
  return undefined;
}

export function parseBackgroundSettings(
  text: string,
  source: string | undefined,
): LoadedBackgroundSettings {
  const label = source ?? BACKGROUND_COMPACTION_SETTINGS_FILE;
  let parsed: SettingsValue;
  try {
    parsed = parseJsonValue(text);
  } catch {
    return disabled(source, `${label} is not valid JSON; background compaction is disabled`);
  }
  return validateBackgroundSettings(parsed, source, label);
}

type BackgroundSettingsCheck =
  | { readonly kind: "valid"; readonly settings: BackgroundCompactionSettings }
  | { readonly kind: "invalid"; readonly problem: string; readonly separator: " " | ": " };

function checkBackgroundSettings(parsed: SettingsValue): BackgroundSettingsCheck {
  if (!backgroundCompactionSidecarValidator.check(parsed)) {
    return { kind: "invalid", problem: sidecarViolation(parsed), separator: " " };
  }
  const merged: BackgroundCompactionSettings = { ...defaults(), ...parsed };
  const problem = crossFieldProblem(merged);
  return problem === undefined
    ? { kind: "valid", settings: merged }
    : { kind: "invalid", problem, separator: ": " };
}

function sidecarViolation(parsed: SettingsValue): string {
  const first = backgroundCompactionSidecarValidator.errors(parsed)[0];
  const where = first?.path ? ` at ${first.path}` : "";
  const why = first?.message ? `: ${first.message}` : "";
  return `failed validation${where}${why}`;
}

function validateBackgroundSettings(
  parsed: SettingsValue,
  source: string | undefined,
  label: string,
): LoadedBackgroundSettings {
  const checked = checkBackgroundSettings(parsed);
  if (checked.kind === "invalid") {
    return disabled(
      source,
      `${label}${checked.separator}${checked.problem}; background compaction is disabled`,
    );
  }
  return { settings: checked.settings, source, diagnostic: undefined };
}

export async function loadBackgroundSettings(
  paths: readonly string[],
): Promise<LoadedBackgroundSettings> {
  for (const path of paths) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      const reason = error instanceof Error ? error.message : String(error);
      return disabled(
        path,
        `${path} could not be read (${reason}); background compaction is disabled`,
      );
    }
    return parseBackgroundSettings(text, path);
  }
  return { settings: defaults(), source: undefined, diagnostic: undefined };
}

export async function loadAgentBackgroundSettings(
  agentDir: string,
): Promise<LoadedBackgroundSettings> {
  const read = await readChocoPiSectionResult(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION);
  if (read.kind === "absent") return loadBackgroundSettings(fileSettingsPaths(agentDir));
  const location = backgroundSettingsSectionLocation(agentDir);
  if (read.kind === "invalid") {
    return disabled(location, `${read.diagnostic}; background compaction is disabled`);
  }
  return validateBackgroundSettings(read.value, location, location);
}

export async function loadEffectiveBackgroundSettings(
  location: SettingsLocation,
  modes: VendorCompactionModes,
  paths?: readonly string[],
): Promise<LoadedBackgroundSettings> {
  const loaded =
    paths === undefined
      ? await loadAgentBackgroundSettings(location.agentDir)
      : await loadBackgroundSettings(paths);
  return withDerivedDefaultLanes(loaded, deriveBackgroundLanes(modes));
}

export function backgroundCompactionActive(settings: BackgroundCompactionSettings): boolean {
  return (
    settings.enabled &&
    (settings.text || settings.anthropicNative || settings.codexNative || settings.xaiNative)
  );
}

export function isBackendEnabled(
  backendId: string,
  settings: Readonly<BackgroundCompactionSettings>,
): boolean {
  if (!settings.enabled) return false;
  if (backendId === TEXT_BACKEND_SETTING_ID) return settings.text;
  if (backendId === ANTHROPIC_BACKEND_SETTING_ID) return anthropicNativeEnabled(settings);
  if (backendId === CODEX_BACKEND_SETTING_ID) return settings.codexNative;
  if (backendId === XAI_BACKEND_SETTING_ID) return settings.xaiNative;
  return false;
}
