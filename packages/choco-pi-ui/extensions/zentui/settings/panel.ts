import {
  type ExtensionCommandContext,
  getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  type SettingItem,
  SettingsList,
  type SettingsListTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { inSubagentChildLoad } from "../child-load.ts";
import { type BoundaryValue, isCallable } from "../runtime-values.ts";
import {
  renderEditorSettingsPreview,
  renderUserMessageSettingsPreview,
} from "../settings-previews.ts";
import { EDITOR_BORDER_STYLE, renderChromeBorder } from "../style.ts";
import { handleZentuiSettingChange, type SettingChangeContext } from "./change-handler.ts";
import {
  createSettingsAppliers,
  resolveZentuiPreferencesArgs,
  runZentuiPreferencesOutcome,
  zentuiPreferencesCompletions,
} from "./direct-commands.ts";
import {
  formatSectionTabs,
  keepHostFocus,
  legacyLayout,
  LIST_ROWS,
  nextSection,
  type PlacedSubmenu,
  type PlacedTab,
  type Placement,
  placeRows,
  previousSection,
  rowSources,
  sectionAtColumn,
  submenuItems,
  type TabItems,
  tabItems,
  withSectionFooter,
} from "./layout.ts";
import {
  createNestedSettingsView,
  isSelectableItem,
  itemAtListRow,
  type NestedSettingsView,
  pagedItemId,
  type SettingsListHost,
  selectionStep,
  steppedItemId,
} from "./nested-view.ts";
import { WorkingLinePreviewPlayer } from "./preview-player.ts";
import {
  type ApplyResult,
  pendingReloadSuffix,
  type PreferencesExtraSection,
  type PreferencesLayoutTab,
  type SettingsCommandDeps,
  type ZentuiPreferencesPanelHandle,
  type ZentuiPreferencesPanelOptions,
} from "./types.ts";

interface SearchCapableList {
  searchInput?: {
    focused: boolean;
    getValue(): string;
    setValue(value: string): void;
  };
  applyFilter(query: string): void;
}

type PreviewSource = "editor" | "userMessages" | "workingLine";

type ShownFrame = { width: number; listTop: number; listRows: number };

type PanelLayout = {
  readonly extraSections: PreferencesExtraSection[];
  readonly layoutMode: boolean;
  readonly specs: readonly PreferencesLayoutTab[];
  readonly hiddenRows: ReadonlySet<string>;
};

type PanelSections = {
  readonly initialPlacement: Placement | undefined;
  readonly visible: string[];
  readonly labels: ReadonlyMap<string, string>;
};

type ChangeContextBase = Omit<SettingChangeContext, "owners" | "updateValue" | "rebuildList">;

const TABS_ROW = 1;

function isSearchInput(value: BoundaryValue): boolean {
  return (
    value instanceof Object &&
    "getValue" in value &&
    isCallable(value.getValue) &&
    "setValue" in value &&
    isCallable(value.setValue)
  );
}

function isSearchInternals(value: BoundaryValue): value is SearchCapableList {
  if (!(value instanceof Object) || !("applyFilter" in value) || !isCallable(value.applyFilter)) {
    return false;
  }
  const searchInput = "searchInput" in value ? value.searchInput : undefined;
  return searchInput === undefined || isSearchInput(searchInput);
}

function searchInternals(list: SettingsList): SearchCapableList {
  const candidate: BoundaryValue = list;
  if (!isSearchInternals(candidate)) throw new TypeError("SettingsList search is unavailable");
  return candidate;
}

function resolvePanelLayout(options: ZentuiPreferencesPanelOptions): PanelLayout {
  const extraSections = options.extraSections ?? [];
  return {
    extraSections,
    layoutMode: options.layout !== undefined,
    specs:
      options.layout ??
      legacyLayout(extraSections, options.mergeSections ?? {}, options.sectionOrder),
    hiddenRows: new Set(options.hiddenRows ?? []),
  };
}

function placePanelTabs(deps: SettingsCommandDeps, layout: PanelLayout, only?: string): Placement {
  const specs =
    layout.layoutMode || only === undefined
      ? layout.specs
      : layout.specs.filter((spec) => spec.id === only);
  return placeRows(
    specs,
    rowSources(deps.getConfig(), deps.getActiveExtensionStatuses(), layout.extraSections),
    layout.hiddenRows,
    layout.layoutMode,
  );
}

function resolvePanelSections(deps: SettingsCommandDeps, layout: PanelLayout): PanelSections {
  const initialPlacement = layout.layoutMode ? placePanelTabs(deps, layout) : undefined;
  const visible = initialPlacement
    ? initialPlacement.tabs
        .filter((tab) => tab.groups.some((group) => group.rows.length > 0))
        .map((tab) => tab.id)
    : layout.specs.map((spec) => spec.id);
  const labels = new Map(
    (initialPlacement?.tabs ?? layout.specs).map((tab) => [tab.id, tab.label]),
  );
  return { initialPlacement, visible, labels };
}

function submenuHoldsRow(
  placement: Placement,
  openerId: string,
  matches: (id: string) => boolean,
): boolean {
  const submenu = placement.submenus.get(openerId);
  return submenu?.groups.some((group) => group.rows.some((row) => matches(row.id))) ?? false;
}

function tabHoldsRow(
  placement: Placement,
  tab: PlacedTab,
  matches: (id: string) => boolean,
): boolean {
  return tab.groups.some((group) =>
    group.rows.some((row) => matches(row.id) || submenuHoldsRow(placement, row.id, matches)),
  );
}

function tabHolding(sections: PanelSections, matches: (id: string) => boolean): string | undefined {
  const placement = sections.initialPlacement;
  if (placement === undefined) return undefined;
  return placement.tabs.find(
    (tab) => sections.visible.includes(tab.id) && tabHoldsRow(placement, tab, matches),
  )?.id;
}

function resolveInitialSection(
  options: ZentuiPreferencesPanelOptions,
  sections: PanelSections,
): string {
  const focusId = options.initialFocusId;
  const requested = options.initialSection;
  const focused = focusId === undefined ? undefined : tabHolding(sections, (id) => id === focusId);
  if (focused !== undefined) return focused;
  if (requested !== undefined && sections.visible.includes(requested)) return requested;
  const hosting =
    requested === undefined
      ? undefined
      : tabHolding(sections, (id) => sections.initialPlacement?.rowSource.get(id) === requested);
  return hosting ?? sections.visible[0] ?? "appearance";
}

function nestedSearchItems(submenu: PlacedSubmenu): SettingItem[] {
  return submenu.groups.flatMap((group) => {
    const path = group.label === undefined ? submenu.label : `${submenu.label} › ${group.label}`;
    return group.rows.flatMap((item) => {
      if (item.values === undefined && item.submenu === undefined) return [];
      const hit: SettingItem = {
        id: item.id,
        label: `${path}: ${item.label}`,
        currentValue: item.currentValue,
        values: [item.currentValue],
      };
      if (item.description !== undefined) hit.description = item.description;
      return [hit];
    });
  });
}

function rowSearchItems(
  placement: Placement,
  item: SettingItem,
  sectionLabel: string,
): SettingItem[] {
  const submenu = placement.submenus.get(item.id);
  if (submenu !== undefined) return nestedSearchItems(submenu);
  if (item.values === undefined && item.submenu === undefined) return [];
  return [{ ...item, label: `${sectionLabel}: ${item.label}` }];
}

function sectionSearchItems(
  placement: Placement,
  section: string,
  sectionLabel: string,
): SettingItem[] {
  const tab = placement.tabs.find((candidate) => candidate.id === section);
  return (tab?.groups ?? []).flatMap((group) =>
    group.rows.flatMap((item) => rowSearchItems(placement, item, sectionLabel)),
  );
}

function isLeftButton(event: TuiMouseEvent, type: "press" | "click"): boolean {
  return event.button === "left" && event.type === type;
}

function wrapSubmenuForHost(item: SettingItem, host: SettingsListHost): SettingItem {
  const submenu = item.submenu;
  if (submenu === undefined) return item;
  return {
    ...item,
    submenu: (currentValue: string, close: (selectedValue?: string) => void) => {
      host.setSubmenuOpen(true);
      return submenu(currentValue, (selectedValue) => {
        host.setSubmenuOpen(false);
        close(selectedValue);
      });
    },
  };
}

class PreferencesPanel {
  readonly #deps: SettingsCommandDeps;
  readonly #options: ZentuiPreferencesPanelOptions;
  readonly #layout: PanelLayout;
  readonly #sections: PanelSections;
  readonly #listTheme: SettingsListTheme;
  readonly #changeContext: ChangeContextBase;
  readonly #outerHost: SettingsListHost;
  readonly #preview: WorkingLinePreviewPlayer;
  #activeSection: string;
  #submenuOpen = false;
  #searchQuery: string | undefined;
  #settingsList: SettingsList;
  #disposed = false;
  #navItems: SettingItem[] = [];
  #navHeaders = new Set<string>();
  #navSelectedId: string | undefined;
  #activeSources = new Set<string>();
  #openNested: NestedSettingsView | undefined;
  #pendingNestedFocus: { id: string; activate: boolean } | undefined;
  #shownFrame: ShownFrame | undefined;

  constructor(deps: SettingsCommandDeps, options: ZentuiPreferencesPanelOptions) {
    this.#deps = deps;
    this.#options = options;
    const appliers = createSettingsAppliers(deps);
    this.#layout = resolvePanelLayout(options);
    this.#sections = resolvePanelSections(deps, this.#layout);
    this.#activeSection = resolveInitialSection(options, this.#sections);
    this.#listTheme = deps.settingsListTheme ?? getSettingsListTheme();
    this.#preview = new WorkingLinePreviewPlayer({
      deps,
      theme: options.theme,
      requestRender: () => {
        options.tui.requestRender();
      },
      isShowing: () => this.#previewSource() === "workingLine",
      isDisposed: () => this.#disposed,
    });
    this.#changeContext = {
      ctx: options.ctx,
      deps,
      tui: options.tui,
      ...appliers,
      finishSettings: (result) => {
        this.#finishSettings(result);
      },
      notifyChange: (label, value, result) => {
        this.#notifyChange(label, value, result);
      },
      notifyWorkingLineChange: (label, value, result, previewChanged) => {
        this.#notifyWorkingLineChange(label, value, result, previewChanged);
      },
      stopPreview: (reset) => {
        this.#preview.stop(reset);
      },
    };
    this.#outerHost = this.#createOuterHost();
    const initialFocusId = options.initialFocusId;
    const initialOpener =
      initialFocusId === undefined
        ? undefined
        : this.#sections.initialPlacement?.nestedIn.get(initialFocusId);
    this.#settingsList = this.#makeSettingsList(initialOpener ?? initialFocusId);
    this.#openInitialFocus(initialFocusId, initialOpener);
    this.#preview.start();
  }

  get activeSection(): string {
    return this.#activeSection;
  }

  get submenuOpen(): boolean {
    return this.#submenuOpen;
  }

  get searching(): boolean {
    return this.#searchQuery !== undefined;
  }

  render(width: number): string[] {
    const border = truncateToWidth(
      renderChromeBorder(
        this.#options.theme,
        this.#deps.getConfig().components.selectorBorders.colorSource,
        EDITOR_BORDER_STYLE,
        "─".repeat(Math.max(0, width)),
      ),
      width,
      "",
    );
    const bodyRows =
      this.#searchQuery === undefined
        ? this.#renderSectionBody(width)
        : this.#renderSearchBody(width);
    const tabs = formatSectionTabs(
      this.#activeSection,
      (section) => this.#labelOf(section),
      this.#options.theme,
      width,
      this.#sections.visible,
    );
    return [border, truncateToWidth(tabs, width, ""), border, ...bodyRows, border];
  }

  invalidate(): void {
    this.#settingsList.invalidate();
  }

  handleInput(data: string): void {
    if (this.#submenuOpen) {
      this.#settingsList.handleInput(data);
      return;
    }
    if (this.#searchQuery !== undefined) {
      this.#handleSearchInput(data);
      return;
    }
    if (data === "/") {
      this.#enterSearch();
      return;
    }
    if (this.#handleSelectionKey(data)) {
      this.#options.tui.requestRender();
      return;
    }
    if (matchesKey(data, "right")) {
      this.#showSection(nextSection(this.#activeSection, this.#sections.visible));
      return;
    }
    if (matchesKey(data, "left")) {
      this.#showSection(previousSection(this.#activeSection, this.#sections.visible));
      return;
    }
    this.#settingsList.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const frame = this.#shownFrame;
    if (frame === undefined) return undefined;
    if (event.y === TABS_ROW) return this.#handleTabMouse(event, frame);
    const row = event.y - frame.listTop;
    if (row < 0 || row >= frame.listRows) return undefined;
    if (this.#submenuOpen || this.#searchQuery !== undefined) {
      return this.#forwardOverlayMouse(event, row);
    }
    return this.#handleListMouse(event, row);
  }

  dispose(): void {
    this.#disposed = true;
    this.#preview.stop();
  }

  #labelOf(section: string): string {
    return this.#sections.labels.get(section) ?? section;
  }

  #placeTabs(only?: string): Placement {
    return placePanelTabs(this.#deps, this.#layout, only);
  }

  #previewSource(): PreviewSource | undefined {
    if (this.#searchQuery !== undefined) return undefined;
    if (this.#activeSources.has("editor")) return "editor";
    if (this.#activeSources.has("userMessages")) return "userMessages";
    if (this.#activeSources.has("workingLine")) return "workingLine";
    return undefined;
  }

  #finishSettings(result: string): void {
    this.#preview.stop();
    this.#options.onOutcome(result);
  }

  #notifyChange(label: string, value: string, result?: ApplyResult): void {
    this.#deps.requestRender();
    this.#options.ctx.ui.notify(`${label}: ${value}${pendingReloadSuffix(result)}`, "info");
    if (this.#disposed) return;
    this.#preview.start();
    this.#options.tui.requestRender();
  }

  #notifyWorkingLineChange(
    label: string,
    value: string,
    result: ApplyResult | undefined,
    previewChanged = true,
  ): void {
    this.#options.ctx.ui.notify(`${label}: ${value}${pendingReloadSuffix(result)}`, "info");
    if (this.#disposed) return;
    if (previewChanged) this.#preview.start();
    this.#options.tui.requestRender();
  }

  #createOuterHost(): SettingsListHost {
    return {
      setSubmenuOpen: (open) => {
        this.#submenuOpen = open;
        if (!open) this.#openNested = undefined;
      },
      updateValue: (itemId, value) => {
        if (!this.#disposed) this.#settingsList.updateValue(itemId, value);
      },
      rebuild: (focusId) => {
        if (!this.#disposed) this.#settingsList = this.#rebuildCurrentList(focusId);
      },
    };
  }

  #makeListForItems(
    items: SettingItem[],
    owners: Map<string, PreferencesExtraSection>,
    onCancel: () => void,
    enableSearch: boolean,
    host: SettingsListHost,
  ): SettingsList {
    return new SettingsList(
      items.map((item) => wrapSubmenuForHost(item, host)),
      LIST_ROWS,
      this.#listTheme,
      (id, newValue) => {
        if (host.intercept?.(id) === true) return;
        const context: SettingChangeContext = {
          ...this.#changeContext,
          owners,
          updateValue: (itemId, value) => {
            if (!this.#disposed) host.updateValue(itemId, value);
          },
          rebuildList: (focusId) => {
            if (!this.#disposed) host.rebuild(focusId);
          },
        };
        void handleZentuiSettingChange(context, id, newValue).catch(() => undefined);
      },
      onCancel,
      enableSearch ? { enableSearch: true } : undefined,
    );
  }

  #navView(): TabItems {
    return { items: this.#navItems, headers: this.#navHeaders };
  }

  #selectable(item: SettingItem | undefined): item is SettingItem {
    return isSelectableItem(this.#navView(), item);
  }

  #selectNav(id: string | undefined): void {
    if (id === undefined) return;
    this.#navSelectedId = id;
    this.#settingsList.selectItem(id);
  }

  #moveSelection(step: 1 | -1): void {
    this.#selectNav(steppedItemId(this.#navView(), this.#navSelectedId, step));
  }

  #handleSelectionKey(data: string): boolean {
    const step = selectionStep(data);
    if (step !== undefined) {
      this.#moveSelection(step);
      return true;
    }
    const paged = pagedItemId(this.#navView(), this.#navSelectedId, data);
    if (paged === undefined) return false;
    this.#selectNav(paged.id);
    return true;
  }

  #withNestedOpeners(items: SettingItem[], placement: Placement): SettingItem[] {
    return items.map((item) => {
      const submenu = placement.submenus.get(item.id);
      if (submenu === undefined) return item;
      return {
        ...item,
        submenu: (_currentValue: string, done: () => void) => this.#openNestedView(submenu, done),
      };
    });
  }

  #makeSettingsList(focusId?: string): SettingsList {
    const placement = this.#placeTabs(this.#activeSection);
    const tab = placement.tabs.find((candidate) => candidate.id === this.#activeSection);
    const { items: placed, headers } = tabItems(tab, this.#options.theme);
    const items = this.#withNestedOpeners(placed, placement);
    this.#navItems = items;
    this.#navHeaders = headers;
    this.#activeSources = new Set(
      items.flatMap((item) => {
        const source = placement.rowSource.get(item.id);
        return source === undefined ? [] : [source];
      }),
    );
    const list = this.#makeListForItems(
      items,
      placement.owners,
      () => {
        this.#finishSettings("close");
      },
      false,
      this.#outerHost,
    );
    const focused = items.find((item) => item.id === focusId);
    const initial = this.#selectable(focused)
      ? focused
      : items.find((item) => this.#selectable(item));
    this.#navSelectedId = initial?.id;
    if (initial !== undefined) list.selectItem(initial.id);
    return list;
  }

  #openNestedView(submenu: PlacedSubmenu, done: () => void): NestedSettingsView {
    const focus = this.#pendingNestedFocus;
    this.#pendingNestedFocus = undefined;
    const view = createNestedSettingsView({
      title: submenu.label,
      theme: this.#options.theme,
      focusId: focus?.id,
      build: (host, onCancel) => {
        const placement = this.#placeTabs();
        const { items, headers } = submenuItems(
          placement.submenus.get(submenu.id),
          this.#options.theme,
        );
        return {
          items,
          headers,
          list: this.#makeListForItems(items, placement.owners, onCancel, false, host),
        };
      },
      close: done,
      requestRender: () => {
        this.#options.tui.requestRender();
      },
      isDisposed: () => this.#disposed,
    });
    this.#openNested = view;
    if (focus?.activate === true) view.activate(focus.id);
    return view;
  }

  #openNestedRow(rowId: string, activate: boolean): void {
    this.#pendingNestedFocus = { id: rowId, activate };
    this.#settingsList.handleInput("\r");
    this.#pendingNestedFocus = undefined;
  }

  #openInitialFocus(focusId: string | undefined, opener: string | undefined): void {
    if (focusId === undefined) return;
    if (opener !== undefined) {
      if (this.#navSelectedId === opener) {
        this.#openNestedRow(focusId, this.#options.openInitialSubmenu === true);
      }
      return;
    }
    if (this.#navSelectedId === focusId && this.#options.openInitialSubmenu) {
      this.#settingsList.handleInput("\r");
    }
  }

  #collectSearchItems(placement: Placement): SettingItem[] {
    return this.#sections.visible.flatMap((section) =>
      sectionSearchItems(placement, section, this.#labelOf(section)),
    );
  }

  #exitSearch(): void {
    this.#searchQuery = undefined;
    this.#settingsList = this.#makeSettingsList();
    this.#preview.start();
    this.#options.tui.requestRender();
  }

  #makeSearchList(focusId?: string): SettingsList {
    const placement = this.#placeTabs();
    const items = this.#collectSearchItems(placement);
    const query = this.#searchQuery ?? "";
    const list = this.#makeListForItems(
      items,
      placement.owners,
      () => {
        this.#exitSearch();
      },
      true,
      { ...this.#outerHost, intercept: (id) => this.#revealNested(id, placement) },
    );
    const internals = searchInternals(list);
    if (internals.searchInput !== undefined) {
      internals.searchInput.focused = true;
      internals.searchInput.setValue(query);
      internals.applyFilter(query);
    }
    if (focusId !== undefined) list.selectItem(focusId);
    return list;
  }

  #enterSearch(): void {
    this.#preview.stop();
    this.#searchQuery = "";
    this.#settingsList = this.#makeSearchList();
    this.#options.tui.requestRender();
  }

  #syncSearchQuery(): void {
    this.#searchQuery =
      searchInternals(this.#settingsList).searchInput?.getValue() ?? this.#searchQuery;
  }

  #handleSearchInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.#exitSearch();
      return;
    }
    this.#settingsList.handleInput(data);
    this.#syncSearchQuery();
    this.#options.tui.requestRender();
  }

  #revealNested(rowId: string, placement: Placement): boolean {
    const opener = placement.nestedIn.get(rowId);
    if (opener === undefined) return false;
    const tab = placement.tabs.find(
      (candidate) =>
        this.#sections.visible.includes(candidate.id) &&
        candidate.groups.some((group) => group.rows.some((row) => row.id === opener)),
    );
    if (tab === undefined) return true;
    this.#preview.stop();
    this.#searchQuery = undefined;
    this.#activeSection = tab.id;
    this.#settingsList = this.#makeSettingsList(opener);
    if (this.#navSelectedId === opener) this.#openNestedRow(rowId, false);
    this.#preview.start();
    this.#options.tui.requestRender();
    return true;
  }

  #showSection(section: string): void {
    this.#preview.stop();
    this.#searchQuery = undefined;
    this.#activeSection = section;
    this.#settingsList = this.#makeSettingsList();
    this.#preview.start();
    this.#options.tui.requestRender();
  }

  #rebuildCurrentList(focusId?: string): SettingsList {
    this.#settingsList =
      this.#searchQuery === undefined
        ? this.#makeSettingsList(focusId)
        : this.#makeSearchList(focusId);
    return this.#settingsList;
  }

  #renderPreviewRows(previewWidth: number): string[] {
    if (previewWidth <= 0) return [];
    const source = this.#previewSource();
    const { theme } = this.#options;
    if (source === "editor")
      return renderEditorSettingsPreview(this.#deps.getConfig(), theme, previewWidth);
    if (source === "userMessages") {
      return renderUserMessageSettingsPreview(this.#deps.getConfig(), theme, previewWidth);
    }
    if (source === "workingLine") return this.#preview.frameRows(previewWidth);
    return [];
  }

  #renderIndentedPreview(width: number): string[] {
    const previewRows = this.#renderPreviewRows(Math.max(0, width - 4));
    while (previewRows.length > 0 && visibleWidth(previewRows.at(-1) ?? "") === 0)
      previewRows.pop();
    return previewRows.map((line) => truncateToWidth(`  ${line}`, width, ""));
  }

  #renderSearchBody(width: number): string[] {
    const searchRows = withSectionFooter(
      this.#settingsList.render(width),
      this.#options.theme,
      "search",
    ).map((line) => truncateToWidth(line, width, ""));
    this.#shownFrame = { width, listTop: 3, listRows: searchRows.length };
    return searchRows;
  }

  #renderSectionBody(width: number): string[] {
    const listRows = this.#settingsList.render(width);
    const framedRows =
      this.#openNested === undefined
        ? withSectionFooter(listRows, this.#options.theme)
        : [...listRows];
    const settingsRows = framedRows.map((line) => truncateToWidth(line, width, ""));
    const previewRows = this.#renderIndentedPreview(width);
    const bodyRows = previewRows.some((line) => visibleWidth(line) > 0)
      ? ["", ...previewRows, "", ...settingsRows]
      : settingsRows;
    this.#shownFrame = {
      width,
      listTop: 3 + bodyRows.length - settingsRows.length,
      listRows: settingsRows.length,
    };
    return bodyRows;
  }

  #forwardToList(event: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
    return keepHostFocus(
      this.#settingsList.handleMouse({ ...event, y: row, height: this.#shownFrame?.listRows ?? 0 }),
    );
  }

  #handleTabMouse(event: TuiMouseEvent, frame: ShownFrame): TuiMouseEventResult | undefined {
    const leftClick = isLeftButton(event, "click");
    if (this.#submenuOpen || (!isLeftButton(event, "press") && !leftClick)) return undefined;
    const section = sectionAtColumn(
      event.x,
      this.#activeSection,
      (candidate) => this.#labelOf(candidate),
      frame.width,
      this.#sections.visible,
    );
    if (section === undefined) return undefined;
    if (leftClick && (section !== this.#activeSection || this.#searchQuery !== undefined)) {
      this.#showSection(section);
    }
    return { handled: true, render: leftClick };
  }

  #forwardOverlayMouse(event: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
    const result = this.#forwardToList(event, row);
    if (this.#searchQuery !== undefined && !this.#submenuOpen) this.#syncSearchQuery();
    return result;
  }

  #itemAtRow(row: number): SettingItem | undefined {
    if (this.#navSelectedId === undefined) return undefined;
    this.#settingsList.selectItem(this.#navSelectedId);
    return itemAtListRow(this.#navView(), this.#navSelectedId, row);
  }

  #pressRow(event: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
    const item = this.#itemAtRow(row);
    if (!this.#selectable(item)) return undefined;
    const result = this.#forwardToList(event, row);
    if (result === undefined) return undefined;
    this.#navSelectedId = item.id;
    return result;
  }

  #handleListMouse(event: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      if (delta === 0) return undefined;
      this.#moveSelection(delta < 0 ? -1 : 1);
      return { handled: true };
    }
    if (isLeftButton(event, "press")) return this.#pressRow(event, row);
    if (isLeftButton(event, "click")) return this.#forwardToList(event, row);
    return undefined;
  }
}

export function createZentuiPreferencesComponent(
  deps: SettingsCommandDeps,
  options: ZentuiPreferencesPanelOptions,
): ZentuiPreferencesPanelHandle {
  const panel = new PreferencesPanel(deps, options);
  return {
    render: (width) => panel.render(width),
    invalidate: () => {
      panel.invalidate();
    },
    handleInput: (data) => {
      panel.handleInput(data);
    },
    handleMouse: (event) => panel.handleMouse(event),
    dispose: () => {
      panel.dispose();
    },
    getActiveSection: () => panel.activeSection,
    hasOpenSubmenu: () => panel.submenuOpen,
    hasActiveSearch: () => panel.searching,
  };
}

export const ZENTUI_PREFERENCES_PROVIDER_SYMBOL = Symbol.for("choco-pi.preferences-provider");

export function registerZentuiPreferencesProvider(deps: SettingsCommandDeps): void {
  if (inSubagentChildLoad()) return;
  Object.defineProperty(globalThis, ZENTUI_PREFERENCES_PROVIDER_SYMBOL, {
    configurable: true,
    writable: true,
    value: {
      createPanel: (options: ZentuiPreferencesPanelOptions) =>
        createZentuiPreferencesComponent(deps, options),
      runOutcome: (outcome: string, ctx: ExtensionCommandContext) =>
        runZentuiPreferencesOutcome(outcome, deps, ctx),
      resolveArgs: (args: string, ctx: ExtensionCommandContext) =>
        resolveZentuiPreferencesArgs(args, deps, ctx),
      completions: (prefix: string) => zentuiPreferencesCompletions(prefix),
    },
  });
}
