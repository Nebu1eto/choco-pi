import path from "node:path";

import { updateAgentSettings, type SettingsObject } from "@choco-pi/shared/agent-settings";
import {
  cloneJsonData,
  isJsonObject,
  jsonObjectOf,
  parseJsonValue,
  type JsonData,
  type JsonObject,
} from "@choco-pi/shared/json";
import { isString } from "@choco-pi/shared/value-guards";
import {
  arr,
  bool,
  compile,
  equal,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";

import {
  AGENT_LANGUAGE_KEY,
  AGENT_ON_USAGE_LIMIT_KEY,
  AGENT_PERSONA_KEY,
  AGENT_STYLE_KEY,
  AUTO_COMPACTION_POINT_KEY,
  CONTEXT_PRESET_VALUES,
  CONTEXT_SOFT_CAP_KEY,
  DAYBREAK_DEFAULT_KEY,
  DIFF_PANE_DEFAULT_KEY,
  DIFF_PANE_DEFAULT_VALUES,
  DIFF_PANE_WRAP_KEY,
  DIFF_PANE_WRAP_VALUES,
  ON_USAGE_LIMIT_VALUES,
  PERSONA_VALUES,
  PROMPT_SUGGESTION_KEY,
  SESSION_AUTO_NAME_KEY,
  SESSION_AUTO_NAME_MODEL_KEY,
} from "../../profile/extensions/lib/agent-preferences.ts";
import {
  ANTHROPIC_COMPACTION_MODE_KEY,
  OPAQUE_HISTORY_KEY,
} from "../../packages/choco-pi-compaction/src/anthropic/mode.ts";
import { XAI_COMPACTION_MODE_KEY } from "../../packages/choco-pi-compaction/src/xai/mode.ts";
import { DEFAULT_PROFILE_MODEL_THINKING_LEVELS } from "../install-profile.ts";
import {
  jsonText,
  readOptional,
  readSettingsSeed,
  seededValues,
  writeTextAtomically,
} from "./settings-seed.ts";

const THINKING_LEVEL = oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const NON_NEGATIVE_INT = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const TIMEOUT = union([num({ minimum: 0 }), lit("disabled")]);
const NAME = str({ minLength: 1 });

export const IMPORTABLE_SETTINGS = {
  defaultProvider: NAME,
  defaultModel: NAME,
  defaultThinkingLevel: THINKING_LEVEL,
  modelThinkingLevels: map(THINKING_LEVEL),
  transport: oneOf(["auto", "sse", "websocket", "websocket-cached"]),
  sessionShareDestination: oneOf(["auto", "gist", "radius"]),
  steeringMode: oneOf(["all", "one-at-a-time"]),
  followUpMode: oneOf(["all", "one-at-a-time"]),
  theme: NAME,
  compaction: obj({
    enabled: opt(bool()),
    reserveTokens: opt(NON_NEGATIVE_INT),
    keepRecentTokens: opt(NON_NEGATIVE_INT),
    modelOverrides: opt(
      map(obj({ reserveTokens: opt(NON_NEGATIVE_INT), keepRecentTokens: opt(NON_NEGATIVE_INT) })),
    ),
  }),
  branchSummary: obj({ reserveTokens: opt(num()), skipPrompt: opt(bool()) }),
  retry: obj({
    enabled: opt(bool()),
    maxRetries: opt(num()),
    baseDelayMs: opt(num()),
    maxAgentDelayMs: opt(num()),
    provider: opt(
      obj({ timeoutMs: opt(num()), maxRetries: opt(num()), maxRetryDelayMs: opt(num()) }),
    ),
    maxDelayMs: opt(num()),
  }),
  hideThinkingBlock: bool(),
  notices: obj({
    cacheMisses: opt(bool()),
    cacheWarming: opt(bool()),
    compactionCosts: opt(bool()),
    reasoningDrops: opt(bool()),
  }),
  quietStartup: union([bool(), lit("header")]),
  collapseChangelog: bool(),
  enableSkillCommands: bool(),
  terminal: obj({
    showImages: opt(bool()),
    imageWidthCells: opt(num()),
    clearOnShrink: opt(bool()),
    showTerminalProgress: opt(bool()),
    hyperlinks: opt(union([bool(), lit("auto")])),
    images: opt(union([lit("kitty"), lit("iterm2"), lit("auto"), lit(false)])),
    trueColor: opt(union([bool(), lit("auto")])),
  }),
  images: obj({ autoResize: opt(bool()), blockImages: opt(bool()) }),
  enabledModels: arr(NAME),
  defaultTools: arr(NAME),
  doubleEscapeAction: oneOf(["fork", "tree", "none"]),
  treeFilterMode: oneOf(["default", "no-tools", "user-only", "labeled-only", "all"]),
  thinkingBudgets: obj({
    minimal: opt(num()),
    low: opt(num()),
    medium: opt(num()),
    high: opt(num()),
  }),
  editorPaddingX: num(),
  outputPad: union([lit(0), lit(1)]),
  autocompleteMaxVisible: num(),
  showHardwareCursor: bool(),
  markdown: obj({
    codeBlockIndent: opt(str()),
    mermaid: opt(oneOf(["off", "final", "streaming"])),
    showLinkUrls: opt(bool()),
  }),
  warnings: obj({ anthropicExtraUsage: opt(bool()) }),
  codemode: obj({ mode: opt(oneOf(["on", "only"])), inlineBudget: opt(num({ minimum: 0 })) }),
  httpIdleTimeoutMs: TIMEOUT,
  cacheWarming: oneOf(["off", "streaming", "idle"]),
  websocketConnectTimeoutMs: TIMEOUT,
  tuiMode: oneOf(["regular", "fullscreen"]),
  fullscreenExitOutput: oneOf(["transcript", "resume-hint"]),
  fullscreenScrollbar: oneOf(["auto", "always", "hidden"]),
  fullscreenCopyOnSelect: bool(),
  fullscreenWheelScrollLines: union([num(), lit("auto")]),
  [AGENT_LANGUAGE_KEY]: NAME,
  [AGENT_STYLE_KEY]: NAME,
  [AGENT_PERSONA_KEY]: oneOf(PERSONA_VALUES),
  [AGENT_ON_USAGE_LIMIT_KEY]: oneOf(ON_USAGE_LIMIT_VALUES),
  [DAYBREAK_DEFAULT_KEY]: union([bool(), lit("auto")]),
  [DIFF_PANE_DEFAULT_KEY]: oneOf(DIFF_PANE_DEFAULT_VALUES),
  [DIFF_PANE_WRAP_KEY]: oneOf(DIFF_PANE_WRAP_VALUES),
  [CONTEXT_SOFT_CAP_KEY]: oneOf(CONTEXT_PRESET_VALUES),
  [AUTO_COMPACTION_POINT_KEY]: oneOf(CONTEXT_PRESET_VALUES),
  [SESSION_AUTO_NAME_KEY]: bool(),
  [SESSION_AUTO_NAME_MODEL_KEY]: NAME,
  [PROMPT_SUGGESTION_KEY]: bool(),
  fuzzyFileMentions: bool(),
  [ANTHROPIC_COMPACTION_MODE_KEY]: oneOf(["server-side", "choco-pi"]),
  [XAI_COMPACTION_MODE_KEY]: oneOf(["server-side", "choco-pi"]),
  [OPAQUE_HISTORY_KEY]: oneOf(["preserve", "allow-loss"]),
} satisfies Record<string, Schema>;

export const EXCLUDED_SETTINGS = {
  $schema: "a schema reference, not a preference",
  lastChangelogVersion: "a changelog marker",
  radiusIntroShown: "a startup intro marker",
  extensionChangelogVersions: "a changelog marker",
  packages: "installer-owned paths",
  extensions: "installer-owned paths",
  skills: "installer-owned paths",
  prompts: "installer-owned paths",
  themes: "local paths",
  sessionDir: "a local path",
  shellPath: "an executable path",
  externalEditor: "a command",
  shellCommandPrefix: "a command",
  npmCommand: "a command",
  selfUpdateCommand: "a command",
  hooks: "personal commands (Rex's hook already reaches choco-pi through ~/.claude)",
  defaultProjectTrust: "a trust decision",
  scratchGrants: "a trust decision",
  deviceId: "an identity",
  trackingId: "an identity",
  enableAnalytics: "data-sharing consent that creates an identity",
  httpProxy: "a URL that can carry credentials",
  queueMode: "a deprecated setting",
  websockets: "a deprecated setting",
  showCacheMissNotices: "a deprecated setting",
} satisfies Record<string, string>;
const excludedReasons = new Map(Object.entries(EXCLUDED_SETTINGS));

const checks = new Map(
  Object.entries(IMPORTABLE_SETTINGS).map(([key, schema]) => [key, compile(schema)]),
);
const profileThinkingLevels = new Map(Object.entries(DEFAULT_PROFILE_MODEL_THINKING_LEVELS));

export function isImportableSetting(key: string): boolean {
  return checks.has(key);
}

const CREDENTIAL_TEXT =
  /:\/\/[^/\s@]*@|^(?:sk|pk|rk)-|^(?:ghp|gho|ghs|ghu|github_pat|xox[abprs]|glpat)[-_]|^AKIA[0-9A-Z]{12}|^AIza|^bearer\s|[A-Za-z0-9_+=-]{40,}/i;
const CREDENTIAL_NAME = /secret|password|passwd|credential|api[-_]?key|auth|cookie|token$/i;

function inspectForCredential(value: JsonData, pending: JsonData[]): boolean {
  if (isString(value)) return CREDENTIAL_TEXT.test(value);
  if (Array.isArray(value)) {
    for (const item of value) pending.push(item);
    return false;
  }
  if (!isJsonObject(value)) return false;
  for (const [key, nested] of Object.entries(value)) {
    if (CREDENTIAL_NAME.test(key)) return true;
    pending.push(nested);
  }
  return false;
}

export function looksLikeCredential(value: JsonData): boolean {
  const pending: JsonData[] = [value];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (inspectForCredential(next, pending)) return true;
  }
  return false;
}

const ImportRecordSchema = obj({
  schema: lit(1),
  source: str(),
  imported_at: str(),
  imported: arr(str()),
  imported_model_thinking_levels: arr(str()),
  skipped: arr(obj({ key: str(), reason: str() })),
  kept: arr(str()),
});
const isImportRecord = compile(ImportRecordSchema).check;
export type ImportRecord = Static<typeof ImportRecordSchema>;

export function importRecordPath(agentDir: string): string {
  return path.join(agentDir, "choco-pi", "settings-import.json");
}

export async function readImportRecord(agentDir: string): Promise<ImportRecord | null> {
  const file = importRecordPath(agentDir);
  const text = await readOptional(file);
  if (text === null) return null;
  let parsed: JsonData;
  try {
    parsed = parseJsonValue(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON`, { cause: error });
  }
  if (!isImportRecord(parsed)) throw new Error(`${file} does not match the import record schema`);
  return parsed;
}

export function importSourcePath(
  from: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  if (from !== undefined) return path.resolve(cwd, from);
  const home = environment.HOME;
  if (home === undefined || !path.isAbsolute(home))
    throw new Error("HOME is not an absolute path; name the Pi settings file with --from");
  return path.join(home, ".pi", "agent", "settings.json");
}

export async function assertImportAllowed(agentDir: string, force: boolean): Promise<void> {
  const record = await readImportRecord(agentDir);
  if (record !== null && !force)
    throw new Error(
      `Pi settings were already imported on ${record.imported_at} from ${record.source} (recorded in ${importRecordPath(agentDir)}); rerun with --force to import keys that are still unset or seeded defaults`,
    );
}

export type ImportResult = ImportRecord & { record_path: string; settings_changed: boolean };

type SkippedSetting = { key: string; reason: string };
type SeededValues = Awaited<ReturnType<typeof seededValues>>;
type MergeOutcome = {
  imported: string[];
  importedModels: string[];
  skipped: SkippedSetting[];
  kept: string[];
};

const THINKING_LEVELS_KEY = "modelThinkingLevels";

type Admission = { accepted: true; value: JsonData } | { accepted: false; reason: string };

function rejected(reason: string): Admission {
  return { accepted: false, reason };
}

function admit(key: string, value: JsonData): Admission {
  const validator = checks.get(key);
  if (validator === undefined)
    return rejected(excludedReasons.get(key) ?? "not an importable preference");
  if (looksLikeCredential(value)) return rejected("the value looks like a credential");
  if (!validator.check(value)) return rejected("the value is not valid for its reader");
  return { accepted: true, value };
}

function emptyOutcome(): MergeOutcome {
  return { imported: [], importedModels: [], skipped: [], kept: [] };
}

class SettingsMerge {
  outcome: MergeOutcome = emptyOutcome();
  private settings: SettingsObject = {};
  private readonly pi: JsonObject;
  private readonly seeded: SeededValues;
  private readonly earlier: ReadonlySet<string>;
  private readonly earlierModels: ReadonlySet<string>;

  constructor(pi: JsonObject, seeded: SeededValues, previous: ImportRecord | null) {
    this.pi = pi;
    this.seeded = seeded;
    this.earlier = new Set(previous?.imported ?? []);
    this.earlierModels = new Set(previous?.imported_model_thinking_levels ?? []);
  }

  mergeInto(settings: SettingsObject): SettingsObject {
    this.settings = settings;
    this.outcome = emptyOutcome();
    for (const [key, value] of Object.entries(this.pi)) {
      const admission = admit(key, value);
      if (!admission.accepted) this.outcome.skipped.push({ key, reason: admission.reason });
      else if (key === THINKING_LEVELS_KEY && isJsonObject(admission.value))
        this.mergeThinkingLevels(admission.value);
      else this.mergeSetting(key, admission.value);
    }
    return settings;
  }

  private isReplaceableModel(model: string, mine: JsonData | undefined): boolean {
    if (this.earlierModels.has(model)) return false;
    if (mine === undefined) return true;
    return profileThinkingLevels.has(model) && mine === profileThinkingLevels.get(model);
  }

  private mergeThinkingLevels(levels: JsonObject): void {
    const existing = this.settings[THINKING_LEVELS_KEY];
    const current: JsonObject = { ...jsonObjectOf(existing) };
    for (const [model, level] of Object.entries(levels)) {
      const mine = current[model];
      if (equal(mine, level)) continue;
      if (this.isReplaceableModel(model, mine)) {
        current[model] = level;
        this.outcome.importedModels.push(model);
      } else {
        this.outcome.kept.push(`${THINKING_LEVELS_KEY}[${JSON.stringify(model)}]`);
      }
    }
    if (this.outcome.importedModels.length === 0) return;
    this.settings[THINKING_LEVELS_KEY] = current;
    this.outcome.imported.push(THINKING_LEVELS_KEY);
  }

  private mergeSetting(key: string, value: JsonData): void {
    const present = Object.hasOwn(this.settings, key);
    const mine = this.settings[key];
    if (present && equal(mine, value)) return;
    if (this.earlier.has(key)) {
      this.outcome.kept.push(key);
      return;
    }
    const seededDefault = present && this.seeded.has(key) && equal(mine, this.seeded.get(key));
    if (present && !seededDefault) {
      this.outcome.kept.push(key);
      return;
    }
    this.settings[key] = cloneJsonData(value);
    this.outcome.imported.push(key);
  }
}

async function readPiSettings(source: string): Promise<JsonObject> {
  const sourceText = await readOptional(source);
  if (sourceText === null) throw new Error(`no Pi settings file at ${source}`);
  let parsed: JsonData;
  try {
    parsed = parseJsonValue(sourceText);
  } catch (error) {
    throw new Error(`${source} does not contain valid JSON`, { cause: error });
  }
  if (!isJsonObject(parsed)) throw new Error(`${source} is not a JSON object`);
  return parsed;
}

export async function importPiSettings(
  agentDir: string,
  source: string,
  options: { force?: boolean; now?: Date } = {},
): Promise<ImportResult> {
  const settingsPath = path.join(agentDir, "settings.json");
  if (path.resolve(source) === path.resolve(settingsPath))
    throw new Error(`${source} is choco-pi's own settings file`);
  const previous = await readImportRecord(agentDir);
  if (previous !== null && options.force !== true)
    throw new Error(`Pi settings were already imported; rerun with --force`);

  const pi = await readPiSettings(source);
  const seeded = await seededValues(agentDir, await readSettingsSeed());
  const merge = new SettingsMerge(pi, seeded, previous);
  await updateAgentSettings(agentDir, (settings) => merge.mergeInto(settings));
  const { imported, importedModels, skipped, kept } = merge.outcome;

  const record: ImportRecord = {
    schema: 1,
    source,
    imported_at: (options.now ?? new Date()).toISOString(),
    imported: [...new Set([...(previous?.imported ?? []), ...imported])],
    imported_model_thinking_levels: [
      ...new Set([...(previous?.imported_model_thinking_levels ?? []), ...importedModels]),
    ],
    skipped,
    kept,
  };
  const recordPath = importRecordPath(agentDir);
  await writeTextAtomically(recordPath, jsonText(record));
  return {
    ...record,
    imported,
    imported_model_thinking_levels: importedModels,
    record_path: recordPath,
    settings_changed: imported.length > 0,
  };
}

export function importReport(result: ImportResult): string[] {
  const lines = [`imported Pi settings from ${result.source}`];
  lines.push(`imported: ${result.imported.length > 0 ? result.imported.join(", ") : "(none)"}`);
  if (result.imported_model_thinking_levels.length > 0)
    lines.push(
      `imported modelThinkingLevels for: ${result.imported_model_thinking_levels.join(", ")}`,
    );
  for (const { key, reason } of result.skipped) lines.push(`skipped: ${key} (${reason})`);
  for (const key of result.kept)
    lines.push(`kept: ${key} (choco-pi already has a value you set; it wins)`);
  lines.push(`recorded: ${result.record_path}`);
  return lines;
}
