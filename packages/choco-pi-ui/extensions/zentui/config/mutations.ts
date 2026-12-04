import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type IconMode, normalizeIconMode } from "../icons.ts";
import { isBigInt, isBoolean, isString } from "../runtime-values.ts";
import { normalizeWorkingLineMessages } from "../working-line.ts";
import { defaultConfig } from "./defaults.ts";
import {
  type ConfigRecord,
  isExtensionStatusPlacement,
  isRecord,
  parseCompactFooterMaxLines,
  parseContextStyle,
  parseEditorBorderColorMode,
  parseEditorModelLabel,
  parseEditorStyle,
  parseSeparatorStyle,
  validColorSourceEntries,
  validFooterSegmentEntries,
  validUiFeatureEntries,
} from "./parse.ts";
import { recordValue } from "./resolve.ts";
import {
  deleteLegacyEditorCopyFriendly,
  deleteLegacyFooterEnabled,
  deleteLegacyMessageCopyFriendly,
  mutateConfig,
  saveComponentsMutation,
} from "./storage.ts";
import {
  type ColorSourcesConfig,
  type ComponentsConfig,
  type ContextStyle,
  type ContextThresholds,
  type EditorBorderColorMode,
  type EditorComponentConfig,
  type EditorStyle,
  type ExtensionStatusColorMode,
  type ExtensionStatusPlacement,
  type FeatureAction,
  type FooterComponentConfig,
  type FooterSegmentsConfig,
  type GitBranchConfig,
  type GitCommitConfig,
  type GitMetricsConfig,
  type MinimalistConfig,
  type MinimalistEditorStyleConfig,
  type ModelLabelSource,
  type PathDisplayConfig,
  type PolishedCopyFriendlyEditorStyleConfig,
  type PolishedEditorStyleConfig,
  type PolishedTuiConfig,
  type SelectorBordersComponentConfig,
  type SeparatorStyle,
  type StarshipFooterStyleConfig,
  type StarshipFooterStylePatch,
  type SwitchableFeature,
  type UiFeaturesConfig,
  type UserMessagesComponentConfig,
  type WorkingLineComponentConfig,
  type WorkingLineComponentPatch,
  type WorkingLineMessagesConfig,
  type WorkingLineSegmentsConfig,
} from "./types.ts";
function applyEditorComponentPatch(
  component: EditorComponentConfig,
  patch: Partial<
    Pick<
      EditorComponentConfig,
      | "enabled"
      | "style"
      | "colorSource"
      | "borderColorMode"
      | "modelLabel"
      | "viewportIndicators"
      | "paddingRows"
    >
  >,
): void {
  if (patch.enabled !== undefined) component.enabled = patch.enabled;
  if (patch.style !== undefined) component.style = patch.style;
  if (patch.colorSource !== undefined) component.colorSource = patch.colorSource;
  if (patch.borderColorMode !== undefined) component.borderColorMode = patch.borderColorMode;
  if (patch.modelLabel !== undefined) component.modelLabel = patch.modelLabel;
  if (patch.viewportIndicators !== undefined) {
    component.viewportIndicators = patch.viewportIndicators;
  }
  if (patch.paddingRows !== undefined) component.paddingRows = patch.paddingRows;
}

export function saveEditorComponentPatch(
  patch: Partial<
    Pick<
      EditorComponentConfig,
      | "enabled"
      | "style"
      | "colorSource"
      | "borderColorMode"
      | "modelLabel"
      | "viewportIndicators"
      | "paddingRows"
    >
  >,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      applyEditorComponentPatch(components.editor, patch);
    },
    agentDir,
    patch.style !== undefined ? deleteLegacyEditorCopyFriendly : undefined,
    patch.style !== undefined ? "editor" : undefined,
  );
}

export function savePolishedEditorStylePatch(
  patch: Partial<PolishedEditorStyleConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    const style = components.editor.styles.opencode;
    if (patch.metadataFormat !== undefined) style.metadataFormat = patch.metadataFormat;
  }, agentDir);
}

export function savePolishedCopyFriendlyEditorStylePatch(
  patch: Partial<PolishedCopyFriendlyEditorStyleConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    const style = components.editor.styles["opencode-copy-friendly"];
    if (patch.metadataFormat !== undefined) style.metadataFormat = patch.metadataFormat;
  }, agentDir);
}

function applyMinimalistStylePatch(
  style: MinimalistEditorStyleConfig,
  patch: Partial<MinimalistEditorStyleConfig>,
): void {
  if (patch.pathDisplay !== undefined) style.pathDisplay = patch.pathDisplay;
  if (patch.contextFormat !== undefined) style.contextFormat = patch.contextFormat;
  if (patch.contextGauge !== undefined) style.contextGauge = patch.contextGauge;
  if (patch.showSessionName !== undefined) style.showSessionName = patch.showSessionName;
  if (patch.showTimer !== undefined) style.showTimer = patch.showTimer;
  if (patch.showCost !== undefined) style.showCost = patch.showCost;
  if (patch.showGit !== undefined) style.showGit = patch.showGit;
  if (patch.contextThresholds !== undefined) {
    style.contextThresholds = { ...style.contextThresholds, ...patch.contextThresholds };
  }
}

export function saveMinimalistEditorStylePatch(
  patch: Partial<MinimalistEditorStyleConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    applyMinimalistStylePatch(components.editor.styles.minimalist, patch);
  }, agentDir);
}

export function saveUserMessagesComponentPatch(
  patch: Partial<
    Pick<UserMessagesComponentConfig, "enabled" | "style" | "colorSource" | "paddingRows">
  >,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      const component = components.userMessages;
      if (patch.enabled !== undefined) component.enabled = patch.enabled;
      if (patch.style !== undefined) component.style = patch.style;
      if (patch.colorSource !== undefined) component.colorSource = patch.colorSource;
      if (patch.paddingRows !== undefined) component.paddingRows = patch.paddingRows;
    },
    agentDir,
    patch.style !== undefined ? deleteLegacyMessageCopyFriendly : undefined,
    patch.style !== undefined ? "userMessages" : undefined,
  );
}

export function featureEnabled(components: ComponentsConfig, feature: SwitchableFeature): boolean {
  if (feature === "editor") return components.editor.enabled;
  if (feature === "viewportIndicators") return components.editor.viewportIndicators;
  if (feature === "userMessages") return components.userMessages.enabled;
  return components.footer.style === "starship";
}

function setFeatureEnabled(
  components: ComponentsConfig,
  feature: SwitchableFeature,
  enabled: boolean,
): void {
  switch (feature) {
    case "editor":
      components.editor.enabled = enabled;
      return;
    case "viewportIndicators":
      components.editor.viewportIndicators = enabled;
      return;
    case "userMessages":
      components.userMessages.enabled = enabled;
      return;
    case "footer":
      components.footer.style = enabled ? "starship" : "native";
  }
}

export function saveFeatureState(
  feature: SwitchableFeature,
  action: FeatureAction,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const restylesFooter = feature === "footer";
  return saveComponentsMutation(
    (components) => {
      const current = featureEnabled(components, feature);
      setFeatureEnabled(components, feature, action === "toggle" ? !current : action === "enable");
    },
    agentDir,
    restylesFooter ? deleteLegacyFooterEnabled : undefined,
    restylesFooter ? "footer" : undefined,
  );
}

function applyWorkingLineSettings(
  component: WorkingLineComponentConfig,
  patch: WorkingLineComponentPatch,
): void {
  if (patch.enabled !== undefined) component.enabled = patch.enabled;
  if (patch.turnSummary !== undefined) component.turnSummary = patch.turnSummary;
  if (patch.spinner !== undefined) component.spinner = patch.spinner;
  if (patch.spinnerIntervalMs !== undefined) component.spinnerIntervalMs = patch.spinnerIntervalMs;
  if (patch.animateSpinnerColor !== undefined) {
    component.animateSpinnerColor = patch.animateSpinnerColor;
  }
  if (patch.textIntervalMs !== undefined) component.textIntervalMs = patch.textIntervalMs;
  if (patch.textAnimation !== undefined) component.textAnimation = patch.textAnimation;
  if (patch.colorSource !== undefined) component.colorSource = patch.colorSource;
}

function applyWorkingLineMessages(
  messages: WorkingLineMessagesConfig,
  patch: Partial<WorkingLineMessagesConfig> | undefined,
): void {
  if (patch?.custom !== undefined) messages.custom = patch.custom;
  if (patch?.values !== undefined)
    messages.values = normalizeWorkingLineMessages([...patch.values]);
}

function applyWorkingLineSegments(
  segments: WorkingLineSegmentsConfig,
  patch: Partial<WorkingLineSegmentsConfig> | undefined,
): void {
  if (patch?.tool !== undefined) segments.tool = patch.tool;
  if (patch?.elapsed !== undefined) segments.elapsed = patch.elapsed;
  if (patch?.thought !== undefined) segments.thought = patch.thought;
  if (patch?.tokens !== undefined) segments.tokens = patch.tokens;
}

export function saveWorkingLineComponentPatch(
  patch: WorkingLineComponentPatch,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      const component = components.workingLine;
      applyWorkingLineSettings(component, patch);
      applyWorkingLineMessages(component.messages, patch.messages);
      applyWorkingLineSegments(component.segments, patch.segments);
    },
    agentDir,
    (record) => {
      const workingLine = recordValue(recordValue(record.components).workingLine);
      delete workingLine.intervalMs;
      const messages = recordValue(workingLine.messages);
      delete messages.mode;
    },
  );
}

export function saveSelectorBordersComponentPatch(
  patch: Partial<SelectorBordersComponentConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      const component = components.selectorBorders;
      if (patch.enabled !== undefined) component.enabled = patch.enabled;
      if (patch.style !== undefined) component.style = patch.style;
      if (patch.colorSource !== undefined) component.colorSource = patch.colorSource;
    },
    agentDir,
    undefined,
    patch.style !== undefined ? "selectorBorders" : undefined,
  );
}

export function saveFooterComponentPatch(
  patch: Partial<Pick<FooterComponentConfig, "style" | "colorSource" | "modelLabel">>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      const component = components.footer;
      if (patch.style !== undefined) component.style = patch.style;
      if (patch.colorSource !== undefined) component.colorSource = patch.colorSource;
      if (patch.modelLabel !== undefined) component.modelLabel = patch.modelLabel;
    },
    agentDir,
    patch.style !== undefined ? deleteLegacyFooterEnabled : undefined,
    patch.style !== undefined ? "footer" : undefined,
  );
}

function applyStarshipStylePatch(
  style: StarshipFooterStyleConfig,
  patch: StarshipFooterStylePatch,
): void {
  if (patch.format !== undefined) style.format = patch.format;
  if (patch.responsive !== undefined) style.responsive = patch.responsive;
  if (patch.compactFormat !== undefined) style.compactFormat = patch.compactFormat;
  if (patch.compactMaxLines !== undefined) style.compactMaxLines = patch.compactMaxLines;
  if (patch.separator !== undefined) style.separator = patch.separator;
  if (patch.contextStyle !== undefined) style.contextStyle = patch.contextStyle;
  if (patch.contextThresholds !== undefined) {
    style.contextThresholds = { ...style.contextThresholds, ...patch.contextThresholds };
  }
  if (patch.pathDisplay !== undefined) {
    style.pathDisplay = { ...style.pathDisplay, ...patch.pathDisplay };
  }
  if (patch.segments !== undefined) style.segments = { ...style.segments, ...patch.segments };
  if (patch.gitBranch !== undefined) style.gitBranch = { ...style.gitBranch, ...patch.gitBranch };
  if (patch.gitCommit !== undefined) style.gitCommit = { ...style.gitCommit, ...patch.gitCommit };
  if (patch.gitMetrics !== undefined)
    style.gitMetrics = { ...style.gitMetrics, ...patch.gitMetrics };
  if (patch.extensionStatuses !== undefined) {
    style.extensionStatuses = {
      ...style.extensionStatuses,
      ...patch.extensionStatuses,
      placements: {
        ...style.extensionStatuses.placements,
        ...patch.extensionStatuses.placements,
      },
      colorModes: {
        ...style.extensionStatuses.colorModes,
        ...patch.extensionStatuses.colorModes,
      },
    };
  }
}

export function saveStarshipFooterStylePatch(
  patch: StarshipFooterStylePatch,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    applyStarshipStylePatch(components.footer.styles.starship, patch);
  }, agentDir);
}

export function saveColorSourcesPatch(
  patch: Partial<ColorSourcesConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const valid = validColorSourceEntries(patch);
  return saveComponentsMutation((components) => {
    if (valid.starship !== undefined) components.footer.colorSource = valid.starship;
    if (valid.editor !== undefined) {
      components.editor.colorSource = valid.editor;
      components.selectorBorders.colorSource = valid.editor;
    }
    if (valid.userMessages !== undefined) {
      components.userMessages.colorSource = valid.userMessages;
    }
  }, agentDir);
}

export function saveUiFeaturesPatch(
  patch: Partial<UiFeaturesConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const valid = validUiFeatureEntries(patch);
  return saveComponentsMutation(
    (components) => {
      if (valid.editor !== undefined) {
        components.editor.enabled = valid.editor;
        components.userMessages.enabled = valid.editor;
        components.selectorBorders.enabled = valid.editor;
      }
      if (valid.statusLine !== undefined) {
        components.footer.style = valid.statusLine ? "starship" : "native";
      }
      if (valid.viewportIndicators !== undefined) {
        components.editor.viewportIndicators = valid.viewportIndicators;
      }
    },
    agentDir,
    valid.statusLine !== undefined ? deleteLegacyFooterEnabled : undefined,
    valid.statusLine !== undefined ? "footer" : undefined,
  );
}

export function saveFooterSegmentsPatch(
  patch: Partial<FooterSegmentsConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveStarshipFooterStylePatch({ segments: validFooterSegmentEntries(patch) }, agentDir);
}

export function saveFooterFormatPatch(
  value: string,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveStarshipFooterStylePatch({ format: isString(value) ? value : "" }, agentDir);
}

export function saveResponsiveFooterPatch(
  patch: Partial<
    Pick<PolishedTuiConfig, "responsiveFooter" | "compactFooterFormat" | "compactFooterMaxLines">
  >,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const canonical: Partial<StarshipFooterStyleConfig> = {};
  if (isBoolean(patch.responsiveFooter)) canonical.responsive = patch.responsiveFooter;
  if (isString(patch.compactFooterFormat)) canonical.compactFormat = patch.compactFooterFormat;
  if (patch.compactFooterMaxLines !== undefined) {
    canonical.compactMaxLines = parseCompactFooterMaxLines(patch.compactFooterMaxLines);
  }
  return saveStarshipFooterStylePatch(canonical, agentDir);
}

export function saveIconsModePatch(
  mode: IconMode,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return mutateConfig(agentDir, (record) => {
    const existing = isRecord(record.icons) ? { ...record.icons } : {};
    record.icons = { ...existing, mode: normalizeIconMode(mode) };
  });
}

export function saveContextStylePatch(
  style: ContextStyle,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveStarshipFooterStylePatch({ contextStyle: parseContextStyle(style) }, agentDir);
}

export function saveSeparatorPatch(
  separator: SeparatorStyle,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveStarshipFooterStylePatch({ separator: parseSeparatorStyle(separator) }, agentDir);
}

export function saveContextThresholdsPatch(
  thresholds: Partial<ContextThresholds>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  if (isBigInt(thresholds.warning) || isBigInt(thresholds.error)) {
    throw new TypeError("Context thresholds must be JSON-serializable numbers");
  }
  return saveComponentsMutation((components) => {
    components.editor.styles.minimalist.contextThresholds = {
      ...components.editor.styles.minimalist.contextThresholds,
      ...thresholds,
    };
    components.footer.styles.starship.contextThresholds = {
      ...components.footer.styles.starship.contextThresholds,
      ...thresholds,
    };
  }, agentDir);
}

export function savePathDisplayPatch(
  patch: Partial<PathDisplayConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    components.footer.styles.starship.pathDisplay = {
      ...components.footer.styles.starship.pathDisplay,
      ...patch,
    };
  }, agentDir);
}

export function saveGitBranchPatch(
  patch: Partial<GitBranchConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    components.footer.styles.starship.gitBranch = {
      ...components.footer.styles.starship.gitBranch,
      ...patch,
    };
  }, agentDir);
}

export function saveEditorModelLabel(
  value: ModelLabelSource,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    const normalized = parseEditorModelLabel(value);
    components.editor.modelLabel = normalized;
    components.footer.modelLabel = normalized;
  }, agentDir);
}

export function saveEditorStyle(
  value: EditorStyle,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveEditorComponentPatch({ style: parseEditorStyle(value) }, agentDir);
}

export function saveMinimalistPatch(
  patch: Partial<MinimalistConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveMinimalistEditorStylePatch(patch, agentDir);
}

export function saveEditorBorderColorMode(
  value: EditorBorderColorMode,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveEditorComponentPatch({ borderColorMode: parseEditorBorderColorMode(value) }, agentDir);
}

export function saveGitCommitPatch(
  patch: Partial<Pick<GitCommitConfig, "onlyDetached" | "showTag">>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const valid: Partial<GitCommitConfig> = {};
  if (isBoolean(patch.onlyDetached)) valid.onlyDetached = patch.onlyDetached;
  if (isBoolean(patch.showTag)) valid.showTag = patch.showTag;
  return saveComponentsMutation((components) => {
    components.footer.styles.starship.gitCommit = {
      ...components.footer.styles.starship.gitCommit,
      ...valid,
    };
  }, agentDir);
}

export function saveGitMetricsPatch(
  patch: Partial<GitMetricsConfig>,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  const valid: Partial<GitMetricsConfig> = {};
  if (isBoolean(patch.onlyNonzero)) valid.onlyNonzero = patch.onlyNonzero;
  if (isBoolean(patch.ignoreSubmodules)) valid.ignoreSubmodules = patch.ignoreSubmodules;
  return saveComponentsMutation((components) => {
    components.footer.styles.starship.gitMetrics = {
      ...components.footer.styles.starship.gitMetrics,
      ...valid,
    };
  }, agentDir);
}

export function saveExtensionStatusDefaultPlacement(
  placement: ExtensionStatusPlacement,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    components.footer.styles.starship.extensionStatuses.defaultPlacement =
      isExtensionStatusPlacement(placement)
        ? placement
        : defaultConfig.extensionStatuses.defaultPlacement;
  }, agentDir);
}

export function saveExtensionStatusPlacement(
  key: string,
  placement: ExtensionStatusPlacement,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    Object.defineProperty(components.footer.styles.starship.extensionStatuses.placements, key, {
      value: placement,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }, agentDir);
}

export function clearExtensionStatusPlacement(
  key: string,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation(
    (components) => {
      delete components.footer.styles.starship.extensionStatuses.placements[key];
    },
    agentDir,
    (record) => {
      deleteRawExtensionStatusPlacement(record, key);
    },
  );
}

function deleteRawExtensionStatusPlacement(record: ConfigRecord, key: string): void {
  const components = record.components;
  if (!isRecord(components)) return;
  const footer = components.footer;
  if (!isRecord(footer)) return;
  const styles = footer.styles;
  if (!isRecord(styles)) return;
  const starship = styles.starship;
  if (!isRecord(starship)) return;
  const statuses = starship.extensionStatuses;
  if (!isRecord(statuses)) return;
  const placements = statuses.placements;
  if (isRecord(placements)) delete placements[key];
}

export function saveExtensionStatusColorMode(
  key: string,
  colorMode: ExtensionStatusColorMode,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return saveComponentsMutation((components) => {
    Object.defineProperty(components.footer.styles.starship.extensionStatuses.colorModes, key, {
      value: colorMode,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }, agentDir);
}
