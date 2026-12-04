import {
  copyToClipboard,
  CustomEditor,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  type Component,
  type EditorComponent,
  type EditorTheme,
  type TUI,
  TuiAltScreen,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { padsBottom, padsTop, type EditorStyle, type ZentuiConfig } from "./config.ts";
import { renderEditorMetadataFormat } from "./editor-metadata-format.ts";
import {
  EditorSelection,
  type SelectionClipboard,
  type TextOrigin,
  type TextPosition,
} from "./editor-selection.ts";
import { readFocusedAgentRuntime, selectFocusScopedUsage } from "./focused-runtime.ts";
import { MouseReportTailFilter } from "./mouse-report-tail.ts";
import {
  type MinimalistEditorMetadata,
  minimalistFrameGeometry,
  renderMinimalistFrame,
} from "./minimalist-editor.ts";
import { formatProviderLabel } from "./model-display.ts";
import {
  type BoundaryValue,
  invokeWithReceiver,
  isBoundaryRecord,
  isCallable,
  isNumber,
  isString,
  isRuntimeArray,
} from "./runtime-values.ts";
import {
  EDITOR_ACCENT_FALLBACK,
  EDITOR_BORDER_FALLBACK,
  renderStyleForSourceOrFallback,
  safeThemeFg,
} from "./style.ts";

const LEGACY_SPLIT_POLISHED_FRAME = Symbol.for("pi-zentui.polished-frame");
const COPY_ERROR_FLASH_MS = 5000;

export function selectionClipboard(tui: TUI | undefined): SelectionClipboard {
  const screen = tui instanceof TuiAltScreen ? tui : undefined;
  return {
    write: (text) => copyToClipboard(text),
    copyOnSelect: () => screen?.getCopyOnSelect() === true,
    report: (outcome) => {
      if (outcome.copied) screen?.flash("Copied!");
      else screen?.flash(outcome.message, COPY_ERROR_FLASH_MS);
    },
  };
}

export type ViewportCounts = {
  above?: string;
  below?: string;
};

type PolishedFrameSplit = {
  editorLines: string[];
  trailingLines: string[];
  viewport: ViewportCounts;
};

type PolishedFrameProvenance = {
  rows: readonly string[];
  split: PolishedFrameSplit;
};

const POLISHED_FRAME_SPLITS = new WeakMap<readonly string[], PolishedFrameProvenance>();

type AutocompleteListInternals = Pick<Component, "render">;

type AutocompleteEditorInternals = {
  autocompleteList?: AutocompleteListInternals;
  isShowingAutocomplete?: () => boolean;
};

function hasRenderMethod(value: BoundaryValue): boolean {
  return value instanceof Object && "render" in value && isCallable(value.render);
}

function isAutocompleteEditorInternals(value: BoundaryValue): value is AutocompleteEditorInternals {
  if (!(value instanceof Object)) return false;
  const list = "autocompleteList" in value ? value.autocompleteList : undefined;
  const showing = "isShowingAutocomplete" in value ? value.isShowingAutocomplete : undefined;
  return (
    (list === undefined || hasRenderMethod(list)) && (showing === undefined || isCallable(showing))
  );
}

type AutocompleteCapture = {
  compatible: boolean;
  called: number;
  rows: string[];
};

type AutocompleteRenderResult<T> = { value: T; capture?: AutocompleteCapture };
type PolishedFrameInspection = { safe: boolean; ownedFrame?: PolishedFrameSplit };

type WrappedEditor = EditorComponent &
  AutocompleteEditorInternals & {
    focused?: boolean;
    handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
    onEscape?: () => void;
    onCtrlD?: () => void;
    onPasteImage?: () => void;
    onExtensionShortcut?: (data: string) => boolean;
    actionHandlers?: Map<BoundaryValue, () => void>;
    wantsKeyRelease?: boolean;
    disableSubmit?: boolean;
    getLines?: () => string[];
    getCursor?: () => BoundaryValue;
    getMode?: () => BoundaryValue;
    getPaddingX?: () => number;
    getAutocompleteMaxVisible?: () => number;
    addToHistory?: (text: string) => void;
    getExpandedText?: () => string;
    insertTextAtCursor?: (text: string) => void;
    setAutocompleteProvider?: (provider: AutocompleteProvider) => void;
    setPaddingX?: (padding: number) => void;
    setAutocompleteMaxVisible?: (maxVisible: number) => void;
  };

export type EditorMeta = {
  modelLabel: string;
  modelId?: string;
  modelName?: string;
  providerLabel: string;
  sessionName?: string;
};

function focusScopedMinimalistMetadata(
  metadata: MinimalistEditorMetadata,
): MinimalistEditorMetadata {
  const usage = selectFocusScopedUsage(metadata, readFocusedAgentRuntime());
  return {
    ...metadata,
    ...usage,
    contextPercent: usage.contextPercent ?? undefined,
    contextWindow: usage.contextWindow ?? undefined,
  };
}

export type PolishedEditorFrameOptions = {
  width: number;
  editorLines: string[];
  autocompleteLines?: string[];
  viewport?: ViewportCounts;
  uiTheme: Theme;
  config: ZentuiConfig;
  modelMeta: EditorMeta;
  thinkingLevel?: string;
  rightStatus?: string;
  borderColor?: (text: string) => string;
};

type PolishedFrameOptions = {
  width: number;
  baseRendered: readonly string[];
  autocompleteSource: AutocompleteEditorInternals;
  autocompleteCapture?: AutocompleteCapture;
  uiTheme: Theme;
  config: ZentuiConfig;
  modelMeta: EditorMeta;
  thinkingLevel: string | undefined;
  rightStatus?: string;
  ownedFrame?: PolishedFrameSplit;
  trustedBaseFrame?: boolean;
  borderColor?: (text: string) => string;
};

type PolishedFrameResult = {
  lines: string[];
  decorated: boolean;
  geometry?: EditorFrameGeometry;
};

type ComposedEditorFrame = {
  lines: string[];
  geometry?: EditorFrameGeometry;
};

export type EditorFrameGeometry = {
  editorTop: number;
  editorRows: number;
  editorLeft: number;
  innerWidth: number;
  autocompleteTop: number;
  autocompleteLeft: number;
};

type MouseFrame = "base" | "opaque" | EditorFrameGeometry;

function textOrigin(frame: MouseFrame): TextOrigin | undefined {
  if (frame === "opaque") return undefined;
  if (frame === "base") return { top: 1, left: 0 };
  return { top: frame.editorTop, left: frame.editorLeft };
}

function textPosition(value: BoundaryValue): TextPosition | undefined {
  if (!isBoundaryRecord(value)) return undefined;
  const { line, col } = value;
  return isNumber(line) && isNumber(col) ? { line, col } : undefined;
}

export function editorMouseEvent(
  event: TuiMouseEvent,
  frame: EditorFrameGeometry,
): TuiMouseEvent | undefined {
  const row = event.y - frame.editorTop;
  if (row >= 0 && row < frame.editorRows) {
    return {
      ...event,
      x: Math.max(0, event.x - frame.editorLeft),
      y: row + 1,
      width: frame.innerWidth,
    };
  }
  const menuRow = event.y - frame.autocompleteTop;
  if (menuRow < 0) return undefined;
  return {
    ...event,
    x: Math.max(0, event.x - frame.autocompleteLeft),
    y: frame.editorRows + 2 + menuRow,
    width: frame.innerWidth,
  };
}

function mouseTarget(event: TuiMouseEvent, frame: MouseFrame): TuiMouseEvent | undefined {
  if (frame === "base") return event;
  if (frame === "opaque") return undefined;
  return editorMouseEvent(event, frame);
}

function frameMouse(
  event: TuiMouseEvent,
  frame: MouseFrame,
  base: (event: TuiMouseEvent) => TuiMouseEventResult | undefined,
): TuiMouseEventResult | undefined {
  const target = mouseTarget(event, frame);
  const result = target ? base(target) : undefined;
  if (result) return result;
  return event.type === "click" && event.button === "left"
    ? { handled: true, focus: true }
    : undefined;
}

type MinimalistFrameAdapterOptions = {
  width: number;
  baseRendered: readonly string[];
  autocompleteSource: AutocompleteEditorInternals;
  autocompleteCapture?: AutocompleteCapture;
  uiTheme: Theme;
  config: ZentuiConfig;
  inputText: string;
  metadata: MinimalistEditorMetadata;
  ownedFrame?: PolishedFrameSplit;
  trustedBaseFrame?: boolean;
  borderColor?: (text: string) => string;
};

type AutocompleteCount = { known: true; count: number } | { known: false };

function autocompleteEditorInternals(editor: BoundaryValue): AutocompleteEditorInternals {
  return isAutocompleteEditorInternals(editor) ? editor : {};
}

function isStringArray(value: BoundaryValue): value is string[] {
  return isRuntimeArray(value) && value.every((line) => isString(line));
}

function isViewportCounts(value: BoundaryValue): value is ViewportCounts {
  if (!isBoundaryRecord(value)) return false;
  const counts = value;
  return [counts.above, counts.below].every(
    (count) => count === undefined || (isString(count) && /^[1-9]\d*$/.test(count)),
  );
}

function isPolishedFrameSplit(
  value: BoundaryValue,
  baseLineCount: number,
): value is PolishedFrameSplit {
  if (!isBoundaryRecord(value)) return false;
  const split = value;
  return (
    isStringArray(split.editorLines) &&
    isStringArray(split.trailingLines) &&
    split.trailingLines.length <= baseLineCount &&
    isViewportCounts(split.viewport)
  );
}

function autocompleteCount(
  source: AutocompleteEditorInternals,
  capture: AutocompleteCapture | undefined,
  baseLineCount: number,
): AutocompleteCount {
  try {
    const showing = source.isShowingAutocomplete;
    if (!isCallable(showing) || !showing.call(source)) return { known: true, count: 0 };
    if (
      !capture?.compatible ||
      capture.called !== 1 ||
      capture.rows.length <= 0 ||
      capture.rows.length >= baseLineCount
    )
      return { known: false };
    return { known: true, count: capture.rows.length };
  } catch {
    return { known: false };
  }
}

type ListRender = (...args: BoundaryValue[]) => BoundaryValue;

type PatchableList = {
  list: AutocompleteListInternals;
  own: PropertyDescriptor | undefined;
  predecessor: ListRender;
};

type RenderSlot = {
  known: boolean;
  descriptor: PropertyDescriptor | undefined;
  value: BoundaryValue;
};

function autocompleteShowing(source: AutocompleteEditorInternals): boolean | undefined {
  try {
    return isCallable(source.isShowingAutocomplete) && source.isShowingAutocomplete.call(source);
  } catch {
    return undefined;
  }
}

function canReplaceRender(
  candidate: AutocompleteListInternals,
  own: PropertyDescriptor | undefined,
): boolean {
  if (own) return "value" in own && own.writable === true;
  return Object.isExtensible(candidate);
}

function patchableAutocompleteList(source: AutocompleteEditorInternals): PatchableList | undefined {
  try {
    const candidate = source.autocompleteList;
    if (!candidate) return undefined;
    const own = Object.getOwnPropertyDescriptor(candidate, "render");
    const predecessor = candidate.render;
    if (!isCallable(predecessor) || !canReplaceRender(candidate, own)) return undefined;
    return { list: candidate, own, predecessor };
  } catch {
    return undefined;
  }
}

function capturingRender(predecessor: ListRender, capture: AutocompleteCapture) {
  return function (this: AutocompleteListInternals, ...args: BoundaryValue[]) {
    const result = invokeWithReceiver(predecessor, this, args);
    capture.called++;
    if (!isStringArray(result)) {
      capture.compatible = false;
      return result;
    }
    capture.rows = [...result];
    return result;
  };
}

function readRenderSlot(list: AutocompleteListInternals): RenderSlot {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(list, "render");
    const value: unknown = descriptor && "value" in descriptor ? descriptor.value : list.render;
    return { known: true, descriptor, value };
  } catch {
    return { known: false, descriptor: undefined, value: readRenderValue(list) };
  }
}

function readRenderValue(list: AutocompleteListInternals): BoundaryValue {
  try {
    return list.render;
  } catch {
    return undefined;
  }
}

function keepsInstalledAttributes(
  slot: RenderSlot,
  installed: PropertyDescriptor,
): slot is RenderSlot & { descriptor: PropertyDescriptor } {
  const current = slot.descriptor;
  return (
    slot.known &&
    current !== undefined &&
    current.configurable === installed.configurable &&
    current.enumerable === installed.enumerable &&
    current.writable === installed.writable
  );
}

function restoreRender(
  patch: PatchableList,
  wrapper: ListRender,
  installed: PropertyDescriptor,
  capture: AutocompleteCapture,
): void {
  const slot = readRenderSlot(patch.list);
  if (slot.value !== wrapper) {
    capture.compatible = false;
    return;
  }
  if (!keepsInstalledAttributes(slot, installed)) capture.compatible = false;
  try {
    if (patch.own) Object.defineProperty(patch.list, "render", patch.own);
    else Reflect.deleteProperty(patch.list, "render");
  } catch {
    capture.compatible = false;
  }
}

function installRender(list: AutocompleteListInternals, descriptor: PropertyDescriptor): boolean {
  try {
    Object.defineProperty(list, "render", descriptor);
    return true;
  } catch {
    return false;
  }
}

export function renderWithAutocompleteCapture<T>(
  source: AutocompleteEditorInternals,
  render: () => T,
): AutocompleteRenderResult<T> {
  const showing = autocompleteShowing(source);
  if (showing === undefined) return { value: render() };
  if (!showing) return { value: render(), capture: { compatible: true, called: 0, rows: [] } };
  const patch = patchableAutocompleteList(source);
  if (!patch) return { value: render() };
  const capture: AutocompleteCapture = { compatible: true, called: 0, rows: [] };
  const wrapper = capturingRender(patch.predecessor, capture);
  const installed: PropertyDescriptor = {
    ...(patch.own ?? { configurable: true, enumerable: false, writable: true }),
    value: wrapper,
  };
  if (!installRender(patch.list, installed)) return { value: render() };
  try {
    return { value: render(), capture };
  } finally {
    restoreRender(patch, wrapper, installed, capture);
  }
}

function clampRenderedLines(lines: readonly string[], width: number): string[] {
  const maxWidth = Math.max(0, width);
  return lines.map((line) => truncateToWidth(line, maxWidth, ""));
}

function fillLine(content: string, width: number): string {
  const truncated = truncateToWidth(content, Math.max(0, width), "");
  const pad = " ".repeat(Math.max(0, width - visibleWidth(truncated)));
  return `${truncated}${pad}`;
}

function isLowRailPolishedStyle(style: EditorStyle): boolean {
  return style === "opencode-copy-friendly";
}

function selectedPolishedConfig(config: ZentuiConfig) {
  switch (config.components.editor.style) {
    case "opencode":
      return config.components.editor.styles.opencode;
    case "opencode-copy-friendly":
      return config.components.editor.styles["opencode-copy-friendly"];
    case "minimalist":
      return undefined;
    default: {
      const unhandled: never = config.components.editor.style;
      return unhandled;
    }
  }
}

function lowRailPrompt(config: ZentuiConfig, uiTheme: Theme, reset: string): string {
  const promptIcon = config.icons.editorPrompt;
  return promptIcon
    ? `${renderStyleForSourceOrFallback(
        uiTheme,
        config.components.editor.colorSource,
        config.colors.editorPrompt ?? config.colors.editorAccent,
        EDITOR_ACCENT_FALLBACK,
        promptIcon,
      )}${reset} `
    : "";
}

function getEditorChromeWidths(config: ZentuiConfig, uiTheme: Theme, reset: string) {
  const lowRail = isLowRailPolishedStyle(config.components.editor.style);
  const prompt = lowRailPrompt(config, uiTheme, reset);
  const rail = lowRail
    ? ""
    : `${renderStyleForSourceOrFallback(
        uiTheme,
        config.components.editor.colorSource,
        config.colors.editorAccent,
        EDITOR_ACCENT_FALLBACK,
        config.icons.rail,
      )}${reset} `;
  return {
    prompt,
    promptWidth: visibleWidth(prompt),
    rail,
    railWidth: lowRail ? visibleWidth(prompt) : visibleWidth(rail),
  };
}

function composeMetadataLine(left: string, right: string | undefined, width: number): string {
  if (!right) return left;
  const maxWidth = Math.max(0, width);
  const rightWidth = visibleWidth(right);
  if (rightWidth >= maxWidth) return truncateToWidth(right, maxWidth, "");

  const leftWidth = Math.max(0, maxWidth - rightWidth - 1);
  const leftText = truncateToWidth(left, leftWidth, "");
  const gap = " ".repeat(Math.max(1, maxWidth - visibleWidth(leftText) - rightWidth));
  return `${leftText}${gap}${right}`;
}

function ansiStrippedText(line: string): string {
  return line
    .replace(new RegExp(String.raw`\x1b\[[0-?]*[ -/]*[@-~]`, "g"), "")
    .replace(new RegExp(String.raw`\x1b\][^\x07]*(?:\x07|\x1b\\)`, "g"), "");
}

function plainRenderedText(line: string): string {
  return ansiStrippedText(line).replace(/\[\/?[^\]]+\]/g, "");
}

function parseEditorBorder(
  line: string,
  direction: keyof ViewportCounts,
): { count?: string } | undefined {
  const plain = ansiStrippedText(line);
  if (/^─+$/.test(plain)) return {};

  const arrow = direction === "above" ? "↑" : "↓";
  const match = new RegExp(`^─── ${arrow} ([1-9]\\d*) more ─*$`).exec(plain);
  return match?.[1] ? { count: match[1] } : undefined;
}

function renderEditorBorder(
  width: number,
  direction: keyof ViewportCounts,
  count: string | undefined,
): string {
  if (!count) return "─".repeat(width);
  const arrow = direction === "above" ? "↑" : "↓";
  const indicator = `─── ${arrow} ${count} more `;
  return `${indicator}${"─".repeat(Math.max(0, width - visibleWidth(indicator)))}`;
}

type UnwrappedFrame = { editorLines: string[]; viewport: ViewportCounts };

function isBlankRendered(line: string | undefined): boolean {
  return plainRenderedText(line ?? "").trim() === "";
}

function unwrapLowRailInterior(
  interior: string[],
  config: ZentuiConfig,
  uiTheme: Theme,
): string[] | undefined {
  if (!isBlankRendered(interior[0]) || !isBlankRendered(interior.at(-2))) return undefined;
  if (!(interior.at(-1) ?? "").startsWith(" ")) return undefined;
  const { prompt, promptWidth } = getEditorChromeWidths(config, uiTheme, "\x1b[0m");
  const continuation = " ".repeat(promptWidth);
  const unwrapped: string[] = [];
  for (const [index, line] of interior.slice(1, -2).entries()) {
    const prefix = index === 0 ? prompt : continuation;
    if (prefix && !line.startsWith(prefix)) return undefined;
    unwrapped.push(prefix ? line.slice(prefix.length) : line);
  }
  return unwrapped;
}

function unwrapRailedInterior(
  interior: string[],
  config: ZentuiConfig,
  uiTheme: Theme,
): string[] | undefined {
  const { rail } = getEditorChromeWidths(config, uiTheme, "\x1b[0m");
  if (!rail || interior.some((line) => !line.startsWith(rail))) return undefined;
  const unrailed = interior.map((line) => line.slice(rail.length));
  if (!isBlankRendered(unrailed[0]) || !isBlankRendered(unrailed.at(-2))) return undefined;
  return unrailed.slice(1, -2);
}

function unwrapPolishedFrameOnly(
  lines: readonly string[],
  config: ZentuiConfig,
  uiTheme: Theme,
): UnwrappedFrame | undefined {
  if (lines.length < 5) return undefined;
  const top = parseEditorBorder(lines[0] ?? "", "above");
  const bottom = parseEditorBorder(lines.at(-1) ?? "", "below");
  if (!top || !bottom) return undefined;
  const interior = lines.slice(1, -1);
  if (interior.length < 3) return undefined;
  const editorLines = isLowRailPolishedStyle(config.components.editor.style)
    ? unwrapLowRailInterior(interior, config, uiTheme)
    : unwrapRailedInterior(interior, config, uiTheme);
  return editorLines
    ? { editorLines, viewport: { above: top.count, below: bottom.count } }
    : undefined;
}

function splitPolishedFrame(
  lines: readonly string[],
  config: ZentuiConfig,
  uiTheme: Theme,
): PolishedFrameSplit | undefined {
  if (!parseEditorBorder(lines[0] ?? "", "above")) return undefined;

  for (let bottomIndex = lines.length - 1; bottomIndex >= 4; bottomIndex--) {
    if (!parseEditorBorder(lines[bottomIndex] ?? "", "below")) continue;
    const frame = unwrapPolishedFrameOnly(lines.slice(0, bottomIndex + 1), config, uiTheme);
    if (frame) return { ...frame, trailingLines: lines.slice(bottomIndex + 1) };
  }
  return undefined;
}

function inspectPolishedFrameProvenance(
  base: WrappedEditor,
  rendered: readonly string[],
  config: ZentuiConfig,
  uiTheme: Theme,
): PolishedFrameInspection {
  const provenance = POLISHED_FRAME_SPLITS.get(rendered);
  const provenanceMatches = Boolean(
    provenance &&
    provenance.rows.length === rendered.length &&
    provenance.rows.every((line, index) => line === rendered[index]),
  );
  const ownedFrame = provenanceMatches ? provenance?.split : undefined;
  const unsafe =
    Boolean(provenance && !provenanceMatches) ||
    LEGACY_SPLIT_POLISHED_FRAME in base ||
    (!ownedFrame && Boolean(splitPolishedFrame(rendered, config, uiTheme)));
  return { safe: !unsafe, ownedFrame };
}

function vimModeColor(mode: string): string {
  switch (mode.toLowerCase()) {
    case "insert":
      return "success";
    case "normal":
      return "accent";
    case "ex":
      return "warning";
    case "replace":
      return "error";
    case "visual":
      return "syntaxKeyword";
    default:
      return "muted";
  }
}

function readVimStatus(editor: WrappedEditor, uiTheme: Theme): string | undefined {
  const mode = editor.getMode?.();
  if (!isString(mode)) return undefined;
  const normalized = mode.trim();
  if (!normalized) return undefined;
  const label = `${normalized.toUpperCase()} `;
  return safeThemeFg(uiTheme, vimModeColor(normalized), label);
}

type BaseFrameSource = {
  baseRendered: readonly string[];
  autocompleteSource: AutocompleteEditorInternals;
  autocompleteCapture?: AutocompleteCapture;
  ownedFrame?: PolishedFrameSplit;
  trustedBaseFrame?: boolean;
};

function splitUnownedFrame(source: BaseFrameSource): PolishedFrameSplit | undefined {
  const { baseRendered } = source;
  const autocomplete = autocompleteCount(
    source.autocompleteSource,
    source.autocompleteCapture,
    baseRendered.length,
  );
  if (!autocomplete.known) return undefined;
  const count = autocomplete.count;
  const editorFrame = count > 0 ? baseRendered.slice(0, -count) : baseRendered;
  if (editorFrame.length < 2) return undefined;
  const parsedTop = parseEditorBorder(editorFrame[0] ?? "", "above");
  const parsedBottom = parseEditorBorder(editorFrame.at(-1) ?? "", "below");
  if (!source.trustedBaseFrame && (!parsedTop || !parsedBottom)) return undefined;
  return {
    editorLines: editorFrame.slice(1, -1),
    trailingLines: count > 0 ? baseRendered.slice(-count) : [],
    viewport: { above: parsedTop?.count, below: parsedBottom?.count },
  };
}

function splitBaseFrame(source: BaseFrameSource): PolishedFrameSplit | undefined {
  const { baseRendered, ownedFrame } = source;
  if (baseRendered.length < 2) return undefined;
  if (!ownedFrame) return splitUnownedFrame(source);
  return isPolishedFrameSplit(ownedFrame, baseRendered.length) ? ownedFrame : undefined;
}

function undecorated(baseRendered: readonly string[], width: number): PolishedFrameResult {
  return { lines: clampRenderedLines(baseRendered, width), decorated: false };
}

function renderMinimalistFrameFromBase(
  options: MinimalistFrameAdapterOptions,
): PolishedFrameResult {
  const { width, baseRendered, config, ownedFrame } = options;
  if (width <= 4) return undecorated(baseRendered, width);
  const split = splitBaseFrame(options);
  if (!split) return undecorated(baseRendered, width);
  return {
    lines: renderMinimalistFrame({
      width,
      editorLines: split.editorLines,
      autocompleteLines: split.trailingLines,
      viewport: config.components.editor.viewportIndicators ? split.viewport : undefined,
      inputText: options.inputText,
      metadata: options.metadata,
      uiTheme: options.uiTheme,
      config,
      borderColor: options.borderColor,
    }),
    decorated: true,
    geometry: ownedFrame ? undefined : minimalistFrameGeometry(width, split.editorLines.length),
  };
}

function renderPolishedFrame(options: PolishedFrameOptions): PolishedFrameResult {
  const { width, baseRendered, ownedFrame } = options;
  if (width <= 2) return undecorated(baseRendered, width);
  const split = splitBaseFrame(options);
  if (!split) return undecorated(baseRendered, width);
  const { lines, geometry } = composePolishedEditorFrame({
    width,
    editorLines: split.editorLines,
    autocompleteLines: split.trailingLines,
    viewport: split.viewport,
    uiTheme: options.uiTheme,
    config: options.config,
    modelMeta: options.modelMeta,
    thinkingLevel: options.thinkingLevel,
    rightStatus: options.rightStatus,
    borderColor: options.borderColor,
  });
  POLISHED_FRAME_SPLITS.set(lines, {
    rows: Object.freeze([...lines]),
    split: {
      editorLines: split.editorLines,
      trailingLines: split.trailingLines,
      viewport: split.viewport,
    },
  });
  return { lines, decorated: true, geometry: ownedFrame ? undefined : geometry };
}

export function renderPolishedEditorFrame(options: PolishedEditorFrameOptions): string[] {
  return composePolishedEditorFrame(options).lines;
}

type FocusedEditorMeta = { modelMeta: EditorMeta; thinkingLevel: string | undefined };

function focusedEditorMeta(
  config: ZentuiConfig,
  modelMeta: EditorMeta,
  thinkingLevel: string | undefined,
): FocusedEditorMeta {
  const focusedRuntime = readFocusedAgentRuntime();
  if (!focusedRuntime) return { modelMeta, thinkingLevel };
  const modelLabel =
    config.components.editor.modelLabel === "name"
      ? focusedRuntime.modelName || focusedRuntime.modelId || "no-model"
      : focusedRuntime.modelId || "no-model";
  return {
    modelMeta: {
      modelLabel,
      modelId: focusedRuntime.modelId,
      modelName: focusedRuntime.modelName,
      providerLabel: formatProviderLabel(focusedRuntime.provider),
      sessionName: modelMeta.sessionName,
    },
    thinkingLevel: focusedRuntime.thinking,
  };
}

function editorMetadata(
  config: ZentuiConfig,
  uiTheme: Theme,
  modelMeta: EditorMeta,
  thinkingLevel: string | undefined,
): string {
  const focused = focusedEditorMeta(config, modelMeta, thinkingLevel);
  return renderEditorMetadataFormat(
    selectedPolishedConfig(config)?.metadataFormat ??
      config.components.editor.styles.opencode.metadataFormat,
    {
      model: focused.modelMeta.modelLabel,
      modelId: focused.modelMeta.modelId ?? "",
      modelName: focused.modelMeta.modelName ?? "",
      provider: focused.modelMeta.providerLabel,
      thinking: focused.thinkingLevel ?? "",
      sessionName: focused.modelMeta.sessionName ?? "",
    },
    uiTheme,
    config,
  );
}

function editorBorderPainter(
  config: ZentuiConfig,
  uiTheme: Theme,
  borderColor: ((text: string) => string) | undefined,
): (text: string) => string {
  const paintStatic = (text: string) =>
    renderStyleForSourceOrFallback(
      uiTheme,
      config.components.editor.colorSource,
      config.colors.editorBorder,
      EDITOR_BORDER_FALLBACK,
      text,
    );
  if (config.components.editor.borderColorMode !== "adaptive" || !isCallable(borderColor)) {
    return paintStatic;
  }
  return (text) => {
    try {
      const rendered = borderColor(text);
      return isString(rendered) ? rendered : paintStatic(text);
    } catch {
      return paintStatic(text);
    }
  };
}

type FrameBody = {
  width: number;
  innerWidth: number;
  editorLines: string[];
  meta: string;
  rightStatus: string | undefined;
  padTop: boolean;
  padBottom: boolean;
};

function lowRailBody(body: FrameBody, prompt: string, promptWidth: number): string[] {
  const continuation = " ".repeat(promptWidth);
  const metaWidth = Math.max(0, body.width - 1);
  const meta = composeMetadataLine(body.meta, body.rightStatus, metaWidth);
  return [
    ...(body.padTop ? [""] : []),
    ...body.editorLines.map(
      (line, index) => `${index === 0 ? prompt : continuation}${fillLine(line, body.innerWidth)}`,
    ),
    ...(body.padBottom ? [""] : []),
    ` ${truncateToWidth(meta, metaWidth, "")}`,
  ];
}

function railedBody(body: FrameBody, rail: string): string[] {
  const meta = composeMetadataLine(body.meta, body.rightStatus, body.innerWidth);
  const rows = [
    ...(body.padTop ? [""] : []),
    ...body.editorLines,
    ...(body.padBottom ? [""] : []),
    meta,
  ];
  return rows.map((line) => `${rail}${fillLine(line, body.innerWidth)}`);
}

function composePolishedEditorFrame({
  width,
  editorLines,
  autocompleteLines = [],
  viewport = {},
  uiTheme,
  config,
  modelMeta,
  thinkingLevel,
  rightStatus,
  borderColor,
}: PolishedEditorFrameOptions): ComposedEditorFrame {
  if (width <= 2) return { lines: clampRenderedLines(editorLines, width) };
  const editor = config.components.editor;
  const { prompt, promptWidth, rail, railWidth } = getEditorChromeWidths(
    config,
    uiTheme,
    "\x1b[0m",
  );
  const innerWidth = Math.max(0, width - railWidth);
  const meta = editorMetadata(config, uiTheme, modelMeta, thinkingLevel);
  const paintBorder = editorBorderPainter(config, uiTheme, borderColor);
  const viewportCounts = editor.viewportIndicators ? viewport : {};
  const top = paintBorder(renderEditorBorder(width, "above", viewportCounts.above));
  const bottom = paintBorder(renderEditorBorder(width, "below", viewportCounts.below));
  const padTop = padsTop(editor.paddingRows);
  const padBottom = padsBottom(editor.paddingRows);
  const body: FrameBody = { width, innerWidth, editorLines, meta, rightStatus, padTop, padBottom };
  const bodyRows = isLowRailPolishedStyle(editor.style)
    ? lowRailBody(body, prompt, promptWidth)
    : railedBody(body, rail);
  const editorTop = 1 + (padTop ? 1 : 0);
  return {
    lines: clampRenderedLines([top, ...bodyRows, bottom, ...autocompleteLines], width),
    geometry: {
      editorTop,
      editorRows: editorLines.length,
      editorLeft: railWidth,
      innerWidth,
      autocompleteTop: editorTop + editorLines.length + (padBottom ? 1 : 0) + 2,
      autocompleteLeft: 0,
    },
  };
}

export class PolishedEditor extends CustomEditor {
  private readonly getModelMeta: () => EditorMeta;
  private readonly getThinkingLevel: () => string | undefined;
  private readonly getMinimalistMetadata: () => MinimalistEditorMetadata;
  private readonly onMinimalistDecorationChange: (active: boolean) => void;
  private readonly getConfig: () => ZentuiConfig;
  private readonly uiTheme: Theme;
  private mouseFrame: MouseFrame = "base";
  private readonly selection: EditorSelection;
  private readonly mouseTail = new MouseReportTailFilter((text) => {
    this.acceptInput(text);
  });

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    uiTheme: Theme,
    getConfig: () => ZentuiConfig,
    getModelMeta: () => EditorMeta,
    getThinkingLevel: () => string | undefined,
    getMinimalistMetadata: () => MinimalistEditorMetadata = () => ({ cwd: "" }),
    onMinimalistDecorationChange: (active: boolean) => void = () => {},
    clipboard: SelectionClipboard = selectionClipboard(tui),
  ) {
    super(tui, theme, keybindings, { paddingX: 0 });
    this.borderColor = (text: string) => safeThemeFg(uiTheme, "border", text);
    this.uiTheme = uiTheme;
    this.getConfig = getConfig;
    this.getModelMeta = getModelMeta;
    this.getThinkingLevel = getThinkingLevel;
    this.getMinimalistMetadata = getMinimalistMetadata;
    this.onMinimalistDecorationChange = onMinimalistDecorationChange;
    this.selection = new EditorSelection(
      {
        lines: () => this.getLines(),
        cursor: () => this.getCursor(),
        paddingX: () => this.getPaddingX(),
        mouse: (event) => super.handleMouse(event),
        input: (data) => {
          super.handleInput(data);
        },
        menuOpen: () => this.isShowingAutocomplete(),
      },
      clipboard,
    );
  }

  private reportMinimalistDecoration(active: boolean): void {
    this.onMinimalistDecorationChange(active);
  }

  private renderBase(width: number): readonly string[] {
    return this.selection.decorate(width, super.render(width));
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const origin = textOrigin(this.mouseFrame);
    const selected = origin ? this.selection.mouse(event, origin) : undefined;
    return selected ?? frameMouse(event, this.mouseFrame, (target) => super.handleMouse(target));
  }

  handleInput(data: string): void {
    const input = this.mouseTail.filter(data);
    if (input) this.acceptInput(input);
  }

  private acceptInput(data: string): void {
    if (!this.selection.key(data)) super.handleInput(data);
  }

  render(width: number): string[] {
    const config = this.getConfig();
    this.mouseFrame = "base";
    if (!config.components.editor.enabled) {
      this.reportMinimalistDecoration(false);
      return clampRenderedLines(this.renderBase(width), width);
    }
    if (config.components.editor.style === "minimalist") {
      if (width <= 4) {
        this.reportMinimalistDecoration(false);
        return clampRenderedLines(this.renderBase(width), width);
      }
      try {
        const captured = renderWithAutocompleteCapture(autocompleteEditorInternals(this), () =>
          this.renderBase(Math.max(0, width - 4)),
        );
        const result = renderMinimalistFrameFromBase({
          width,
          baseRendered: captured.value,
          autocompleteSource: autocompleteEditorInternals(this),
          autocompleteCapture: captured.capture,
          uiTheme: this.uiTheme,
          config,
          inputText: this.getText(),
          metadata: focusScopedMinimalistMetadata(this.getMinimalistMetadata()),
          trustedBaseFrame: true,
          borderColor: this.borderColor,
        });
        this.reportMinimalistDecoration(result.decorated);
        if (result.decorated) this.mouseFrame = result.geometry ?? "opaque";
        return result.lines;
      } catch {
        this.reportMinimalistDecoration(false);
        return clampRenderedLines(this.renderBase(width), width);
      }
    }
    this.reportMinimalistDecoration(false);
    if (width <= 2) {
      return clampRenderedLines(this.renderBase(width), width);
    }

    const { railWidth } = getEditorChromeWidths(config, this.uiTheme, "\x1b[0m");
    const innerWidth = Math.max(0, width - railWidth);
    try {
      const captured = renderWithAutocompleteCapture(autocompleteEditorInternals(this), () =>
        this.renderBase(innerWidth),
      );
      const result = renderPolishedFrame({
        width,
        baseRendered: captured.value,
        autocompleteSource: autocompleteEditorInternals(this),
        autocompleteCapture: captured.capture,
        uiTheme: this.uiTheme,
        config,
        modelMeta: this.getModelMeta(),
        thinkingLevel: this.getThinkingLevel(),
        trustedBaseFrame: true,
        borderColor: this.borderColor,
      });
      if (result.decorated) {
        this.mouseFrame = result.geometry ?? "opaque";
        return result.lines;
      }
    } catch {}
    return clampRenderedLines(this.renderBase(width), width);
  }
}

export class WrappedPolishedEditor implements EditorComponent {
  declare readonly addToHistory?: (text: string) => void;
  declare readonly insertTextAtCursor?: (text: string) => void;
  declare readonly setAutocompleteProvider?: (provider: AutocompleteProvider) => void;
  declare readonly setPaddingX?: (padding: number) => void;
  declare readonly setAutocompleteMaxVisible?: (maxVisible: number) => void;
  private mouseFrame: MouseFrame = "base";
  private readonly selection: EditorSelection;
  private readonly mouseTail = new MouseReportTailFilter((text) => {
    this.acceptInput(text);
  });

  constructor(
    private readonly base: WrappedEditor,
    private readonly uiTheme: Theme,
    private readonly getConfig: () => ZentuiConfig,
    private readonly getModelMeta: () => EditorMeta,
    private readonly getThinkingLevel: () => string | undefined,
    private readonly getMinimalistMetadata: () => MinimalistEditorMetadata = () => ({ cwd: "" }),
    private readonly onMinimalistDecorationChange: (active: boolean) => void = () => {},
    clipboard: SelectionClipboard = selectionClipboard(undefined),
  ) {
    if (isCallable(base.addToHistory)) {
      this.addToHistory = (text) => base.addToHistory?.(text);
    }
    if (isCallable(base.insertTextAtCursor)) {
      this.insertTextAtCursor = (text) => base.insertTextAtCursor?.(text);
    }
    if (isCallable(base.setAutocompleteProvider)) {
      this.setAutocompleteProvider = (provider) => base.setAutocompleteProvider?.(provider);
    }
    if (isCallable(base.setPaddingX)) {
      this.setPaddingX = (padding) => base.setPaddingX?.(padding);
    }
    if (isCallable(base.setAutocompleteMaxVisible)) {
      this.setAutocompleteMaxVisible = (maxVisible) => base.setAutocompleteMaxVisible?.(maxVisible);
    }
    this.selection = new EditorSelection(
      {
        lines: () => base.getLines?.(),
        cursor: () => textPosition(base.getCursor?.()),
        paddingX: () => base.getPaddingX?.() ?? 0,
        mouse: (event) => base.handleMouse?.(event),
        input: (data) => {
          base.handleInput(data);
        },
        menuOpen: () => base.isShowingAutocomplete?.() === true,
      },
      clipboard,
    );
  }

  get focused(): boolean {
    return Boolean(this.base.focused);
  }
  set focused(value: boolean) {
    this.base.focused = value;
  }

  get borderColor(): ((str: string) => string) | undefined {
    return this.base.borderColor;
  }
  set borderColor(value: ((str: string) => string) | undefined) {
    this.base.borderColor = value;
  }

  get onSubmit(): ((text: string) => void) | undefined {
    return this.base.onSubmit;
  }
  set onSubmit(value: ((text: string) => void) | undefined) {
    this.base.onSubmit = value;
  }

  get onChange(): ((text: string) => void) | undefined {
    return this.base.onChange;
  }
  set onChange(value: ((text: string) => void) | undefined) {
    this.base.onChange = value;
  }

  get onEscape(): (() => void) | undefined {
    return this.base.onEscape;
  }
  set onEscape(value: (() => void) | undefined) {
    this.base.onEscape = value;
  }

  get onCtrlD(): (() => void) | undefined {
    return this.base.onCtrlD;
  }
  set onCtrlD(value: (() => void) | undefined) {
    this.base.onCtrlD = value;
  }

  get onPasteImage(): (() => void) | undefined {
    return this.base.onPasteImage;
  }
  set onPasteImage(value: (() => void) | undefined) {
    this.base.onPasteImage = value;
  }

  get onExtensionShortcut(): ((data: string) => boolean) | undefined {
    return this.base.onExtensionShortcut;
  }
  set onExtensionShortcut(value: ((data: string) => boolean) | undefined) {
    this.base.onExtensionShortcut = value;
  }

  get actionHandlers(): Map<BoundaryValue, () => void> | undefined {
    return this.base.actionHandlers;
  }
  set actionHandlers(value: Map<BoundaryValue, () => void> | undefined) {
    this.base.actionHandlers = value;
  }

  get wantsKeyRelease(): boolean | undefined {
    return this.base.wantsKeyRelease;
  }
  set wantsKeyRelease(value: boolean | undefined) {
    this.base.wantsKeyRelease = value;
  }

  get disableSubmit(): boolean | undefined {
    return this.base.disableSubmit;
  }
  set disableSubmit(value: boolean | undefined) {
    this.base.disableSubmit = value;
  }

  private reportMinimalistDecoration(active: boolean): void {
    this.onMinimalistDecorationChange(active);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const origin = textOrigin(this.mouseFrame);
    const selected = origin ? this.selection.mouse(event, origin) : undefined;
    return (
      selected ?? frameMouse(event, this.mouseFrame, (target) => this.base.handleMouse?.(target))
    );
  }

  private renderBase(width: number): readonly string[] {
    return this.selection.decorate(width, this.base.render(width));
  }

  render(width: number): string[] {
    const config = this.getConfig();
    this.mouseFrame = "base";
    if (!config.components.editor.enabled) {
      this.reportMinimalistDecoration(false);
      return clampRenderedLines(this.renderBase(width), width);
    }
    if (config.components.editor.style === "minimalist")
      return this.renderMinimalist(width, config);
    this.reportMinimalistDecoration(false);
    if (width <= 2) return clampRenderedLines(this.renderBase(width), width);
    return this.renderPolished(width, config);
  }

  private captureBase(width: number): AutocompleteRenderResult<readonly string[]> | undefined {
    try {
      return renderWithAutocompleteCapture(this.base, () => this.renderBase(width));
    } catch {
      return undefined;
    }
  }

  private renderMinimalist(width: number, config: ZentuiConfig): string[] {
    const captured = width > 4 ? this.captureBase(Math.max(0, width - 4)) : undefined;
    const result = captured ? this.decorateMinimalist(width, config, captured) : undefined;
    this.reportMinimalistDecoration(result !== undefined);
    if (!result) return clampRenderedLines(this.renderBase(width), width);
    this.mouseFrame = result.geometry ?? "opaque";
    return result.lines;
  }

  private decorateMinimalist(
    width: number,
    config: ZentuiConfig,
    captured: AutocompleteRenderResult<readonly string[]>,
  ): PolishedFrameResult | undefined {
    try {
      const provenance = inspectPolishedFrameProvenance(
        this.base,
        captured.value,
        config,
        this.uiTheme,
      );
      if (!provenance.safe) return undefined;
      const result = renderMinimalistFrameFromBase({
        width,
        baseRendered: captured.value,
        autocompleteSource: this.base,
        autocompleteCapture: captured.capture,
        uiTheme: this.uiTheme,
        config,
        inputText: this.base.getText(),
        metadata: focusScopedMinimalistMetadata(this.getMinimalistMetadata()),
        ownedFrame: provenance.ownedFrame,
        borderColor: this.borderColor,
      });
      return result.decorated ? result : undefined;
    } catch {
      return undefined;
    }
  }

  private renderPolished(width: number, config: ZentuiConfig): string[] {
    const { railWidth } = getEditorChromeWidths(config, this.uiTheme, "\x1b[0m");
    const captured = this.captureBase(Math.max(0, width - railWidth));
    const result = captured ? this.decoratePolished(width, config, captured) : undefined;
    if (!result) return clampRenderedLines(this.renderBase(width), width);
    this.mouseFrame = result.geometry ?? "opaque";
    return result.lines;
  }

  private decoratePolished(
    width: number,
    config: ZentuiConfig,
    captured: AutocompleteRenderResult<readonly string[]>,
  ): PolishedFrameResult | undefined {
    try {
      const provenance = inspectPolishedFrameProvenance(
        this.base,
        captured.value,
        config,
        this.uiTheme,
      );
      if (!provenance.safe) return undefined;
      const result = renderPolishedFrame({
        width,
        baseRendered: captured.value,
        autocompleteSource: this.base,
        autocompleteCapture: captured.capture,
        uiTheme: this.uiTheme,
        config,
        modelMeta: this.getModelMeta(),
        thinkingLevel: this.getThinkingLevel(),
        rightStatus: readVimStatus(this.base, this.uiTheme),
        ownedFrame: provenance.ownedFrame,
        borderColor: this.borderColor,
      });
      return result.decorated ? result : undefined;
    } catch {
      return undefined;
    }
  }

  invalidate(): void {
    this.base.invalidate?.();
  }

  handleInput(data: string): void {
    const input = this.mouseTail.filter(data);
    if (input) this.acceptInput(input);
  }

  private acceptInput(data: string): void {
    if (!this.selection.key(data)) this.base.handleInput(data);
  }

  getText(): string {
    return this.base.getText();
  }

  setText(text: string): void {
    this.base.setText(text);
  }

  getExpandedText(): string {
    return this.base.getExpandedText?.() ?? this.base.getText();
  }

  getLines(): string[] {
    return this.base.getLines?.() ?? this.base.getText().split("\n");
  }

  getCursor(): BoundaryValue {
    return this.base.getCursor?.();
  }

  getMode(): BoundaryValue {
    return this.base.getMode?.();
  }

  getPaddingX(): number | undefined {
    return this.base.getPaddingX?.();
  }

  getAutocompleteMaxVisible(): number | undefined {
    return this.base.getAutocompleteMaxVisible?.();
  }
}
