import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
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

function namingModelValues(ctx: ExtensionCommandContext, configured: string): string[] {
  const scoped = new Set(ctx.scopedModels.map(({ model }) => modelValue(model)));
  const available = ctx.modelRegistry
    .getAvailable()
    .map(modelValue)
    .filter((value) => scoped.size === 0 || scoped.has(value));
  return [...new Set([configured, ...available])].sort((left, right) => left.localeCompare(right));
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
    (error) =>
      `Could not update agent language: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function writeStyle(ctx: ExtensionCommandContext, value: string | undefined): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(AGENT_STYLE_KEY, value),
    value === undefined
      ? `Agent style: default (${DEFAULT_STYLE})`
      : `Agent style: ${value} (applies from the next turn)`,
    (error) =>
      `Could not update agent style: ${error instanceof Error ? error.message : String(error)}`,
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
    (error) =>
      `Could not update agent persona: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function writeOnUsageLimit(ctx: ExtensionCommandContext, value: OnUsageLimit): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(AGENT_ON_USAGE_LIMIT_KEY, value);
    },
    `On usage limit: ${value}`,
    (error) =>
      `Could not update the usage-limit behavior: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function writeSessionAutoName(ctx: ExtensionCommandContext, enabled: boolean): Promise<void> {
  await writeAndNotify(
    ctx,
    () => writeAgentPreference(SESSION_AUTO_NAME_KEY, enabled),
    `Automatic session naming ${enabled ? "enabled" : "disabled"}`,
    (error) =>
      `Could not update automatic session naming: ${error instanceof Error ? error.message : String(error)}`,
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
    (error) =>
      `Could not update prompt suggestions: ${error instanceof Error ? error.message : String(error)}`,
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
    (error) =>
      `Could not update the Daybreak default: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function diffPaneDefaultMessage(value: DiffPaneDefault): string {
  switch (value) {
    case "on":
      return "Diff panel default: on (opens on startup; /diff closes it)";
    case "off":
      return "Diff panel default: off (manual only; /diff opens it)";
    case "auto":
      return "Diff panel default: auto (opens only when the session has changes)";
  }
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
    (error) =>
      `Could not update the diff panel default: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function diffPaneWrapMessage(value: DiffPaneWrap): string {
  switch (value) {
    case "ellipsis":
      return "Diff panel wrap: ellipsis (truncate overflowing lines with …)";
    case "soft-wrap":
      return "Diff panel wrap: soft-wrap (wrap overflowing lines to the next row)";
  }
}

async function writeDiffPaneWrap(ctx: ExtensionCommandContext, value: DiffPaneWrap): Promise<void> {
  await writeAndNotify(
    ctx,
    async () => {
      await writeAgentPreferenceIfChanged(DIFF_PANE_WRAP_KEY, value);
    },
    diffPaneWrapMessage(value),
    (error) =>
      `Could not update the diff panel wrap mode: ${error instanceof Error ? error.message : String(error)}`,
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
        `Could not update the session naming model: ${error instanceof Error ? error.message : String(error)}`,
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
    (error) =>
      `Could not update the context soft cap: ${error instanceof Error ? error.message : String(error)}`,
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
    (error) =>
      `Could not update the auto-compaction point: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function handleAgentPreferenceChange(
  ctx: ExtensionCommandContext,
  id: string,
  newValue: string,
): PreferencesSectionChange {
  if (id === "agentLanguage") {
    if (newValue === CUSTOM_LANGUAGE_LABEL) {
      return { kind: "outcome", outcome: AGENT_LANGUAGE_CUSTOM_OUTCOME };
    }
    void writeLanguage(ctx, newValue === MATCH_USER_LABEL ? undefined : newValue);
    return { kind: "update" };
  }
  if (id === "agentStyle") {
    void writeStyle(ctx, newValue === DEFAULT_STYLE_LABEL ? undefined : newValue);
    return { kind: "update" };
  }
  if (id === "agentPersona") {
    void writePersona(ctx, parsePersona(newValue));
    return { kind: "update" };
  }
  if (id === AGENT_ON_USAGE_LIMIT_KEY) {
    const onUsageLimit = parseOnUsageLimit(newValue);
    if (onUsageLimit) void writeOnUsageLimit(ctx, onUsageLimit);
    return { kind: "update" };
  }
  if (id === DAYBREAK_DEFAULT_KEY) {
    const daybreak = parseDaybreakValue(newValue);
    if (daybreak !== undefined) void writeDaybreakDefault(ctx, daybreak);
    return { kind: "update" };
  }
  if (id === DIFF_PANE_DEFAULT_KEY) {
    const status = parseDiffPaneDefault(newValue);
    if (status !== undefined) void writeDiffPaneDefault(ctx, status);
    return { kind: "update" };
  }
  if (id === DIFF_PANE_WRAP_KEY) {
    const wrap = parseDiffPaneWrap(newValue);
    if (wrap !== undefined) void writeDiffPaneWrap(ctx, wrap);
    return { kind: "update" };
  }
  if (id === CONTEXT_SOFT_CAP_KEY) {
    const softCap = parseContextSoftCap(newValue);
    if (softCap) void writeContextSoftCap(ctx, softCap);
    return { kind: "update" };
  }
  if (id === AUTO_COMPACTION_POINT_KEY) {
    const point = parseAutoCompactionPoint(newValue);
    if (point) void writeAutoCompactionPoint(ctx, point);
    return { kind: "update" };
  }
  if (id === SESSION_AUTO_NAME_KEY) {
    void writeSessionAutoName(ctx, newValue === ENABLED_LABEL);
    return { kind: "update" };
  }
  if (id === SESSION_AUTO_NAME_MODEL_KEY) {
    void writeSessionAutoNameModel(ctx, newValue);
  }
  if (id === PROMPT_SUGGESTION_KEY) {
    void writePromptSuggestion(ctx, newValue === ENABLED_LABEL);
  }
  return { kind: "update" };
}

export function buildAgentPreferencesSection(
  ctx: ExtensionCommandContext,
): PreferencesExtraSection {
  let chosenAutoName: boolean | undefined;
  return {
    id: AGENT_SECTION_ID,
    label: "Agent",
    buildItems(): SettingItem[] {
      const preferences = readAgentPreferences();
      const autoName = chosenAutoName ?? preferences.sessionAutoName !== false;
      const styles = discoverAgentStyles();
      const styleNames = styles.map((style) => style.name);
      const styleValues = [DEFAULT_STYLE_LABEL, ...styleNames];
      const styleMissing = preferences.style && !styleNames.includes(preferences.style);
      if (preferences.style && styleMissing) styleValues.push(preferences.style);
      const activeStyle = styles.find(
        (style) => style.name === (preferences.style ?? DEFAULT_STYLE),
      );
      const styleDescription = styleMissing
        ? `"${preferences.style}" has no matching file under ~/.pi/agent/agent-styles and is ignored.`
        : (activeStyle?.description ??
          "Prompt style injected on every turn; add styles as .md files under ~/.pi/agent/agent-styles.");
      const namingModel = preferences.sessionAutoNameModel ?? DEFAULT_SESSION_AUTO_NAME_MODEL;
      const items: SettingItem[] = [
        {
          id: "agentLanguage",
          label: "Agent language",
          description:
            "Preferred language for prose responses; explicit per-message requests still win. Code and commits unaffected.",
          currentValue: preferences.language ?? MATCH_USER_LABEL,
          values: languageValues(preferences.language),
        },
        {
          id: "agentStyle",
          label: "Agent style",
          description: styleDescription,
          currentValue: preferences.style ?? DEFAULT_STYLE_LABEL,
          values: styleValues,
        },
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
        {
          id: SESSION_AUTO_NAME_KEY,
          label: "Auto-name sessions",
          description:
            "Generate a short display name after the first successful agent turn. An explicit /name always wins.",
          currentValue: autoName ? ENABLED_LABEL : DISABLED_LABEL,
          values: [ENABLED_LABEL, DISABLED_LABEL],
        },
      ];
      if (autoName) {
        items.push({
          id: SESSION_AUTO_NAME_MODEL_KEY,
          label: "Session naming model",
          description: `Low-latency model used without reasoning. If unavailable or unsuccessful, ${SESSION_AUTO_NAME_FALLBACK_MODEL} is tried once.`,
          currentValue: namingModel,
          submenu: modelPickerSubmenu({
            choices: namingModelValues(ctx, namingModel).map((value) => {
              const separator = value.indexOf("/");
              return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
            }),
            onPick: (value) => {
              void writeSessionAutoNameModel(ctx, value);
            },
          }),
        });
      }
      items.push({
        id: PROMPT_SUGGESTION_KEY,
        label: "Prompt suggestions",
        description:
          "After each completed agent turn, predict your next prompt and show it as dim text in the empty editor; Tab fills it in. Uses openai-codex/gpt-6-luna, falling back to anthropic/claude-haiku-5-5, and costs one small request per turn. On by default.",
        currentValue: preferences.promptSuggestion === false ? DISABLED_LABEL : ENABLED_LABEL,
        values: [ENABLED_LABEL, DISABLED_LABEL],
      });
      items.push(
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
      );
      return items;
    },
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
      ctx.ui.notify(
        `Could not update agent language: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
    return { section: AGENT_SECTION_ID, focusId: "agentLanguage" };
  }
  return {};
}

export function resolveAgentPreferencesArgs(
  args: string,
  ctx: ExtensionCommandContext,
): { open: boolean; section?: string; focusId?: string } | undefined {
  const [command, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (command === "agent") {
    return { open: true, section: AGENT_SECTION_ID };
  }
  if (command === "language") {
    if (rest.length === 0) {
      return { open: true, section: AGENT_SECTION_ID, focusId: "agentLanguage" };
    }
    void writeLanguage(ctx, rest.join(" "));
    return { open: false };
  }
  if (command === "style") {
    if (rest.length === 0) {
      return { open: true, section: AGENT_SECTION_ID, focusId: "agentStyle" };
    }
    const name = rest.join(" ");
    if (!resolveAgentStyle(name)) {
      ctx.ui.notify(
        `Agent style "${name}" was not found; add it under ~/.pi/agent/agent-styles or pick another style in /preferences.`,
        "warning",
      );
      return { open: false };
    }
    void writeStyle(ctx, name);
    return { open: false };
  }
  if (command === "persona") {
    if (rest.length === 0) {
      return { open: true, section: AGENT_SECTION_ID, focusId: "agentPersona" };
    }
    const value = rest.join(" ");
    const persona = parsePersona(value);
    if (!persona) {
      ctx.ui.notify(
        `Agent persona "${value}" is not one of unset, critical, pessimistic.`,
        "warning",
      );
      return { open: false };
    }
    void writePersona(ctx, persona);
    return { open: false };
  }
  if (command === "usage-limit") {
    if (rest.length === 0) {
      return { open: true, section: AGENT_SECTION_ID, focusId: AGENT_ON_USAGE_LIMIT_KEY };
    }
    const value = rest.join(" ");
    const onUsageLimit = parseOnUsageLimit(value.toLowerCase());
    if (!onUsageLimit) {
      ctx.ui.notify(
        `On usage limit "${value}" is not one of ${ON_USAGE_LIMIT_VALUES.join(", ")}.`,
        "warning",
      );
      return { open: false };
    }
    void writeOnUsageLimit(ctx, onUsageLimit);
    return { open: false };
  }
  if (command === "daybreak") {
    if (rest.length === 0) {
      return { open: true, section: AGENT_SECTION_ID, focusId: DAYBREAK_DEFAULT_KEY };
    }
    const value = rest.join(" ");
    const daybreak = parseDaybreakValue(value);
    if (daybreak === undefined) {
      ctx.ui.notify(
        `Daybreak default "${value}" is not one of ${DAYBREAK_VALUES.join(", ")}.`,
        "warning",
      );
      return { open: false };
    }
    void writeDaybreakDefault(ctx, daybreak);
    return { open: false };
  }
  if (command === "diff") {
    if (rest.length === 0) {
      return { open: true, section: "appearance", focusId: DIFF_PANE_DEFAULT_KEY };
    }
    const value = rest.join(" ");
    const status = parseDiffPaneDefault(value);
    if (status === undefined) {
      ctx.ui.notify(
        `Diff panel default "${value}" is not one of ${DIFF_PANE_DEFAULT_VALUES.join(", ")}.`,
        "warning",
      );
      return { open: false };
    }
    void writeDiffPaneDefault(ctx, status);
    return { open: false };
  }
  if (command === "diff-wrap") {
    if (rest.length === 0) {
      return { open: true, section: "appearance", focusId: DIFF_PANE_WRAP_KEY };
    }
    const value = rest.join(" ");
    const wrap = parseDiffPaneWrap(value);
    if (wrap === undefined) {
      ctx.ui.notify(
        `Diff panel wrap "${value}" is not one of ${DIFF_PANE_WRAP_VALUES.join(", ")}.`,
        "warning",
      );
      return { open: false };
    }
    void writeDiffPaneWrap(ctx, wrap);
    return { open: false };
  }
  return undefined;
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
