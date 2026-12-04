import { isStringArray } from "@choco-pi/shared/value-guards";
import { propertiesWhen } from "../../lib/runtime-values.ts";
import {
  isBoolean,
  isFunction,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "../../lib/runtime-values.ts";

import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  importAtRuntime,
  importZentuiModule,
  resolveZentuiFile,
  ZENTUI_CONFIG,
  ZENTUI_FORMAT,
  ZENTUI_MINIMALIST_EDITOR,
  ZENTUI_UI,
} from "../../lib/zentui-loader.ts";
import { parseEditorRule } from "./review-input.ts";

export { resolveZentuiFile };

function hasCount(count: string | undefined): boolean {
  return count !== undefined && count !== "";
}

export type FrameModel = {
  label: string;
  provider?: string;
  thinkingLevel?: string;
};

export type FrameOptions = {
  width: number;
  editorLines: string[];
  autocompleteLines?: string[];
  cwd: string;
  uiTheme: Theme;
  model?: FrameModel;
};

export type ZentuiFrameAdapter = {
  available: boolean;
  editorWidth(fullWidth: number): number;
  frame(options: FrameOptions): string[];
};

export type ZentuiLoader = () => Promise<RuntimeValue>;

type MinimalistEditorMetadata = {
  cwd: string;
  projectRoot?: string;
  branch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  costLabel?: string;
  modelLabel?: string;
  thinkingLevel?: string;
  contextPercent?: number;
  contextWindow?: number;
  sessionName?: string;
  agentDurationMs?: number;
  agentActive?: boolean;
};

type ZentuiConfig = Record<string, RuntimeValue>;

type PolishedEditorMeta = {
  modelLabel: string;
  modelId?: string;
  modelName?: string;
  providerLabel: string;
  sessionName?: string;
};

export type ZentuiModules = {
  renderMinimalistFrame: (options: {
    width: number;
    editorLines: string[];
    autocompleteLines?: string[];
    viewport?: { above?: string; below?: string };
    inputText: string;
    metadata: MinimalistEditorMetadata;
    uiTheme: Theme;
    config: ZentuiConfig;
  }) => string[];
  loadConfig: () => ZentuiConfig;
  renderPolishedEditorFrame?: (options: {
    width: number;
    editorLines: string[];
    autocompleteLines?: string[];
    viewport?: { above?: string; below?: string };
    uiTheme: Theme;
    config: ZentuiConfig;
    modelMeta: PolishedEditorMeta;
    thinkingLevel?: string;
  }) => string[];
  formatProviderLabel?: (provider: string | undefined) => string;
};

export const FRAME_BORDER_WIDTH = 4;
export const FRAME_BORDER_ROWS = 2;

function unframed(options: FrameOptions): string[] {
  return options.autocompleteLines?.length
    ? [...options.editorLines, ...options.autocompleteLines]
    : options.editorLines;
}

function isMinimalistFrameRenderer(
  value: RuntimeValue,
): value is ZentuiModules["renderMinimalistFrame"] {
  return isFunction(value);
}

function isZentuiConfigLoader(value: RuntimeValue): value is ZentuiModules["loadConfig"] {
  return isFunction(value);
}

function isPolishedEditorFrameRenderer(
  value: RuntimeValue,
): value is NonNullable<ZentuiModules["renderPolishedEditorFrame"]> {
  return isFunction(value);
}

function isProviderLabelFormatter(
  value: RuntimeValue,
): value is NonNullable<ZentuiModules["formatProviderLabel"]> {
  return isFunction(value);
}

function validateModules(candidate: RuntimeValue): ZentuiModules | undefined {
  if (!isRuntimeRecord(candidate)) return undefined;
  const { renderMinimalistFrame, loadConfig, renderPolishedEditorFrame, formatProviderLabel } =
    candidate;
  if (!isMinimalistFrameRenderer(renderMinimalistFrame) || !isZentuiConfigLoader(loadConfig)) {
    return undefined;
  }
  const modules: ZentuiModules = { renderMinimalistFrame, loadConfig };
  if (isPolishedEditorFrameRenderer(renderPolishedEditorFrame)) {
    modules.renderPolishedEditorFrame = renderPolishedEditorFrame;
  }
  if (isProviderLabelFormatter(formatProviderLabel)) {
    modules.formatProviderLabel = formatProviderLabel;
  }
  return modules;
}

const defaultLoader: ZentuiLoader = async () => {
  const [editorPath, configPath] = await Promise.all([
    resolveZentuiFile(ZENTUI_MINIMALIST_EDITOR),
    resolveZentuiFile(ZENTUI_CONFIG),
  ]);
  if (!editorPath || !configPath) return undefined;
  const [editor, config, ui, format] = await Promise.all([
    importAtRuntime(editorPath),
    importAtRuntime(configPath),
    importZentuiModule(ZENTUI_UI),
    importZentuiModule(ZENTUI_FORMAT),
  ]);
  if (!isRuntimeRecord(editor) || !isRuntimeRecord(config)) return undefined;
  return {
    renderMinimalistFrame: editor.renderMinimalistFrame,
    loadConfig: config.loadConfig,
    renderPolishedEditorFrame: ui?.renderPolishedEditorFrame,
    formatProviderLabel: format?.formatProviderLabel,
  };
};

function editorConfig(config: ZentuiConfig): Record<string, RuntimeValue> {
  const components = config.components;
  const editor = isRuntimeRecord(components) ? components.editor : undefined;
  return isRuntimeRecord(editor) ? editor : {};
}

function editorStyle(config: ZentuiConfig): string {
  const style = editorConfig(config).style;
  return isString(style) ? style : "opencode";
}

function polishedRailWidth(config: ZentuiConfig): number {
  const icons = config.icons;
  const icon = (name: string): string => {
    const value = isRuntimeRecord(icons) ? icons[name] : undefined;
    return isString(value) ? value : "";
  };
  if (editorStyle(config) === "opencode-copy-friendly") {
    const prompt = icon("editorPrompt");
    return prompt ? visibleWidth(prompt) + 1 : 0;
  }
  return visibleWidth(icon("rail")) + 1;
}

function viewportIndicatorsEnabled(config: ZentuiConfig): boolean {
  const enabled = editorConfig(config).viewportIndicators;
  return isBoolean(enabled) ? enabled : true;
}

function createFallbackAdapter(): ZentuiFrameAdapter {
  return {
    available: false,
    editorWidth: (width) => width,
    frame: unframed,
  };
}

type PolishedFrame = {
  render: NonNullable<ZentuiModules["renderPolishedEditorFrame"]>;
  railWidth: number;
};

type LoadedZentui = { modules: ZentuiModules; config: ZentuiConfig };

type FrameRenderer = LoadedZentui & {
  polished: PolishedFrame | undefined;
  viewportIndicators: boolean;
};

type EditorViewport = { above?: string; below?: string };

type EditorFrameBase = {
  width: number;
  editorLines: string[];
  autocompleteLines?: string[];
  viewport?: EditorViewport;
};

async function loadZentui(loader: ZentuiLoader): Promise<LoadedZentui | undefined> {
  let modules: ZentuiModules | undefined;
  try {
    modules = validateModules(await loader());
  } catch {
    return undefined;
  }
  if (!modules) return undefined;
  try {
    const loaded = modules.loadConfig();
    return isRuntimeRecord(loaded) ? { modules, config: loaded } : undefined;
  } catch {
    return undefined;
  }
}

function polishedFrame({ modules, config }: LoadedZentui): PolishedFrame | undefined {
  if (editorStyle(config) === "minimalist" || !modules.renderPolishedEditorFrame) return undefined;
  return { render: modules.renderPolishedEditorFrame, railWidth: polishedRailWidth(config) };
}

function editorFrameBase(
  renderer: FrameRenderer,
  options: FrameOptions,
  above: NonNullable<ReturnType<typeof parseEditorRule>>,
  below: NonNullable<ReturnType<typeof parseEditorRule>>,
): EditorFrameBase {
  const { autocompleteLines } = options;
  const viewport = renderer.viewportIndicators
    ? {
        ...propertiesWhen(above.count, () => ({ above: above.count })),
        ...propertiesWhen(below.count, () => ({ below: below.count })),
      }
    : {};
  return {
    width: options.width,
    editorLines: options.editorLines.slice(1, -1),
    ...propertiesWhen(autocompleteLines?.length, () => ({ autocompleteLines })),
    ...propertiesWhen(hasCount(above.count) || hasCount(below.count), () => ({ viewport })),
  };
}

function polishedModelMeta(
  modules: ZentuiModules,
  model: FrameModel | undefined,
): PolishedEditorMeta {
  return {
    modelLabel: model?.label ?? "",
    ...propertiesWhen(model?.label, () => ({
      modelId: model!.label,
      modelName: model!.label,
    })),
    providerLabel: model?.provider
      ? (modules.formatProviderLabel?.(model.provider) ?? model.provider)
      : "",
  };
}

function renderPolishedFrame(
  renderer: FrameRenderer,
  polished: PolishedFrame,
  options: FrameOptions,
  base: EditorFrameBase,
): string[] {
  const { model } = options;
  return polished.render({
    ...base,
    uiTheme: options.uiTheme,
    config: renderer.config,
    modelMeta: polishedModelMeta(renderer.modules, model),
    ...propertiesWhen(model?.thinkingLevel, () => ({ thinkingLevel: model!.thinkingLevel })),
  });
}

function renderMinimalistFrame(
  renderer: FrameRenderer,
  options: FrameOptions,
  base: EditorFrameBase,
): string[] {
  const { model, cwd } = options;
  return renderer.modules.renderMinimalistFrame({
    ...base,
    inputText: "",
    metadata: {
      cwd,
      projectRoot: cwd,
      ...propertiesWhen(model?.label, () => ({ modelLabel: model!.label })),
      ...propertiesWhen(model?.thinkingLevel, () => ({ thinkingLevel: model!.thinkingLevel })),
    },
    uiTheme: options.uiTheme,
    config: renderer.config,
  });
}

function frameEditor(renderer: FrameRenderer, options: FrameOptions): string[] {
  const { width, editorLines } = options;
  if (width <= FRAME_BORDER_WIDTH || editorLines.length < FRAME_BORDER_ROWS)
    return unframed(options);
  const above = parseEditorRule(editorLines[0], "above");
  const below = parseEditorRule(editorLines.at(-1), "below");
  if (!above || !below) return unframed(options);
  const base = editorFrameBase(renderer, options, above, below);
  try {
    const framed = renderer.polished
      ? renderPolishedFrame(renderer, renderer.polished, options, base)
      : renderMinimalistFrame(renderer, options, base);
    return isStringArray(framed) && framed.length > 0 ? framed : unframed(options);
  } catch {
    return unframed(options);
  }
}

export async function createZentuiFrameAdapter(
  loader: ZentuiLoader = defaultLoader,
): Promise<ZentuiFrameAdapter> {
  const loaded = await loadZentui(loader);
  if (!loaded) return createFallbackAdapter();
  const renderer: FrameRenderer = {
    ...loaded,
    polished: polishedFrame(loaded),
    viewportIndicators: viewportIndicatorsEnabled(loaded.config),
  };
  const { polished } = renderer;
  return {
    available: true,
    editorWidth: (width) => {
      const chrome = polished ? polished.railWidth : FRAME_BORDER_WIDTH;
      return width > chrome ? width - chrome : width;
    },
    frame: (options) => frameEditor(renderer, options),
  };
}
