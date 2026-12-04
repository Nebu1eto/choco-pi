import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ZentuiConfig } from "./config.ts";
import { sanitizeEditorMetadataText } from "./editor-metadata-format.ts";
import { collectExtensionStatusSegments, type ExtensionStatusSegment } from "./extension-status.ts";
import {
  type CompactBoundaryKind,
  type CompactFormatChunk,
  collectFooterFormatReferences,
  compileCompactFormat,
  renderFormatSplit,
  renderFormatTokens,
  stripOrphanSeparators,
} from "./footer-format.ts";
import {
  compactChunkBudget,
  type FooterZones,
  fullFooterFitsAligned,
  packCompactChunks,
  reflowFullFooter,
} from "./footer-layout.ts";
import {
  canonicalFooterVariable,
  collectFooterLabels,
  composeBuiltInLeft,
  composeBuiltInRight,
  createFooterScope,
  type FooterFormats,
  type FooterView,
  parseFooterFormats,
  renderFooterVariable,
} from "./footer-segments.ts";
import { FOOTER_FORMAT_ALIASES } from "./config.ts";
import { readFocusedAgentRuntime } from "./focused-runtime.ts";
import { formatCwdLabel } from "./format.ts";
import type { LiveContextOverride } from "./live-context.ts";
import { type FooterState, refreshUsageLabels } from "./state.ts";

type FooterHooks = {
  setRequestRender: (fn: (() => void) | undefined) => void;
  scheduleProjectRefresh: (ctx: ExtensionContext) => void;
  setExtensionStatusesGetter?: (fn: (() => ReadonlyMap<string, string>) | undefined) => void;
  getLiveContext?: () => LiveContextOverride | undefined;
  onDispose?: () => void;
};

type FooterRenderInput = {
  readonly ctx: ExtensionContext;
  readonly state: FooterState;
  readonly theme: Theme;
  readonly getConfig: () => ZentuiConfig;
  readonly getLiveContext: () => LiveContextOverride | undefined;
  readonly getExtensionStatuses: () => ReadonlyMap<string, string>;
};

type ExtensionStatusTexts = {
  readonly left: string[];
  readonly middle: string[];
  readonly right: string[];
};

type FooterLayout = {
  readonly view: FooterView;
  readonly formats: FooterFormats;
  readonly zones: FooterZones;
  readonly extensions: ExtensionStatusTexts;
  readonly width: number;
  readonly innerWidth: number;
};

type FooterContentParts = {
  readonly builtInLeft: string;
  readonly builtInRight: string;
  readonly extensionLeft: string[];
  readonly extensionMiddle: string[];
  readonly extensionRight: string[];
  readonly separator: string;
  readonly innerWidth: number;
};

type StatusSides = { readonly left: string; readonly right: string };

type CompactChunk = { text: string; boundary: CompactBoundaryKind };

const TRUNCATED_COMPACT_VARIABLES = ["cwd", "session_name", "git_branch"];

function joinStatusTexts(statusTexts: string[], separator: string): string {
  return statusTexts.filter(Boolean).join(separator);
}

function fitStatusTexts(statusTexts: string[], maxWidth: number, separator: string): string {
  if (maxWidth <= 0) return "";

  const fitted: string[] = [];
  for (const text of statusTexts) {
    const candidate = joinStatusTexts([...fitted, text], separator);
    if (visibleWidth(candidate) <= maxWidth) {
      fitted.push(text);
      continue;
    }

    if (fitted.length === 0) {
      return maxWidth > 1 ? truncateToWidth(text, maxWidth, "…") : "";
    }
    break;
  }

  return joinStatusTexts(fitted, separator);
}

function appendStatusArea(base: string, statusText: string, separator: string): string {
  if (!base) return statusText;
  if (!statusText) return base;
  return `${base}${separator}${statusText}`;
}

function prependStatusArea(base: string, statusText: string, separator: string): string {
  if (!base) return statusText;
  if (!statusText) return base;
  return `${statusText}${separator}${base}`;
}

function composeBuiltInFooterContent(left: string, right: string, innerWidth: number): string {
  const leftWidth = visibleWidth(left);
  const rightWidth = visibleWidth(right);
  const rightFits = leftWidth < innerWidth && leftWidth + 1 + rightWidth <= innerWidth;
  if (!rightFits) return truncateToWidth(left, innerWidth, "");
  return `${left}${" ".repeat(innerWidth - leftWidth - rightWidth)}${right}`;
}

function statusAreaWidth(statusText: string, connectorWidth: number): number {
  return statusText ? connectorWidth + visibleWidth(statusText) : 0;
}

function connectorWidth(base: string, statusTexts: string[], separator: string): number {
  return base && statusTexts.length > 0 ? visibleWidth(separator) : 0;
}

function shareStatusBudget(parts: FooterContentParts, available: number): StatusSides {
  const { extensionLeft, extensionRight, separator } = parts;
  const leftConnector = connectorWidth(parts.builtInLeft, extensionLeft, separator);
  const rightConnector = connectorWidth(parts.builtInRight, extensionRight, separator);
  const halfBudget = Math.max(0, Math.floor(available / 2) - leftConnector);
  const initialLeft = fitStatusTexts(extensionLeft, halfBudget, separator);
  const afterLeft = available - statusAreaWidth(initialLeft, leftConnector);
  const right = fitStatusTexts(extensionRight, Math.max(0, afterLeft - rightConnector), separator);
  const afterRight = afterLeft - statusAreaWidth(right, rightConnector);
  const expandedBudget = Math.max(0, afterRight + visibleWidth(initialLeft));
  const expandedLeft = fitStatusTexts(extensionLeft, expandedBudget, separator);
  const left = visibleWidth(expandedLeft) > visibleWidth(initialLeft) ? expandedLeft : initialLeft;
  return { left, right };
}

function fitExtensionSides(parts: FooterContentParts, available: number): StatusSides {
  const { extensionLeft, extensionRight, separator } = parts;
  if (extensionLeft.length > 0 && extensionRight.length > 0) {
    return shareStatusBudget(parts, available);
  }
  if (extensionLeft.length > 0) {
    const connector = connectorWidth(parts.builtInLeft, extensionLeft, separator);
    const left = fitStatusTexts(extensionLeft, Math.max(0, available - connector), separator);
    return { left, right: "" };
  }
  if (extensionRight.length > 0) {
    const connector = connectorWidth(parts.builtInRight, extensionRight, separator);
    const right = fitStatusTexts(extensionRight, Math.max(0, available - connector), separator);
    return { left: "", right };
  }
  return { left: "", right: "" };
}

function centerMiddleStatuses(left: string, right: string, parts: FooterContentParts): string {
  const gapWidth = Math.max(0, parts.innerWidth - visibleWidth(left) - visibleWidth(right));
  const middle = fitStatusTexts(parts.extensionMiddle, gapWidth, parts.separator);
  const middleWidth = visibleWidth(middle);

  if (!middle || middleWidth <= 0) {
    return `${left}${" ".repeat(gapWidth)}${right}`;
  }

  const leftPadding = Math.floor((gapWidth - middleWidth) / 2);
  const rightPadding = gapWidth - middleWidth - leftPadding;
  return `${left}${" ".repeat(leftPadding)}${middle}${" ".repeat(rightPadding)}${right}`;
}

function composeFooterContent(parts: FooterContentParts): string {
  const { builtInLeft, builtInRight, separator, innerWidth } = parts;
  const minimumGap = builtInLeft && builtInRight ? 1 : 0;
  const builtInWidth = visibleWidth(builtInLeft) + minimumGap + visibleWidth(builtInRight);
  if (builtInWidth > innerWidth) {
    return composeBuiltInFooterContent(builtInLeft, builtInRight, innerWidth);
  }

  const sides = fitExtensionSides(parts, Math.max(0, innerWidth - builtInWidth));
  const left = appendStatusArea(builtInLeft, sides.left, separator);
  const right = prependStatusArea(builtInRight, sides.right, separator);
  return centerMiddleStatuses(left, right, parts);
}

function composeContentZones(view: FooterView, formats: FooterFormats): FooterZones {
  const left = composeBuiltInLeft(view);
  const right = composeBuiltInRight(view);
  if (!view.starship.format) return { left, middle: "", right };

  const split = renderFormatSplit(formats.wideTokens, (name) => renderFooterVariable(view, name));
  return {
    left: stripOrphanSeparators(split.left),
    middle: stripOrphanSeparators(split.middle),
    right: stripOrphanSeparators(split.right),
  };
}

function renderExtensionStatuses(
  view: FooterView,
  statuses: ReadonlyMap<string, string>,
): ExtensionStatusTexts {
  const segments = collectExtensionStatusSegments(statuses, view.config);
  const renderSegment = (segment: ExtensionStatusSegment) =>
    segment.colorMode === "original"
      ? segment.text
      : view.paint(view.config.colors.extensionStatus, segment.text);
  return {
    left: segments.left.map(renderSegment),
    middle: segments.middle.map(renderSegment),
    right: segments.right.map(renderSegment),
  };
}

function frameFooterRows(rows: string[], width: number): string[] {
  return rows.map((row) => {
    const framed = width > 2 ? ` ${truncateToWidth(row, width - 2, "")} ` : row;
    return truncateToWidth(framed, width, "");
  });
}

function composeAlignedFooter(layout: FooterLayout): string {
  const { zones, extensions } = layout;
  return composeFooterContent({
    builtInLeft: zones.left,
    builtInRight: zones.right,
    extensionLeft: extensions.left,
    extensionMiddle: zones.middle ? [zones.middle, ...extensions.middle] : extensions.middle,
    extensionRight: extensions.right,
    separator: layout.view.separator,
    innerWidth: layout.innerWidth,
  });
}

function joinExtensionZones(layout: FooterLayout): FooterZones {
  const { zones, extensions } = layout;
  const { separator } = layout.view;
  return {
    left: appendStatusArea(zones.left, joinStatusTexts(extensions.left, separator), separator),
    middle: appendStatusArea(
      zones.middle,
      joinStatusTexts(extensions.middle, separator),
      separator,
    ),
    right: prependStatusArea(zones.right, joinStatusTexts(extensions.right, separator), separator),
  };
}

function compactBranchBudget(view: FooterView, chunkBudget: number): number {
  const statusWidth = view.statusBlock ? visibleWidth(view.statusBlock) + 1 : 0;
  return Math.max(1, chunkBudget - visibleWidth("on ") - statusWidth);
}

function createCompactVariableRenderer(
  view: FooterView,
  chunkBudget: number,
): (name: string) => string {
  const basenameCwd = sanitizeEditorMetadataText(
    formatCwdLabel(view.ctx.cwd, view.config.icons.cwd, { mode: "basename", depth: 0 }),
  );
  const compactOverrides = new Map([
    ["cwd", truncateToWidth(view.paint(view.config.colors.cwd, basenameCwd), chunkBudget, "…")],
    [
      "session_name",
      truncateToWidth(view.sessionNameLabel, Math.max(1, chunkBudget - visibleWidth("in ")), "…"),
    ],
    [
      "git_branch",
      truncateToWidth(
        renderFooterVariable(view, "git_branch"),
        compactBranchBudget(view, chunkBudget),
        "…",
      ),
    ],
  ]);
  return (name) =>
    compactOverrides.get(canonicalFooterVariable(name)) ?? renderFooterVariable(view, name);
}

function extensionCompactChunks(texts: string[], boundary: CompactBoundaryKind): CompactChunk[] {
  return texts.map((text, index) => ({ text, boundary: index === 0 ? boundary : "space" }));
}

function tokensCompactChunk(
  chunk: Extract<CompactFormatChunk, { kind: "tokens" }>,
  renderVariable: (name: string) => string,
  chunkBudget: number,
): CompactChunk[] {
  const rendered = stripOrphanSeparators(renderFormatTokens(chunk.tokens, renderVariable));
  const references = collectFooterFormatReferences(chunk.tokens, FOOTER_FORMAT_ALIASES);
  const truncates = TRUNCATED_COMPACT_VARIABLES.some((name) => references.has(name));
  const text = truncates ? truncateToWidth(rendered, chunkBudget, "…") : rendered;
  return text ? [{ text, boundary: chunk.boundary }] : [];
}

function buildCompactChunks(layout: FooterLayout): CompactChunk[] {
  const { view, extensions } = layout;
  const chunkBudget = compactChunkBudget(layout.innerWidth);
  const renderVariable = createCompactVariableRenderer(view, chunkBudget);
  const extensionTexts = [...extensions.left, ...extensions.middle, ...extensions.right];
  return compileCompactFormat(layout.formats.compactTokens).flatMap((chunk) =>
    chunk.kind === "extensions"
      ? extensionCompactChunks(extensionTexts, chunk.boundary)
      : tokensCompactChunk(chunk, renderVariable, chunkBudget),
  );
}

function renderResponsiveFooter(layout: FooterLayout): string[] {
  const { view, width, innerWidth } = layout;
  const fullZones = joinExtensionZones(layout);
  if (fullFooterFitsAligned(fullZones, innerWidth)) {
    return frameFooterRows([composeAlignedFooter(layout)], width);
  }

  const reflowed = reflowFullFooter(fullZones, innerWidth);
  if (reflowed) return frameFooterRows(reflowed, width);

  const rows = packCompactChunks(
    buildCompactChunks(layout),
    innerWidth,
    view.starship.compactMaxLines,
    renderFooterVariable(view, "sep"),
  );
  return frameFooterRows(rows, width);
}

function renderFooter(input: FooterRenderInput, width: number): string[] {
  if (width <= 0) return [""];
  const config = input.getConfig();
  refreshUsageLabels(input.state, input.ctx, config.icons.cacheHit);
  const focusedRuntime = readFocusedAgentRuntime();
  const scope = createFooterScope(input.ctx, input.state, config, input.theme);
  const formats = parseFooterFormats(scope.starship);
  const labels = collectFooterLabels(scope, formats, focusedRuntime, input.getLiveContext);
  const view: FooterView = { ...scope, ...labels };
  const zones = composeContentZones(view, formats);
  const extensions = renderExtensionStatuses(view, input.getExtensionStatuses());
  const layout: FooterLayout = {
    view,
    formats,
    zones,
    extensions,
    width,
    innerWidth: Math.max(1, width - 2),
  };

  if (!scope.starship.responsive) return frameFooterRows([composeAlignedFooter(layout)], width);
  return renderResponsiveFooter(layout);
}

function createFooterRenderInput(
  ctx: ExtensionContext,
  state: FooterState,
  getConfig: () => ZentuiConfig,
  hooks: FooterHooks,
  frame: { theme: Theme; footerData: ReadonlyFooterDataProvider },
): FooterRenderInput {
  return {
    ctx,
    state,
    theme: frame.theme,
    getConfig,
    getLiveContext: () => hooks.getLiveContext?.(),
    getExtensionStatuses: () => frame.footerData.getExtensionStatuses(),
  };
}

export function installFooter(
  ctx: ExtensionContext,
  state: FooterState,
  getConfig: () => ZentuiConfig,
  hooks: FooterHooks,
): void {
  ctx.ui.setFooter((tui, theme, footerData) => {
    hooks.setRequestRender(() => {
      tui.requestRender();
    });
    hooks.setExtensionStatusesGetter?.(() => footerData.getExtensionStatuses());
    const unsubscribeBranch = footerData.onBranchChange(() => {
      hooks.scheduleProjectRefresh(ctx);
      tui.requestRender();
    });
    const input = createFooterRenderInput(ctx, state, getConfig, hooks, { theme, footerData });

    return {
      dispose: () => {
        unsubscribeBranch();
        hooks.setRequestRender(undefined);
        hooks.setExtensionStatusesGetter?.(undefined);
        hooks.onDispose?.();
      },
      invalidate() {},
      render(width: number): string[] {
        return renderFooter(input, width);
      },
    };
  });
}

export function installHiddenFooter(ctx: ExtensionContext, onDispose?: () => void): void {
  ctx.ui.setFooter(() => ({
    dispose: onDispose,
    invalidate() {},
    render(): string[] {
      return [];
    },
  }));
}
