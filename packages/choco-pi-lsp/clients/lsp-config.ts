import {
  isBoolean,
  isFiniteNumber,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";
import { logExtension } from "./extension-log.ts";
import { notifyUserDegradation } from "./user-notify.ts";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  assignFlagConfigSection,
  ensureConfigSection,
  type LensFlagSpec,
  type MutableConfigDictionary,
  flagConfigSectionKeys,
  flagValueFromConfig,
  getLensFlagSpec,
  GLOBAL_NON_FLAG_CONFIG_SECTIONS,
  LENS_FLAGS,
  readFlagConfigValue,
} from "./lsp-flag-registry.ts";
import { findNestedProjectMutationValue, type PiLensProjectConfig } from "./project-lsp-config.ts";
import { typeAcquisitionEnabledFromConfig } from "./lsp/typescript-config.ts";

export type PiLensFormatMode = "deferred" | "immediate";

export interface PiLensToggleConfig {
  enabled?: boolean;
}

export interface PiLensGlobalConfig {
  ignore?: string[];
  dispatch?: {
    runnerTimeoutFloorMs?: number;
  };
  widget?: {
    visible?: boolean;
  };
  lens?: PiLensToggleConfig;
  lsp?: PiLensToggleConfig;
  warmup?: PiLensToggleConfig;
  typeAcquisition?: PiLensToggleConfig;
  tests?: PiLensToggleConfig;
  delta?: PiLensToggleConfig;
  guard?: PiLensToggleConfig;
  opengrep?: PiLensToggleConfig;
  readGuard?: PiLensToggleConfig;
  format?: {
    enabled?: boolean;
    mode?: PiLensFormatMode;
  };
  autofix?: {
    enabled?: boolean;
  };
  actionableWarnings?: {
    enabled?: boolean;
    includeLspCodeActions?: boolean;
    deltaOnly?: boolean;
    autoFix?: {
      enabled?: boolean;
      maxFixes?: number;
    };
  };
  contextInjection?: {
    enabled?: boolean;
  };
  turnSummary?: {
    enabled?: boolean;
  };
}

export function getPiLensGlobalConfigPath(homeDir = os.homedir()): string {
  const override = process.env.CHOCO_PI_LSP_CONFIG_PATH;
  if (override) return path.resolve(override);
  return path.join(homeDir, ".choco-pi-lsp", "config.json");
}

const warnedInvalidGlobalConfigs = new Set<string>();

function warnInvalidGlobalConfigOnce(configPath: string, reason: string): void {
  const key = `${configPath}:${reason}`;
  if (warnedInvalidGlobalConfigs.has(key)) return;
  warnedInvalidGlobalConfigs.add(key);
  const message = `ignoring invalid global config ${configPath}: ${reason}`;
  logExtension({
    subsystem: "lens-config",
    level: "warn",
    message,
    metadata: { configPath, reason },
  });
  notifyUserDegradation(`choco-pi-lsp: ${message}`);
}

export function resetGlobalConfigWarnCache(): void {
  warnedInvalidGlobalConfigs.clear();
}

const runtimeFlagOverrides = new Map<string, boolean | string>();

export function setRuntimeLensFlagOverride(
  name: string,
  value: boolean | string | undefined,
): void {
  if (value === undefined) runtimeFlagOverrides.delete(name);
  else runtimeFlagOverrides.set(name, value);
}

export function getRuntimeLensFlagOverride(name: string): boolean | string | undefined {
  return runtimeFlagOverrides.get(name);
}

function configDocumentFromText(text: string): Record<string, LspDictionaryValue> {
  const parsed: LspBoundaryValue = JSON.parse(text);
  return asConfigObject(parsed) ?? {};
}

function readConfigDocument(configPath: string): Record<string, LspDictionaryValue> {
  try {
    return configDocumentFromText(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return {};
  }
}

async function readConfigDocumentAsync(
  configPath: string,
): Promise<Record<string, LspDictionaryValue>> {
  try {
    return configDocumentFromText(await fsPromises.readFile(configPath, "utf-8"));
  } catch {
    return {};
  }
}

function assignConfigKey(
  raw: Record<string, LspDictionaryValue>,
  configKey: string,
  value: boolean,
): void {
  const segments = configKey.split(".");
  let target: MutableConfigDictionary = raw;
  for (const segment of segments.slice(0, -1)) {
    const existing = asConfigObject(target[segment]);
    if (existing) {
      target = existing;
    } else {
      const next: Record<string, LspDictionaryValue> = {};
      target[segment] = next;
      target = next;
    }
  }
  target[segments[segments.length - 1]] = value;
}

function serializeConfigDocument(raw: Record<string, LspDictionaryValue>): string {
  return `${JSON.stringify(raw, null, 2)}\n`;
}

export function persistPiLensGlobalConfigKey(
  configKey: string,
  value: boolean,
  configPath = getPiLensGlobalConfigPath(),
): boolean {
  try {
    const raw = readConfigDocument(configPath);
    assignConfigKey(raw, configKey, value);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, serializeConfigDocument(raw), "utf-8");
    return true;
  } catch {
    return false;
  }
}

export async function persistPiLensGlobalConfigKeyAsync(
  configKey: string,
  value: boolean,
  configPath = getPiLensGlobalConfigPath(),
): Promise<boolean> {
  try {
    const raw = await readConfigDocumentAsync(configPath);
    assignConfigKey(raw, configKey, value);
    await fsPromises.mkdir(path.dirname(configPath), { recursive: true });
    await fsPromises.writeFile(configPath, serializeConfigDocument(raw), "utf-8");
    return true;
  } catch {
    return false;
  }
}

function asConfigObject(value: LspBoundaryValue): Record<string, LspDictionaryValue> | undefined {
  if (!value || !isObjectRecord(value) || Array.isArray(value)) return undefined;
  return value;
}

type ConfigWarning = (reason: string) => void;

function parseIgnorePatterns(raw: MutableConfigDictionary, config: MutableConfigDictionary): void {
  const ignore = Array.isArray(raw.ignore) ? raw.ignore.filter((p) => isString(p)) : undefined;
  if (ignore && ignore.length > 0) config.ignore = ignore;
}

function parseDispatchSection(
  raw: MutableConfigDictionary,
  config: MutableConfigDictionary,
  warnInvalid: ConfigWarning,
): void {
  const dispatch = asConfigObject(raw.dispatch);
  if (!dispatch) return;
  const floor = dispatch.runnerTimeoutFloorMs;
  if (isFiniteNumber(floor) && Number.isFinite(floor) && floor > 0) {
    config.dispatch = { runnerTimeoutFloorMs: floor };
    return;
  }
  if ("runnerTimeoutFloorMs" in dispatch) {
    warnInvalid("dispatch.runnerTimeoutFloorMs must be a positive finite number");
  }
  config.dispatch = { runnerTimeoutFloorMs: undefined };
}

function parseBooleanSection(
  raw: MutableConfigDictionary,
  config: MutableConfigDictionary,
  section: { name: "typeAcquisition" | "widget"; field: "enabled" | "visible" },
  warnInvalid: ConfigWarning,
): void {
  const source = asConfigObject(raw[section.name]);
  if (!source) return;
  const value = source[section.field];
  if (isBoolean(value)) {
    config[section.name] = { [section.field]: value };
    return;
  }
  if (section.field in source) {
    warnInvalid(`${section.name}.${section.field} must be a boolean`);
  }
  config[section.name] = { [section.field]: undefined };
}

function parseAutoFixMaxFixes(
  raw: MutableConfigDictionary,
  config: MutableConfigDictionary,
  warnInvalid: ConfigWarning,
): void {
  const autoFix = asConfigObject(asConfigObject(raw.actionableWarnings)?.autoFix);
  if (!autoFix || !("maxFixes" in autoFix)) return;
  const maxFixes = autoFix.maxFixes;
  if (isFiniteNumber(maxFixes) && Number.isFinite(maxFixes) && maxFixes >= 0) {
    const warnings = ensureConfigSection(config, "actionableWarnings");
    ensureConfigSection(warnings, "autoFix").maxFixes = Math.floor(maxFixes);
    return;
  }
  warnInvalid("actionableWarnings.autoFix.maxFixes must be a non-negative finite number");
}

function parseFormatMode(
  raw: MutableConfigDictionary,
  config: MutableConfigDictionary,
  warnInvalid: ConfigWarning,
): void {
  const format = asConfigObject(raw.format);
  if (!format) return;
  const formatSection = ensureConfigSection(config, "format");
  if (format.mode === "immediate" || format.mode === "deferred") {
    formatSection.mode = format.mode;
    return;
  }
  if ("mode" in format) {
    warnInvalid('format.mode must be "immediate" or "deferred"');
  }
  formatSection.mode = undefined;
}

function warnUnknownGlobalConfigKeys(
  raw: MutableConfigDictionary,
  warnInvalid: ConfigWarning,
): void {
  const knownGlobalConfigKeys = new Set<string>([
    ...flagConfigSectionKeys(LENS_FLAGS),
    ...GLOBAL_NON_FLAG_CONFIG_SECTIONS,
  ]);
  for (const key of Object.keys(raw)) {
    if (!knownGlobalConfigKeys.has(key)) {
      warnInvalid(
        `unknown key "${key}" is not a recognized choco-pi-lsp setting (check for a typo); ignored`,
      );
    }
  }
}

function parsePiLensGlobalConfig(
  parsed: LspBoundaryValue,
  configPath: string,
): PiLensGlobalConfig | undefined {
  if (!parsed || !isObjectRecord(parsed)) return undefined;

  const raw = parsed;
  const warnInvalid: ConfigWarning = (reason) => {
    warnInvalidGlobalConfigOnce(configPath, reason);
  };

  const config: MutableConfigDictionary = {};

  for (const spec of LENS_FLAGS) {
    if (spec.readGlobal) continue;
    assignFlagConfigSection(raw, config, spec.configKey, warnInvalid);
  }

  parseIgnorePatterns(raw, config);
  parseDispatchSection(raw, config, warnInvalid);
  parseBooleanSection(raw, config, { name: "typeAcquisition", field: "enabled" }, warnInvalid);
  parseAutoFixMaxFixes(raw, config, warnInvalid);
  parseBooleanSection(raw, config, { name: "widget", field: "visible" }, warnInvalid);
  parseFormatMode(raw, config, warnInvalid);
  warnUnknownGlobalConfigKeys(raw, warnInvalid);

  return config;
}

export function loadPiLensGlobalConfig(
  configPath = getPiLensGlobalConfigPath(),
): PiLensGlobalConfig | undefined {
  try {
    const parsed: LspBoundaryValue = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    return parsePiLensGlobalConfig(parsed, configPath);
  } catch {
    return undefined;
  }
}

export async function readPiLensGlobalConfigAsync(
  configPath = getPiLensGlobalConfigPath(),
): Promise<PiLensGlobalConfig | undefined> {
  try {
    const parsed: LspBoundaryValue = JSON.parse(await fsPromises.readFile(configPath, "utf-8"));
    return parsePiLensGlobalConfig(parsed, configPath);
  } catch {
    return undefined;
  }
}

const asyncGlobalConfigCache = new Map<string, Promise<PiLensGlobalConfig | undefined>>();

function parsePiLensGlobalConfigContents(
  contents: string,
  configPath: string,
): PiLensGlobalConfig | undefined {
  try {
    const parsed: LspBoundaryValue = JSON.parse(contents);
    return parsePiLensGlobalConfig(parsed, configPath);
  } catch (error) {
    throw new Error(`Could not parse choco-pi-lsp config at ${configPath}`, { cause: error });
  }
}

export function loadPiLensGlobalConfigAsync(
  configPath = getPiLensGlobalConfigPath(),
): Promise<PiLensGlobalConfig | undefined> {
  const resolvedPath = path.resolve(configPath);
  let pending = asyncGlobalConfigCache.get(resolvedPath);
  if (!pending) {
    pending = fsPromises
      .readFile(resolvedPath, "utf-8")
      .then((contents) => parsePiLensGlobalConfigContents(contents, resolvedPath))
      .catch(() => {
        asyncGlobalConfigCache.delete(resolvedPath);
        return undefined;
      });
    asyncGlobalConfigCache.set(resolvedPath, pending);
  }
  return pending;
}

export function resetAsyncGlobalConfigCache(): void {
  asyncGlobalConfigCache.clear();
}

export async function loadGlobalIgnorePatterns(
  configPath = getPiLensGlobalConfigPath(),
): Promise<string[]> {
  try {
    const parsed: LspBoundaryValue = JSON.parse(await fsPromises.readFile(configPath, "utf-8"));
    return parsePiLensGlobalConfig(parsed, configPath)?.ignore ?? [];
  } catch {
    return [];
  }
}

export async function getGlobalWidgetDefaultVisible(configPath?: string): Promise<boolean> {
  return (await readPiLensGlobalConfigAsync(configPath))?.widget?.visible !== false;
}

export function getGlobalActionableWarningMaxFixes(configPath?: string): number | undefined {
  return loadPiLensGlobalConfig(configPath)?.actionableWarnings?.autoFix?.maxFixes;
}

export async function getGlobalActionableWarningMaxFixesAsync(
  configPath?: string,
): Promise<number | undefined> {
  return (await readPiLensGlobalConfigAsync(configPath))?.actionableWarnings?.autoFix?.maxFixes;
}

export async function isAutomaticTypeAcquisitionEnabledAsync(
  configPath?: string,
): Promise<boolean> {
  if (process.env.CHOCO_PI_LSP_TYPE_ACQUISITION === "1") return true;
  return typeAcquisitionEnabledFromConfig(await loadPiLensGlobalConfigAsync(configPath));
}

export type PiLensFlagSource =
  | "runtime"
  | "env"
  | "cli"
  | "project"
  | `nested-project:${string}`
  | "global"
  | "default";

export interface ResolvedPiLensFlag {
  value: boolean | string | undefined;
  source: PiLensFlagSource;
}

function resolveProjectScopedFlag(
  spec: LensFlagSpec,
  projectConfig: PiLensProjectConfig | undefined,
  editedFilePath: string | undefined,
  projectRoot: string | undefined,
): ResolvedPiLensFlag | undefined {
  const nested =
    editedFilePath && projectRoot
      ? findNestedProjectMutationValue(spec, editedFilePath, projectRoot)
      : undefined;
  if (nested && projectRoot) {
    return {
      value: flagValueFromConfig(spec, nested.value),
      source:
        path.resolve(nested.dir) === path.resolve(projectRoot)
          ? "project"
          : (`nested-project:${nested.dir}` as const),
    };
  }
  const projectValue = readFlagConfigValue(projectConfig, spec.configKey);
  if (projectValue === undefined) return undefined;
  return { value: flagValueFromConfig(spec, projectValue), source: "project" };
}

export function resolvePiLensFlagWithSource(
  name: string,
  value: boolean | string | undefined,
  config: PiLensGlobalConfig | undefined,
  projectConfig?: PiLensProjectConfig,
  editedFilePath?: string,
  projectRoot?: string,
): ResolvedPiLensFlag {
  const runtimeOverride = runtimeFlagOverrides.get(name);
  if (runtimeOverride !== undefined) {
    return { value: runtimeOverride, source: "runtime" };
  }
  const spec = getLensFlagSpec(name);
  if (spec?.env && process.env[spec.env] === "1") {
    return { value: true, source: "env" };
  }
  if (value) return { value, source: "cli" };
  if (!spec) return { value, source: "default" };

  if (spec.scope === "project") {
    const projectFlag = resolveProjectScopedFlag(spec, projectConfig, editedFilePath, projectRoot);
    if (projectFlag) return projectFlag;
  }

  const globalValue = spec.readGlobal
    ? spec.readGlobal(config ?? {})
    : readFlagConfigValue(config, spec.configKey);
  if (globalValue !== undefined) {
    return { value: flagValueFromConfig(spec, globalValue), source: "global" };
  }

  return { value: spec.default, source: "default" };
}

export function resolvePiLensFlag(
  name: string,
  value: boolean | string | undefined,
  config: PiLensGlobalConfig | undefined,
  projectConfig?: PiLensProjectConfig,
  editedFilePath?: string,
  projectRoot?: string,
): boolean | string | undefined {
  return resolvePiLensFlagWithSource(
    name,
    value,
    config,
    projectConfig,
    editedFilePath,
    projectRoot,
  ).value;
}
