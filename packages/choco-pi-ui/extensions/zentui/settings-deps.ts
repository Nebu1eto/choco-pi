import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  clearExtensionStatusPlacement,
  type ContextStyle,
  type ExtensionStatusColorMode,
  type ExtensionStatusPlacement,
  type FeatureAction,
  featureEnabled,
  type FooterSegmentsConfig,
  type GitBranchConfig,
  type GitCommitConfig,
  type GitMetricsConfig,
  type IconMode,
  type MinimalistConfig,
  type PathDisplayConfig,
  type PolishedTuiConfig,
  type SelectorBordersComponentConfig,
  type SeparatorStyle,
  type StarshipFooterStyleConfig,
  saveEditorComponentPatch,
  saveExtensionStatusColorMode,
  saveExtensionStatusDefaultPlacement,
  saveExtensionStatusPlacement,
  saveFeatureState,
  saveFooterComponentPatch,
  saveIconsModePatch,
  saveMinimalistEditorStylePatch,
  saveSelectorBordersComponentPatch,
  saveStarshipFooterStylePatch,
  saveUserMessagesComponentPatch,
  saveWorkingLineComponentPatch,
  type SwitchableFeature,
  type WorkingLineComponentPatch,
} from "./config.ts";
import { activeFooterReferences, sameReferences } from "./footer-ownership.ts";
import type {
  ApplyResult,
  EditorPatch,
  FeatureStateOutcome,
  FooterPatch,
  SettingsCommandDeps,
  UserMessagesPatch,
} from "./settings/types.ts";
import { footerStyleOf, isTuiContext, type ZentuiRuntime } from "./zentui-runtime.ts";

type SaveConfig = () => Promise<PolishedTuiConfig>;

type ResponsiveFooterPatch = Partial<
  Pick<PolishedTuiConfig, "responsiveFooter" | "compactFooterMaxLines">
>;

const APPLIED: ApplyResult = { applied: true };

async function applyFooterDependencyChange(
  runtime: ZentuiRuntime,
  ctx: ExtensionContext,
  save: SaveConfig,
): Promise<void> {
  const previousConfig = await runtime.persistConfig(save);
  if (!previousConfig) return;
  const before = activeFooterReferences(previousConfig);
  const after = activeFooterReferences(runtime.config);
  if (sameReferences(before, after)) return;
  runtime.sessionTimer.reconcile();
  runtime.project.reconcile(ctx, true);
}

function responsiveStylePatch(patch: ResponsiveFooterPatch): Partial<StarshipFooterStyleConfig> {
  const stylePatch: Partial<StarshipFooterStyleConfig> = {};
  if (patch.responsiveFooter !== undefined) stylePatch.responsive = patch.responsiveFooter;
  if (patch.compactFooterMaxLines !== undefined) {
    stylePatch.compactMaxLines = patch.compactFooterMaxLines;
  }
  return stylePatch;
}

function applyEditorPatch(
  runtime: ZentuiRuntime,
  patch: EditorPatch,
  ctx: ExtensionContext,
): ApplyResult {
  const result =
    patch.enabled !== undefined && isTuiContext(ctx) ? runtime.editor.reconcile(ctx) : undefined;
  if (patch.style !== undefined && patch.style !== "minimalist") {
    runtime.agentTimer.setDecorationActive(false);
  }
  if (patch.modelLabel !== undefined) runtime.syncFooterState(ctx);
  runtime.project.reconcile(ctx);
  runtime.agentTimer.reconcile();
  runtime.refresh();
  if (!result || result.ok) return APPLIED;
  return { applied: false, reason: result.reason };
}

function applyUserMessagesPatch(runtime: ZentuiRuntime, patch: UserMessagesPatch): void {
  if (patch.enabled !== undefined || patch.style !== undefined) runtime.reconcileUserMessages();
  runtime.refresh();
}

function applyFooterPatch(
  runtime: ZentuiRuntime,
  patch: FooterPatch,
  previous: PolishedTuiConfig,
  ctx: ExtensionContext,
): void {
  const styleChanged = footerStyleOf(runtime.config) !== footerStyleOf(previous);
  if (patch.style !== undefined) runtime.reconcileFooter(ctx);
  if (patch.modelLabel !== undefined) runtime.syncFooterState(ctx);
  runtime.project.reconcile(ctx, styleChanged);
  runtime.sessionTimer.reconcile();
  runtime.refresh();
}

function applyFeatureState(
  runtime: ZentuiRuntime,
  feature: SwitchableFeature,
  previous: PolishedTuiConfig,
  ctx: ExtensionContext,
): ApplyResult {
  const components = runtime.config.components;
  if (feature === "editor") {
    return applyEditorPatch(runtime, { enabled: components.editor.enabled }, ctx);
  }
  if (feature === "viewportIndicators") {
    const patch = { viewportIndicators: components.editor.viewportIndicators };
    return applyEditorPatch(runtime, patch, ctx);
  }
  if (feature === "userMessages") {
    applyUserMessagesPatch(runtime, { enabled: components.userMessages.enabled });
  } else {
    applyFooterPatch(runtime, { style: components.footer.style }, previous, ctx);
  }
  return APPLIED;
}

function editorSettings(
  runtime: ZentuiRuntime,
): Pick<SettingsCommandDeps, "setEditorComponent" | "setMinimalist" | "setFeatureState"> {
  return {
    async setEditorComponent(patch: EditorPatch, ctx: ExtensionContext) {
      if (!(await runtime.persistConfig(() => saveEditorComponentPatch(patch)))) return undefined;
      return applyEditorPatch(runtime, patch, ctx);
    },
    async setMinimalist(patch: Partial<MinimalistConfig>, ctx: ExtensionContext) {
      if (!(await runtime.persistConfig(() => saveMinimalistEditorStylePatch(patch)))) return;
      runtime.agentTimer.reconcile();
      runtime.project.reconcile(
        ctx,
        patch.pathDisplay !== undefined || patch.showGit !== undefined,
      );
      runtime.refresh();
    },
    async setFeatureState(
      feature: SwitchableFeature,
      action: FeatureAction,
      ctx: ExtensionContext,
    ): Promise<FeatureStateOutcome | undefined> {
      const previous = await runtime.persistConfig(() => saveFeatureState(feature, action));
      if (!previous) return undefined;
      return {
        enabled: featureEnabled(runtime.config.components, feature),
        result: applyFeatureState(runtime, feature, previous, ctx),
      };
    },
  };
}

function componentSettings(
  runtime: ZentuiRuntime,
): Pick<
  SettingsCommandDeps,
  "setUserMessagesComponent" | "setWorkingLineComponent" | "setSelectorBordersComponent"
> {
  return {
    async setUserMessagesComponent(patch: UserMessagesPatch, _ctx: ExtensionContext) {
      if (!(await runtime.persistConfig(() => saveUserMessagesComponentPatch(patch)))) return;
      applyUserMessagesPatch(runtime, patch);
    },
    async setWorkingLineComponent(patch: WorkingLineComponentPatch, ctx: ExtensionContext) {
      if (!(await runtime.persistConfig(() => saveWorkingLineComponentPatch(patch)))) {
        return undefined;
      }
      return runtime.workingLine.reconcile(ctx);
    },
    async setSelectorBordersComponent(
      patch: Partial<SelectorBordersComponentConfig>,
      _ctx: ExtensionContext,
    ) {
      if (!(await runtime.persistConfig(() => saveSelectorBordersComponentPatch(patch)))) return;
      if (patch.enabled !== undefined || patch.style !== undefined) {
        runtime.reconcileSelectorBorders();
      }
      runtime.refresh();
    },
  };
}

function footerLayoutSettings(
  runtime: ZentuiRuntime,
): Pick<
  SettingsCommandDeps,
  "setFooterComponent" | "setFooterSegments" | "setFooterFormat" | "setResponsiveFooter"
> {
  return {
    async setFooterComponent(patch: FooterPatch, ctx: ExtensionContext) {
      const previous = await runtime.persistConfig(() => saveFooterComponentPatch(patch));
      if (previous) applyFooterPatch(runtime, patch, previous, ctx);
    },
    async setFooterSegments(patch: Partial<FooterSegmentsConfig>, ctx: ExtensionContext) {
      await applyFooterDependencyChange(runtime, ctx, () =>
        saveStarshipFooterStylePatch({ segments: patch }),
      );
    },
    async setFooterFormat(value: string, ctx: ExtensionContext) {
      await applyFooterDependencyChange(runtime, ctx, () =>
        saveStarshipFooterStylePatch({ format: value }),
      );
    },
    async setResponsiveFooter(patch: ResponsiveFooterPatch, ctx: ExtensionContext) {
      const stylePatch = responsiveStylePatch(patch);
      await applyFooterDependencyChange(runtime, ctx, () =>
        saveStarshipFooterStylePatch(stylePatch),
      );
    },
  };
}

function footerStyleSettings(
  runtime: ZentuiRuntime,
): Pick<
  SettingsCommandDeps,
  | "setIconMode"
  | "setContextStyle"
  | "setSeparator"
  | "setPathDisplay"
  | "setGitBranch"
  | "setGitCommit"
  | "setGitMetrics"
> {
  return {
    async setIconMode(mode: IconMode) {
      await runtime.persistConfig(() => saveIconsModePatch(mode));
    },
    async setContextStyle(style: ContextStyle) {
      await runtime.persistConfig(() => saveStarshipFooterStylePatch({ contextStyle: style }));
    },
    async setSeparator(separator: SeparatorStyle) {
      await runtime.persistConfig(() => saveStarshipFooterStylePatch({ separator }));
    },
    async setPathDisplay(patch: Partial<PathDisplayConfig>) {
      await runtime.persistConfig(() => saveStarshipFooterStylePatch({ pathDisplay: patch }));
    },
    async setGitBranch(patch: Partial<GitBranchConfig>) {
      await runtime.persistConfig(() => saveStarshipFooterStylePatch({ gitBranch: patch }));
    },
    async setGitCommit(
      patch: Partial<Pick<GitCommitConfig, "onlyDetached" | "showTag">>,
      ctx: ExtensionContext,
    ) {
      const current = await runtime.persistConfig(() =>
        saveStarshipFooterStylePatch({ gitCommit: patch }),
      );
      if (current && patch.showTag !== undefined) runtime.project.reconcile(ctx, true);
    },
    async setGitMetrics(patch: Partial<GitMetricsConfig>, ctx: ExtensionContext) {
      const current = await runtime.persistConfig(() =>
        saveStarshipFooterStylePatch({ gitMetrics: patch }),
      );
      if (current && patch.ignoreSubmodules !== undefined) runtime.project.reconcile(ctx, true);
    },
  };
}

function extensionStatusSettings(
  runtime: ZentuiRuntime,
): Pick<
  SettingsCommandDeps,
  | "getActiveExtensionStatuses"
  | "setExtensionStatusDefaultPlacement"
  | "setExtensionStatusPlacement"
  | "clearExtensionStatusPlacement"
  | "setExtensionStatusColorMode"
> {
  return {
    getActiveExtensionStatuses() {
      return runtime.footer.extensionStatuses();
    },
    async setExtensionStatusDefaultPlacement(placement: ExtensionStatusPlacement) {
      await runtime.persistConfig(() => saveExtensionStatusDefaultPlacement(placement));
    },
    async setExtensionStatusPlacement(key: string, placement: ExtensionStatusPlacement) {
      await runtime.persistConfig(() => saveExtensionStatusPlacement(key, placement));
    },
    async clearExtensionStatusPlacement(key: string) {
      await runtime.persistConfig(() => clearExtensionStatusPlacement(key));
    },
    async setExtensionStatusColorMode(key: string, colorMode: ExtensionStatusColorMode) {
      await runtime.persistConfig(() => saveExtensionStatusColorMode(key, colorMode));
    },
  };
}

export function createSettingsDeps(runtime: ZentuiRuntime): SettingsCommandDeps {
  return {
    sessionLifecycle: runtime.lifecycle,
    getConfig: () => runtime.config,
    ...editorSettings(runtime),
    ...componentSettings(runtime),
    ...footerLayoutSettings(runtime),
    ...footerStyleSettings(runtime),
    ...extensionStatusSettings(runtime),
    requestRender() {
      runtime.refresh();
    },
  };
}
