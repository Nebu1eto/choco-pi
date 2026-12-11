import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { modelPickerSubmenu } from "./model-picker.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import {
  AGENT_LANGUAGE_CUSTOM_OUTCOME,
  AGENT_LANGUAGE_KEY,
  AGENT_ON_USAGE_LIMIT_KEY,
  AGENT_PERSONA_KEY,
  AGENT_STYLE_KEY,
  AUTO_COMPACTION_POINT_KEY,
  CONTEXT_PRESET_VALUES,
  CONTEXT_SOFT_CAP_KEY,
  DAYBREAK_DEFAULT_KEY,
  DEFAULT_SESSION_AUTO_NAME_MODEL,
  DEFAULT_STYLE,
  DIFF_PANE_DEFAULT_KEY,
  DIFF_PANE_DEFAULT_VALUES,
  DIFF_PANE_WRAP_KEY,
  DIFF_PANE_WRAP_VALUES,
  ON_USAGE_LIMIT_VALUES,
  PROMPT_SUGGESTION_KEY,
  SESSION_AUTO_NAME_KEY,
  SESSION_AUTO_NAME_MODEL_KEY,
  SESSION_AUTO_NAME_FALLBACK_MODEL,
  PERSONA_VALUES,
  discoverAgentStyles,
  parseAutoCompactionPoint,
  parseContextSoftCap,
  parseDiffPaneDefault,
  parseDiffPaneWrap,
  parseOnUsageLimit,
  parsePersona,
  readAgentPreferences,
  resolveAgentStyle,
  writeAgentPreference,
  writeAgentPreferenceIfChanged,
  type DiffPaneDefault,
  type DiffPaneWrap,
  type AutoCompactionPoint,
  type ContextSoftCap,
  type DaybreakPreference,
  type OnUsageLimit,
  type PreferencesExtraSection,
  type PreferencesOutcomeFocus,
  type PreferencesSectionChange,
  type Persona,
} from "./agent-preferences.ts";

export const AGENT_SECTION_ID = "agent";

const MATCH_USER_LABEL = "Match user";
const CUSTOM_LANGUAGE_LABEL = "Custom…";
const DEFAULT_STYLE_LABEL = `Default (${DEFAULT_STYLE})`;
const LANGUAGE_PRESETS = ["English", "Korean", "Japanese", "Chinese"];
const ENABLED_LABEL = "Enabled";
const DISABLED_LABEL = "Disabled";
const DAYBREAK_ON = "on";
const DAYBREAK_OFF = "off";
const DAYBREAK_VALUES = [DAYBREAK_OFF, DAYBREAK_ON, "auto"];
function formatDaybreakPreference(value: DaybreakPreference | undefined): string {
  if (value === "auto") return "auto";
  return value ? DAYBREAK_ON : DAYBREAK_OFF;
}

function notifyIfContextActive(
  ctx: ExtensionCommandContext,
  message: string,
  level: "info" | "error",
): boolean {
  try {
    ctx.ui.notify(message, level);
    return true;
  } catch (error) {
    if (isStaleContextError(error)) return false;
    throw error;
  }
}

async function writeAndNotify(
  ctx: ExtensionCommandContext,
  write: () => Promise<void>,
  successMessage: string,
  failureMessage: (error: RuntimeValue) => string,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (isStaleContextError(error)) return;
    if (!notifyIfContextActive(ctx, failureMessage(error), "error")) throw error;
    return;
  }
  notifyIfContextActive(ctx, successMessage, "info");
}

function modelValue(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

interface NamingModelChoice {
  provider: string;
  id: string;
  label?: string;
  rank?: number;
}

function namingModelChoices(ctx: ExtensionCommandContext, configured: string): NamingModelChoice[] {
  const scoped = new Set(ctx.scopedModels.map(({ model }) => modelValue(model)));
  const byValue = new Map<string, NamingModelChoice>();
  for (const model of ctx.modelRegistry.getAvailable()) {
    const value = modelValue(model);
    if (scoped.size === 0 || scoped.has(value)) {
      byValue.set(value, {
        provider: model.provider,
        id: model.id,
        label: model.label,
        rank: model.rank,
      });
    }
  }
  if (!byValue.has(configured)) {
    const separator = configured.indexOf("/");
    byValue.set(configured, {
      provider: configured.slice(0, separator),
      id: configured.slice(separator + 1),
    });
  }
  return [...byValue.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, choice]) => choice);
}

function languageValues(current: string | undefined): string[] {
  const values = [MATCH_USER_LABEL, ...LANGUAGE_PRESETS, CUSTOM_LANGUAGE_LABEL];
  if (current && !values.includes(current)) values.splice(1, 0, current);
  return values;
}

async function writeLanguage(
  ctx: ExtensionCommandContext,
  value: string | undefined,
): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(AGENT_LANGUAGE_KEY, value),
    value === undefined
      ? "Agent language: match user"
      : `Agent language: ${value} (applies from the next turn)`,
    (error) => `Could not update agent language: ${errorMessage(error)}`,
  );
}

async function writeStyle(ctx: ExtensionCommandContext, value: string | undefined): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(AGENT_STYLE_KEY, value),
    value === undefined
      ? `Agent style: default (${DEFAULT_STYLE})`
      : `Agent style: ${value} (applies from the next turn)`,
    (error) => `Could not update agent style: ${errorMessage(error)}`,
  );
}

async function writePersona(
  ctx: ExtensionCommandContext,
  value: Persona | undefined,
): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(AGENT_PERSONA_KEY, value),
    `Agent persona: ${value} (applies from the next turn)`,
    (error) => `Could not update agent persona: ${errorMessage(error)}`,
  );
}

async function writeOnUsageLimit(ctx: ExtensionCommandContext, value: OnUsageLimit): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(AGENT_ON_USAGE_LIMIT_KEY, value);
    },
    `On usage limit: ${value}`,
    (error) => `Could not update the usage-limit behavior: ${errorMessage(error)}`,
  );
}

async function writeSessionAutoName(ctx: ExtensionCommandContext, enabled: boolean): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(SESSION_AUTO_NAME_KEY, enabled),
    `Automatic session naming ${enabled ? "enabled" : "disabled"}`,
    (error) => `Could not update automatic session naming: ${errorMessage(error)}`,
  );
}

async function writePromptSuggestion(
  ctx: ExtensionCommandContext,
  enabled: boolean,
): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(PROMPT_SUGGESTION_KEY, enabled),
    `Prompt suggestions ${enabled ? "enabled" : "disabled"}`,
    (error) => `Could not update prompt suggestions: ${errorMessage(error)}`,
  );
}

export function parseDaybreakValue(value: string): DaybreakPreference | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto") return "auto";
  if (normalized === DAYBREAK_ON) return true;
  if (normalized === DAYBREAK_OFF) return false;
  return undefined;
}

async function writeDaybreakDefault(
  ctx: ExtensionCommandContext,
  enabled: DaybreakPreference,
): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(DAYBREAK_DEFAULT_KEY, enabled);
    },
    `Daybreak default: ${formatDaybreakPreference(enabled)} (sessions without an explicit /daybreak choice follow it)`,
    (error) => `Could not update the Daybreak default: ${errorMessage(error)}`,
  );
}

const DIFF_PANE_DEFAULT_MESSAGES = {
  on: "Diff panel default: on (opens on startup; /diff closes it)",
  off: "Diff panel default: off (manual only; /diff opens it)",
  auto: "Diff panel default: auto (opens only when the session has changes)",
} satisfies Record<DiffPaneDefault, string>;

function diffPaneDefaultMessage(value: DiffPaneDefault): string {
  return DIFF_PANE_DEFAULT_MESSAGES[value];
}

async function writeDiffPaneDefault(
  ctx: ExtensionCommandContext,
  value: DiffPaneDefault,
): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(DIFF_PANE_DEFAULT_KEY, value);
    },
    diffPaneDefaultMessage(value),
    (error) => `Could not update the diff panel default: ${errorMessage(error)}`,
  );
}

const DIFF_PANE_WRAP_MESSAGES = {
  ellipsis: "Diff panel wrap: ellipsis (truncate overflowing lines with …)",
  "soft-wrap": "Diff panel wrap: soft-wrap (wrap overflowing lines to the next row)",
} satisfies Record<DiffPaneWrap, string>;

function diffPaneWrapMessage(value: DiffPaneWrap): string {
  return DIFF_PANE_WRAP_MESSAGES[value];
}

async function writeDiffPaneWrap(ctx: ExtensionCommandContext, value: DiffPaneWrap): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(DIFF_PANE_WRAP_KEY, value);
    },
    diffPaneWrapMessage(value),
    (error) => `Could not update the diff panel wrap mode: ${errorMessage(error)}`,
  );
}

async function writeSessionAutoNameModel(
  ctx: ExtensionCommandContext,
  model: string,
): Promise<void> {
  let changed: boolean;
  try {
    changed = await writeAgentPreferenceIfChanged(SESSION_AUTO_NAME_MODEL_KEY, model);
  } catch (error) {
    if (isStaleContextError(error)) return;
    if (
      !notifyIfContextActive(
        ctx,
        `Could not update the session naming model: ${errorMessage(error)}`,
        "error",
      )
    ) {
      throw error;
    }
    return;
  }
  if (changed) notifyIfContextActive(ctx, `Session naming model: ${model}`, "info");
}

async function writeContextSoftCap(
  ctx: ExtensionCommandContext,
  value: ContextSoftCap,
): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(CONTEXT_SOFT_CAP_KEY, value);
    },
    `Context soft cap: ${value}`,
    (error) => `Could not update the context soft cap: ${errorMessage(error)}`,
  );
}

async function writeAutoCompactionPoint(
  ctx: ExtensionCommandContext,
  value: AutoCompactionPoint,
): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(AUTO_COMPACTION_POINT_KEY, value);
    },
    `Auto-compaction point: ${value}`,
    (error) => `Could not update the auto-compaction point: ${errorMessage(error)}`,
  );
}

type PreferenceWriter = (ctx: ExtensionCommandContext, value: string) => void;

const PREFERENCE_WRITERS = new Map<string, PreferenceWriter>([
  [
    "agentLanguage",
    (ctx, value) => {
      void writeLanguage(ctx, value === MATCH_USER_LABEL ? undefined : value);
    },
  ],
  [
    "agentStyle",
    (ctx, value) => {
      void writeStyle(ctx, value === DEFAULT_STYLE_LABEL ? undefined : value);
    },
  ],
  [
    "agentPersona",
    (ctx, value) => {
      void writePersona(ctx, parsePersona(value));
    },
  ],
  [
    AGENT_ON_USAGE_LIMIT_KEY,
    (ctx, value) => {
      const onUsageLimit = parseOnUsageLimit(value);
      if (onUsageLimit) void writeOnUsageLimit(ctx, onUsageLimit);
    },
  ],
  [
    DAYBREAK_DEFAULT_KEY,
    (ctx, value) => {
      const daybreak = parseDaybreakValue(value);
      if (daybreak !== undefined) void writeDaybreakDefault(ctx, daybreak);
    },
  ],
  [
    DIFF_PANE_DEFAULT_KEY,
    (ctx, value) => {
      const status = parseDiffPaneDefault(value);
      if (status !== undefined) void writeDiffPaneDefault(ctx, status);
    },
  ],
  [
    DIFF_PANE_WRAP_KEY,
    (ctx, value) => {
      const wrap = parseDiffPaneWrap(value);
      if (wrap !== undefined) void writeDiffPaneWrap(ctx, wrap);
    },
  ],
  [
    CONTEXT_SOFT_CAP_KEY,
    (ctx, value) => {
      const softCap = parseContextSoftCap(value);
      if (softCap) void writeContextSoftCap(ctx, softCap);
    },
  ],
  [
    AUTO_COMPACTION_POINT_KEY,
    (ctx, value) => {
      const point = parseAutoCompactionPoint(value);
      if (point) void writeAutoCompactionPoint(ctx, point);
    },
  ],
  [
    SESSION_AUTO_NAME_KEY,
    (ctx, value) => {
      void writeSessionAutoName(ctx, value === ENABLED_LABEL);
    },
  ],
  [
    SESSION_AUTO_NAME_MODEL_KEY,
    (ctx, value) => {
      void writeSessionAutoNameModel(ctx, value);
    },
  ],
  [
    PROMPT_SUGGESTION_KEY,
    (ctx, value) => {
      void writePromptSuggestion(ctx, value === ENABLED_LABEL);
    },
  ],
]);

function handleAgentPreferenceChange(
  ctx: ExtensionCommandContext,
  id: string,
  newValue: string,
): PreferencesSectionChange {
  if (id === "agentLanguage" && newValue === CUSTOM_LANGUAGE_LABEL) {
    return { kind: "outcome", outcome: AGENT_LANGUAGE_CUSTOM_OUTCOME };
  }
  PREFERENCE_WRITERS.get(id)?.(ctx, newValue);
  return { kind: "update" };
}

type AgentPreferenceValues = ReturnType<typeof readAgentPreferences>;

function languageItem(preferences: AgentPreferenceValues): SettingItem {
  return {
    id: "agentLanguage",
    label: "Agent language",
    description:
      "Preferred language for prose responses; explicit per-message requests still win. Code and commits unaffected.",
    currentValue: preferences.language ?? MATCH_USER_LABEL,
    values: languageValues(preferences.language),
  };
}

function styleItem(preferences: AgentPreferenceValues): SettingItem {
  const styles = discoverAgentStyles();
  const styleNames = styles.map((style) => style.name);
  const styleValues = [DEFAULT_STYLE_LABEL, ...styleNames];
  const styleMissing = preferences.style && !styleNames.includes(preferences.style);
  if (preferences.style && styleMissing) styleValues.push(preferences.style);
  const activeStyle = styles.find((style) => style.name === (preferences.style ?? DEFAULT_STYLE));
  const styleDescription = styleMissing
    ? `"${preferences.style}" has no matching file under ~/.pi/agent/agent-styles and is ignored.`
    : (activeStyle?.description ??
      "Prompt style injected on every turn; add styles as .md files under ~/.pi/agent/agent-styles.");
  return {
    id: "agentStyle",
    label: "Agent style",
    description: styleDescription,
    currentValue: preferences.style ?? DEFAULT_STYLE_LABEL,
    values: styleValues,
  };
}

function behaviorItems(preferences: AgentPreferenceValues): SettingItem[] {
  return [
    {
      id: "agentPersona",
      label: "Agent persona",
      description:
        "Critical-thinking disposition announced on every turn: unset leaves it to the model, critical demands evidence and scope judgment, pessimistic (default) also assumes things can fail and looks for a better way. Sub-agents may override via their agent file.",
      currentValue: preferences.persona,
      values: [...PERSONA_VALUES],
    },
    {
      id: AGENT_ON_USAGE_LIMIT_KEY,
      label: "On usage limit",
      description:
        "What happens when the active provider reports a usage limit: none leaves the run settled with the error (default); fallback switches to a similar-tier model on another provider and continues; auto-resume waits for the quota reset, then continues. Sub-agents report limits to their parent, and are parked and resumed only under auto-resume.",
      currentValue: preferences.onUsageLimit,
      values: [...ON_USAGE_LIMIT_VALUES],
    },
    {
      id: DAYBREAK_DEFAULT_KEY,
      label: "Daybreak",
      description:
        "Default Daybreak request for sessions without an explicit /daybreak choice (off by default). Auto enables only with confirmed Blue/Red account eligibility and model support; on retains best-effort requests. /daybreak status shows the outcome. Explicit and inherited session choices win.",
      currentValue: formatDaybreakPreference(preferences.daybreak),
      values: [...DAYBREAK_VALUES],
    },
  ];
}

function autoNameItem(autoName: boolean): SettingItem {
  return {
    id: SESSION_AUTO_NAME_KEY,
    label: "Auto-name sessions",
    description:
      "Generate a short display name after the first successful agent turn. An explicit /name always wins.",
    currentValue: autoName ? ENABLED_LABEL : DISABLED_LABEL,
    values: [ENABLED_LABEL, DISABLED_LABEL],
  };
}

function namingModelItem(ctx: ExtensionCommandContext, namingModel: string): SettingItem {
  return {
    id: SESSION_AUTO_NAME_MODEL_KEY,
    label: "Session naming model",
    description: `Low-latency model used without reasoning. If unavailable or unsuccessful, ${SESSION_AUTO_NAME_FALLBACK_MODEL} is tried once.`,
    currentValue: namingModel,
    submenu: modelPickerSubmenu({
      choices: namingModelChoices(ctx, namingModel),
      onPick: (value) => {
        void writeSessionAutoNameModel(ctx, value);
      },
    }),
  };
}

function promptSuggestionItem(preferences: AgentPreferenceValues): SettingItem {
  return {
    id: PROMPT_SUGGESTION_KEY,
    label: "Prompt suggestions",
    description:
      "After each completed agent turn, predict your next prompt and show it as dim text in the empty editor; Tab fills it in. Uses openai-codex/gpt-6-luna, falling back to anthropic/claude-haiku-5-5, and costs one small request per turn. On by default.",
    currentValue: preferences.promptSuggestion === false ? DISABLED_LABEL : ENABLED_LABEL,
    values: [ENABLED_LABEL, DISABLED_LABEL],
  };
}

function contextAndDiffItems(preferences: AgentPreferenceValues): SettingItem[] {
  return [
    {
      id: CONTEXT_SOFT_CAP_KEY,
      label: "Context soft cap",
      description:
        "Usable context window for large-window models: strictest 250,000, strict 400,000, standard 600,000, permissive 800,000 tokens (default); unlimited keeps the model's native window. Models under 64,000 tokens are unaffected. Applies immediately.",
      currentValue: preferences.contextSoftCap,
      values: [...CONTEXT_PRESET_VALUES],
    },
    {
      id: AUTO_COMPACTION_POINT_KEY,
      label: "Auto-compaction point",
      description:
        "Context size that triggers compaction after a run settles: strictest 200,000, strict 300,000, standard 450,000 (default), permissive 600,000 tokens; unlimited compacts as late as headroom allows. Always lowered to keep headroom (15% of the window, 24,384 to 100,000 tokens) below the soft cap. Applies immediately.",
      currentValue: preferences.autoCompactionPoint,
      values: [...CONTEXT_PRESET_VALUES],
    },
    {
      id: DIFF_PANE_DEFAULT_KEY,
      label: "Diff panel",
      description:
        "Default status for the /diff panel: on opens it on startup (/diff closes it), off keeps it closed until opened manually with /diff, auto (default) opens it only when the session has changes.",
      currentValue: preferences.diffPaneDefault,
      values: [...DIFF_PANE_DEFAULT_VALUES],
    },
    {
      id: DIFF_PANE_WRAP_KEY,
      label: "Diff panel wrap",
      description:
        "How overflowing lines are displayed in the /diff panel: ellipsis (default) truncates long lines with …, soft-wrap continues them onto the next row.",
      currentValue: preferences.diffPaneWrap,
      values: [...DIFF_PANE_WRAP_VALUES],
    },
  ];
}

function agentPreferenceItems(
  ctx: ExtensionCommandContext,
  chosenAutoName: boolean | undefined,
): SettingItem[] {
  const preferences = readAgentPreferences();
  const autoName = chosenAutoName ?? preferences.sessionAutoName !== false;
  const items: SettingItem[] = [
    languageItem(preferences),
    styleItem(preferences),
    ...behaviorItems(preferences),
    autoNameItem(autoName),
  ];
  if (autoName) {
    const namingModel = preferences.sessionAutoNameModel ?? DEFAULT_SESSION_AUTO_NAME_MODEL;
    items.push(namingModelItem(ctx, namingModel));
  }
  items.push(promptSuggestionItem(preferences), ...contextAndDiffItems(preferences));
  return items;
}

export function buildAgentPreferencesSection(
  ctx: ExtensionCommandContext,
): PreferencesExtraSection {
  let chosenAutoName: boolean | undefined;
  return {
    id: AGENT_SECTION_ID,
    label: "Agent",
    buildItems: () => agentPreferenceItems(ctx, chosenAutoName),
    handleChange: (id, newValue) => {
      const change = handleAgentPreferenceChange(ctx, id, newValue);
      if (id !== SESSION_AUTO_NAME_KEY) return change;
      chosenAutoName = newValue === ENABLED_LABEL;
      return { kind: "rebuild" };
    },
  };
}

export async function runAgentPreferencesOutcome(
  outcome: string,
  ctx: ExtensionCommandContext,
): Promise<PreferencesOutcomeFocus> {
  if (outcome === AGENT_LANGUAGE_CUSTOM_OUTCOME) {
    try {
      const current = readAgentPreferences().language;
      const edited = await ctx.ui.input(
        "Agent language (for example: Korean; empty matches the user)",
        current,
      );
      if (edited === undefined) {
        ctx.ui.notify("Agent language unchanged (input canceled)", "info");
      } else {
        const trimmed = edited.trim();
        await writeLanguage(ctx, trimmed === "" ? undefined : trimmed);
      }
    } catch (error) {
      ctx.ui.notify(`Could not update agent language: ${errorMessage(error)}`, "error");
    }
    return { section: AGENT_SECTION_ID, focusId: "agentLanguage" };
  }
  return {};
}

type AgentPreferencesArgsResolution = { open: boolean; section?: string; focusId?: string };

type PreferenceArgCommand = {
  section: string;
  focusId: string;
  apply: (ctx: ExtensionCommandContext, value: string) => void;
};

function applyStyleArg(ctx: ExtensionCommandContext, name: string): void {
  if (!resolveAgentStyle(name)) {
    ctx.ui.notify(
      `Agent style "${name}" was not found; add it under ~/.pi/agent/agent-styles or pick another style in /preferences.`,
      "warning",
    );
    return;
  }
  void writeStyle(ctx, name);
}

function applyPersonaArg(ctx: ExtensionCommandContext, value: string): void {
  const persona = parsePersona(value);
  if (!persona) {
    ctx.ui.notify(
      `Agent persona "${value}" is not one of unset, critical, pessimistic.`,
      "warning",
    );
    return;
  }
  void writePersona(ctx, persona);
}

function applyUsageLimitArg(ctx: ExtensionCommandContext, value: string): void {
  const onUsageLimit = parseOnUsageLimit(value.toLowerCase());
  if (!onUsageLimit) {
    ctx.ui.notify(
      `On usage limit "${value}" is not one of ${ON_USAGE_LIMIT_VALUES.join(", ")}.`,
      "warning",
    );
    return;
  }
  void writeOnUsageLimit(ctx, onUsageLimit);
}

function applyDaybreakArg(ctx: ExtensionCommandContext, value: string): void {
  const daybreak = parseDaybreakValue(value);
  if (daybreak === undefined) {
    ctx.ui.notify(
      `Daybreak default "${value}" is not one of ${DAYBREAK_VALUES.join(", ")}.`,
      "warning",
    );
    return;
  }
  void writeDaybreakDefault(ctx, daybreak);
}

function applyDiffArg(ctx: ExtensionCommandContext, value: string): void {
  const status = parseDiffPaneDefault(value);
  if (status === undefined) {
    ctx.ui.notify(
      `Diff panel default "${value}" is not one of ${DIFF_PANE_DEFAULT_VALUES.join(", ")}.`,
      "warning",
    );
    return;
  }
  void writeDiffPaneDefault(ctx, status);
}

function applyDiffWrapArg(ctx: ExtensionCommandContext, value: string): void {
  const wrap = parseDiffPaneWrap(value);
  if (wrap === undefined) {
    ctx.ui.notify(
      `Diff panel wrap "${value}" is not one of ${DIFF_PANE_WRAP_VALUES.join(", ")}.`,
      "warning",
    );
    return;
  }
  void writeDiffPaneWrap(ctx, wrap);
}

const PREFERENCE_ARG_COMMANDS = new Map<string, PreferenceArgCommand>([
  [
    "language",
    {
      section: AGENT_SECTION_ID,
      focusId: "agentLanguage",
      apply: (ctx, value) => {
        void writeLanguage(ctx, value);
      },
    },
  ],
  ["style", { section: AGENT_SECTION_ID, focusId: "agentStyle", apply: applyStyleArg }],
  ["persona", { section: AGENT_SECTION_ID, focusId: "agentPersona", apply: applyPersonaArg }],
  [
    "usage-limit",
    { section: AGENT_SECTION_ID, focusId: AGENT_ON_USAGE_LIMIT_KEY, apply: applyUsageLimitArg },
  ],
  [
    "daybreak",
    { section: AGENT_SECTION_ID, focusId: DAYBREAK_DEFAULT_KEY, apply: applyDaybreakArg },
  ],
  ["diff", { section: "appearance", focusId: DIFF_PANE_DEFAULT_KEY, apply: applyDiffArg }],
  ["diff-wrap", { section: "appearance", focusId: DIFF_PANE_WRAP_KEY, apply: applyDiffWrapArg }],
]);

export function resolveAgentPreferencesArgs(
  args: string,
  ctx: ExtensionCommandContext,
): AgentPreferencesArgsResolution | undefined {
  const [command, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (command === "agent") return { open: true, section: AGENT_SECTION_ID };
  const entry = command === undefined ? undefined : PREFERENCE_ARG_COMMANDS.get(command);
  if (entry === undefined) return undefined;
  if (rest.length === 0) return { open: true, section: entry.section, focusId: entry.focusId };
  entry.apply(ctx, rest.join(" "));
  return { open: false };
}

export function agentPreferencesCompletions(prefix: string): { value: string; label: string }[] {
  const normalized = prefix.trimStart();
  if (/^style\s/i.test(normalized)) {
    const stylePrefix = normalized.replace(/^style\s+/i, "");
    return discoverAgentStyles()
      .map((style) => ({ value: `style ${style.name}`, label: `style ${style.name}` }))
      .filter((item) => item.value.startsWith(`style ${stylePrefix}`));
  }
  if (/^persona\s/i.test(normalized)) {
    const personaPrefix = normalized.replace(/^persona\s+/i, "");
    return PERSONA_VALUES.map((persona) => ({
      value: `persona ${persona}`,
      label: `persona ${persona}`,
    })).filter((item) => item.value.startsWith(`persona ${personaPrefix}`));
  }
  if (/^usage-limit\s/i.test(normalized)) {
    const valuePrefix = normalized.replace(/^usage-limit\s+/i, "");
    return ON_USAGE_LIMIT_VALUES.map((value) => ({
      value: `usage-limit ${value}`,
      label: `usage-limit ${value}`,
    })).filter((item) => item.value.startsWith(`usage-limit ${valuePrefix}`));
  }
  if (/^daybreak\s/i.test(normalized)) {
    const valuePrefix = normalized.replace(/^daybreak\s+/i, "");
    return DAYBREAK_VALUES.map((value) => ({
      value: `daybreak ${value}`,
      label: `daybreak ${value}`,
    })).filter((item) => item.value.startsWith(`daybreak ${valuePrefix}`));
  }
  if (/^diff\s/i.test(normalized)) {
    const valuePrefix = normalized.replace(/^diff\s+/i, "");
    return DIFF_PANE_DEFAULT_VALUES.map((value) => ({
      value: `diff ${value}`,
      label: `diff ${value}`,
    })).filter((item) => item.value.startsWith(`diff ${valuePrefix}`));
  }
  if (/^diff-wrap\s/i.test(normalized)) {
    const valuePrefix = normalized.replace(/^diff-wrap\s+/i, "");
    return DIFF_PANE_WRAP_VALUES.map((value) => ({
      value: `diff-wrap ${value}`,
      label: `diff-wrap ${value}`,
    })).filter((item) => item.value.startsWith(`diff-wrap ${valuePrefix}`));
  }
  const candidates = [
    "agent",
    "language ",
    "style ",
    "persona ",
    "usage-limit ",
    "daybreak ",
    "diff ",
    "diff-wrap ",
  ];
  return candidates.flatMap((candidate) =>
    candidate.startsWith(normalized.toLowerCase())
      ? [{ value: candidate, label: candidate.trimEnd() }]
      : [],
  );
}
