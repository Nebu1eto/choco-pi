import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type CompactFooterMaxLines,
  isExtensionStatusColorMode,
  isExtensionStatusPlacement,
  isPaddingRows,
  isSeparatorStyle,
  type MinimalistConfig,
  type WorkingLineComponentPatch,
} from "../config.ts";
import { isIconMode } from "../icons.ts";
import {
  extensionStatusLabel,
  footerSegmentSettingFromId,
  thirdPartyStatusSettingFromId,
} from "./sections.ts";
import {
  type ApplyResult,
  contextStyleValues,
  type EditorPatch,
  editorStyleId,
  type FooterPatch,
  footerSegmentSettingLabels,
  footerStyleId,
  isColorSource,
  isFeatureState,
  minimalistContextFormatValues,
  minimalistPathDisplayValues,
  pathDepthValues,
  pathDisplayModeValues,
  pendingReloadSuffix,
  type PreferencesExtraSection,
  sessionOwner,
  type SettingsCommandDeps,
  type UserMessagesPatch,
  userMessageStyleId,
  workingLineSpinnerId,
  workingLineSpinnerSpeedPresets,
  workingLineTextAnimationValues,
  workingLineTextSpeedPresets,
  type ZentuiPreferencesPanelOptions,
} from "./types.ts";

export interface SettingChangeContext {
  ctx: ExtensionContext;
  deps: SettingsCommandDeps;
  tui: ZentuiPreferencesPanelOptions["tui"];
  owners: Map<string, PreferencesExtraSection>;
  setEditor: (patch: EditorPatch, ctx: ExtensionContext) => Promise<ApplyResult | undefined>;
  setMessages: (patch: UserMessagesPatch, ctx: ExtensionContext) => Promise<void>;
  setFooter: (patch: FooterPatch, ctx: ExtensionContext) => Promise<void>;
  finishSettings: (result: string) => void;
  notifyChange: (label: string, value: string, result?: ApplyResult) => void;
  notifyWorkingLineChange: (
    label: string,
    value: string,
    result: ApplyResult | undefined,
    previewChanged?: boolean,
  ) => void;
  stopPreview: (reset?: boolean) => void;
  updateValue: (id: string, value: string) => void;
  rebuildList: (focusId?: string) => void;
}

interface SettingChange {
  readonly context: SettingChangeContext;
  readonly id: string;
  readonly newValue: string;
  readonly enabled: boolean | undefined;
  readonly owned: () => boolean;
}

type SettingSection = (change: SettingChange) => Promise<boolean> | boolean;

type MinimalistToggle = "contextGauge" | "showSessionName" | "showTimer" | "showCost" | "showGit";

const MINIMALIST_TOGGLES = new Map<string, MinimalistToggle>([
  ["minimalistContextGauge", "contextGauge"],
  ["minimalistShowSessionName", "showSessionName"],
  ["minimalistShowTimer", "showTimer"],
  ["minimalistShowCost", "showCost"],
  ["minimalistShowGit", "showGit"],
]);

const WORKING_LINE_SEGMENTS = new Map<string, "tool" | "elapsed" | "thought" | "tokens">([
  ["workingLineTool", "tool"],
  ["workingLineElapsed", "elapsed"],
  ["workingLineThought", "thought"],
  ["workingLineTokens", "tokens"],
]);

const COMPACT_FOOTER_MAX_LINES = new Map<string, CompactFooterMaxLines>([
  ["1", 1],
  ["2", 2],
  ["3", 3],
  ["unlimited", "unlimited"],
]);

function oneOf<Value extends string>(
  values: readonly Value[],
  candidate: string,
): Value | undefined {
  return values.find((value) => value === candidate);
}

async function commit<Result>(
  change: SettingChange,
  label: string,
  apply: () => Promise<Result>,
  focusId?: string,
): Promise<true> {
  await apply();
  if (!change.owned()) return true;
  if (focusId === undefined) change.context.updateValue(change.id, change.newValue);
  else change.context.rebuildList(focusId);
  change.context.notifyChange(label, change.newValue);
  return true;
}

async function commitWorkingLine(
  change: SettingChange,
  label: string,
  patch: WorkingLineComponentPatch,
  previewChanged?: boolean,
): Promise<true> {
  const { deps, ctx, updateValue, notifyWorkingLineChange } = change.context;
  const result = await deps.setWorkingLineComponent(patch, ctx);
  if (!change.owned()) return true;
  updateValue(change.id, change.newValue);
  notifyWorkingLineChange(label, change.newValue, result, previewChanged);
  return true;
}

function handleOwnedSetting(context: SettingChangeContext, id: string, newValue: string): boolean {
  const owner = context.owners.get(id);
  if (!owner) return false;
  const change = owner.handleChange(id, newValue);
  if (change.kind === "outcome") {
    context.finishSettings(change.outcome);
    return true;
  }
  if (change.kind === "rebuild") context.rebuildList(id);
  else context.updateValue(id, newValue);
  context.tui.requestRender();
  return true;
}

async function saveEditorEnabled(
  { ctx, deps, setEditor }: SettingChangeContext,
  enabled: boolean,
  newValue: string,
): Promise<void> {
  const owned = sessionOwner(deps.sessionLifecycle);
  try {
    const result = await setEditor({ enabled }, ctx);
    if (!owned()) return;
    deps.requestRender();
    ctx.ui.notify(`Editor: ${newValue}${pendingReloadSuffix(result)}`, "info");
  } catch (error) {
    if (owned())
      ctx.ui.notify(`Could not update choco-ui settings: ${errorMessage(error)}`, "error");
  }
}

function deferEditorEnabled({ context, newValue }: SettingChange, enabled: boolean): true {
  context.finishSettings("close");
  context.deps.sessionLifecycle.defer(() => {
    void saveEditorEnabled(context, enabled, newValue);
  });
  return true;
}

function handleEditor(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  if (id === "editorEnabled" && enabled !== undefined) return deferEditorEnabled(change, enabled);
  const style = id === "editorStyle" ? editorStyleId(newValue) : undefined;
  if (!style) return handleEditorOptions(change);
  return commit(
    change,
    "Editor style",
    () => context.setEditor({ style }, context.ctx),
    "editorStyle",
  );
}

function handleEditorOptions(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, setEditor } = context;
  if (id === "editorColorSource" && isColorSource(newValue)) {
    return commit(change, "Editor colors", () => setEditor({ colorSource: newValue }, ctx));
  }
  if (id === "editorModelLabel" && (newValue === "id" || newValue === "name")) {
    return commit(change, "Editor model label", () => setEditor({ modelLabel: newValue }, ctx));
  }
  if (id === "editorBorderColorMode" && (newValue === "static" || newValue === "adaptive")) {
    return commit(change, "Editor border color", () =>
      setEditor({ borderColorMode: newValue }, ctx),
    );
  }
  if (id === "editorViewportIndicators" && enabled !== undefined) {
    return commit(change, "Editor viewport indicators", () =>
      setEditor({ viewportIndicators: enabled }, ctx),
    );
  }
  if (id === "editorPaddingRows" && isPaddingRows(newValue)) {
    return commit(change, "Editor padding rows", () => setEditor({ paddingRows: newValue }, ctx));
  }
  return false;
}

function minimalistPatch({
  id,
  newValue,
  enabled,
}: SettingChange): Partial<MinimalistConfig> | undefined {
  const pathDisplay = oneOf(minimalistPathDisplayValues, newValue);
  if (id === "minimalistPathDisplay" && pathDisplay) return { pathDisplay };
  const contextFormat = oneOf(minimalistContextFormatValues, newValue);
  if (id === "minimalistContextFormat" && contextFormat) return { contextFormat };
  const key = MINIMALIST_TOGGLES.get(id);
  if (enabled === undefined || !key) return undefined;
  return { [key]: enabled };
}

async function handleMinimalist(change: SettingChange): Promise<boolean> {
  if (!change.id.startsWith("minimalist")) return false;
  const patch = minimalistPatch(change);
  if (!patch) return true;
  const { context, id, newValue } = change;
  await context.deps.setMinimalist(patch, context.ctx);
  if (!change.owned()) return true;
  context.updateValue(id, newValue);
  context.notifyChange(id, newValue);
  return true;
}

function handleUserMessages(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, setMessages } = context;
  if (id === "userMessagesEnabled" && enabled !== undefined) {
    return commit(change, "User messages", () => setMessages({ enabled }, ctx));
  }
  const style = id === "userMessagesStyle" ? userMessageStyleId(newValue) : undefined;
  if (style) {
    return commit(change, "Message style", () => setMessages({ style }, ctx), "userMessagesStyle");
  }
  if (id === "userMessagesColorSource" && isColorSource(newValue)) {
    return commit(change, "Message colors", () => setMessages({ colorSource: newValue }, ctx));
  }
  if (id === "userMessagesPaddingRows" && isPaddingRows(newValue)) {
    return commit(change, "Message padding rows", () =>
      setMessages({ paddingRows: newValue }, ctx),
    );
  }
  return false;
}

async function handleWorkingLineSpeed(change: SettingChange): Promise<boolean> {
  const { id, newValue, context } = change;
  if (id !== "workingLineSpinnerSpeed" && id !== "workingLineTextSpeed") return false;
  const spinnerSpeed = id === "workingLineSpinnerSpeed";
  if (newValue === "Custom…") {
    context.finishSettings(
      spinnerSpeed ? "edit-working-line-spinner-speed" : "edit-working-line-text-speed",
    );
    return true;
  }
  const presets = spinnerSpeed ? workingLineSpinnerSpeedPresets : workingLineTextSpeedPresets;
  const intervalMs = presets.find((preset) => preset.label === newValue)?.intervalMs;
  if (intervalMs === undefined) return true;
  const result = await context.deps.setWorkingLineComponent(
    spinnerSpeed ? { spinnerIntervalMs: intervalMs } : { textIntervalMs: intervalMs },
    context.ctx,
  );
  if (!change.owned()) return true;
  context.updateValue(id, newValue);
  context.notifyWorkingLineChange(
    spinnerSpeed ? "Spinner speed" : "Text motion speed",
    `${intervalMs} ms`,
    result,
  );
  return true;
}

function handleWorkingLineToggles(change: SettingChange): Promise<boolean> | boolean {
  const { id, enabled } = change;
  if (enabled === undefined) return false;
  if (id === "workingLineEnabled") return commitWorkingLine(change, "Working line", { enabled });
  if (id === "workingLineTurnSummary") {
    return commitWorkingLine(change, "Turn summary", { turnSummary: enabled }, false);
  }
  if (id === "workingLineAnimateSpinnerColor") {
    return commitWorkingLine(change, "Animate spinner color", { animateSpinnerColor: enabled });
  }
  if (id === "workingLineCustomMessages") {
    return commitWorkingLine(change, "Custom messages", { messages: { custom: enabled } });
  }
  const segment = WORKING_LINE_SEGMENTS.get(id);
  if (!segment) return false;
  return commitWorkingLine(change, id.slice("workingLine".length), {
    segments: { [segment]: enabled },
  });
}

async function handleWorkingLine(change: SettingChange): Promise<boolean> {
  const { id, newValue } = change;
  if (await handleWorkingLineToggles(change)) return true;
  const spinner = id === "workingLineSpinner" ? workingLineSpinnerId(newValue) : undefined;
  if (spinner) return commitWorkingLine(change, "Spinner", { spinner });
  if (await handleWorkingLineSpeed(change)) return true;
  const textAnimation = oneOf(workingLineTextAnimationValues, newValue);
  if (id === "workingLineTextAnimation" && textAnimation) {
    return commitWorkingLine(change, "Text animation", { textAnimation });
  }
  if (id === "workingLineColorSource" && isColorSource(newValue)) {
    return commitWorkingLine(change, "Color source", { colorSource: newValue });
  }
  if (id !== "workingLineMessageList") return false;
  change.context.finishSettings("edit-working-line-messages");
  return true;
}

function handleSelectorBorders(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, deps } = context;
  if (id === "selectorBordersEnabled" && enabled !== undefined) {
    return commit(change, "Selector borders", () =>
      deps.setSelectorBordersComponent({ enabled }, ctx),
    );
  }
  if (id === "selectorBordersStyle" && newValue === "zentui") {
    return commit(change, "Selector border style", () =>
      deps.setSelectorBordersComponent({ style: newValue }, ctx),
    );
  }
  if (id === "selectorBordersColorSource" && isColorSource(newValue)) {
    return commit(change, "Selector border colors", () =>
      deps.setSelectorBordersComponent({ colorSource: newValue }, ctx),
    );
  }
  if (id === "iconMode" && isIconMode(newValue)) {
    return commit(change, "Icon mode", () => deps.setIconMode(newValue));
  }
  return false;
}

function handleFooterComponent(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, deps, setFooter } = context;
  const style = id === "footerStyle" ? footerStyleId(newValue) : undefined;
  if (style) return commit(change, "Footer style", () => setFooter({ style }, ctx), "footerStyle");
  if (id === "footerColorSource" && isColorSource(newValue)) {
    return commit(change, "Footer colors", () => setFooter({ colorSource: newValue }, ctx));
  }
  if (id === "footerModelLabel" && (newValue === "id" || newValue === "name")) {
    return commit(change, "Footer model label", () => setFooter({ modelLabel: newValue }, ctx));
  }
  if (id === "responsiveFooter" && enabled !== undefined) {
    return commit(change, "Responsive footer", () =>
      deps.setResponsiveFooter({ responsiveFooter: enabled }, ctx),
    );
  }
  const compactFooterMaxLines = COMPACT_FOOTER_MAX_LINES.get(newValue);
  if (id === "compactFooterMaxLines" && compactFooterMaxLines !== undefined) {
    return commit(change, "Compact footer rows", () =>
      deps.setResponsiveFooter({ compactFooterMaxLines }, ctx),
    );
  }
  return false;
}

function handleFooterLayout(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, deps } = context;
  const contextStyle = oneOf(contextStyleValues, newValue);
  if (id === "contextStyle" && contextStyle) {
    return commit(change, "Context style", () => deps.setContextStyle(contextStyle));
  }
  if (id === "separator" && isSeparatorStyle(newValue)) {
    return commit(change, "Separator", () => deps.setSeparator(newValue));
  }
  const pathDisplayMode = oneOf(pathDisplayModeValues, newValue);
  if (id === "pathDisplay" && pathDisplayMode) {
    return commit(change, "Path display", () => deps.setPathDisplay({ mode: pathDisplayMode }));
  }
  if (id === "pathDepth" && pathDepthValues.includes(newValue)) {
    return commit(change, "Path depth", () => deps.setPathDisplay({ depth: Number(newValue) }));
  }
  const segment = footerSegmentSettingFromId(id);
  if (segment && enabled !== undefined) {
    return commit(change, footerSegmentSettingLabels[segment], () =>
      deps.setFooterSegments({ [segment]: enabled }, ctx),
    );
  }
  return false;
}

function handleGit(change: SettingChange): Promise<boolean> | boolean {
  const { id, newValue, enabled, context } = change;
  const { ctx, deps } = context;
  if (id === "branchLength") {
    const maxLength = newValue === "full" ? "full" : Number(newValue);
    if (maxLength !== "full" && (!Number.isInteger(maxLength) || maxLength <= 0)) return true;
    return commit(change, "Branch length", () => deps.setGitBranch({ maxLength }));
  }
  if (enabled === undefined) return false;
  if (id === "gitCommitOnlyDetached") {
    return commit(change, "Commit only on detached HEAD", () =>
      deps.setGitCommit({ onlyDetached: enabled }, ctx),
    );
  }
  if (id === "gitCommitShowTag") {
    return commit(change, "Show exact-match tag", () =>
      deps.setGitCommit({ showTag: enabled }, ctx),
    );
  }
  if (id === "gitMetricsOnlyNonzero") {
    return commit(change, "Hide zero metrics", () =>
      deps.setGitMetrics({ onlyNonzero: enabled }, ctx),
    );
  }
  if (id === "gitMetricsIgnoreSubmodules") {
    return commit(change, "Ignore submodules", () =>
      deps.setGitMetrics({ ignoreSubmodules: enabled }, ctx),
    );
  }
  return false;
}

async function handleExtensionStatuses(change: SettingChange): Promise<boolean> {
  const { id, newValue, enabled, context } = change;
  const { deps } = context;
  if (id === "extensionStatusDefaultPlacement" && isExtensionStatusPlacement(newValue)) {
    return commit(
      change,
      "Default extension status placement",
      () => deps.setExtensionStatusDefaultPlacement(newValue),
      "extensionStatusDefaultPlacement",
    );
  }
  const thirdParty = thirdPartyStatusSettingFromId(id);
  if (thirdParty?.kind === "visible" && enabled !== undefined) {
    if (enabled) await deps.clearExtensionStatusPlacement(thirdParty.key);
    else await deps.setExtensionStatusPlacement(thirdParty.key, "off");
    if (!change.owned()) return true;
    context.rebuildList(id);
    context.notifyChange(`Status ${extensionStatusLabel(thirdParty.key)}`, newValue);
    return true;
  }
  if (thirdParty?.kind === "placement" && isExtensionStatusPlacement(newValue)) {
    return commit(change, `Third-party status ${thirdParty.key} placement`, () =>
      deps.setExtensionStatusPlacement(thirdParty.key, newValue),
    );
  }
  if (thirdParty?.kind === "colorMode" && isExtensionStatusColorMode(newValue)) {
    return commit(change, `Third-party status ${thirdParty.key} color`, () =>
      deps.setExtensionStatusColorMode(thirdParty.key, newValue),
    );
  }
  return false;
}

const SETTING_SECTIONS: readonly SettingSection[] = [
  handleEditor,
  handleMinimalist,
  handleUserMessages,
  handleWorkingLine,
  handleSelectorBorders,
  handleFooterComponent,
  handleFooterLayout,
  handleGit,
  handleExtensionStatuses,
];

function reportChangeFailure(context: SettingChangeContext, id: string, error: RuntimeValue): void {
  context.stopPreview();
  context.rebuildList(id);
  context.tui.requestRender();
  context.ctx.ui.notify(`Could not update choco-ui settings: ${errorMessage(error)}`, "error");
}

export async function handleZentuiSettingChange(
  context: SettingChangeContext,
  id: string,
  newValue: string,
): Promise<void> {
  try {
    if (handleOwnedSetting(context, id, newValue)) return;
  } catch (error) {
    reportChangeFailure(context, id, error);
    return;
  }
  const owned = sessionOwner(context.deps.sessionLifecycle);
  try {
    const enabled = isFeatureState(newValue) ? newValue === "enabled" : undefined;
    const change: SettingChange = { context, id, newValue, enabled, owned };
    for (const section of SETTING_SECTIONS) {
      if (await section(change)) return;
    }
  } catch (error) {
    if (owned()) reportChangeFailure(context, id, error);
  }
}
