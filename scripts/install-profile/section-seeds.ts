import type { Stats } from "node:fs";
import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";

import {
  CHOCO_PI_SETTINGS_KEY,
  chocoPiSectionLocation,
  readChocoPiSectionResult,
  updateChocoPiSection,
  type LegacyConversion,
  type SettingsValue,
} from "@choco-pi/shared/agent-settings";
import { isJsonObject, parseJsonValue, type JsonData } from "@choco-pi/shared/json";
import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";

import {
  CODEX_SETTINGS_SECTION,
  convertLegacyCodexConversionDocument,
  getCodexConversionConfigPath,
} from "../../packages/choco-pi-codex/src/adapter/activation/config-store.ts";
import {
  legacyConfigPaths,
  UI_SETTINGS_SECTION,
} from "../../packages/choco-pi-ui/extensions/zentui/config/defaults.ts";
import { PROFILE_SEEDS } from "./constants.ts";
import { classifyLink } from "./fs-linking.ts";

export type InstallSeedResult = {
  target: string;
  action: "seeded" | "unchanged" | "deferred" | "skipped";
};

type SectionSeedRule = {
  legacyPaths: (agentDir: string) => readonly string[];
  convert: (document: JsonData) => LegacyConversion;
};

export type SectionSeed = {
  sourceRelative: string;
  section: string;
  value: SettingsValue;
  rule: SectionSeedRule;
};

type InstallerLink = { path: string; identity: Stats };

type LegacyState = { userFiles: string[]; installerLinks: InstallerLink[]; migrated: boolean };

const MIGRATED_SUFFIX = ".migrated";

const SECTION_SEED_RULES: ReadonlyMap<string, SectionSeedRule> = new Map<string, SectionSeedRule>([
  [
    CODEX_SETTINGS_SECTION,
    {
      legacyPaths: (agentDir: string) => [getCodexConversionConfigPath(agentDir)],
      convert: convertLegacyCodexConversionDocument,
    },
  ],
  [UI_SETTINGS_SECTION, { legacyPaths: legacyConfigPaths, convert: settingsObjectConversion }],
]);

function settingsObjectConversion(document: JsonData): LegacyConversion {
  return isJsonObject(document)
    ? { kind: "converted", value: document }
    : { kind: "rejected", reason: "it is not a settings object" };
}

export function sectionSeedTarget(agentDir: string, section: string): string {
  return chocoPiSectionLocation(agentDir, section);
}

async function readSeedSource(source: string): Promise<JsonData> {
  try {
    return parseJsonValue(await readFile(source, "utf8"));
  } catch (error) {
    throw new Error(`${source} does not contain valid JSON`, { cause: error });
  }
}

export async function prepareSectionSeeds(root: string): Promise<SectionSeed[]> {
  const seeds: SectionSeed[] = [];
  for (const [sourceRelative, section] of PROFILE_SEEDS) {
    const rule = SECTION_SEED_RULES.get(section);
    if (rule === undefined) throw new Error(`no seed rule for ${CHOCO_PI_SETTINGS_KEY}.${section}`);
    const source = path.resolve(root, sourceRelative);
    const conversion = rule.convert(await readSeedSource(source));
    if (conversion.kind === "rejected") {
      throw new Error(
        `${source} is not a valid ${CHOCO_PI_SETTINGS_KEY}.${section} document: ${conversion.reason}`,
      );
    }
    seeds.push({ sourceRelative, section, value: conversion.value, rule });
  }
  return seeds;
}

async function lstatIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function isInstallerLinkState(state: string): boolean {
  return state === "current" || state === "legacy";
}

async function legacyState(
  root: string,
  agentDir: string,
  seed: SectionSeed,
): Promise<LegacyState> {
  const state: LegacyState = { userFiles: [], installerLinks: [], migrated: false };
  for (const legacyPath of seed.rule.legacyPaths(agentDir)) {
    if ((await lstatIfPresent(`${legacyPath}${MIGRATED_SUFFIX}`)) !== undefined)
      state.migrated = true;
    const identity = await lstatIfPresent(legacyPath);
    if (identity === undefined) continue;
    const link = await classifyLink(root, seed.sourceRelative, legacyPath);
    if (isInstallerLinkState(link)) state.installerLinks.push({ path: legacyPath, identity });
    else if (link !== "absent") state.userFiles.push(legacyPath);
  }
  return state;
}

async function isUnchangedInstallerLink(
  root: string,
  sourceRelative: string,
  link: InstallerLink,
): Promise<boolean> {
  const current = await lstatIfPresent(link.path);
  if (current === undefined || !current.isSymbolicLink()) return false;
  if (current.dev !== link.identity.dev || current.ino !== link.identity.ino) return false;
  return isInstallerLinkState(await classifyLink(root, sourceRelative, link.path));
}

async function removeInstallerLinks(
  root: string,
  seed: SectionSeed,
  links: readonly InstallerLink[],
  warnings: string[],
): Promise<void> {
  for (const link of links) {
    if (await isUnchangedInstallerLink(root, seed.sourceRelative, link)) {
      await unlink(link.path);
    } else if ((await lstatIfPresent(link.path)) !== undefined) {
      warnings.push(`${link.path} changed while setup ran, so it was left in place`);
    }
  }
}

async function seedDeferredByUserFiles(agentDir: string, section: string): Promise<boolean> {
  const current = await readChocoPiSectionResult(agentDir, section);
  if (current.kind === "invalid") throw new Error(current.diagnostic);
  return current.kind === "absent";
}

export async function installSectionSeed(
  root: string,
  agentDir: string,
  seed: SectionSeed,
  warnings: string[],
): Promise<InstallSeedResult> {
  const target = sectionSeedTarget(agentDir, seed.section);
  try {
    const legacy = await legacyState(root, agentDir, seed);
    if (legacy.userFiles.length > 0) {
      const deferred = await seedDeferredByUserFiles(agentDir, seed.section);
      return { target, action: deferred ? "deferred" : "unchanged" };
    }
    if (legacy.installerLinks.length === 0 && legacy.migrated)
      return { target, action: "unchanged" };
    let seeded = false;
    await updateChocoPiSection(agentDir, seed.section, (current) => {
      if (current !== undefined) return current;
      seeded = true;
      return seed.value;
    });
    await removeInstallerLinks(root, seed, legacy.installerLinks, warnings);
    return { target, action: seeded ? "seeded" : "unchanged" };
  } catch (error) {
    warnings.push(`${target} was not seeded: ${errorMessage(error)}`);
    return { target, action: "skipped" };
  }
}
