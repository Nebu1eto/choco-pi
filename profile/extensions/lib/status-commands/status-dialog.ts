import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Box,
  matchesKey,
  ScrollView,
  Text,
  truncateToWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { PreferencesPanelHandle, PreferencesProvider } from "../agent-preferences.ts";
import { PREFERENCES_HIDDEN_ROWS, PREFERENCES_LAYOUT } from "../preferences-layout.ts";
import { isString } from "../runtime-values.ts";
import { DEFAULT_PERIOD, DEFAULT_SCOPE, nextPeriod, toggleScope } from "../stats/aggregate.ts";
import { DEFAULT_STATS_SECTION, statsSectionAt, stepStatsSection } from "../stats/format.ts";
import { statsVariant } from "../stats/report.ts";
import { registerDialogClose } from "./host-state.ts";
import { buildPreferencesExtraSections, type PreferencesFocus } from "./preferences.ts";
import { loadTabBody, type StatsTabView } from "./reports.ts";
import {
  clampScrollTop,
  createTabController,
  isExpandableTab,
  STATUS_TABS,
  statusTabAt,
  statsViewportRows,
  TAB_PADDING,
  TEXT_PADDING,
  type StatusTabId,
  type TabBody,
  type TabController,
  type TabLoad,
  type TextTabId,
} from "./tabs.ts";

export const PREFERENCES_UNAVAILABLE =
  "The choco-pi-ui package is not loaded; Preferences is unavailable.";

type StatsWindow = { top: number; height: number; total: number };

type TextFrame = { header: readonly string[]; bodyTop: number; body: readonly string[] };

export type StatusDialogSetup = {
  ctx: ExtensionCommandContext;
  thinkingLevel: string;
  provider: PreferencesProvider | undefined;
  initial: StatusTabId;
  initialFocus: PreferencesFocus;
  initialExpanded: boolean;
  loadStats: (tabExpanded: boolean, variant: string) => TabLoad;
  tui: TUI;
  theme: Theme;
  done: (outcome: string | undefined) => void;
};

function tabDigit(data: string): number | undefined {
  const index = Number(data) - 1;
  return data.length === 1 && Number.isInteger(index) && STATUS_TABS[index] !== undefined
    ? index
    : undefined;
}

function isCloseKey(data: string): boolean {
  return matchesKey(data, "enter") || matchesKey(data, "escape");
}

function statsScrollDelta(data: string, page: number): number | undefined {
  if (matchesKey(data, "up")) return -1;
  if (matchesKey(data, "down")) return 1;
  if (matchesKey(data, "pageUp")) return -page;
  if (matchesKey(data, "pageDown")) return page;
  if (matchesKey(data, "home")) return -Infinity;
  if (matchesKey(data, "end")) return Infinity;
  return undefined;
}

export class StatusDialog {
  private readonly setup: StatusDialogSetup;
  private active: StatusTabId;
  private expanded: boolean;
  private statsView: StatsTabView = {
    period: DEFAULT_PERIOD,
    scope: DEFAULT_SCOPE,
    section: DEFAULT_STATS_SECTION,
  };
  private panel: PreferencesPanelHandle | undefined;
  private rememberedSection: string | undefined;
  private rememberedFocusId: string | undefined;
  private rememberedOpenSubmenu: boolean;
  private readonly headerText = new Text("", 0, 0);
  private readonly bodyText = new Text("", 0, 0);
  private readonly hintText = new Text("", 0, 0);
  private readonly shownText = new Map<Text, string>();
  private painted: TabBody = "";
  private paintedWidth = -1;
  private statsTop = 0;
  private statsWindow: StatsWindow | undefined;
  private textFrame: TextFrame | undefined;
  private readonly digitHint = STATUS_TABS.map((_tab, index) => index + 1).join("/");
  private readonly scrollView: ScrollView;
  private readonly controller: TabController;
  private finished = false;
  private readonly unregisterClose: () => void;

  constructor(setup: StatusDialogSetup) {
    this.setup = setup;
    this.active = setup.initial;
    this.expanded = setup.initialExpanded;
    this.rememberedSection = setup.initialFocus.section;
    this.rememberedFocusId = setup.initialFocus.focusId;
    this.rememberedOpenSubmenu = setup.initialFocus.openSubmenu === true;
    const { theme } = setup;
    const component = new Box(TEXT_PADDING, TEXT_PADDING, (value) => theme.fg("border", value));
    component.addChild({
      render: (width) => this.renderText(width),
      invalidate: () => {
        this.invalidateText();
      },
    });
    this.scrollView = new ScrollView(component, {
      primary: true,
      scrollbar: "auto",
      scrollbarTrackStyle: (value) => theme.fg("dim", value),
      scrollbarThumbStyle: (value) => theme.fg("text", value),
    });
    this.controller = createTabController({
      load: (id, view, variant) =>
        id === "stats"
          ? setup.loadStats(view, variant)
          : loadTabBody(setup.ctx, setup.thinkingLevel, id, view, variant),
      paint: (body, view) => {
        this.paint(body, view);
      },
      loading: () => theme.fg("dim", "Loading…"),
      failure: (id, message) => theme.fg("error", `Failed to load the ${id} tab: ${message}`),
    });
    this.unregisterClose = registerDialogClose(() => {
      this.finish();
    });
    if (setup.initial === "preferences") this.openPanel();
    else this.controller.activate(setup.initial, this.expanded, this.variantOf(setup.initial));
  }

  component() {
    return {
      render: (width: number) => this.render(width),
      invalidate: () => {
        this.invalidate();
      },
      dispose: () => {
        this.dispose();
      },
      handleMouse: (event: TuiMouseEvent) => this.handleMouse(event),
      handleInput: (data: string) => {
        this.handleInput(data);
      },
    };
  }

  private variantOf(id: TextTabId): string {
    return id === "stats" ? statsVariant(this.statsView) : "";
  }

  private setText(target: Text, value: string): void {
    if (this.shownText.get(target) === value) return;
    this.shownText.set(target, value);
    target.setText(value);
  }

  private windowed(lines: readonly string[], chromeRows: number): readonly string[] {
    this.statsWindow = undefined;
    if (this.active !== "stats") return lines;
    const height = statsViewportRows(this.setup.tui.terminal.rows, chromeRows);
    if (lines.length <= height) return [...lines, ...Array<string>(height - lines.length).fill("")];
    this.statsTop = clampScrollTop(this.statsTop, lines.length, height);
    this.statsWindow = { top: this.statsTop, height, total: lines.length };
    return lines.slice(this.statsTop, this.statsTop + height);
  }

  private scrollStats(delta: number): void {
    const window = this.statsWindow;
    if (!window) return;
    this.statsTop = clampScrollTop(this.statsTop + delta, window.total, window.height);
    this.setup.tui.requestRender();
  }

  private header(): string {
    const { theme } = this.setup;
    return STATUS_TABS.map((tab) => {
      const padding = " ".repeat(TAB_PADDING);
      const label = `${padding}${tab.title}${padding}`;
      return tab.id === this.active
        ? theme.fg("accent", theme.bold(label))
        : theme.fg("dim", label);
    }).join(theme.fg("dim", "·"));
  }

  private textHint(window: StatsWindow | undefined): string {
    const active = this.active;
    const parts = ["Tab switches tabs", "↑/↓ scrolls", `${this.digitHint} jumps`];
    if (active === "stats" && window) {
      const { top, height, total } = window;
      parts[1] = `↑/↓ scrolls (${top + 1}–${top + height}/${total})`;
    }
    if (active === "usage") parts.push("r uses a saved ChatGPT reset (openai-codex login)");
    if (active === "stats")
      parts.push("←/→ switches section", "r cycles period", "p toggles scope");
    if (isExpandableTab(active)) parts.push(this.expanded ? "Ctrl+O collapses" : "Ctrl+O expands");
    parts.push("Enter/Esc closes");
    return this.setup.theme.fg("dim", parts.join(" · "));
  }

  private panelHint(): string {
    let hint = `Tab switches tabs · ${this.digitHint} jumps · Esc closes`;
    if (this.panel?.hasOpenSubmenu?.()) hint = "Esc goes back";
    else if (this.panel?.hasActiveSearch?.())
      hint = "Type to filter · Enter/Space changes · Esc stops search";
    return this.setup.theme.fg("dim", hint);
  }

  private renderText(width: number): string[] {
    const painted = this.painted;
    if (!isString(painted) && width !== this.paintedWidth) {
      this.paintedWidth = width;
      this.bodyText.setText(painted(width));
    }
    const lines = this.bodyText.render(width);
    this.setText(this.headerText, this.header());
    const headerRows = this.headerText.render(width);
    this.setText(
      this.hintText,
      this.textHint({ top: lines.length - 1, height: 1, total: lines.length }),
    );
    const body = this.windowed(lines, headerRows.length + this.hintText.render(width).length);
    this.setText(this.hintText, this.textHint(this.statsWindow));
    this.textFrame = { header: headerRows, bodyTop: headerRows.length + 1, body };
    const blank = " ".repeat(width);
    return [...headerRows, blank, ...body, blank, ...this.hintText.render(width)];
  }

  private invalidateText(): void {
    this.headerText.invalidate();
    this.bodyText.invalidate();
    this.hintText.invalidate();
  }

  private paint(body: TabBody, view: { preserveScroll: boolean }): void {
    this.painted = body;
    this.paintedWidth = -1;
    if (isString(body)) this.bodyText.setText(body);
    if (!view.preserveScroll) {
      this.scrollView.scrollToStart();
      this.statsTop = 0;
    }
    this.setup.tui.requestRender();
  }

  private finish(outcome?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.unregisterClose();
    this.panel?.dispose();
    this.panel = undefined;
    this.controller.dispose();
    this.setup.done(outcome);
  }

  private closePanel(): void {
    if (!this.panel) return;
    this.rememberedSection = this.panel.getActiveSection();
    this.rememberedFocusId = undefined;
    this.rememberedOpenSubmenu = false;
    this.panel.dispose();
    this.panel = undefined;
  }

  private openPanel(): void {
    const { provider, ctx, tui, theme } = this.setup;
    if (this.panel || !provider) return;
    const panelOptions: Parameters<PreferencesProvider["createPanel"]>[0] = {
      ctx,
      tui,
      theme,
      extraSections: buildPreferencesExtraSections(ctx),
      layout: PREFERENCES_LAYOUT,
      hiddenRows: PREFERENCES_HIDDEN_ROWS,
      onOutcome: (outcome) => {
        this.finish(outcome === "close" ? undefined : outcome);
      },
    };
    if (this.rememberedSection !== undefined) panelOptions.initialSection = this.rememberedSection;
    if (this.rememberedFocusId !== undefined) panelOptions.initialFocusId = this.rememberedFocusId;
    if (this.rememberedOpenSubmenu) panelOptions.openInitialSubmenu = true;
    this.rememberedOpenSubmenu = false;
    this.panel = provider.createPanel(panelOptions);
    this.rememberedFocusId = undefined;
  }

  private activate(id: StatusTabId): void {
    if (this.active === id) return;
    if (this.active === "preferences") this.closePanel();
    this.active = id;
    if (id === "preferences") this.openPanel();
    else this.controller.activate(id, this.expanded, this.variantOf(id));
    this.setup.tui.requestRender();
  }

  private changeStatsView(next: StatsTabView): void {
    this.statsView = next;
    this.controller.activate("stats", this.expanded, this.variantOf("stats"));
    this.setup.tui.requestRender();
  }

  private toggleExpanded(): void {
    const active = this.active;
    if (!isExpandableTab(active) || active === "preferences") return;
    this.expanded = !this.expanded;
    this.controller.activate(active, this.expanded, this.variantOf(active));
    this.setup.tui.requestRender();
  }

  private switchTab(delta: -1 | 1): void {
    const index = STATUS_TABS.findIndex((tab) => tab.id === this.active);
    const next = STATUS_TABS[(index + delta + STATUS_TABS.length) % STATUS_TABS.length];
    this.activate(next.id);
  }

  private render(width: number): readonly string[] {
    if (this.active !== "preferences") return this.scrollView.render(width);
    const rows = [truncateToWidth(this.header(), width), ""];
    if (this.panel) rows.push(...this.panel.render(width));
    else rows.push(truncateToWidth(this.setup.theme.fg("dim", PREFERENCES_UNAVAILABLE), width));
    rows.push("", truncateToWidth(this.panelHint(), width));
    return rows;
  }

  private invalidate(): void {
    this.controller.invalidate();
    this.scrollView.invalidate();
    this.panel?.invalidate();
  }

  private dispose(): void {
    this.panel?.dispose();
    this.controller.dispose();
  }

  private clickTo(event: TuiMouseEvent, act: () => void): TuiMouseEventResult | undefined {
    const leftPress = event.button === "left" && event.type === "press";
    const leftClick = event.button === "left" && event.type === "click";
    if (leftClick) act();
    return leftPress || leftClick ? { handled: true, render: leftClick } : undefined;
  }

  private tabAt(event: TuiMouseEvent, row: string, x: number): TuiMouseEventResult | undefined {
    const tab = statusTabAt(row, x);
    if (tab === undefined || this.panel?.hasOpenSubmenu?.()) return undefined;
    return this.clickTo(event, () => {
      this.activate(tab);
    });
  }

  private mouseOnPreferences(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.y === 0) return this.tabAt(event, this.header(), event.x);
    return this.panel?.handleMouse?.({ ...event, y: event.y - 2 });
  }

  private wheelStats(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.statsWindow === undefined || !event.wheelDelta) return undefined;
    this.scrollStats(event.wheelDelta);
    return { handled: true };
  }

  private sectionAt(event: TuiMouseEvent, row: string, x: number): TuiMouseEventResult | undefined {
    const section = statsSectionAt(row, x);
    if (section === undefined) return undefined;
    return this.clickTo(event, () => {
      if (section !== this.statsView.section) this.changeStatsView({ ...this.statsView, section });
    });
  }

  private handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.finished) return undefined;
    if (this.active === "preferences") return this.mouseOnPreferences(event);
    const frame = this.textFrame;
    if (frame === undefined) return undefined;
    if (this.active === "stats" && event.type === "wheel") return this.wheelStats(event);
    const x = event.x - TEXT_PADDING;
    const y = event.y - TEXT_PADDING;
    const headerRow = frame.header[y];
    if (headerRow !== undefined) return this.tabAt(event, headerRow, x);
    const bodyRow = frame.body[y - frame.bodyTop];
    if (this.active !== "stats" || bodyRow === undefined) return undefined;
    return this.sectionAt(event, bodyRow, x);
  }

  private handleStatsViewKey(data: string): boolean {
    const view = this.statsView;
    if (data === "r") {
      this.changeStatsView({ ...view, period: nextPeriod(view.period) });
      return true;
    }
    if (data === "p") {
      this.changeStatsView({ ...view, scope: toggleScope(view.scope) });
      return true;
    }
    const left = matchesKey(data, "left");
    if (!left && !matchesKey(data, "right")) return false;
    this.changeStatsView({ ...view, section: stepStatsSection(view.section, left ? -1 : 1) });
    return true;
  }

  private handleTabKey(data: string): boolean {
    if (this.active === "usage" && data === "r") {
      this.finish("usage:reset-codex");
      return true;
    }
    if (this.active === "stats") return this.handleStatsViewKey(data);
    const panel = this.panel;
    if (
      this.active === "preferences" &&
      (panel?.hasOpenSubmenu?.() || panel?.hasActiveSearch?.())
    ) {
      panel.handleInput(data);
      return true;
    }
    return false;
  }

  private handleNavigationKey(data: string): boolean {
    const digit = tabDigit(data);
    if (digit !== undefined) {
      const tab = STATUS_TABS[digit];
      if (tab) this.activate(tab.id);
      return true;
    }
    if (matchesKey(data, "tab")) {
      this.switchTab(1);
      return true;
    }
    if (matchesKey(data, "shift+tab")) {
      this.switchTab(-1);
      return true;
    }
    if (matchesKey(data, "ctrl+o")) {
      this.toggleExpanded();
      return true;
    }
    return false;
  }

  private handlePreferencesInput(data: string): void {
    if (this.panel) {
      this.panel.handleInput(data);
      return;
    }
    if (isCloseKey(data)) this.finish(undefined);
  }

  private textScrollDelta(data: string): number | undefined {
    if (matchesKey(data, "up")) return -1;
    if (matchesKey(data, "down")) return 1;
    if (matchesKey(data, "pageUp")) return -Math.max(1, this.scrollView.viewportHeight - 1);
    if (matchesKey(data, "pageDown")) return Math.max(1, this.scrollView.viewportHeight - 1);
    return undefined;
  }

  private scrollByKey(data: string): void {
    if (this.active === "stats") {
      const delta = statsScrollDelta(data, Math.max(1, (this.statsWindow?.height ?? 1) - 1));
      if (delta !== undefined) this.scrollStats(delta);
      return;
    }
    const delta = this.textScrollDelta(data);
    if (delta === undefined) return;
    this.scrollView.scrollBy(delta);
    this.setup.tui.requestRender();
  }

  private handleInput(data: string): void {
    if (this.finished) return;
    if (this.handleTabKey(data) || this.handleNavigationKey(data)) return;
    if (this.active === "preferences") {
      this.handlePreferencesInput(data);
      return;
    }
    if (isCloseKey(data)) {
      this.finish(undefined);
      return;
    }
    this.scrollByKey(data);
  }
}
