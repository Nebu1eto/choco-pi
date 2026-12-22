import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type IconMode, normalizeIconMode } from "../icons.ts";
import { normalizeWorkingLineMessages } from "../working-line.ts";
import { defaultConfig } from "./defaults.ts";
import { type ConfigRecord, isExtensionStatusPlacement, isRecord } from "./parse.ts";
import { recordValue } from "./resolve.ts";
import {
  deleteLegacyEditorCopyFriendly,
  deleteLegacyFooterEnabled,
  deleteLegacyMessageCopyFriendly,
  mutateConfig,
  saveComponentsMutation,
} from "./storage.ts";
import {
  type ComponentsConfig,
  type EditorComponentConfig,
  type ExtensionStatusColorMode,
  type ExtensionStatusPlacement,
  type FeatureAction,
  type FooterComponentConfig,
  type MinimalistEditorStyleConfig,
  type PolishedTuiConfig,
  type SelectorBordersComponentConfig,
  type StarshipFooterStyleConfig,
  type StarshipFooterStylePatch,
  type SwitchableFeature,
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

export function saveIconsModePatch(
  mode: IconMode,
  agentDir = getAgentDir(),
): Promise<PolishedTuiConfig> {
  return mutateConfig(agentDir, (record) => {
    const existing = isRecord(record.icons) ? { ...record.icons } : {};
    record.icons = { ...existing, mode: normalizeIconMode(mode) };
  });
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
