import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  getKeybindings,
  getSelectPageIndex,
  type SettingItem,
  type SettingsList,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { safeThemeFg } from "../style.ts";
import { LIST_ROWS, type TabItems, visibleListRange, withSectionFooter } from "./layout.ts";

export interface SettingsListHost {
  setSubmenuOpen: (open: boolean) => void;
  updateValue: (id: string, value: string) => void;
  rebuild: (focusId?: string) => void;
  intercept?: (id: string) => boolean;
}

export function isSelectableItem(
  view: TabItems,
  item: SettingItem | undefined,
): item is SettingItem {
  return item !== undefined && !view.headers.has(item.id);
}

export function steppedItemId(
  view: TabItems,
  selectedId: string | undefined,
  step: 1 | -1,
): string | undefined {
  const count = view.items.length;
  const current = view.items.findIndex((item) => item.id === selectedId);
  for (let offset = 1; offset <= count; offset += 1) {
    const candidate = view.items[(((current + step * offset) % count) + count) % count];
    if (isSelectableItem(view, candidate)) return candidate.id;
  }
  return undefined;
}

export function pagedItemId(
  view: TabItems,
  selectedId: string | undefined,
  data: string,
): { id: string | undefined } | undefined {
  const current = Math.max(
    0,
    view.items.findIndex((item) => item.id === selectedId),
  );
  const target = getSelectPageIndex(getKeybindings(), data, current, view.items.length, LIST_ROWS);
  if (target === undefined) return undefined;
  const step = target < current ? -1 : 1;
  for (const direction of [step, -step]) {
    for (let index = target; index >= 0 && index < view.items.length; index += direction) {
      const item = view.items[index];
      if (isSelectableItem(view, item)) return { id: item.id };
    }
  }
  return { id: undefined };
}

export function itemAtListRow(
  view: TabItems,
  selectedId: string,
  row: number,
): SettingItem | undefined {
  const selected = view.items.findIndex((item) => item.id === selectedId);
  const { start, end } = visibleListRange(selected, view.items.length);
  const index = start + row;
  return index < end ? view.items[index] : undefined;
}

export interface NestedListBuild extends TabItems {
  list: SettingsList;
}

export interface NestedSettingsViewOptions {
  title: string;
  theme: ExtensionContext["ui"]["theme"];
  focusId: string | undefined;
  build: (host: SettingsListHost, onCancel: () => void) => NestedListBuild;
  close: () => void;
  requestRender: () => void;
  isDisposed: () => boolean;
}

export interface NestedSettingsView extends Component {
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  hasOpenSubmenu(): boolean;
  activate(id: string): void;
}

const TITLE_ROWS = 2;

export function selectionStep(data: string): 1 | -1 | undefined {
  const keybindings = getKeybindings();
  if (keybindings.matches(data, "tui.select.up")) return -1;
  if (keybindings.matches(data, "tui.select.down")) return 1;
  return undefined;
}

class NestedSettingsListView implements NestedSettingsView {
  readonly #options: NestedSettingsViewOptions;
  readonly #host: SettingsListHost;
  #submenuOpen = false;
  #closed = false;
  #selectedId: string | undefined;
  #current: NestedListBuild;

  constructor(options: NestedSettingsViewOptions) {
    this.#options = options;
    this.#host = {
      setSubmenuOpen: (open) => {
        this.#submenuOpen = open;
      },
      updateValue: (id, value) => {
        if (!options.isDisposed()) this.#current.list.updateValue(id, value);
      },
      rebuild: (focusId) => {
        if (!options.isDisposed()) this.#current = this.#show(focusId);
      },
    };
    this.#current = this.#show(options.focusId);
  }

  render(width: number): string[] {
    const { theme, title } = this.#options;
    const heading = truncateToWidth(safeThemeFg(theme, "accent", `  ${title}`), width, "");
    const lines = this.#current.list.render(width);
    const body = this.#submenuOpen ? [...lines] : withSectionFooter(lines, theme, "submenu");
    return [heading, "", ...body];
  }

  invalidate(): void {
    this.#current.list.invalidate();
  }

  handleInput(data: string): void {
    if (this.#submenuOpen) {
      this.#current.list.handleInput(data);
      return;
    }
    const step = selectionStep(data);
    const target =
      step === undefined
        ? pagedItemId(this.#current, this.#selectedId, data)
        : { id: steppedItemId(this.#current, this.#selectedId, step) };
    if (target === undefined) {
      this.#current.list.handleInput(data);
      return;
    }
    this.#select(target.id);
    this.#options.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = event.y - TITLE_ROWS;
    if (row < 0) return undefined;
    const forwarded = { ...event, y: row };
    if (this.#submenuOpen) return this.#current.list.handleMouse(forwarded);
    if (event.type === "wheel") return this.#scroll(event.wheelDelta ?? 0);
    if (event.button !== "left") return undefined;
    if (event.type === "click") return this.#current.list.handleMouse(forwarded);
    if (event.type !== "press") return undefined;
    return this.#pressRow(forwarded, row);
  }

  hasOpenSubmenu(): boolean {
    return this.#submenuOpen;
  }

  activate(id: string): void {
    if (!this.#submenuOpen && this.#selectedId === id) this.#current.list.handleInput("\r");
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#options.close();
  }

  #show(focusId: string | undefined): NestedListBuild {
    this.#submenuOpen = false;
    const built = this.#options.build(this.#host, () => {
      this.#close();
    });
    const focused = built.items.find((item) => item.id === focusId);
    const initial = isSelectableItem(built, focused)
      ? focused
      : built.items.find((item) => isSelectableItem(built, item));
    this.#selectedId = initial?.id;
    if (initial !== undefined) built.list.selectItem(initial.id);
    return built;
  }

  #select(id: string | undefined): void {
    if (id === undefined) return;
    this.#selectedId = id;
    this.#current.list.selectItem(id);
  }

  #scroll(delta: number): TuiMouseEventResult | undefined {
    if (delta === 0) return undefined;
    this.#select(steppedItemId(this.#current, this.#selectedId, delta < 0 ? -1 : 1));
    return { handled: true };
  }

  #pressRow(forwarded: TuiMouseEvent, row: number): TuiMouseEventResult | undefined {
    const selectedId = this.#selectedId;
    if (selectedId === undefined) return undefined;
    this.#current.list.selectItem(selectedId);
    const item = itemAtListRow(this.#current, selectedId, row);
    if (!isSelectableItem(this.#current, item)) return undefined;
    const result = this.#current.list.handleMouse(forwarded);
    if (result === undefined) return undefined;
    this.#selectedId = item.id;
    return result;
  }
}

export function createNestedSettingsView(options: NestedSettingsViewOptions): NestedSettingsView {
  return new NestedSettingsListView(options);
}
