import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  agentSettingsPath,
  announceLegacyProjectFile,
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  migrateLegacySettings,
  patchChocoPiSection,
  readChocoPiSectionResult,
  type LegacyConversion,
  type LegacyProjectNoticeDelivery,
  type LegacyProjectNoticeOutcome,
  type SettingsObject,
  type SettingsPatch,
  type SettingsValue,
} from "@choco-pi/shared/agent-settings";
import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { bool, compile, int, oneOf, str } from "@earendil-works/pi-schema";
import { NO_FALLBACK } from "./agent-types.ts";
import { pathExists, readTextIfExists } from "./fs-async.ts";
import { MAX_CONCURRENT_SANITY_CAP, SUBAGENT_DEPTH_CEILING } from "./limits.ts";
import type { AgentMentionMode, JoinMode, WidgetMode } from "./types.ts";

export interface SubagentsSettings {
  maxConcurrent?: number;
  defaultMaxTurns?: number;
  graceTurns?: number;
  defaultJoinMode?: JoinMode;
  schedulingEnabled?: boolean;
  scopeModels?: boolean;
  strictAgentFiles?: boolean;
  requireExplicitModel?: boolean;
  disableDefaultAgents?: boolean;
  fleetView?: boolean;
  agentMentions?: AgentMentionMode;
  rememberAgents?: boolean;
  widgetMode?: WidgetMode;
  outputTranscript?: boolean;
  worktreeIsolation?: boolean;
  maxSubagentDepth?: number;
  fallbackSubagent?: string;
}

export interface SettingsAppliers {
  setMaxConcurrent: (n: number) => void;
  setDefaultMaxTurns: (n: number) => void;
  setGraceTurns: (n: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setSchedulingEnabled: (b: boolean) => void;
  setScopeModels: (enabled: boolean) => void;
  setStrictAgentFiles: (b: boolean) => void;
  setRequireExplicitModel: (b: boolean) => void;
  setDisableDefaultAgents: (b: boolean) => void;
  setFleetView: (b: boolean) => void;
  setAgentMentions: (mode: AgentMentionMode) => void;
  setRememberAgents: (b: boolean) => void;
  setWidgetMode: (mode: WidgetMode) => void;
  setOutputTranscript: (b: boolean) => void;
  setWorktreeIsolation: (b: boolean) => void;
  setMaxSubagentDepth: (n: number) => void;
  setFallbackSubagent: (v: string | undefined) => void;
}

export type SettingsEventPayload =
  | { settings: SubagentsSettings }
  | { settings: SubagentsSettings; persisted: boolean };

export type SettingsEmit = (event: string, payload: SettingsEventPayload) => void;

export const MAX_TURNS_CEILING = 10_000;
export const GRACE_TURNS_CEILING = 1_000;

export type SubagentSettingKey = keyof SubagentsSettings;

type SettingDecoders = {
  readonly [Key in SubagentSettingKey]: (value: SettingsValue) => SubagentsSettings[Key];
};

interface DecodedSettings {
  readonly settings: SubagentsSettings;
  readonly rejected: readonly string[];
  readonly unknown: readonly string[];
}

type AgentDirSettingsFile =
  | { kind: "absent" }
  | { kind: "defaults"; settings: SubagentsSettings }
  | { kind: "user" };

const JOIN_MODES = ["async", "group", "smart"] as const satisfies readonly JoinMode[];
const WIDGET_MODES = ["all", "background", "off"] as const satisfies readonly WidgetMode[];
const AGENT_MENTION_MODES = [
  "model",
  "direct",
  "off",
] as const satisfies readonly AgentMentionMode[];

const isFlag = compile(bool()).check;
const isJoinMode = compile(oneOf(JOIN_MODES)).check;
const isWidgetMode = compile(oneOf(WIDGET_MODES)).check;
const isAgentMentionMode = compile(oneOf(AGENT_MENTION_MODES)).check;
const isFallbackName = compile(str({ pattern: "\\S" })).check;

function accepted<Value>(
  check: (value: SettingsValue) => value is SettingsValue & Value,
): (value: SettingsValue) => Value | undefined {
  return (value) => (check(value) ? value : undefined);
}

function boundedInteger(
  minimum: number,
  maximum: number,
): (value: SettingsValue) => number | undefined {
  return accepted(compile(int({ minimum, maximum })).check);
}

function decodeAgentMentions(value: SettingsValue): AgentMentionMode | undefined {
  if (value === true) return "model";
  if (value === false) return "off";
  return isAgentMentionMode(value) ? value : undefined;
}

function decodeFallbackSubagent(value: SettingsValue): string | undefined {
  if (value === false) return NO_FALLBACK;
  return isFallbackName(value) ? value.trim() : undefined;
}

const SETTING_DECODERS: SettingDecoders = {
  maxConcurrent: boundedInteger(0, MAX_CONCURRENT_SANITY_CAP),
  defaultMaxTurns: boundedInteger(0, MAX_TURNS_CEILING),
  graceTurns: boundedInteger(1, GRACE_TURNS_CEILING),
  maxSubagentDepth: boundedInteger(0, SUBAGENT_DEPTH_CEILING),
  defaultJoinMode: accepted(isJoinMode),
  schedulingEnabled: accepted(isFlag),
  scopeModels: accepted(isFlag),
  strictAgentFiles: accepted(isFlag),
  requireExplicitModel: accepted(isFlag),
  disableDefaultAgents: accepted(isFlag),
  fleetView: accepted(isFlag),
  agentMentions: decodeAgentMentions,
  rememberAgents: accepted(isFlag),
  widgetMode: accepted(isWidgetMode),
  outputTranscript: accepted(isFlag),
  worktreeIsolation: accepted(isFlag),
  fallbackSubagent: decodeFallbackSubagent,
};

function isSettingKey(key: string): key is SubagentSettingKey {
  return Object.hasOwn(SETTING_DECODERS, key);
}

const SETTING_KEYS: readonly SubagentSettingKey[] =
  Object.keys(SETTING_DECODERS).filter(isSettingKey);

function decodeSetting<Key extends SubagentSettingKey>(
  settings: Pick<SubagentsSettings, Key>,
  key: Key,
  value: SettingsValue,
): boolean {
  const decoded = SETTING_DECODERS[key](value);
  if (decoded === undefined) return false;
  settings[key] = decoded;
  return true;
}

function decodeSettingsObject(fields: SettingsObject): DecodedSettings {
  const settings: SubagentsSettings = {};
  const rejected: string[] = [];
  for (const key of SETTING_KEYS) {
    const value = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (value !== undefined && !decodeSetting(settings, key, value)) rejected.push(key);
  }
  const unknown = Object.keys(fields).filter((key) => !isSettingKey(key));
  return { settings, rejected, unknown };
}

export function sanitizeSettings(raw: SettingsValue): SubagentsSettings {
  const fields = jsonObjectOf(raw);
  return fields === undefined ? {} : decodeSettingsObject(fields).settings;
}

export const SUBAGENTS_SETTINGS_SECTION = "subagents";

const SETTINGS_LABEL = "subagents";

const SETTINGS_FILE_NAME = "subagents.json";

const BUNDLED_DEFAULTS_PATH = fileURLToPath(
  new URL(`../../../profile/${SETTINGS_FILE_NAME}`, import.meta.url),
);

export function legacyGlobalSettingsPath(agentDir: string): string {
  return join(agentDir, SETTINGS_FILE_NAME);
}

export function legacyProjectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", SETTINGS_FILE_NAME);
}

function warn(message: string): void {
  console.warn(`[choco-pi-subagents] ${message}`);
}

function settingsDocument(settings: SubagentsSettings): SettingsObject {
  const document: SettingsObject = {};
  for (const key of SETTING_KEYS) {
    const value = settings[key];
    if (value !== undefined) document[key] = value;
  }
  return document;
}

function parseSettingsFileText(text: string): SettingsValue {
  return parseJsonValue(text.startsWith("\uFEFF") ? text.slice(1) : text);
}

function settingsFromText(text: string): SubagentsSettings | undefined {
  let parsed: SettingsValue;
  try {
    parsed = parseSettingsFileText(text);
  } catch {
    return undefined;
  }
  const fields = jsonObjectOf(parsed);
  return fields === undefined ? undefined : decodeSettingsObject(fields).settings;
}

async function readSettingsFile(path: string): Promise<SubagentsSettings> {
  try {
    const text = await readTextIfExists(path);
    return text === undefined ? {} : sanitizeSettings(parseSettingsFileText(text));
  } catch (error) {
    warn(`Ignoring malformed settings at ${path}: ${errorMessage(error)}`);
    return {};
  }
}

async function readBundledDefaults(): Promise<SubagentsSettings | undefined> {
  try {
    const text = await readTextIfExists(BUNDLED_DEFAULTS_PATH);
    return text === undefined ? undefined : settingsFromText(text);
  } catch {
    return undefined;
  }
}

async function inspectAgentDirSettingsFile(agentDir: string): Promise<AgentDirSettingsFile> {
  const path = legacyGlobalSettingsPath(agentDir);
  let isSymbolicLink: boolean;
  try {
    const stats = await lstat(path);
    if (!stats.isSymbolicLink() && !stats.isFile()) return { kind: "absent" };
    isSymbolicLink = stats.isSymbolicLink();
  } catch {
    return { kind: "absent" };
  }
  if (isSymbolicLink && (await linksToBundledDefaults(path))) {
    return { kind: "defaults", settings: await readSettingsFile(path) };
  }
  const text = await readTextIfExists(path).catch(() => undefined);
  const settings = text === undefined ? undefined : settingsFromText(text);
  if (settings === undefined) return { kind: "user" };
  const bundled = await readBundledDefaults();
  return bundled !== undefined && isDeepStrictEqual(settings, bundled)
    ? { kind: "defaults", settings }
    : { kind: "user" };
}

async function linksToBundledDefaults(link: string): Promise<boolean> {
  try {
    const destination = resolve(dirname(link), await readlink(link));
    if (destination === BUNDLED_DEFAULTS_PATH) return true;
    const [linkTarget, bundledTarget] = await Promise.all([
      realpath(link),
      realpath(BUNDLED_DEFAULTS_PATH),
    ]);
    return linkTarget === bundledTarget;
  } catch {
    return false;
  }
}

async function loadDefaultSettings(agentDir: string): Promise<SubagentsSettings> {
  const file = await inspectAgentDirSettingsFile(agentDir);
  return file.kind === "defaults" ? file.settings : {};
}

async function loadUserSettings(agentDir: string): Promise<SubagentsSettings> {
  const read = await readChocoPiSectionResult(agentDir, SUBAGENTS_SETTINGS_SECTION);
  if (read.kind === "absent") return {};
  if (read.kind === "invalid") {
    warn(`Ignoring unreadable ${read.diagnostic}`);
    return {};
  }
  const location = chocoPiSectionLocation(agentDir, SUBAGENTS_SETTINGS_SECTION);
  const fields = jsonObjectOf(read.value);
  if (fields === undefined) {
    warn(`Ignoring ${location}: it is not a JSON object`);
    return {};
  }
  const decoded = decodeSettingsObject(fields);
  if (decoded.rejected.length > 0) {
    warn(`Ignoring invalid values in ${location}: ${decoded.rejected.join(", ")}`);
  }
  return decoded.settings;
}

function convertLegacySettings(legacy: SettingsValue): LegacyConversion {
  const fields = jsonObjectOf(legacy);
  if (fields === undefined) return { kind: "rejected", reason: "it is not a JSON object" };
  const decoded = decodeSettingsObject(fields);
  return {
    kind: "converted",
    value: settingsDocument(decoded.settings),
    dropped: [...decoded.rejected, ...decoded.unknown],
  };
}

async function migrateUserSettingsFile(agentDir: string): Promise<SubagentsSettings> {
  const file = await inspectAgentDirSettingsFile(agentDir);
  if (file.kind !== "user") return {};
  const legacyPath = legacyGlobalSettingsPath(agentDir);
  const result = await migrateLegacySettings({
    agentDir,
    section: SUBAGENTS_SETTINGS_SECTION,
    legacyPaths: [legacyPath],
    convert: convertLegacySettings,
  });
  const diagnostic = formatLegacyMigrationDiagnostic(result, SETTINGS_LABEL);
  if (diagnostic !== undefined) warn(diagnostic);
  return result.kind === "failed" ? readSettingsFile(legacyPath) : {};
}

export async function loadSettings(agentDir: string = getAgentDir()): Promise<SubagentsSettings> {
  const unmigrated = await migrateUserSettingsFile(agentDir);
  const [defaults, user] = await Promise.all([
    loadDefaultSettings(agentDir),
    loadUserSettings(agentDir),
  ]);
  return { ...defaults, ...unmigrated, ...user };
}

export async function announceLegacyProjectSettings(
  agentDir: string,
  cwd: string,
  delivery: LegacyProjectNoticeDelivery,
): Promise<LegacyProjectNoticeOutcome | undefined> {
  const projectFilePath = legacyProjectSettingsPath(cwd);
  try {
    if (!(await pathExists(projectFilePath))) return undefined;
    return await announceLegacyProjectFile({
      agentDir,
      section: SUBAGENTS_SETTINGS_SECTION,
      label: SETTINGS_LABEL,
      projectFilePath,
      ...delivery,
    });
  } catch (error) {
    warn(`Could not announce that ${projectFilePath} is no longer read: ${errorMessage(error)}`);
    return undefined;
  }
}

function overridePatch(
  changed: readonly SubagentSettingKey[],
  settings: SubagentsSettings,
  defaults: SubagentsSettings,
): SettingsPatch {
  const patch: { [key: string]: SettingsValue | undefined } = {};
  for (const key of changed) {
    const value = settings[key];
    patch[key] = value === defaults[key] ? undefined : value;
  }
  return patch;
}

const saveChains = new Map<string, Promise<boolean>>();

export function saveSettings(
  changed: readonly SubagentSettingKey[],
  settings: SubagentsSettings,
  agentDir: string = getAgentDir(),
): Promise<boolean> {
  const path = agentSettingsPath(agentDir);
  const keys = [...changed];
  const snapshot = { ...settings };
  const write = async (): Promise<boolean> => {
    try {
      const defaults = await loadDefaultSettings(agentDir);
      await patchChocoPiSection(
        agentDir,
        SUBAGENTS_SETTINGS_SECTION,
        overridePatch(keys, snapshot, defaults),
      );
      return true;
    } catch {
      return false;
    }
  };
  const previous = saveChains.get(path);
  const next = previous === undefined ? write() : previous.then(write);
  saveChains.set(path, next);
  void next.then(() => {
    if (saveChains.get(path) === next) saveChains.delete(path);
  });
  return next;
}

function applyRunLimits(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (s.maxConcurrent !== undefined) appliers.setMaxConcurrent(s.maxConcurrent);
  if (s.defaultMaxTurns !== undefined) appliers.setDefaultMaxTurns(s.defaultMaxTurns);
  if (s.graceTurns !== undefined) appliers.setGraceTurns(s.graceTurns);
  if (s.maxSubagentDepth !== undefined) appliers.setMaxSubagentDepth(s.maxSubagentDepth);
  if (s.fallbackSubagent !== undefined) appliers.setFallbackSubagent(s.fallbackSubagent);
  if (s.defaultJoinMode) appliers.setDefaultJoinMode(s.defaultJoinMode);
}

function applyFeatureToggles(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (s.schedulingEnabled !== undefined) appliers.setSchedulingEnabled(s.schedulingEnabled);
  if (s.scopeModels !== undefined) appliers.setScopeModels(s.scopeModels);
  if (s.strictAgentFiles !== undefined) appliers.setStrictAgentFiles(s.strictAgentFiles);
  if (s.requireExplicitModel !== undefined)
    appliers.setRequireExplicitModel(s.requireExplicitModel);
  if (s.disableDefaultAgents !== undefined)
    appliers.setDisableDefaultAgents(s.disableDefaultAgents);
  if (s.fleetView !== undefined) appliers.setFleetView(s.fleetView);
  if (s.agentMentions) appliers.setAgentMentions(s.agentMentions);
  if (s.rememberAgents !== undefined) appliers.setRememberAgents(s.rememberAgents);
  if (s.widgetMode) appliers.setWidgetMode(s.widgetMode);
  if (s.outputTranscript !== undefined) appliers.setOutputTranscript(s.outputTranscript);
  if (s.worktreeIsolation !== undefined) appliers.setWorktreeIsolation(s.worktreeIsolation);
}

export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
  applyRunLimits(s, appliers);
  applyFeatureToggles(s, appliers);
}

export function persistToastFor(
  successMsg: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMsg, level: "info" }
    : { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
}

export function applyAndEmitLoaded(
  settings: SubagentsSettings,
  appliers: SettingsAppliers,
  emit: SettingsEmit,
): SubagentsSettings {
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

export async function saveAndEmitChanged(
  changed: SubagentSettingKey,
  snapshot: SubagentsSettings,
  successMsg: string,
  emit: SettingsEmit,
  agentDir: string = getAgentDir(),
): Promise<{ message: string; level: "info" | "warning" }> {
  const persisted = await saveSettings([changed], snapshot, agentDir);
  emit("subagents:settings_changed", { settings: snapshot, persisted });
  return persistToastFor(successMsg, persisted);
}
