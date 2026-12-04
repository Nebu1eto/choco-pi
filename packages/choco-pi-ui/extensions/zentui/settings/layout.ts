import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SettingItem, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import type { PolishedTuiConfig } from "../config.ts";
import { safeThemeFg } from "../style.ts";
import { buildSectionItems } from "./sections.ts";
import {
  type PreferencesExtraSection,
  type PreferencesLayoutGroup,
  type PreferencesLayoutSubmenu,
  type PreferencesLayoutTab,
  sectionLabels,
  settingsSections,
} from "./types.ts";
export function standaloneExtras(extras: PreferencesExtraSection[]): PreferencesExtraSection[] {
  return extras.filter((extra) => extra.mergeInto === undefined);
}

export type SectionMerges = Readonly<Record<string, string>>;

const SECTION_ROW_PREFIX = "section:";

export interface RowSource {
  id: string;
  label: string;
  home: string;
  owner?: PreferencesExtraSection;
  build: () => SettingItem[];
}

export function rowSources(
  config: PolishedTuiConfig,
  active: ReadonlyMap<string, string>,
  extras: PreferencesExtraSection[],
): RowSource[] {
  const replaced = new Set(standaloneExtras(extras).map((extra) => extra.id));
  const builtin: RowSource[] = settingsSections
    .filter((section) => !replaced.has(section))
    .map((section) => ({
      id: section,
      label: sectionLabels[section],
      home: section,
      build: () => buildSectionItems(section, config, active),
    }));
  const hosted: RowSource[] = extras.map((extra) => ({
    id: extra.id,
    label: extra.label,
    home: extra.mergeInto ?? extra.id,
    owner: extra,
    build: () => extra.buildItems(),
  }));
  return [...builtin, ...hosted];
}

export interface PlacedGroup {
  label?: string;
  rows: SettingItem[];
}

export interface PlacedTab {
  id: string;
  label: string;
  groups: PlacedGroup[];
}

export interface PlacedSubmenu {
  id: string;
  label: string;
  groups: PlacedGroup[];
}

export interface Placement {
  tabs: PlacedTab[];
  owners: Map<string, PreferencesExtraSection>;
  rowSource: Map<string, string>;
  submenus: Map<string, PlacedSubmenu>;
  nestedIn: Map<string, string>;
}

export const SUBMENU_OPENER_VALUE = "configure";

function layoutGroups(tab: PreferencesLayoutTab): readonly PreferencesLayoutGroup[] {
  return [...tab.groups, ...(tab.submenus ?? []).flatMap((submenu) => submenu.groups)];
}

function explicitRowIds(specs: readonly PreferencesLayoutTab[]): Set<string> {
  return new Set(
    specs.flatMap((tab) =>
      layoutGroups(tab).flatMap((group) =>
        group.rows.filter((row) => !row.startsWith(SECTION_ROW_PREFIX)),
      ),
    ),
  );
}

class RowPlacer {
  readonly #sources: readonly RowSource[];
  readonly #hidden: ReadonlySet<string>;
  readonly #explicit: Set<string>;
  readonly #sourceById: Map<string, RowSource>;
  readonly #built = new Map<string, SettingItem[]>();
  readonly #byId = new Map<string, SettingItem>();
  readonly #rowSource = new Map<string, string>();
  readonly #owners = new Map<string, PreferencesExtraSection>();
  readonly #indexed = new Set<string>();
  readonly #taken = new Set<string>();
  readonly #submenus = new Map<string, PlacedSubmenu>();
  readonly #nestedIn = new Map<string, string>();

  constructor(
    specs: readonly PreferencesLayoutTab[],
    sources: readonly RowSource[],
    hidden: ReadonlySet<string>,
  ) {
    this.#sources = sources;
    this.#hidden = hidden;
    this.#explicit = explicitRowIds(specs);
    this.#sourceById = new Map(sources.map((source) => [source.id, source]));
  }

  place(specs: readonly PreferencesLayoutTab[], withFallback: boolean): Placement {
    if (this.#explicit.size > 0 || withFallback) {
      for (const source of this.#sources) this.#index(source);
    }
    const tabs = specs.map((spec) => this.#placeTab(spec));
    if (withFallback) this.#appendFallbackRows(tabs);
    return {
      tabs,
      owners: this.#owners,
      rowSource: this.#rowSource,
      submenus: this.#submenus,
      nestedIn: this.#nestedIn,
    };
  }

  #rowsOf(source: RowSource): SettingItem[] {
    let rows = this.#built.get(source.id);
    if (rows === undefined) {
      rows = source.build();
      this.#built.set(source.id, rows);
    }
    return rows;
  }

  #index(source: RowSource): void {
    if (this.#indexed.has(source.id)) return;
    this.#indexed.add(source.id);
    for (const item of this.#rowsOf(source)) {
      if (this.#rowSource.has(item.id)) continue;
      this.#byId.set(item.id, item);
      this.#rowSource.set(item.id, source.id);
      if (source.owner) this.#owners.set(item.id, source.owner);
    }
  }

  #take(item: SettingItem, rows: SettingItem[]): void {
    this.#taken.add(item.id);
    rows.push(item);
  }

  #isAvailable(id: string): boolean {
    return !this.#taken.has(id) && !this.#hidden.has(id);
  }

  #placeSourceRows(sourceId: string, rows: SettingItem[]): void {
    const source = this.#sourceById.get(sourceId);
    if (source === undefined) return;
    this.#index(source);
    for (const item of this.#rowsOf(source)) {
      if (this.#rowSource.get(item.id) !== source.id) continue;
      if (this.#explicit.has(item.id) || !this.#isAvailable(item.id)) continue;
      this.#take(item, rows);
    }
  }

  #placeGroup(
    group: PreferencesLayoutGroup,
    openerFor: (entry: string) => SettingItem | undefined,
  ): PlacedGroup {
    const rows: SettingItem[] = [];
    for (const entry of group.rows) {
      if (entry.startsWith(SECTION_ROW_PREFIX)) {
        this.#placeSourceRows(entry.slice(SECTION_ROW_PREFIX.length), rows);
        continue;
      }
      const item = openerFor(entry) ?? this.#availableItem(entry);
      if (item !== undefined) this.#take(item, rows);
    }
    const placed: PlacedGroup = { rows };
    if (group.label !== undefined) placed.label = group.label;
    return placed;
  }

  #availableItem(entry: string): SettingItem | undefined {
    const item = this.#byId.get(entry);
    return item !== undefined && this.#isAvailable(entry) ? item : undefined;
  }

  #placeSubmenu(spec: PreferencesLayoutSubmenu): SettingItem | undefined {
    if (this.#taken.has(spec.id) || this.#submenus.has(spec.id)) return undefined;
    const groups = spec.groups.map((group) => this.#placeGroup(group, () => undefined));
    const filled = groups.filter((group) => group.rows.length > 0);
    if (filled.length === 0) return undefined;
    this.#submenus.set(spec.id, { id: spec.id, label: spec.label, groups });
    for (const row of filled.flatMap((group) => group.rows)) this.#nestedIn.set(row.id, spec.id);
    const labels = filled.flatMap((group) => (group.label === undefined ? [] : [group.label]));
    return {
      id: spec.id,
      label: spec.label,
      description: spec.description ?? labels.join(", "),
      currentValue: SUBMENU_OPENER_VALUE,
    };
  }

  #placeTab(spec: PreferencesLayoutTab): PlacedTab {
    const nested = new Map((spec.submenus ?? []).map((submenu) => [submenu.id, submenu]));
    const openerFor = (entry: string): SettingItem | undefined => {
      const submenu = nested.get(entry);
      return submenu === undefined ? undefined : this.#placeSubmenu(submenu);
    };
    return {
      id: spec.id,
      label: spec.label,
      groups: spec.groups.map((group) => this.#placeGroup(group, openerFor)),
    };
  }

  #appendFallbackRows(tabs: PlacedTab[]): void {
    for (const source of this.#sources) {
      const rest = this.#rowsOf(source).filter(
        (item) => this.#rowSource.get(item.id) === source.id && this.#isAvailable(item.id),
      );
      if (rest.length === 0) continue;
      for (const item of rest) this.#taken.add(item.id);
      const existing = tabs.find((tab) => tab.id === source.home);
      if (existing) {
        existing.groups.push({ label: source.label, rows: rest });
        continue;
      }
      tabs.push({
        id: source.home,
        label: this.#sourceById.get(source.home)?.label ?? source.label,
        groups: [{ rows: rest }],
      });
    }
  }
}

export function placeRows(
  specs: readonly PreferencesLayoutTab[],
  sources: readonly RowSource[],
  hidden: ReadonlySet<string>,
  withFallback: boolean,
): Placement {
  return new RowPlacer(specs, sources, hidden).place(specs, withFallback);
}

export function legacyLayout(
  extras: PreferencesExtraSection[],
  merges: SectionMerges,
  override?: readonly string[],
): PreferencesLayoutTab[] {
  const tokensFor = (section: string): string[] => [
    `${SECTION_ROW_PREFIX}${section}`,
    ...extras
      .filter((extra) => extra.mergeInto === section)
      .map((extra) => `${SECTION_ROW_PREFIX}${extra.id}`),
  ];
  return sectionOrder(extras, merges, override).map((id) => ({
    id,
    label: sectionLabel(id, extras),
    groups: [
      { rows: tokensFor(id) },
      ...Object.entries(merges)
        .filter(([, target]) => target === id)
        .map(([source]) => ({ label: sectionLabel(source, extras), rows: tokensFor(source) })),
    ],
  }));
}

export interface TabItems {
  items: SettingItem[];
  headers: Set<string>;
}

export function groupItems(
  headerPrefix: string,
  groups: readonly PlacedGroup[],
  theme: ExtensionContext["ui"]["theme"],
): TabItems {
  const items: SettingItem[] = [];
  const headers = new Set<string>();
  groups.forEach((group, index) => {
    if (group.rows.length === 0) return;
    if (group.label !== undefined) {
      const id = `${headerPrefix}:${index}`;
      headers.add(id);
      items.push({ id, label: safeThemeFg(theme, "dim", group.label), currentValue: "" });
    }
    items.push(...group.rows);
  });
  return { items, headers };
}

export function tabItems(
  tab: PlacedTab | undefined,
  theme: ExtensionContext["ui"]["theme"],
): TabItems {
  if (tab === undefined) return { items: [], headers: new Set() };
  return groupItems(`sectionHeader:${tab.id}`, tab.groups, theme);
}

export function submenuItems(
  submenu: PlacedSubmenu | undefined,
  theme: ExtensionContext["ui"]["theme"],
): TabItems {
  if (submenu === undefined) return { items: [], headers: new Set() };
  return groupItems(`submenuHeader:${submenu.id}`, submenu.groups, theme);
}

export function sectionOrder(
  extras: PreferencesExtraSection[],
  merges: SectionMerges = {},
  override?: readonly string[],
): string[] {
  const builtin = new Set<string>(settingsSections);
  const merged = new Set(Object.keys(merges));
  const available = [
    ...settingsSections,
    ...standaloneExtras(extras)
      .filter((extra) => !builtin.has(extra.id))
      .map((e) => e.id),
  ].filter((id) => !merged.has(id));
  if (!override) return available;
  const known = new Set(available);
  const ordered = override.filter((id) => known.has(id));
  const promoted = new Set(ordered);
  return [...ordered, ...available.filter((id) => !promoted.has(id))];
}
export function sectionLabel(section: string, extras: PreferencesExtraSection[]): string {
  const extra = standaloneExtras(extras).find((candidate) => candidate.id === section);
  if (extra) return extra.label;
  const builtIn = settingsSections.find((candidate) => candidate === section);
  return builtIn === undefined ? section : sectionLabels[builtIn];
}
export function nextSection(section: string, order: readonly string[]): string {
  return order[(order.indexOf(section) + 1) % order.length] ?? order[0] ?? "appearance";
}
export function previousSection(section: string, order: readonly string[]): string {
  return (
    order[(order.indexOf(section) - 1 + order.length) % order.length] ?? order[0] ?? "appearance"
  );
}
export const LIST_ROWS = 8;

export function visibleListRange(selected: number, count: number) {
  const start = Math.max(0, Math.min(selected - Math.floor(LIST_ROWS / 2), count - LIST_ROWS));
  return { start, end: Math.min(start + LIST_ROWS, count) };
}

export function keepHostFocus(
  result: TuiMouseEventResult | undefined,
): TuiMouseEventResult | undefined {
  if (result === undefined || !(result.handled || result.capture || result.focus)) return undefined;
  const kept: TuiMouseEventResult = { handled: true };
  if (result.capture) kept.capture = true;
  if (result.render !== undefined) kept.render = result.render;
  return kept;
}

export interface StripCell {
  section: string;
  kind: "label" | "more";
  text: string;
  column: number;
}

export function sectionStrip(
  active: string,
  labelOf: (section: string) => string,
  width: number,
  order: readonly string[],
): StripCell[] | undefined {
  const count = order.length;
  const widths = order.map((section) => visibleWidth(labelOf(section)));
  const span = (low: number, high: number): number => {
    let total = 2 + (low > 0 ? 2 : 0) + (high < count - 1 ? 2 : 0) + 3 * (high - low);
    for (let index = low; index <= high; index += 1) total += widths[index] ?? 0;
    return total;
  };
  let low = 0;
  let high = count - 1;
  if (count === 0) return undefined;
  if (span(low, high) > width) {
    low = Math.max(0, order.indexOf(active));
    high = low;
    if (span(low, high) > width) return undefined;
    for (let grew = true; grew;) {
      grew = false;
      if (high < count - 1 && span(low, high + 1) <= width) {
        high += 1;
        grew = true;
      }
      if (low > 0 && span(low - 1, high) <= width) {
        low -= 1;
        grew = true;
      }
    }
  }
  const cells: StripCell[] = [];
  let column = 2;
  const before = order[low - 1];
  if (before !== undefined) {
    cells.push({ section: before, kind: "more", text: "‹", column });
    column += 2;
  }
  for (let index = low; index <= high; index += 1) {
    const section = order[index];
    if (section === undefined) continue;
    cells.push({ section, kind: "label", text: labelOf(section), column });
    column += (widths[index] ?? 0) + 3;
  }
  const after = order[high + 1];
  if (after !== undefined)
    cells.push({ section: after, kind: "more", text: "›", column: column - 2 });
  return cells;
}

export function formatSectionTabs(
  active: string,
  labelOf: (section: string) => string,
  theme: ExtensionContext["ui"]["theme"],
  width: number,
  order: readonly string[],
): string {
  const cells = sectionStrip(active, labelOf, width, order);
  if (cells === undefined)
    return `  ${theme.bold(labelOf(active))} (${order.indexOf(active) + 1}/${order.length})`;
  let strip = "  ";
  let previous: StripCell | undefined;
  for (const cell of cells) {
    if (previous !== undefined)
      strip +=
        previous.kind === "label" && cell.kind === "label"
          ? safeThemeFg(theme, "muted", " / ")
          : " ";
    strip +=
      cell.kind === "label" && cell.section === active
        ? theme.bold(cell.text)
        : safeThemeFg(theme, "muted", cell.text);
    previous = cell;
  }
  return strip;
}
export function sectionAtColumn(
  x: number,
  active: string,
  labelOf: (section: string) => string,
  width: number,
  order: readonly string[],
): string | undefined {
  return sectionStrip(active, labelOf, width, order)?.find(
    (cell) => x >= cell.column && x < cell.column + visibleWidth(cell.text),
  )?.section;
}

const SECTION_FOOTERS = {
  section: "  Enter/Space to change · ←/→ to switch sections · / to search · Esc to close",
  search: "  Type to filter · Enter/Space to change · Esc to stop searching",
  submenu: "  Enter/Space to change · Esc to go back",
} as const;

export function withSectionFooter(
  lines: readonly string[],
  theme: ExtensionContext["ui"]["theme"],
  mode: "section" | "search" | "submenu" = "section",
): string[] {
  const copy = [...lines];
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    if (copy[index]?.includes(" to change · ")) {
      copy[index] = safeThemeFg(theme, "muted", SECTION_FOOTERS[mode]);
      break;
    }
  }
  return copy;
}
