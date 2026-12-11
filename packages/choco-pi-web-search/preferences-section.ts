import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Container,
  getKeybindings,
  Input,
  matchesKey,
  SelectList,
  truncateToWidth,
  type Focusable,
  type SettingItem,
} from "@earendil-works/pi-tui";
import { modelPickerSubmenu } from "../choco-pi-ui/extensions/zentui/model-picker.ts";
import {
  BUILTIN_SEARCH_PROVIDER_FAMILIES,
  formatSearchRouteTarget,
  parseSearchRouteTarget,
  retiredSearchFamilyReason,
  type SearchScope,
} from "./index.ts";
import {
  getAttemptTimeoutSeconds,
  getConfiguredPriorityEntries,
  getConfiguredSummaryModel,
  isSummaryEnabled,
  loadConfigForExtensionInit,
  saveConfig,
  type WebSearchConfig,
} from "./extension-config.ts";

export const WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.web-search-preferences-provider",
);

export type WebSearchSettingsChange = { kind: "update" } | { kind: "rebuild" };

export interface WebSearchPreferencesSection {
  id: "webSearch";
  label: "Web Search";
  buildItems: () => SettingItem[];
  handleChange: (id: string, newValue: string) => WebSearchSettingsChange;
}

export interface WebSearchPreferencesProvider {
  buildSections: (ctx: ExtensionContext) => WebSearchPreferencesSection[];
}

export interface WebSearchModelChoice {
  provider: string;
  id: string;
  label?: string;
  rank?: number;
}

export interface WebSearchPreferencesState {
  priority: string[];
  summaryEnabled: boolean;
  summaryModel: string;
  attemptTimeoutSeconds: number;
  allowBilledApiFallback: boolean;
}

export interface WebSearchPreferencesOptions {
  state: WebSearchPreferencesState;
  priorityChoices: readonly string[];
  summaryModelChoices: readonly WebSearchModelChoice[];
  save?: (updates: Partial<WebSearchConfig>, removeKeys?: readonly string[]) => Promise<void>;
  ctx?: { hasUI: boolean; ui: Pick<ExtensionContext["ui"], "notify"> };
  isActive?: () => boolean;
}

const SEARCH_MODEL_PROVIDERS = new Set(["openai", "openai-codex", "xai"]);

const PRIORITY_RESET_TOKEN = "__AUTO__";
const SUMMARY_MODEL_AUTO = "auto";
const MIN_ATTEMPT_TIMEOUT_SECONDS = 5;
const MAX_ATTEMPT_TIMEOUT_SECONDS = 120;

let writeQueue: Promise<void> = Promise.resolve();
let writeError: string | undefined;

export function surfaceWebSearchWriteError(
  ctx: Pick<ExtensionContext, "hasUI"> & { ui: Pick<ExtensionContext["ui"], "notify"> },
): void {
  if (!writeError || !ctx.hasUI) return;
  const message = writeError;
  writeError = undefined;
  ctx.ui.notify(message, "warning");
}

export async function waitForWebSearchPreferenceWrites(): Promise<void> {
  await writeQueue;
}

export function readWebSearchPreferencesState(
  config: WebSearchConfig = loadConfigForExtensionInit(),
): WebSearchPreferencesState {
  return {
    priority: getConfiguredPriorityEntries(config),
    summaryEnabled: isSummaryEnabled(config),
    summaryModel: getConfiguredSummaryModel(config) ?? SUMMARY_MODEL_AUTO,
    attemptTimeoutSeconds: getAttemptTimeoutSeconds(config),
    allowBilledApiFallback: config.allowBilledApiFallback === true,
  };
}

export function buildPriorityChoices(
  scope: SearchScope | undefined,
  availableModels: readonly WebSearchModelChoice[],
  currentPriority: readonly string[],
): string[] {
  const choices: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const parsed = parseSearchRouteTarget(value);
    if (!parsed) return;
    const formatted = formatSearchRouteTarget(parsed);
    const key = formatted.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    choices.push(formatted);
  };

  for (const entry of currentPriority) add(entry);
  for (const family of BUILTIN_SEARCH_PROVIDER_FAMILIES) {
    if (retiredSearchFamilyReason(family) === undefined) add(family);
  }
  add("openai-codex");
  for (const adapter of scope?.adapters.values() ?? []) add(adapter.family);

  const sortedModels = [...availableModels]
    .filter((model) => SEARCH_MODEL_PROVIDERS.has(model.provider.toLowerCase()))
    .sort((left, right) =>
      left.provider === right.provider
        ? left.id.localeCompare(right.id)
        : left.provider.localeCompare(right.provider),
    );
  for (const model of sortedModels) add(`${model.provider}/${model.id}`);
  return choices;
}

export function formatPrioritySummary(entries: readonly string[]): string {
  if (entries.length === 0) return "auto";
  const joined = entries.join(" -> ");
  return joined.length > 56 ? `${joined.slice(0, 53)}...` : joined;
}

function parsePriorityValue(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === PRIORITY_RESET_TOKEN || trimmed.toLowerCase() === "auto") {
    return [];
  }
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    const parsed = parseSearchRouteTarget(candidate);
    if (!parsed) return undefined;
    const formatted = formatSearchRouteTarget(parsed);
    const key = formatted.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(formatted);
  }
  return entries;
}

class PriorityPickerPanel extends Container implements Focusable {
  private readonly input = new Input({ prompt: "Add provider or provider/model: " });
  private readonly list: SelectList;
  private readonly onPick: (value: string) => void;
  private readonly onCancel: () => void;

  constructor(choices: readonly string[], onPick: (value: string) => void, onCancel: () => void) {
    super();
    this.onPick = onPick;
    this.onCancel = onCancel;
    const theme = getSelectListTheme();
    const items = choices.map((value) => ({ value, label: value }));
    this.list = new SelectList(items, 8, {
      ...theme,
      noMatch: () => theme.noMatch("  Press Enter to use typed provider/model"),
    });
    this.list.onSelect = (item) => {
      this.onPick(item.value);
    };
    this.list.onCancel = () => {
      this.onCancel();
    };
    this.input.focused = true;
    this.addChild(this.input);
    this.addChild(this.list);
  }

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(value: boolean) {
    this.input.focused = value;
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    if (keys.matches(data, "tui.select.cancel")) {
      this.onCancel();
      return;
    }
    if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
      this.list.handleInput(data);
      return;
    }
    if (keys.matches(data, "tui.select.confirm")) {
      const selected = this.list.getSelectedItem();
      if (selected) {
        this.onPick(selected.value);
        return;
      }
      const typed = this.input.getValue().trim();
      if (typed && parseSearchRouteTarget(typed)) {
        this.onPick(typed);
      }
      return;
    }
    const previous = this.input.getValue();
    this.input.handleInput(data);
    const filter = this.input.getValue();
    if (filter !== previous) this.list.setFilter(filter);
  }
}

const MOVE_UP_KEYS = new Set(["u", "U", "["]);
const MOVE_DOWN_KEYS = new Set(["d", "D", "]"]);
const ADD_KEYS = new Set(["a", "A"]);
const REMOVE_KEYS = new Set(["x", "X"]);
const RESET_KEYS = new Set(["r", "R"]);

class PriorityEditorSubmenu extends Container implements Focusable {
  private entries: string[];
  private readonly allChoices: readonly string[];
  private readonly finish: (value?: string) => void;
  private selectedIndex = 0;
  private picker: PriorityPickerPanel | null = null;
  private _focused = true;
  private dirty = false;

  constructor(
    initialEntries: readonly string[],
    allChoices: readonly string[],
    done: (value?: string) => void,
  ) {
    super();
    this.entries = [...initialEntries];
    this.allChoices = allChoices;
    let settled = false;
    this.finish = (value?: string) => {
      if (settled) return;
      settled = true;
      done(value);
    };
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    if (this.picker) this.picker.focused = value;
  }

  private totalRows(): number {
    return this.entries.length + 1;
  }

  private clampIndex(): void {
    const max = Math.max(0, this.totalRows() - 1);
    if (this.selectedIndex > max) this.selectedIndex = max;
    if (this.selectedIndex < 0) this.selectedIndex = 0;
  }

  private openPicker(): void {
    const existing = new Set(this.entries.map((entry) => entry.toLowerCase()));
    const remaining = this.allChoices.filter((choice) => !existing.has(choice.toLowerCase()));
    this.picker = new PriorityPickerPanel(
      remaining,
      (picked) => {
        const parsed = parseSearchRouteTarget(picked);
        if (parsed) {
          const formatted = formatSearchRouteTarget(parsed);
          if (!this.entries.some((entry) => entry.toLowerCase() === formatted.toLowerCase())) {
            this.entries.push(formatted);
            this.selectedIndex = this.entries.length - 1;
            this.dirty = true;
          }
        }
        this.picker = null;
      },
      () => {
        this.picker = null;
      },
    );
  }

  private moveSelected(delta: -1 | 1): void {
    if (this.selectedIndex >= this.entries.length) return;
    const target = this.selectedIndex + delta;
    if (target < 0 || target >= this.entries.length) return;
    const current = this.entries[this.selectedIndex];
    const swap = this.entries[target];
    if (current === undefined || swap === undefined) return;
    this.entries[this.selectedIndex] = swap;
    this.entries[target] = current;
    this.selectedIndex = target;
    this.dirty = true;
  }

  private removeSelected(): void {
    if (this.selectedIndex >= this.entries.length) return;
    this.entries.splice(this.selectedIndex, 1);
    this.dirty = true;
    this.clampIndex();
  }

  override render(width: number): string[] {
    if (this.picker) {
      return [
        truncateToWidth("Add search provider or provider/model (Esc to go back)", width),
        ...this.picker.render(width),
      ];
    }
    const lines: string[] = [
      truncateToWidth("Web search priority order (auto-fallback top to bottom):", width),
    ];
    if (this.entries.length === 0) {
      lines.push(truncateToWidth("  (auto: default provider order)", width));
    } else {
      for (let i = 0; i < this.entries.length; i++) {
        const prefix = i === this.selectedIndex ? "> " : "  ";
        lines.push(truncateToWidth(`${prefix}${i + 1}. ${this.entries[i]}`, width));
      }
    }
    const addPrefix = this.selectedIndex === this.entries.length ? "> " : "  ";
    lines.push(truncateToWidth(`${addPrefix}+ Add provider or provider/model`, width));
    lines.push(
      truncateToWidth(
        "  Keys: a/Enter add · u/d or [/] reorder · x/Backspace remove · r reset auto · Esc save",
        width,
      ),
    );
    return lines;
  }

  private serializedEntries(): string {
    return this.entries.length === 0 ? PRIORITY_RESET_TOKEN : this.entries.join(", ");
  }

  private closeEditor(): void {
    if (this.dirty) this.finish(this.serializedEntries());
    else this.finish();
  }

  private moveCursor(delta: -1 | 1): void {
    this.selectedIndex = (this.selectedIndex + delta + this.totalRows()) % this.totalRows();
  }

  private confirmSelection(): void {
    if (this.selectedIndex === this.entries.length) this.openPicker();
    else this.finish(this.serializedEntries());
  }

  private resetToAuto(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
    this.selectedIndex = 0;
    this.dirty = true;
  }

  private keyBindings(): ReadonlyArray<readonly [(data: string) => boolean, () => void]> {
    const keys = getKeybindings();
    return [
      [
        (data) => keys.matches(data, "tui.select.cancel"),
        () => {
          this.closeEditor();
        },
      ],
      [
        (data) => matchesKey(data, "shift+up") || MOVE_UP_KEYS.has(data),
        () => {
          this.moveSelected(-1);
        },
      ],
      [
        (data) => matchesKey(data, "shift+down") || MOVE_DOWN_KEYS.has(data),
        () => {
          this.moveSelected(1);
        },
      ],
      [
        (data) => keys.matches(data, "tui.select.up"),
        () => {
          this.moveCursor(-1);
        },
      ],
      [
        (data) => keys.matches(data, "tui.select.down"),
        () => {
          this.moveCursor(1);
        },
      ],
      [
        (data) => ADD_KEYS.has(data),
        () => {
          this.openPicker();
        },
      ],
      [
        (data) => keys.matches(data, "tui.select.confirm"),
        () => {
          this.confirmSelection();
        },
      ],
      [
        (data) =>
          REMOVE_KEYS.has(data) || matchesKey(data, "backspace") || matchesKey(data, "delete"),
        () => {
          this.removeSelected();
        },
      ],
      [
        (data) => RESET_KEYS.has(data),
        () => {
          this.resetToAuto();
        },
      ],
    ];
  }

  handleInput(data: string): void {
    if (this.picker) {
      this.picker.handleInput(data);
      return;
    }
    const binding = this.keyBindings().find(([matches]) => matches(data));
    binding?.[1]();
  }
}

function buildSummaryModelSubmenu(
  choices: readonly WebSearchModelChoice[],
  current: string,
): NonNullable<SettingItem["submenu"]> {
  const basePicker = modelPickerSubmenu({
    choices: [{ provider: "auto", id: "default" }, ...choices],
    onPick: () => {},
  });
  return (_currentValue, done) => {
    const normalizedCurrent = current === SUMMARY_MODEL_AUTO ? "auto/default" : current;
    const component = basePicker(normalizedCurrent, (picked) => {
      if (picked === undefined) {
        done();
        return;
      }
      done(picked === "auto/default" ? SUMMARY_MODEL_AUTO : picked);
    });
    return component;
  };
}

interface PreferencesStore {
  current(): WebSearchPreferencesState;
  commit(
    next: WebSearchPreferencesState,
    updates: Partial<WebSearchConfig>,
    removeKeys?: readonly string[],
  ): WebSearchSettingsChange;
}

type PreferenceChangeHandler = (newValue: string) => WebSearchSettingsChange;

function rebuildSettings(): WebSearchSettingsChange {
  return { kind: "rebuild" };
}

function copyPreferencesState(
  target: WebSearchPreferencesState,
  source: WebSearchPreferencesState,
): void {
  target.priority = [...source.priority];
  target.summaryEnabled = source.summaryEnabled;
  target.summaryModel = source.summaryModel;
  target.attemptTimeoutSeconds = source.attemptTimeoutSeconds;
  target.allowBilledApiFallback = source.allowBilledApiFallback;
}

function createPreferencesStore(options: WebSearchPreferencesOptions): PreferencesStore {
  const persist = options.save ?? saveConfig;
  let state: WebSearchPreferencesState = {
    ...options.state,
    priority: [...options.state.priority],
  };
  const restore = (previous: WebSearchPreferencesState): void => {
    state = previous;
    copyPreferencesState(options.state, previous);
    if ((!options.isActive || options.isActive()) && options.ctx?.hasUI) {
      surfaceWebSearchWriteError(options.ctx);
    }
  };
  return {
    current: () => state,
    commit(next, updates, removeKeys) {
      const previous = { ...state, priority: [...state.priority] };
      state = next;
      copyPreferencesState(options.state, next);
      writeQueue = writeQueue
        .then(() => persist(updates, removeKeys))
        .catch((cause: unknown) => {
          writeError = `Could not save web search settings: ${cause instanceof Error ? cause.message : String(cause)}`;
          restore(previous);
        });
      return rebuildSettings();
    },
  };
}

function parseOnOff(value: string): boolean | undefined {
  if (value === "on") return true;
  if (value === "off") return false;
  return undefined;
}

function parseAttemptTimeoutSeconds(value: string): number | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  return Number.isSafeInteger(seconds) &&
    seconds >= MIN_ATTEMPT_TIMEOUT_SECONDS &&
    seconds <= MAX_ATTEMPT_TIMEOUT_SECONDS
    ? seconds
    : undefined;
}

function priorityItem(store: PreferencesStore, options: WebSearchPreferencesOptions): SettingItem {
  return {
    id: "webSearch.priority",
    label: "Search priority",
    description:
      "Ordered providers or provider/model entries tried top-to-bottom with automatic fallback.",
    currentValue: formatPrioritySummary(store.current().priority),
    submenu: (_current, done) =>
      new PriorityEditorSubmenu(store.current().priority, options.priorityChoices, done),
  };
}

function attemptTimeoutItem(state: WebSearchPreferencesState): SettingItem {
  return {
    id: "webSearch.attemptTimeoutSeconds",
    label: "Attempt timeout (s)",
    description: `Per-provider timeout in seconds (${MIN_ATTEMPT_TIMEOUT_SECONDS}-${MAX_ATTEMPT_TIMEOUT_SECONDS}) before falling back.`,
    currentValue: String(state.attemptTimeoutSeconds),
    submenu: (current, done) => {
      const input = new Input({
        prompt: `Timeout (${MIN_ATTEMPT_TIMEOUT_SECONDS}-${MAX_ATTEMPT_TIMEOUT_SECONDS}s): `,
      });
      input.setValue(current);
      input.onSubmit = (value) => {
        const seconds = parseAttemptTimeoutSeconds(value);
        if (seconds !== undefined) done(String(seconds));
      };
      input.onEscape = () => {
        done();
      };
      return input;
    },
  };
}

function buildPreferenceItems(
  store: PreferencesStore,
  options: WebSearchPreferencesOptions,
): SettingItem[] {
  const state = store.current();
  return [
    priorityItem(store, options),
    {
      id: "webSearch.summary",
      label: "Summarize results",
      description:
        "Return a concise summary by default; full raw results stay stored for get_search_content.",
      currentValue: state.summaryEnabled ? "on" : "off",
      values: ["off", "on"],
    },
    {
      id: "webSearch.summaryModel",
      label: "Summary model",
      description: "Model used to summarize web_search results (auto picks a fast model).",
      currentValue: state.summaryModel,
      submenu: buildSummaryModelSubmenu(options.summaryModelChoices, state.summaryModel),
    },
    attemptTimeoutItem(state),
    {
      id: "webSearch.allowBilledApiFallback",
      label: "Billed API fallback (auto)",
      description:
        "In unconfigured auto mode, allow falling back from a subscription to a billed API.",
      currentValue: state.allowBilledApiFallback ? "on" : "off",
      values: ["off", "on"],
    },
  ];
}

function changePriority(
  store: PreferencesStore,
  options: WebSearchPreferencesOptions,
  newValue: string,
): WebSearchSettingsChange {
  const parsed = parsePriorityValue(newValue);
  if (parsed === undefined) {
    if (options.ctx?.hasUI) options.ctx.ui.notify("Invalid web search priority", "warning");
    return rebuildSettings();
  }
  const next = { ...store.current(), priority: parsed };
  if (parsed.length === 0) return store.commit(next, {}, ["priority", "searchRouting"]);
  return store.commit(next, { priority: parsed }, ["searchRouting"]);
}

function changeSummaryModel(store: PreferencesStore, newValue: string): WebSearchSettingsChange {
  const trimmed = newValue.trim();
  if (!trimmed || trimmed === SUMMARY_MODEL_AUTO) {
    return store.commit({ ...store.current(), summaryModel: SUMMARY_MODEL_AUTO }, {}, [
      "summaryModel",
    ]);
  }
  return store.commit({ ...store.current(), summaryModel: trimmed }, { summaryModel: trimmed });
}

function preferenceChangeHandlers(
  store: PreferencesStore,
  options: WebSearchPreferencesOptions,
): ReadonlyMap<string, PreferenceChangeHandler> {
  return new Map<string, PreferenceChangeHandler>([
    ["webSearch.priority", (newValue) => changePriority(store, options, newValue)],
    [
      "webSearch.summary",
      (newValue) => {
        const enabled = parseOnOff(newValue);
        if (enabled === undefined) return rebuildSettings();
        const next = { ...store.current(), summaryEnabled: enabled };
        return store.commit(next, { summary: { enabled } }, ["workflow"]);
      },
    ],
    ["webSearch.summaryModel", (newValue) => changeSummaryModel(store, newValue)],
    [
      "webSearch.attemptTimeoutSeconds",
      (newValue) => {
        const seconds = parseAttemptTimeoutSeconds(newValue);
        if (seconds === undefined) return rebuildSettings();
        const next = { ...store.current(), attemptTimeoutSeconds: seconds };
        return store.commit(next, { attemptTimeoutMs: seconds * 1000 });
      },
    ],
    [
      "webSearch.allowBilledApiFallback",
      (newValue) => {
        const allowed = parseOnOff(newValue);
        if (allowed === undefined) return rebuildSettings();
        const next = { ...store.current(), allowBilledApiFallback: allowed };
        return store.commit(next, { allowBilledApiFallback: allowed });
      },
    ],
  ]);
}

export function buildWebSearchPreferencesSection(
  options: WebSearchPreferencesOptions,
): WebSearchPreferencesSection {
  const store = createPreferencesStore(options);
  const handlers = preferenceChangeHandlers(store, options);
  return {
    id: "webSearch",
    label: "Web Search",
    buildItems: () => buildPreferenceItems(store, options),
    handleChange: (id, newValue) => handlers.get(id)?.(newValue) ?? rebuildSettings(),
  };
}

export function registerWebSearchPreferencesProvider(
  scope: SearchScope,
  isActive: () => boolean,
): (() => void) | undefined {
  const registeredDescriptor = () =>
    Object.getOwnPropertyDescriptor(globalThis, WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL);
  if (registeredDescriptor()?.value !== undefined) return undefined;
  const provider: WebSearchPreferencesProvider = {
    buildSections: (ctx) => {
      if (!isActive()) return [];
      surfaceWebSearchWriteError(ctx);
      const state = readWebSearchPreferencesState();
      let availableModels: WebSearchModelChoice[] = [];
      try {
        availableModels = ctx.modelRegistry.getAvailable().map((model) => ({
          provider: model.provider,
          id: model.id,
          label: model.label,
          rank: model.rank,
        }));
      } catch {
        availableModels = [];
      }
      const priorityChoices = buildPriorityChoices(scope, availableModels, state.priority);
      return [
        buildWebSearchPreferencesSection({
          state,
          priorityChoices,
          summaryModelChoices: availableModels,
          ctx,
          isActive,
        }),
      ];
    },
  };
  Object.defineProperty(globalThis, WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL, {
    configurable: true,
    writable: true,
    value: provider,
  });
  return () => {
    if (registeredDescriptor()?.value === provider) {
      Reflect.deleteProperty(globalThis, WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL);
    }
  };
}
