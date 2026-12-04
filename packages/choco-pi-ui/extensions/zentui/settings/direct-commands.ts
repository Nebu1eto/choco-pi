import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  type FeatureAction,
  isValidWorkingLineIntervalMs,
  MAX_WORKING_LINE_INTERVAL_MS,
  MIN_WORKING_LINE_INTERVAL_MS,
  type SwitchableFeature,
  type WorkingLineComponentConfig,
  type WorkingLineComponentPatch,
} from "../config.ts";
import { normalizeWorkingLineMessages } from "../working-line.ts";
import {
  directCommandSuggestions,
  type EditorPatch,
  featureValue,
  type FooterPatch,
  pendingReloadSuffix,
  sessionOwner,
  type SettingsCommandDeps,
  type SettingsSection,
  type UserMessagesPatch,
  type ZentuiPreferencesArgsResolution,
  type ZentuiPreferencesFocus,
} from "./types.ts";

type DirectOperation = { feature: SwitchableFeature; action: FeatureAction };

const ACTION_WORDS = new Set(["enable", "enabled", "on", "disable", "disabled", "off", "toggle"]);

const DIRECT_TARGETS = new Map<string, SwitchableFeature>([
  ["viewportindicators", "viewportIndicators"],
  ["viewport indicators", "viewportIndicators"],
  ["messages", "userMessages"],
  ["user messages", "userMessages"],
  ["editor", "editor"],
  ["footer", "footer"],
  ["statusline", "footer"],
  ["status", "footer"],
  ["status line", "footer"],
]);

const FEATURE_LABELS = {
  editor: "Editor",
  viewportIndicators: "Editor viewport indicators",
  userMessages: "User messages",
  footer: "Footer",
} satisfies Record<SwitchableFeature, string>;

function parseAction(words: string[]): FeatureAction | undefined {
  if (words.includes("toggle")) return "toggle";
  if (words.some((word) => ["enable", "enabled", "on"].includes(word))) return "enable";
  if (words.some((word) => ["disable", "disabled", "off"].includes(word))) return "disable";
  return undefined;
}

function normalizedWords(args: string): string[] {
  return args.trim().toLowerCase().replaceAll(/[_-]+/g, " ").split(/\s+/g).filter(Boolean);
}

function parseDirectOperation(args: string): DirectOperation | undefined {
  const words = normalizedWords(args);
  const action = parseAction(words);
  if (!action) return undefined;
  const target = words.filter((word) => !ACTION_WORDS.has(word)).join(" ");
  const feature = DIRECT_TARGETS.get(target);
  return feature === undefined ? undefined : { feature, action };
}

function parseFormatCommand(args: string): { value: string | undefined } | undefined {
  const trimmed = args.trim();
  if (!trimmed.toLowerCase().startsWith("format")) return undefined;
  const rest = trimmed.slice("format".length).trim();
  if (!rest || rest.toLowerCase() === "clear") return { value: undefined };
  return {
    value:
      rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2 ? rest.slice(1, -1) : rest,
  };
}

function directSection(args: string): SettingsSection | undefined {
  const normalized = args.trim().toLowerCase().replaceAll("_", "-");
  if (
    normalized === "messages" ||
    normalized === "user-messages" ||
    normalized === "user messages"
  ) {
    return "userMessages";
  }
  if (normalized === "working-line" || normalized === "working line") return "workingLine";
  if (normalized === "statusline" || normalized === "status-line" || normalized === "status line")
    return "footer";
  return undefined;
}

function argumentCompletions(prefix: string): AutocompleteItem[] | null {
  const normalized = prefix.trimStart().toLowerCase();
  const matches = directCommandSuggestions
    .map((value) => ({ value, label: value }))
    .filter((item) => item.value.startsWith(normalized));
  return matches.length ? matches : null;
}

export function createSettingsAppliers(deps: SettingsCommandDeps) {
  const setEditor = (patch: EditorPatch, ctx: ExtensionContext) =>
    deps.setEditorComponent(patch, ctx);
  const setMessages = (patch: UserMessagesPatch, ctx: ExtensionContext) =>
    deps.setUserMessagesComponent(patch, ctx);
  const setFooter = (patch: FooterPatch, ctx: ExtensionContext) =>
    deps.setFooterComponent(patch, ctx);
  return { setEditor, setMessages, setFooter };
}

async function updateFooterFormat(
  value: string | undefined,
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const owned = sessionOwner(deps.sessionLifecycle);
  try {
    await deps.setFooterFormat(value ?? "", ctx);
    if (!owned()) return;
    deps.requestRender();
    if (!ctx.hasUI) return;
    ctx.ui.notify(
      value === undefined
        ? "Footer format cleared (using default layout)"
        : `Footer format: ${value}`,
      "info",
    );
  } catch (error) {
    if (owned() && ctx.hasUI) {
      ctx.ui.notify(`Could not update footer format: ${errorMessage(error)}`, "error");
    }
  }
}

async function applyDirectOperation(
  direct: DirectOperation,
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const owned = sessionOwner(deps.sessionLifecycle);
  try {
    const outcome = await deps.setFeatureState(direct.feature, direct.action, ctx);
    if (!outcome || !owned()) return;
    deps.requestRender();
    if (!ctx.hasUI) return;
    const value = `${featureValue(outcome.enabled)}${pendingReloadSuffix(outcome.result)}`;
    ctx.ui.notify(`${FEATURE_LABELS[direct.feature]}: ${value}`, "info");
  } catch (error) {
    if (owned() && ctx.hasUI) {
      ctx.ui.notify(`Could not update choco-ui settings: ${errorMessage(error)}`, "error");
    }
  }
}

export async function resolveZentuiPreferencesArgs(
  args: string,
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<ZentuiPreferencesArgsResolution | undefined> {
  const format = parseFormatCommand(args);
  if (format) {
    await updateFooterFormat(format.value, deps, ctx);
    return { open: false };
  }
  const direct = parseDirectOperation(args);
  if (direct) {
    await applyDirectOperation(direct, deps, ctx);
    return { open: false };
  }
  const initialSection = directSection(args);
  if (args.trim() && !initialSection) return undefined;
  const resolved: ZentuiPreferencesArgsResolution = { open: true };
  if (initialSection) resolved.section = initialSection;
  return resolved;
}

type WorkingLineSpeedEdit = {
  label: string;
  focusId: string;
  current: (workingLine: WorkingLineComponentConfig) => number;
  patch: (intervalMs: number) => WorkingLineComponentPatch;
};

const WORKING_LINE_SPEED_EDITS = new Map<string, WorkingLineSpeedEdit>([
  [
    "edit-working-line-spinner-speed",
    {
      label: "Spinner speed",
      focusId: "workingLineSpinnerSpeed",
      current: (workingLine) => workingLine.spinnerIntervalMs,
      patch: (intervalMs) => ({ spinnerIntervalMs: intervalMs }),
    },
  ],
  [
    "edit-working-line-text-speed",
    {
      label: "Text motion speed",
      focusId: "workingLineTextSpeed",
      current: (workingLine) => workingLine.textIntervalMs,
      patch: (intervalMs) => ({ textIntervalMs: intervalMs }),
    },
  ],
]);

function parseIntervalMs(text: string): number {
  const trimmed = text.trim();
  return /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

type OwnedEdit = {
  readonly deps: SettingsCommandDeps;
  readonly ctx: ExtensionCommandContext;
  readonly owned: () => boolean;
};

async function applyWorkingLineSpeedEdit(
  edit: WorkingLineSpeedEdit,
  before: number,
  { deps, ctx, owned }: OwnedEdit,
): Promise<void> {
  const range = `${MIN_WORKING_LINE_INTERVAL_MS}–${MAX_WORKING_LINE_INTERVAL_MS} ms`;
  const edited = await ctx.ui.input(`${edit.label} (${range})`, String(before));
  if (!owned()) return;
  if (edited === undefined) {
    ctx.ui.notify(`${edit.label} unchanged (input canceled)`, "info");
    return;
  }
  const intervalMs = parseIntervalMs(edited);
  if (!isValidWorkingLineIntervalMs(intervalMs)) {
    ctx.ui.notify(
      `${edit.label} must be a whole number from ${MIN_WORKING_LINE_INTERVAL_MS} to ${MAX_WORKING_LINE_INTERVAL_MS} ms; unchanged.`,
      "warning",
    );
    return;
  }
  const result = await deps.setWorkingLineComponent(edit.patch(intervalMs), ctx);
  if (!owned()) return;
  ctx.ui.notify(`${edit.label}: ${intervalMs} ms${pendingReloadSuffix(result)}`, "info");
}

function notifyEditFailure(edit: OwnedEdit, error: RuntimeValue): void {
  if (!edit.owned()) return;
  edit.ctx.ui.notify(`Could not update choco-ui settings: ${errorMessage(error)}`, "error");
}

async function editWorkingLineSpeed(
  speedEdit: WorkingLineSpeedEdit,
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<ZentuiPreferencesFocus> {
  const edit: OwnedEdit = { deps, ctx, owned: sessionOwner(deps.sessionLifecycle) };
  const before = speedEdit.current(deps.getConfig().components.workingLine);
  try {
    await applyWorkingLineSpeedEdit(speedEdit, before, edit);
  } catch (error) {
    notifyEditFailure(edit, error);
  }
  return { section: "workingLine", focusId: speedEdit.focusId };
}

async function applyWorkingLineMessagesEdit({ deps, ctx, owned }: OwnedEdit): Promise<void> {
  const before = deps.getConfig().components.workingLine.messages.values.join("\n");
  const edited = await ctx.ui.editor("Working line message list", before);
  if (edited === undefined || !owned()) return;
  const values = normalizeWorkingLineMessages(edited.split(/\r?\n/));
  const result = await deps.setWorkingLineComponent({ messages: { values } }, ctx);
  if (!owned()) return;
  const fallbackNote = values.length === 0 ? " (using styled Working…)" : "";
  ctx.ui.notify(
    `Message list: ${values.length}${fallbackNote}${pendingReloadSuffix(result)}`,
    "info",
  );
}

async function editWorkingLineMessages(
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<ZentuiPreferencesFocus> {
  const edit: OwnedEdit = { deps, ctx, owned: sessionOwner(deps.sessionLifecycle) };
  try {
    await applyWorkingLineMessagesEdit(edit);
  } catch (error) {
    notifyEditFailure(edit, error);
  }
  return { section: "workingLine", focusId: "workingLineMessageList" };
}

export async function runZentuiPreferencesOutcome(
  outcome: string,
  deps: SettingsCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<ZentuiPreferencesFocus | undefined> {
  const speedEdit = WORKING_LINE_SPEED_EDITS.get(outcome);
  if (speedEdit) return editWorkingLineSpeed(speedEdit, deps, ctx);
  if (outcome === "edit-working-line-messages") return editWorkingLineMessages(deps, ctx);
  return undefined;
}

export function zentuiPreferencesCompletions(prefix: string): AutocompleteItem[] | null {
  return argumentCompletions(prefix);
}
