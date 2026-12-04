import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { isString, type RuntimeValue } from "../runtime-values.ts";
import { STATS_SECTION_ROWS } from "../stats/format.ts";

export type StatusTabId = "status" | "context" | "usage" | "preferences" | "stats";
export type TextTabId = "status" | "context" | "usage" | "stats";

export const STATUS_TABS: ReadonlyArray<{ id: StatusTabId; title: string }> = [
  { id: "status", title: "Status" },
  { id: "context", title: "Context" },
  { id: "usage", title: "Usage" },
  { id: "preferences", title: "Preferences" },
  { id: "stats", title: "Statistics" },
];

export const TAB_PADDING = 2;
export const TEXT_PADDING = 1;

export function statusTabAt(row: string, x: number): StatusTabId | undefined {
  const text = stripVTControlCharacters(row);
  for (const tab of STATUS_TABS) {
    const title = stripVTControlCharacters(tab.title);
    const at = text.indexOf(title);
    if (title.length === 0 || at < 0) continue;
    const start = visibleWidth(text.slice(0, at));
    if (x >= start - TAB_PADDING && x < start + visibleWidth(title) + TAB_PADDING) return tab.id;
  }
  return undefined;
}

export const USAGE_REFRESH_MS = 3 * 60_000;

const AUTO_REFRESH_TABS: ReadonlySet<TextTabId> = new Set<TextTabId>(["usage"]);

const EXPANDABLE_TABS: ReadonlySet<StatusTabId> = new Set<StatusTabId>([
  "status",
  "context",
  "stats",
]);

export function isExpandableTab(id: StatusTabId): boolean {
  return EXPANDABLE_TABS.has(id);
}

export const STATS_VIEWPORT_ROWS = STATS_SECTION_ROWS;
const STATS_CHROME_ROWS = 10;
const STATS_MIN_VIEWPORT_ROWS = 5;

export function statsViewportRows(terminalRows: number, chromeRows = 2): number {
  return Math.max(
    STATS_MIN_VIEWPORT_ROWS,
    Math.min(
      STATS_VIEWPORT_ROWS,
      Math.floor(terminalRows) - STATS_CHROME_ROWS - Math.max(0, chromeRows - 2),
    ),
  );
}

export function clampScrollTop(top: number, total: number, height: number): number {
  return Math.max(0, Math.min(top, total - height));
}

export type TabController = {
  activate: (id: TextTabId, expanded?: boolean, variant?: string) => void;
  invalidate: () => void;
  dispose: () => void;
};

export type TabBody = string | ((width: number) => string);
export type TabLoad = TabBody | Promise<TabBody> | { body: string; refresh: Promise<() => string> };

export function renderTabBody(body: TabBody, width: number): string {
  return isString(body) ? body : body(width);
}

type TabControllerOptions = {
  load: (id: TextTabId, expanded: boolean, variant: string) => TabLoad;
  paint: (body: TabBody, view: { preserveScroll: boolean }) => void;
  loading: () => string;
  failure: (id: TextTabId, message: string) => string;
  intervalMs?: number;
};

type TabCore = {
  options: TabControllerOptions;
  cache: Map<string, TabBody>;
  intervalMs: number;
  active: TextTabId | undefined;
  activeExpanded: boolean;
  activeVariant: string;
  token: number;
  generation: number;
  timer: ReturnType<typeof setInterval> | undefined;
};

type TabAccept = (body: TabBody, preserveScroll?: boolean) => void;

function viewKey(id: TextTabId, expanded: boolean, variant: string): string {
  return `${id}:${expanded ? "all" : ""}:${variant}`;
}

function deliverTabLoad(
  load: TabLoad,
  accept: TabAccept,
  fail: (error: RuntimeValue) => void,
  stillOwned: () => boolean,
): void {
  if (isString(load)) {
    accept(load);
    return;
  }
  if ("body" in load) {
    accept(load.body);
    void load.refresh
      .then((render) => {
        if (!stillOwned()) return;
        accept(render(), true);
      })
      .catch(fail);
    return;
  }
  if ("then" in load) {
    void load.then(accept).catch(fail);
    return;
  }
  accept(load);
}

function queryTab(
  core: TabCore,
  id: TextTabId,
  expanded: boolean,
  variant: string,
  background: boolean,
): void {
  const current = ++core.token;
  const currentGeneration = core.generation;
  const owns = (): boolean =>
    current === core.token &&
    core.active === id &&
    core.activeExpanded === expanded &&
    core.activeVariant === variant;
  const accept: TabAccept = (body, preserveScroll = background) => {
    if (currentGeneration !== core.generation) return;
    core.cache.set(viewKey(id, expanded, variant), body);
    if (owns()) core.options.paint(body, { preserveScroll });
  };
  const fail = (error: RuntimeValue): void => {
    if (!owns()) return;
    if (core.cache.has(viewKey(id, expanded, variant))) return;
    const message = errorMessage(error);
    core.options.paint(core.options.failure(id, message), {
      preserveScroll: background,
    });
  };
  try {
    deliverTabLoad(
      core.options.load(id, expanded, variant),
      accept,
      fail,
      () => currentGeneration === core.generation && owns(),
    );
  } catch (error) {
    fail(error);
  }
}

function restartTabTimer(core: TabCore): void {
  if (core.timer !== undefined) clearInterval(core.timer);
  core.timer = setInterval(() => {
    if (core.active !== undefined && AUTO_REFRESH_TABS.has(core.active))
      queryTab(core, core.active, core.activeExpanded, core.activeVariant, true);
  }, core.intervalMs);
  core.timer.unref?.();
}

export function createTabController(options: TabControllerOptions): TabController {
  const core: TabCore = {
    options,
    cache: new Map(),
    intervalMs: options.intervalMs ?? USAGE_REFRESH_MS,
    active: undefined,
    activeExpanded: false,
    activeVariant: "",
    token: 0,
    generation: 0,
    timer: undefined,
  };
  return {
    activate: (id: TextTabId, expanded = false, variant = "") => {
      core.active = id;
      core.activeExpanded = expanded;
      core.activeVariant = variant;
      options.paint(core.cache.get(viewKey(id, expanded, variant)) ?? options.loading(), {
        preserveScroll: false,
      });
      restartTabTimer(core);
      queryTab(core, id, expanded, variant, false);
    },
    invalidate: () => {
      core.cache.clear();
      core.generation++;
      core.token++;
      if (core.active === undefined) return;
      options.paint(options.loading(), { preserveScroll: true });
      queryTab(core, core.active, core.activeExpanded, core.activeVariant, true);
    },
    dispose: () => {
      if (core.timer !== undefined) clearInterval(core.timer);
      core.timer = undefined;
      core.generation++;
      core.token++;
    },
  };
}
