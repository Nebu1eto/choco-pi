import { access } from "node:fs/promises";
import { join } from "node:path";
import {
  announceLegacyProjectFile,
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  type LegacyConversion,
  type LegacyProjectNoticeDelivery,
  type LegacyProjectNoticeOutcome,
  migrateLegacySettings,
  readChocoPiSectionResult,
  type SettingsObject,
  type SettingsValue,
  updateChocoPiSection,
} from "@choco-pi/shared/agent-settings";
import { jsonObjectOf } from "@choco-pi/shared/json";
import { bool, compile, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

export type AdvisorEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: AdvisorEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export interface AdvisorSettings {
  enabled: boolean;
  model: string;
  effort: AdvisorEffort;
  maxUses?: number;
}
export const DEFAULT_SETTINGS: AdvisorSettings = {
  enabled: false,
  model: "anthropic/claude-fable-5-2",
  effort: "low",
};
export const ADVISOR_SETTINGS_SECTION = "advisor";
const ADVISOR_SETTINGS_LABEL = "advisor";
const isSettingsLayer = compile(
  obj(
    {
      enabled: opt(bool()),
      model: opt(str({ minLength: 1 })),
      effort: opt(oneOf(EFFORTS)),
      maxUses: opt(int({ minimum: 1 })),
    },
    { open: true },
  ),
).check;

export interface SettingsLayer {
  settings: Partial<AdvisorSettings>;
  warnings: string[];
}
export interface LoadedSettings {
  settings: AdvisorSettings;
  warnings: string[];
}

function sectionLocation(agentDir: string): string {
  return chocoPiSectionLocation(agentDir, ADVISOR_SETTINGS_SECTION);
}

export async function readSettingsLayer(agentDir: string): Promise<SettingsLayer> {
  const read = await readChocoPiSectionResult(agentDir, ADVISOR_SETTINGS_SECTION);
  if (read.kind === "absent") return { settings: {}, warnings: [] };
  const section = read.kind === "ok" ? read.value : undefined;
  if (!isSettingsLayer(section)) {
    return {
      settings: {},
      warnings: [
        `Could not read advisor settings at ${sectionLocation(agentDir)}; using defaults.`,
      ],
    };
  }
  const settings: Partial<AdvisorSettings> = {};
  if (section.enabled !== undefined) settings.enabled = section.enabled;
  if (section.model !== undefined) settings.model = section.model;
  if (section.effort !== undefined) settings.effort = section.effort;
  if (section.maxUses !== undefined) settings.maxUses = section.maxUses;
  return { settings, warnings: [] };
}

export async function loadAdvisorSettings(agentDir: string): Promise<LoadedSettings> {
  const layer = await readSettingsLayer(agentDir);
  const { maxUses, ...rest } = { ...DEFAULT_SETTINGS, ...layer.settings };
  const settings: AdvisorSettings = rest;
  if (maxUses !== undefined) settings.maxUses = maxUses;
  return { settings, warnings: layer.warnings };
}

export async function writeGlobalAdvisorSettings(
  agentDir: string,
  partial: Partial<AdvisorSettings>,
): Promise<void> {
  if (!isSettingsLayer(partial)) throw new Error("Invalid advisor settings update");
  try {
    await updateChocoPiSection(agentDir, ADVISOR_SETTINGS_SECTION, (current) => {
      const existing = jsonObjectOf(current);
      if (current !== undefined && existing === undefined)
        throw new Error("advisor settings must be a JSON object");
      const next: SettingsObject = existing ?? {
        enabled: DEFAULT_SETTINGS.enabled,
        model: DEFAULT_SETTINGS.model,
        effort: DEFAULT_SETTINGS.effort,
      };
      for (const [key, value] of Object.entries(partial)) {
        if (value === undefined) Reflect.deleteProperty(next, key);
        else next[key] = value;
      }
      return next;
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not update advisor settings at ${sectionLocation(agentDir)}: ${detail}`,
      {
        cause: error,
      },
    );
  }
}

export function legacyGlobalAdvisorSettingsPath(agentDir: string): string {
  return join(agentDir, "advisor.json");
}

export function legacyProjectAdvisorSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "advisor.json");
}

export async function migrateLegacyAdvisorSettings(agentDir: string): Promise<string[]> {
  const result = await migrateLegacySettings({
    agentDir,
    section: ADVISOR_SETTINGS_SECTION,
    legacyPaths: [legacyGlobalAdvisorSettingsPath(agentDir)],
    convert: convertLegacyAdvisorSettings,
  });
  const diagnostic = formatLegacyMigrationDiagnostic(result, ADVISOR_SETTINGS_LABEL);
  return diagnostic === undefined ? [] : [diagnostic];
}

function convertLegacyAdvisorSettings(legacy: SettingsValue): LegacyConversion {
  return isSettingsLayer(legacy)
    ? { kind: "converted", value: legacy }
    : { kind: "rejected", reason: "it is not a valid advisor settings object" };
}

export async function announceLegacyProjectAdvisorFile(
  agentDir: string,
  cwd: string,
  delivery: LegacyProjectNoticeDelivery,
): Promise<LegacyProjectNoticeOutcome | "no-project-file"> {
  const projectFilePath = legacyProjectAdvisorSettingsPath(cwd);
  try {
    await access(projectFilePath);
  } catch {
    return "no-project-file";
  }
  return announceLegacyProjectFile({
    agentDir,
    section: ADVISOR_SETTINGS_SECTION,
    label: ADVISOR_SETTINGS_LABEL,
    projectFilePath,
    ...delivery,
  });
}
