import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  agentSettingsPath,
  readAgentSettings,
  updateAgentSettings,
  type SettingsObject,
} from "@choco-pi/shared/agent-settings";
import {
  isJsonData,
  isJsonObject,
  parseJsonValue,
  type JsonData,
  type JsonObject,
} from "@choco-pi/shared/json";
import { errorCode } from "@choco-pi/shared/value-guards";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";

export const SETTINGS_SEED_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "profile",
  "standalone",
  "settings.seed.json",
);

function seedEntry<Value>(value: Schema<Value>) {
  return opt(obj({ since: int({ minimum: 1 }), value }));
}

const SeedFileSchema = obj({
  version: int({ minimum: 1 }),
  settings: obj({
    theme: seedEntry(str({ minLength: 1 })),
    fullscreenExitOutput: seedEntry(oneOf(["transcript", "resume-hint"])),
    fuzzyFileMentions: seedEntry(bool()),
    cacheWarming: seedEntry(oneOf(["off", "streaming", "idle"])),
    quietStartup: seedEntry(union([bool(), lit("header")])),
    terminal: seedEntry(
      obj({
        showImages: opt(bool()),
        imageWidthCells: opt(int({ minimum: 1 })),
        clearOnShrink: opt(bool()),
        showTerminalProgress: opt(bool()),
      }),
    ),
  }),
});
const isSeedFile = compile(SeedFileSchema).check;
export type SettingsSeed = Static<typeof SeedFileSchema>;

const SeedStateSchema = obj({
  schema: lit(1),
  version: int({ minimum: 0 }),
  seeded: arr(str()),
  values: opt(map(unknown())),
});
const isSeedState = compile(SeedStateSchema).check;
type SeedState = { schema: 1; version: number; seeded: string[]; values: JsonObject };

export function settingsSeedProblems(seed: SettingsSeed): string[] {
  const problems: string[] = [];
  for (const [key, entry] of Object.entries(seed.settings)) {
    if (entry !== undefined && entry.since > seed.version)
      problems.push(`${key} is new in ${entry.since}, after seed version ${seed.version}`);
  }
  return problems;
}

export function parseSettingsSeed(text: string, origin: string): SettingsSeed {
  let parsed: JsonData;
  try {
    parsed = parseJsonValue(text);
  } catch (error) {
    throw new Error(`${origin} is not valid JSON`, { cause: error });
  }
  if (!isSeedFile(parsed)) throw new Error(`${origin} does not match the settings seed schema`);
  const problems = settingsSeedProblems(parsed);
  if (problems.length > 0) throw new Error(`${origin} is invalid: ${problems.join("; ")}`);
  return parsed;
}

export async function readSettingsSeed(file = SETTINGS_SEED_FILE): Promise<SettingsSeed> {
  return parseSettingsSeed(await readFile(file, "utf8"), file);
}

export function seedStatePath(agentDir: string): string {
  return path.join(agentDir, "choco-pi", "settings-seed.json");
}

export async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function readSeedState(file: string): Promise<SeedState | null> {
  const text = await readOptional(file);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = parseJsonValue(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON`, { cause: error });
  }
  if (!isSeedState(parsed))
    throw new Error(`${file} does not match the settings seed state schema`);
  const values = parsed.values ?? {};
  if (!isJsonObject(values)) throw new Error(`${file} holds seeded values that are not JSON data`);
  return { schema: 1, version: parsed.version, seeded: parsed.seeded, values };
}

export async function writeTextAtomically(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.seed.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function jsonText(value: JsonData): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function seededValues(
  agentDir: string,
  seed: SettingsSeed,
): Promise<Map<string, JsonData>> {
  const state = await readSeedState(seedStatePath(agentDir));
  const values = new Map<string, JsonData>();
  if (state === null) return values;
  for (const key of state.seeded) {
    const value = Object.hasOwn(state.values, key)
      ? state.values[key]
      : seedEntries(seed).find(([name]) => name === key)?.[1];
    if (value !== undefined) values.set(key, value);
  }
  return values;
}

function seedEntries(seed: SettingsSeed): [key: string, value: JsonData, since: number][] {
  return Object.entries(seed.settings).flatMap(([key, entry]) => {
    if (entry === undefined) return [];
    if (!isJsonData(entry.value)) throw new TypeError(`seed value for ${key} is not JSON data`);
    return [[key, entry.value, entry.since]];
  });
}

export type SeedResult = {
  added: string[];
  firstSeed: boolean;
  statePath: string;
};

async function currentAgentSettings(agentDir: string): Promise<SettingsObject> {
  const read = await readAgentSettings(agentDir);
  if (read.kind === "invalid") {
    throw new Error(`${agentSettingsPath(agentDir)} does not contain valid JSON: ${read.reason}`);
  }
  return read.kind === "ok" ? read.document : {};
}

export async function applySettingsSeed(agentDir: string, seed: SettingsSeed): Promise<SeedResult> {
  const statePath = seedStatePath(agentDir);
  const state = await readSeedState(statePath);
  const appliedVersion = state?.version ?? 0;
  const seeded = new Set(state?.seeded ?? []);
  const current = await currentAgentSettings(agentDir);
  const claimed = seedEntries(seed).filter(
    ([key, , since]) => since > appliedVersion && !seeded.has(key) && !Object.hasOwn(current, key),
  );
  for (const [key] of claimed) seeded.add(key);
  const version = Math.max(appliedVersion, seed.version);
  if (state === null || version !== state.version || claimed.length > 0) {
    const values: JsonObject = { ...state?.values };
    for (const [key, value] of claimed) values[key] = value;
    const next: SeedState = { schema: 1, version, seeded: [...seeded], values };
    await writeTextAtomically(statePath, jsonText(next));
  }
  let added: string[] = [];
  if (claimed.length > 0) {
    await updateAgentSettings(agentDir, (settings) => {
      const absent = claimed.filter(([key]) => !Object.hasOwn(settings, key));
      added = absent.map(([key]) => key);
      return { ...settings, ...Object.fromEntries(absent.map(([key, value]) => [key, value])) };
    });
  }
  return { added, firstSeed: state === null, statePath };
}
