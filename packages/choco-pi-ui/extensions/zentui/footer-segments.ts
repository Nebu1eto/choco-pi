import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type ColorSource,
  type ColorSpec,
  FOOTER_FORMAT_ALIASES,
  type IconMode,
  type SeparatorStyle,
  type StarshipFooterStyleConfig,
  type ZentuiConfig,
} from "./config.ts";
import { sanitizeEditorMetadataText } from "./editor-metadata-format.ts";
import { sanitizeExtensionStatusText } from "./extension-status.ts";
import {
  collectFooterFormatReferences,
  type FormatToken,
  joinNonEmpty,
  parseFooterFormat,
} from "./footer-format.ts";
import {
  type FocusedAgentRuntime,
  type FocusScopedUsage,
  selectFocusScopedUsage,
} from "./focused-runtime.ts";
import {
  buildContextDisplayLabel,
  buildSessionDurationLabel,
  contextColorTier,
  contextTierColor,
  formatCwdLabel,
  formatGitBranchText,
  formatGitCommitSegment,
  formatGitMetricsSegment,
  formatOsLabel,
  formatPackageVersionSegment,
  formatProviderLabel,
  formatRuntimeSegment,
  formatTimeLabel,
  formatUsernameHostLabel,
} from "./format.ts";
import type { GitCommitInfo } from "./git.ts";
import { type ResolvedIcons, resolveRuntimeSymbol } from "./icons.ts";
import type { LiveContextOverride } from "./live-context.ts";
import type { PackageVersionResult } from "./package-version.ts";
import type { RuntimeInfo } from "./runtime.ts";
import { type FooterState, modelLabelFor } from "./state.ts";
import { renderStyleForSource } from "./style.ts";

export type FooterPaint = (style: ColorSpec, text: string) => string;

export type FooterRenderScope = {
  readonly ctx: ExtensionContext;
  readonly state: FooterState;
  readonly config: ZentuiConfig;
  readonly starship: StarshipFooterStyleConfig;
  readonly theme: Theme;
  readonly colorSource: ColorSource;
  readonly iconMode: IconMode;
  readonly paint: FooterPaint;
};

export type FooterFormats = {
  readonly wideTokens: FormatToken[];
  readonly compactTokens: FormatToken[];
  readonly wideReferences: Set<string>;
  readonly compactReferences: Set<string>;
};

export type FooterLabels = {
  readonly modelLabel: string;
  readonly providerLabel: string;
  readonly separator: string;
  readonly cwdLabel: string;
  readonly sessionNameLabel: string;
  readonly branchText: string | undefined;
  readonly commit: GitCommitInfo | undefined;
  readonly runtime: RuntimeInfo | undefined;
  readonly packageVersion: PackageVersionResult | undefined;
  readonly gitIcon: string;
  readonly statusBlock: string;
  readonly gitStateBlock: string;
  readonly contextColor: ColorSpec;
  readonly contextLabel: string;
  readonly costLabel: string | undefined;
  readonly tokenLabel: string;
  readonly cacheReadLabel: string;
  readonly cacheWriteLabel: string;
  readonly subscriptionLabel: string;
  readonly autoCompactionLabel: string;
};

export type FooterView = FooterRenderScope & FooterLabels;

type FooterVariableRenderer = (view: FooterView) => string;

const SEPARATOR_TEXT = {
  pipe: " | ",
  dot: " · ",
  chevron: " › ",
  none: " ",
} as const satisfies Record<SeparatorStyle, string>;

export function createFooterScope(
  ctx: ExtensionContext,
  state: FooterState,
  config: ZentuiConfig,
  theme: Theme,
): FooterRenderScope {
  const colorSource = config.components.footer.colorSource;
  return {
    ctx,
    state,
    config,
    starship: config.components.footer.styles.starship,
    theme,
    colorSource,
    iconMode: config.icons.mode,
    paint: (style, text) => renderStyleForSource(theme, colorSource, style, text),
  };
}

export function parseFooterFormats(starship: StarshipFooterStyleConfig): FooterFormats {
  const wideTokens = starship.format ? parseFooterFormat(starship.format) : [];
  const compactTokens = starship.responsive ? parseFooterFormat(starship.compactFormat) : [];
  return {
    wideTokens,
    compactTokens,
    wideReferences: collectFooterFormatReferences(wideTokens, FOOTER_FORMAT_ALIASES),
    compactReferences: collectFooterFormatReferences(compactTokens, FOOTER_FORMAT_ALIASES),
  };
}

export function collectFooterLabels(
  scope: FooterRenderScope,
  formats: FooterFormats,
  focusedRuntime: FocusedAgentRuntime | undefined,
  getLiveContext: () => LiveContextOverride | undefined,
): FooterLabels {
  const { config, state, starship, paint } = scope;
  const branch = sanitizeEditorMetadataText(state.branch ?? "") || undefined;
  const gitStateLabel = sanitizeEditorMetadataText(state.gitStateLabel ?? "");
  const usage = selectFooterUsage(scope, focusedRuntime, getLiveContext);
  const contextColor = contextTierColor(
    contextColorTier(usage.contextPercent, starship.contextThresholds),
    config.colors,
  );
  return {
    ...resolveFooterModelLabels(scope, focusedRuntime),
    separator: paint(config.colors.separator, SEPARATOR_TEXT[starship.separator]),
    cwdLabel: paint(config.colors.cwd, formatFooterCwd(scope)),
    sessionNameLabel: renderSessionNameLabel(scope, formats),
    branchText: branch ? formatGitBranchText(branch, starship.gitBranch.maxLength) : undefined,
    commit: sanitizeCommit(state.commit),
    runtime: sanitizeRuntime(state.runtime),
    packageVersion: sanitizePackageVersion(state.packageVersion),
    gitIcon: config.icons.git ? paint(config.colors.gitBranch, config.icons.git) : "",
    statusBlock: renderGitStatusBlock(scope),
    gitStateBlock: gitStateLabel ? paint(config.colors.gitStatus, gitStateLabel) : "",
    contextColor,
    contextLabel: buildContextDisplayLabel({
      percent: usage.contextPercent,
      contextWindow: usage.contextWindow ?? undefined,
      style: starship.contextStyle,
      asciiGauge: scope.iconMode === "ascii",
    }),
    costLabel: usage.costLabel,
    ...renderUsageLabels(scope, focusedRuntime !== undefined, contextColor),
  };
}

function resolveFooterModelLabels(
  scope: FooterRenderScope,
  focusedRuntime: FocusedAgentRuntime | undefined,
): Pick<FooterLabels, "modelLabel" | "providerLabel"> {
  const modelSource = scope.config.components.footer.modelLabel;
  return {
    modelLabel: modelLabelFor(focusedRuntime ?? scope.state, modelSource),
    providerLabel: focusedRuntime
      ? formatProviderLabel(focusedRuntime.provider)
      : scope.state.providerLabel,
  };
}

function formatFooterCwd(scope: FooterRenderScope): string {
  const { mode, depth } = scope.starship.pathDisplay;
  return sanitizeEditorMetadataText(
    formatCwdLabel(scope.ctx.cwd, scope.config.icons.cwd, { mode, depth }),
  );
}

function footerNeedsSessionName(
  starship: StarshipFooterStyleConfig,
  formats: FooterFormats,
): boolean {
  const wideNeedsSessionName = starship.format
    ? formats.wideReferences.has("session_name")
    : starship.segments.sessionName;
  return wideNeedsSessionName || formats.compactReferences.has("session_name");
}

function renderSessionNameLabel(scope: FooterRenderScope, formats: FooterFormats): string {
  if (!footerNeedsSessionName(scope.starship, formats)) return "";
  const sessionName = sanitizeExtensionStatusText(scope.ctx.sessionManager.getSessionName() ?? "");
  return sessionName ? scope.paint(scope.config.colors.sessionName, sessionName) : "";
}

function sanitizeOptionalText(value: string | null): string | null {
  return value ? sanitizeEditorMetadataText(value) || null : null;
}

function sanitizeCommit(commit: GitCommitInfo | undefined): GitCommitInfo | undefined {
  if (!commit) return undefined;
  return {
    ...commit,
    oid: sanitizeOptionalText(commit.oid),
    tag: sanitizeOptionalText(commit.tag),
  };
}

function sanitizeRuntime(runtime: RuntimeInfo | undefined): RuntimeInfo | undefined {
  if (!runtime) return undefined;
  return {
    ...runtime,
    name: sanitizeEditorMetadataText(runtime.name),
    symbol: sanitizeEditorMetadataText(runtime.symbol),
    version: sanitizeEditorMetadataText(runtime.version ?? ""),
  };
}

function sanitizePackageVersion(
  packageVersion: PackageVersionResult | undefined,
): PackageVersionResult | undefined {
  if (!packageVersion) return undefined;
  return { ...packageVersion, version: sanitizeEditorMetadataText(packageVersion.version) };
}

function selectFooterUsage(
  scope: FooterRenderScope,
  focusedRuntime: FocusedAgentRuntime | undefined,
  getLiveContext: () => LiveContextOverride | undefined,
): FocusScopedUsage {
  const contextUsage = scope.ctx.getContextUsage();
  const liveContext = getLiveContext();
  const contextWindow = scope.ctx.model?.contextWindow ?? contextUsage?.contextWindow;
  const useLiveContext =
    liveContext !== undefined && contextWindow !== undefined && contextWindow > 0;
  const contextPercent = useLiveContext
    ? (liveContext.tokens / contextWindow) * 100
    : contextUsage?.percent;
  return selectFocusScopedUsage(
    { costLabel: scope.state.costLabel, contextPercent, contextWindow },
    focusedRuntime,
  );
}

function renderUsageLabels(
  scope: FooterRenderScope,
  focusedUsage: boolean,
  contextColor: ColorSpec,
): Pick<
  FooterLabels,
  "tokenLabel" | "cacheReadLabel" | "cacheWriteLabel" | "subscriptionLabel" | "autoCompactionLabel"
> {
  const { state, paint } = scope;
  const { colors } = scope.config;
  const paintMainSession = (style: ColorSpec, text: string): string =>
    !focusedUsage && text ? paint(style, text) : "";
  return {
    tokenLabel: paintMainSession(colors.tokens, state.tokenLabel),
    cacheReadLabel: paintMainSession(colors.tokens, state.cacheReadLabel),
    cacheWriteLabel: paintMainSession(colors.tokens, state.cacheWriteLabel),
    subscriptionLabel: !focusedUsage && state.subscription ? paint(colors.cost, "(sub)") : "",
    autoCompactionLabel: state.autoCompaction ? paint(contextColor, "(auto)") : "",
  };
}

function gitCountLabel(icon: string, count: number, showCounts: boolean): string {
  return showCounts ? `${icon}${count}` : icon;
}

function formatWorkingTreeFlags(
  state: FooterState,
  icons: ResolvedIcons,
  showCounts: boolean,
): string {
  return [
    state.conflicted > 0 ? icons.conflicted : "",
    state.stashed > 0 ? gitCountLabel(icons.stashed, state.stashed, showCounts) : "",
    state.deleted > 0 ? icons.deleted : "",
    state.renamed > 0 ? icons.renamed : "",
    state.modified > 0 ? icons.modified : "",
    state.typechanged > 0 ? icons.typechanged : "",
    state.staged > 0 ? icons.staged : "",
    state.untracked > 0 ? icons.untracked : "",
  ].join("");
}

function formatAheadBehind(state: FooterState, icons: ResolvedIcons, showCounts: boolean): string {
  if (state.ahead > 0 && state.behind > 0) {
    return showCounts
      ? `${icons.ahead}${state.ahead}${icons.behind}${state.behind}`
      : icons.diverged;
  }
  if (state.ahead > 0) return gitCountLabel(icons.ahead, state.ahead, showCounts);
  if (state.behind > 0) return gitCountLabel(icons.behind, state.behind, showCounts);
  return "";
}

function renderGitStatusBlock(scope: FooterRenderScope): string {
  const { state, config } = scope;
  const showCounts = scope.starship.segments.gitCounts;
  const flags = formatWorkingTreeFlags(state, config.icons, showCounts);
  const aheadBehind = formatAheadBehind(state, config.icons, showCounts);
  if (!flags && !aheadBehind) return "";
  return scope.paint(config.colors.gitStatus, `[${flags}${aheadBehind}]`);
}

function paintGitBranch(view: FooterView, text: string): string {
  return view.paint(view.config.colors.gitBranch, text);
}

function renderGitBranchVariable(view: FooterView): string {
  if (!view.branchText) return "";
  const branch = paintGitBranch(view, view.branchText);
  return view.gitIcon ? `${view.gitIcon} ${branch}` : branch;
}

function renderRuntimeVariable(view: FooterView): string {
  const { runtime } = view;
  if (!runtime) return "";
  const symbol = resolveRuntimeSymbol(runtime.name, runtime.symbol, view.iconMode);
  const label = runtime.version ? `${symbol} ${runtime.version}` : symbol;
  return view.paint(runtime.style, label);
}

function renderSessionDurationVariable(view: FooterView): string {
  const { sessionStartEpoch } = view.state;
  if (!sessionStartEpoch) return "";
  return view.paint(
    view.config.colors.sessionDuration,
    buildSessionDurationLabel(sessionStartEpoch),
  );
}

function renderUsernameVariable(view: FooterView): string {
  return view.paint(
    view.config.colors.username,
    formatUsernameHostLabel(view.config.icons.username),
  );
}

function renderOsVariable(view: FooterView): string {
  return view.paint(view.config.colors.os, formatOsLabel(view.config.icons.os, view.iconMode));
}

function renderTimeVariable(view: FooterView): string {
  return view.paint(view.config.colors.time, formatTimeLabel(view.config.icons.time));
}

function renderContextVariable(view: FooterView): string {
  return view.paint(view.contextColor, view.contextLabel);
}

function renderCostVariable(view: FooterView): string {
  return view.paint(view.config.colors.cost, view.costLabel ?? "");
}

function renderPackageVariable(view: FooterView): string {
  return formatPackageVersionSegment(
    view.theme,
    view.packageVersion,
    view.colorSource,
    view.iconMode,
    view.config.icons.package,
    view.config.colors.packageVersion,
  );
}

function renderPackageVersionVariable(view: FooterView): string {
  const version = view.packageVersion?.version;
  return version ? view.paint(view.config.colors.packageVersion, version) : "";
}

function renderSeparatorVariable(view: FooterView): string {
  return view.paint(view.config.colors.separator, " | ");
}

function renderGitCommitVariable(view: FooterView): string {
  return formatGitCommitSegment(
    view.theme,
    view.commit,
    view.starship.gitCommit,
    view.colorSource,
    view.config.colors.gitCommit,
  );
}

function renderGitTagVariable(view: FooterView): string {
  const tag = view.commit?.tag;
  return view.starship.gitCommit.showTag && tag
    ? view.paint(view.config.colors.gitCommit, tag)
    : "";
}

function renderGitMetricsVariable(view: FooterView): string {
  const { colors } = view.config;
  return formatGitMetricsSegment(
    view.theme,
    view.state.metrics,
    view.starship.gitMetrics,
    view.colorSource,
    colors.gitMetricsAdded,
    colors.gitMetricsDeleted,
  );
}

function renderGitAddedVariable(view: FooterView): string {
  const { metrics } = view.state;
  return metrics ? view.paint(view.config.colors.gitMetricsAdded, `+${metrics.added}`) : "";
}

function renderGitDeletedVariable(view: FooterView): string {
  const { metrics } = view.state;
  return metrics ? view.paint(view.config.colors.gitMetricsDeleted, `−${metrics.deleted}`) : "";
}

const FOOTER_VARIABLE_RENDERERS = new Map<string, FooterVariableRenderer>([
  ["cwd", (view) => view.cwdLabel],
  ["session_name", (view) => view.sessionNameLabel],
  ["git_branch", renderGitBranchVariable],
  ["git_status", (view) => view.statusBlock],
  ["git_state", (view) => view.gitStateBlock],
  ["runtime", renderRuntimeVariable],
  ["model", (view) => sanitizeExtensionStatusText(view.modelLabel)],
  ["provider", (view) => sanitizeExtensionStatusText(view.providerLabel)],
  ["session_duration", renderSessionDurationVariable],
  ["username", renderUsernameVariable],
  ["os", renderOsVariable],
  ["time", renderTimeVariable],
  ["context", renderContextVariable],
  ["tokens", (view) => view.tokenLabel],
  ["cache_read", (view) => view.cacheReadLabel],
  ["cache_write", (view) => view.cacheWriteLabel],
  ["cost", renderCostVariable],
  ["subscription", (view) => view.subscriptionLabel],
  ["auto_compaction", (view) => view.autoCompactionLabel],
  ["package", renderPackageVariable],
  ["package_version", renderPackageVersionVariable],
  ["sep", renderSeparatorVariable],
  ["git_commit", renderGitCommitVariable],
  ["git_tag", renderGitTagVariable],
  ["git_metrics", renderGitMetricsVariable],
  ["git_added", renderGitAddedVariable],
  ["git_deleted", renderGitDeletedVariable],
]);

export function canonicalFooterVariable(name: string): string {
  return FOOTER_FORMAT_ALIASES[name] ?? name;
}

export function renderFooterVariable(view: FooterView, name: string): string {
  return FOOTER_VARIABLE_RENDERERS.get(canonicalFooterVariable(name))?.(view) ?? "";
}

function renderDetachedHashLabel(view: FooterView, commit: GitCommitInfo): string {
  const { starship } = view;
  if (!starship.segments.gitCommit || !commit.oid) return "";
  const shortHash = commit.oid.slice(0, starship.gitCommit.hashLength);
  const tag = starship.gitCommit.showTag && commit.tag ? commit.tag : "";
  const inner = [shortHash, tag].filter(Boolean).join(" ");
  return view.paint(view.config.colors.gitCommit, `(${inner})`);
}

function renderBranchParts(view: FooterView): string[] {
  if (!view.starship.segments.gitBranch) return [];
  if (view.branchText) return ["on", view.gitIcon, paintGitBranch(view, view.branchText)];
  if (!view.commit?.detached) return [];
  return [
    "on",
    view.gitIcon,
    paintGitBranch(view, "HEAD"),
    renderDetachedHashLabel(view, view.commit),
  ];
}

function renderBuiltInBranchLabel(view: FooterView): string {
  const { segments } = view.starship;
  const showGitState = segments.gitBranch || segments.gitStatus;
  return joinNonEmpty(
    [
      ...renderBranchParts(view),
      segments.gitStatus ? view.statusBlock : "",
      showGitState ? view.gitStateBlock : "",
    ],
    " ",
  );
}

function renderSessionDurationSegment(view: FooterView): string {
  const { sessionStartEpoch } = view.state;
  if (!view.starship.segments.sessionDuration || !sessionStartEpoch) return "";
  const timeLabel = buildSessionDurationLabel(sessionStartEpoch);
  const prefix = view.paint("", "up for");
  return `${prefix} ${view.paint(view.config.colors.sessionDuration, timeLabel)}`;
}

function renderRuntimeSegment(view: FooterView): string {
  return formatRuntimeSegment(
    view.theme,
    view.runtime,
    view.config.colors.runtimePrefix,
    view.colorSource,
    view.iconMode,
  );
}

export function composeBuiltInLeft(view: FooterView): string {
  const { segments } = view.starship;
  const hashFoldedIntoBranch = view.commit?.detached && segments.gitBranch;
  return joinNonEmpty(
    [
      segments.os ? renderOsVariable(view) : "",
      segments.username ? renderUsernameVariable(view) : "",
      segments.cwd ? view.cwdLabel : "",
      segments.sessionName && view.sessionNameLabel ? `in ${view.sessionNameLabel}` : "",
      renderBuiltInBranchLabel(view),
      segments.gitCommit && !hashFoldedIntoBranch ? renderGitCommitVariable(view) : "",
      segments.gitMetrics ? renderGitMetricsVariable(view) : "",
      segments.packageVersion ? renderPackageVariable(view) : "",
      segments.runtime ? renderRuntimeSegment(view) : "",
      renderSessionDurationSegment(view),
    ],
    " ",
  );
}

function normalizeModelInfoPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function composeModelInfoLabel(model: string, provider: string): string {
  const normalizedModel = normalizeModelInfoPart(model);
  const normalizedProvider = normalizeModelInfoPart(provider);
  const providerIsDuplicated =
    normalizedProvider.length > 0 && normalizedModel.includes(normalizedProvider);
  return [model, providerIsDuplicated ? "" : provider].filter(Boolean).join(" ");
}

function renderModelInfoSegment(view: FooterView): string {
  return composeModelInfoLabel(
    sanitizeExtensionStatusText(view.modelLabel),
    sanitizeExtensionStatusText(view.providerLabel),
  );
}

export function composeBuiltInRight(view: FooterView): string {
  const { segments } = view.starship;
  return joinNonEmpty(
    [
      segments.modelInfo ? renderModelInfoSegment(view) : "",
      segments.context
        ? joinNonEmpty([renderContextVariable(view), view.autoCompactionLabel], " ")
        : "",
      segments.tokens
        ? joinNonEmpty([view.tokenLabel, view.cacheReadLabel, view.cacheWriteLabel], " ")
        : "",
      segments.cost ? joinNonEmpty([renderCostVariable(view), view.subscriptionLabel], " ") : "",
      segments.time ? renderTimeVariable(view) : "",
    ],
    view.separator,
  );
}
