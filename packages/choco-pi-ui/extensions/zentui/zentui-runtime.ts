import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type FooterStyle,
  hasUnsupportedComponentStyle,
  loadConfig,
  type PolishedTuiConfig,
} from "./config.ts";
import { EditorOwnership, type EditorReconcileOptions } from "./editor-ownership.ts";
import { FooterOwnership } from "./footer-ownership.ts";
import { InstalledStyle } from "./installed-style.ts";
import { InteractionMetricsTracker } from "./interaction-summary.ts";
import { LiveContextController } from "./live-context.ts";
import type { MinimalistEditorMetadata } from "./minimalist-editor.ts";
import { ProjectRefreshController } from "./project-refresh-controller.ts";
import { installSelectorBorderStyle, removeSelectorBorderStyle } from "./selector-border.ts";
import type { SessionLifecycle } from "./session-lifecycle.ts";
import { type FooterState, modelLabelFor, refreshUsageLabels, syncState } from "./state.ts";
import { resolveFooterTelemetry } from "./telemetry.ts";
import { AgentTimer, SessionTimer } from "./ui-timers.ts";
import type { EditorMeta } from "./ui.ts";
import { installUserMessageStyle, removeUserMessageStyle } from "./user-message.ts";
import { AgentDurationClock, WorkingLineController } from "./working-line.ts";

export type ZentuiRuntimeOptions = {
  readonly state: FooterState;
  readonly lifecycle: SessionLifecycle;
  readonly config: PolishedTuiConfig;
};

export function isTuiContext(ctx: ExtensionContext): boolean {
  try {
    const mode = "mode" in ctx ? ctx.mode : undefined;
    return ctx.hasUI && (mode === undefined || mode === "tui");
  } catch {
    return false;
  }
}

export function footerStyleOf(config: PolishedTuiConfig): FooterStyle {
  return hasUnsupportedComponentStyle(config, "footer") ? "native" : config.components.footer.style;
}

export class ZentuiRuntime {
  readonly pi: ExtensionAPI;
  readonly state: FooterState;
  readonly lifecycle: SessionLifecycle;
  readonly clock = new AgentDurationClock();
  readonly interactionMetrics = new InteractionMetricsTracker();
  readonly liveContext: LiveContextController;
  readonly workingLine: WorkingLineController;
  readonly userMessages: InstalledStyle;
  readonly selectorBorders: InstalledStyle;
  readonly footer: FooterOwnership;
  readonly editor: EditorOwnership;
  readonly project: ProjectRefreshController;
  readonly sessionTimer: SessionTimer;
  readonly agentTimer: AgentTimer;
  config: PolishedTuiConfig;
  activeTheme: Theme | undefined;
  activeContext: ExtensionContext | undefined;

  constructor(pi: ExtensionAPI, options: ZentuiRuntimeOptions) {
    this.pi = pi;
    this.state = options.state;
    this.lifecycle = options.lifecycle;
    this.config = options.config;
    this.liveContext = new LiveContextController(this.lifecycle, () => {
      this.refresh();
    });
    this.workingLine = new WorkingLineController(
      () => this.config,
      () => this.activeTheme!,
      this.clock,
      Math.random,
      Date.now,
      () => this.interactionMetrics.currentThought(),
    );
    this.userMessages = new InstalledStyle(() =>
      installUserMessageStyle(
        () => this.activeTheme,
        () => this.config,
      ),
    );
    this.selectorBorders = new InstalledStyle(() =>
      installSelectorBorderStyle(
        () => this.activeTheme,
        () => this.config,
      ),
    );
    this.footer = new FooterOwnership(this);
    this.editor = new EditorOwnership(this);
    this.project = new ProjectRefreshController(this);
    this.sessionTimer = new SessionTimer(this);
    this.agentTimer = new AgentTimer(this);
  }

  editorEnabled(): boolean {
    return (
      this.config.components.editor.enabled && !hasUnsupportedComponentStyle(this.config, "editor")
    );
  }

  refresh(): void {
    if (!this.lifecycle.isCurrent()) return;
    this.footer.requestRender?.();
    this.editor.requestRender?.();
  }

  getThinkingLevel(): ReturnType<ExtensionAPI["getThinkingLevel"]> {
    return this.lifecycle.isCurrent() ? this.pi.getThinkingLevel() : "off";
  }

  syncFooterState(ctx: ExtensionContext): void {
    syncState(this.state, ctx, this.config.icons.cacheHit, resolveFooterTelemetry(ctx));
  }

  editorModelMeta(ctx: ExtensionContext): EditorMeta {
    const { state } = this;
    return {
      modelLabel: modelLabelFor(state, this.config.components.editor.modelLabel),
      modelId: state.modelId,
      modelName: state.modelName,
      providerLabel: state.providerLabel,
      sessionName: ctx.sessionManager.getSessionName() ?? "",
    };
  }

  minimalistMetadata(ctx: ExtensionContext): MinimalistEditorMetadata {
    const { state } = this;
    return {
      cwd: ctx.cwd,
      projectRoot: this.project.projectRoot,
      branch: state.branch,
      dirty: state.dirty,
      ahead: state.ahead,
      behind: state.behind,
      costLabel: this.#currentCostLabel(ctx),
      modelLabel: modelLabelFor(state, this.config.components.editor.modelLabel),
      thinkingLevel: this.getThinkingLevel(),
      contextPercent: this.#contextPercent(ctx),
      contextWindow: this.#contextWindow(ctx),
      sessionName: ctx.sessionManager.getSessionName() ?? "",
      agentDurationMs: this.clock.elapsedMs(),
      agentActive: this.agentTimer.runActive,
    };
  }

  minimalistTimerShown(): boolean {
    const editor = this.config.components.editor;
    return (
      this.editorEnabled() &&
      this.editor.ownsInstalled() &&
      editor.style === "minimalist" &&
      editor.styles.minimalist.showTimer
    );
  }

  refreshInteractiveState(ctx: ExtensionContext, project = false): void {
    if (!this.lifecycle.isCurrent() || !ctx.hasUI) return;
    this.editor.reconcileIfDisowned(ctx);
    this.syncFooterState(ctx);
    if (project && this.project.needsRefresh()) this.project.schedule(ctx);
    this.refresh();
  }

  async persistConfig(
    save: () => Promise<PolishedTuiConfig>,
  ): Promise<PolishedTuiConfig | undefined> {
    const generation = this.lifecycle.currentGeneration();
    const nextConfig = await save();
    if (!this.lifecycle.isCurrent(generation)) return undefined;
    const previousConfig = this.config;
    this.config = nextConfig;
    return previousConfig;
  }

  reconcileUserMessages(): void {
    const userMessages = this.config.components.userMessages;
    this.userMessages.reconcile(
      userMessages.enabled && !hasUnsupportedComponentStyle(this.config, "userMessages"),
    );
  }

  reconcileSelectorBorders(): void {
    const selectors = this.config.components.selectorBorders;
    const enabled =
      selectors.enabled && !hasUnsupportedComponentStyle(this.config, "selectorBorders");
    this.selectorBorders.reconcile(enabled && selectors.style === "zentui");
  }

  reconcileFooter(ctx: ExtensionContext): void {
    this.footer.reconcile(ctx, footerStyleOf(this.config));
  }

  installUi(ctx: ExtensionContext): void {
    if (!isTuiContext(ctx)) return;
    this.activeContext = ctx;
    this.activeTheme = ctx.ui.theme;
    this.footer.adoptStaleOwner(ctx);
    this.config = loadConfig();
    this.syncFooterState(ctx);
    this.project.stop();
    this.#removeInstalledUi(ctx);
    this.#applyConfiguredUi(ctx, { allowStaleZentui: true });
    this.refresh();
  }

  scheduleEditorReconciliation(ctx: ExtensionContext): void {
    this.lifecycle.defer(() => {
      if (!isTuiContext(ctx) || !this.editorEnabled()) return;
      const sync = this.editor.syncWithHost(ctx);
      if (sync === "unknown") return;
      this.project.reconcile(ctx);
      if (sync === "changed") this.refresh();
    });
  }

  cleanupUi(ctx?: ExtensionContext): void {
    if (!ctx || !this.lifecycle.isCurrent()) return;
    this.lifecycle.shutdown();
    this.sessionTimer.stop();
    this.agentTimer.reset();
    this.project.stop();

    const retainedEditorOwnership = isTuiContext(ctx) && this.#releaseHostUi(ctx);
    if (!retainedEditorOwnership) this.editor.clear();
    this.userMessages.uninstall();
    this.selectorBorders.uninstall();
    this.footer.forget();
    this.editor.forgetRenderRequest();
    this.activeTheme = undefined;
    this.activeContext = undefined;
  }

  #releaseHostUi(ctx: ExtensionContext): boolean {
    this.footer.uninstall(ctx, { forceLocalCleanup: true });
    return this.editor.releaseForShutdown(ctx);
  }

  #removeInstalledUi(ctx: ExtensionContext): void {
    this.userMessages.uninstall();
    this.selectorBorders.uninstall();
    try {
      removeUserMessageStyle();
    } catch {}
    try {
      removeSelectorBorderStyle();
    } catch {}
    this.footer.uninstall(ctx);
    if (this.editorEnabled()) {
      this.editor.clear();
      return;
    }
    try {
      this.editor.uninstall(ctx, { allowStaleZentui: true });
    } catch {}
  }

  #applyConfiguredUi(ctx: ExtensionContext, options: EditorReconcileOptions): void {
    if (!isTuiContext(ctx)) return;
    this.activeTheme = ctx.ui.theme;
    this.editor.reconcile(ctx, options);
    this.reconcileUserMessages();
    this.reconcileSelectorBorders();
    this.reconcileFooter(ctx);
    this.project.reconcile(ctx);
    this.sessionTimer.reconcile();
    this.agentTimer.reconcile();
  }

  #currentCostLabel(ctx: ExtensionContext): string {
    refreshUsageLabels(this.state, ctx, this.config.icons.cacheHit);
    return this.state.costLabel;
  }

  #contextWindow(ctx: ExtensionContext): number | undefined {
    return ctx.model?.contextWindow ?? ctx.getContextUsage()?.contextWindow;
  }

  #contextPercent(ctx: ExtensionContext): number | undefined {
    const usage = ctx.getContextUsage();
    const contextWindow = this.#contextWindow(ctx);
    const live = this.liveContext.get();
    return live && contextWindow && contextWindow > 0
      ? (live.tokens / contextWindow) * 100
      : (usage?.percent ?? undefined);
  }
}
