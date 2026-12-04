import {
  type ExtensionContext,
  getSettingsListTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth } from "@earendil-works/pi-tui";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { CodexConversionConfig } from "../../adapter/activation/config.ts";
import type {
  CodexConversionConfigScope,
  CodexConversionConfigUpdate,
} from "../../adapter/activation/config-store.ts";
import { withLiveCtx } from "../../extension/live-context.ts";
import { handleAboutTabInput, renderAboutTab } from "./about-tab.ts";
import { openCodexConfigInExternalEditor } from "./config-editor.ts";
import { buildConfigSettings, type ConfigSetting, executionModeSetting } from "./config-items.ts";
import { SETTINGS_TABS, type SettingsTab } from "./tabs.ts";
import { createUsageTab, type UsageTabOptions } from "./usage-tab.ts";

export interface CodexSettingsScreenOptions extends UsageTabOptions {
  initialConfig: CodexConversionConfig;
  onChange: (update: CodexConversionConfigUpdate) => Promise<boolean>;
  onProjectCacheKeepalive: (enabled: boolean) => Promise<CodexConversionConfig | undefined>;
  onExternalEdit: () => CodexConversionConfig | undefined;
  initialTab?: SettingsTab | undefined;
  configScope: {
    current: () => CodexConversionConfigScope;
    canUseFolder: boolean;
    path: () => string;
    reload: () => CodexConversionConfig;
    set: (scope: CodexConversionConfigScope) => Promise<CodexConversionConfig | undefined>;
  };
}

type SettingsScreenTui = Parameters<Parameters<ExtensionContext["ui"]["custom"]>[0]>[0];
type UsageTab = ReturnType<typeof createUsageTab>;

function configScopeLabel(scope: CodexConversionConfigScope): "Project" | "Defaults" {
  return scope === "folder" ? "Project" : "Defaults";
}

function nextSettingsTab(activeTab: SettingsTab): SettingsTab {
  const currentIndex = SETTINGS_TABS.findIndex(({ id }) => id === activeTab);
  return SETTINGS_TABS[(currentIndex + 1) % SETTINGS_TABS.length]?.id ?? "adapter";
}

function showsSettingsList(tab: SettingsTab): boolean {
  return tab !== "usage" && tab !== "about";
}

function configScopeSetting(options: CodexSettingsScreenOptions): ConfigSetting {
  return {
    item: {
      id: "configScope",
      label: "Settings",
      currentValue: configScopeLabel(options.configScope.current()),
      values: options.configScope.canUseFolder ? ["Defaults", "Project"] : ["Defaults"],
    },
  };
}

function screenSettings(
  activeTab: SettingsTab,
  draft: CodexConversionConfig,
  theme: Theme,
  options: CodexSettingsScreenOptions,
): ConfigSetting[] {
  return [
    configScopeSetting(options),
    ...(activeTab === "adapter" ? [executionModeSetting(draft)] : []),
    ...buildConfigSettings(activeTab, draft, theme, options.configScope.path()),
  ];
}

class CodexSettingsScreen {
  readonly #ctx: ExtensionContext;
  readonly #options: CodexSettingsScreenOptions;
  readonly #tui: SettingsScreenTui;
  readonly #theme: Theme;
  readonly #close: () => void;
  readonly #usageTab: UsageTab;
  #draft: CodexConversionConfig;
  #activeTab: SettingsTab;
  #settingsList: SettingsList;
  #closed = false;

  constructor(
    ctx: ExtensionContext,
    options: CodexSettingsScreenOptions,
    tui: SettingsScreenTui,
    theme: Theme,
    close: () => void,
  ) {
    this.#ctx = ctx;
    this.#options = options;
    this.#tui = tui;
    this.#theme = theme;
    this.#close = () => {
      this.#closed = true;
      close();
    };
    this.#draft = options.initialConfig;
    this.#activeTab = options.initialTab ?? "adapter";
    this.#usageTab = createUsageTab(ctx, options, () => {
      tui.requestRender();
    });
    this.#settingsList = this.#createSettingsList();
    if (this.#activeTab === "usage") this.#usageTab.ensureLoaded();
  }

  render(width: number): string[] {
    const theme = this.#theme;
    const footer = showsSettingsList(this.#activeTab)
      ? this.#settingsLines(width)
      : [theme.fg("dim", formatFooter(this.#activeTab))];
    return [
      rule(width, theme, "accent"),
      formatTabs(this.#activeTab, theme),
      rule(width, theme, "borderMuted"),
      ...(this.#activeTab === "usage" ? this.#usageTab.render(theme) : []),
      ...(this.#activeTab === "about" ? renderAboutTab(theme) : []),
      "",
      ...footer,
      rule(width, theme, "accent"),
    ].map((line) => truncateToWidth(line, width, ""));
  }

  invalidate(): void {
    this.#settingsList.invalidate();
  }

  handleInput(data: string): void {
    if (data === "\t") {
      this.#activateTab(nextSettingsTab(this.#activeTab));
      return;
    }
    if (this.#activeTab === "about" && handleAboutTabInput(data, this.#ctx)) return;
    if (this.#activeTab === "usage" && this.#usageTab.handleInput(data)) return;
    this.#settingsList.handleInput(data);
    this.#tui.requestRender();
  }

  #settingsLines(width: number): string[] {
    const lines = withConfigScopeDetails(
      this.#settingsList.render(width),
      this.#theme,
      this.#options.configScope.current(),
    );
    return withSettingsFooter(lines, this.#theme);
  }

  #settings(): ConfigSetting[] {
    return screenSettings(this.#activeTab, this.#draft, this.#theme, this.#options);
  }

  #createSettingsList(): SettingsList {
    const list = new SettingsList(
      this.#settings().map(({ item }) => item),
      8,
      getSettingsListTheme(),
      (id, value) => {
        this.#handleChange(list, id, value);
      },
      () => {
        this.#close();
      },
    );
    return list;
  }

  #activateTab(tab: SettingsTab): void {
    this.#activeTab = tab;
    this.#settingsList = this.#createSettingsList();
    if (tab === "usage") this.#usageTab.ensureLoaded();
    this.#tui.requestRender();
  }

  #handleChange(list: SettingsList, id: string, value: string): void {
    const definition = this.#settings().find(({ item }) => item.id === id);
    if (definition?.action === "edit-config") {
      void this.#runEditConfig();
      return;
    }
    if (definition?.action === "project-cache-keepalive") {
      this.#applyProjectCacheKeepalive(list, definition, value === "on");
      return;
    }
    if (id === "configScope") {
      this.#applyConfigScope(list, id, value);
      return;
    }
    if (definition?.update) this.#applyUpdate(list, definition, value);
  }

  #refreshValues(list: SettingsList): void {
    for (const { item } of this.#settings()) list.updateValue(item.id, item.currentValue);
  }

  #afterCommit<Value>(pending: Promise<Value>, settle: (value: Value | undefined) => void): void {
    void pending
      .catch((cause: unknown) => {
        const message = errorMessage(cause);
        withLiveCtx(() => {
          this.#ctx.ui.notify(`Codex settings were not saved: ${message}`, "error");
        });
        return undefined;
      })
      .then((value) => {
        if (this.#closed) return;
        settle(value);
        this.#tui.requestRender(true);
      });
  }

  #revertRow(list: SettingsList, id: string, previousValue: string): void {
    if (list === this.#settingsList) list.updateValue(id, previousValue);
  }

  #applyProjectCacheKeepalive(list: SettingsList, definition: ConfigSetting, enabled: boolean) {
    const { id, currentValue } = definition.item;
    this.#afterCommit(this.#options.onProjectCacheKeepalive(enabled), (nextDraft) => {
      if (!nextDraft) {
        this.#revertRow(list, id, currentValue);
        return;
      }
      this.#draft = nextDraft;
      this.#refreshValues(this.#settingsList);
    });
    this.#tui.requestRender();
  }

  #applyConfigScope(list: SettingsList, id: string, value: string): void {
    const previousValue = configScopeLabel(this.#options.configScope.current());
    const scope = value === "Project" ? "folder" : "global";
    this.#afterCommit(this.#options.configScope.set(scope), (nextDraft) => {
      if (!nextDraft) {
        this.#revertRow(list, id, previousValue);
        return;
      }
      this.#draft = nextDraft;
      this.#settingsList = this.#createSettingsList();
    });
    this.#tui.requestRender();
  }

  #applyUpdate(list: SettingsList, definition: ConfigSetting, value: string): void {
    const apply = definition.update;
    if (!apply) return;
    const { id, currentValue } = definition.item;
    const update: CodexConversionConfigUpdate = (config) => apply(value, config);
    this.#afterCommit(this.#options.onChange(update), (committed) => {
      if (committed !== true) {
        this.#revertRow(list, id, currentValue);
        return;
      }
      this.#draft = this.#options.configScope.reload();
      this.#refreshValues(this.#settingsList);
    });
    this.#tui.requestRender();
  }

  async #runEditConfig(): Promise<void> {
    const tui = this.#tui;
    const result = await openCodexConfigInExternalEditor(
      this.#options.configScope.path(),
      this.#options.configScope.current(),
      () => {
        tui.stop();
      },
      () => {
        tui.start();
      },
      (full) => {
        tui.requestRender(full);
      },
    );
    if (this.#closed) return;
    if (!result.ok) {
      withLiveCtx(() => {
        this.#ctx.ui.notify(result.error, "warning");
      });
      return;
    }
    const nextDraft = this.#options.onExternalEdit();
    if (nextDraft) {
      this.#draft = nextDraft;
      this.#settingsList = this.#createSettingsList();
    }
    tui.requestRender(true);
  }
}

export async function openCodexSettingsScreen(
  ctx: ExtensionContext,
  options: CodexSettingsScreenOptions,
): Promise<void> {
  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    const screen = new CodexSettingsScreen(ctx, options, tui, theme, () => {
      done(undefined);
    });
    return {
      render: (width: number) => screen.render(width),
      invalidate: () => {
        screen.invalidate();
      },
      handleInput: (data: string) => {
        screen.handleInput(data);
      },
    };
  });
}

function rule(width: number, theme: Theme, color: "accent" | "borderMuted"): string {
  return theme.fg(color, "─".repeat(Math.max(0, width)));
}

function formatTabs(activeTab: SettingsTab, theme: Theme): string {
  return `  ${SETTINGS_TABS.map(({ id, label }) => (id === activeTab ? theme.bold(label) : theme.fg("dim", label))).join(`  ${theme.fg("dim", "/")}  `)}`;
}

function formatFooter(activeTab: SettingsTab): string {
  if (activeTab === "usage") return "  Tab to switch sections · R to refresh · Ctrl+R to use reset";
  if (activeTab === "about")
    return "  Tab to switch sections · G/C/D/I to open links · Esc to close";
  return "  Tab to switch sections · Esc to close";
}

function withSettingsFooter(lines: readonly string[], theme: Theme): string[] {
  const next = [...lines];
  for (let index = next.length - 1; index >= 0; index -= 1) {
    if (next[index]?.includes("Enter/Space")) {
      next[index] = theme.fg(
        "dim",
        "  Enter/Space to change · Esc to close · Tab to switch sections",
      );
      break;
    }
  }
  return next;
}

function withConfigScopeDetails(
  lines: readonly string[],
  theme: Theme,
  scope: CodexConversionConfigScope,
): string[] {
  const next = [...lines];
  const scopeIndex = next.findIndex((line) => line.includes("Settings"));
  if (scopeIndex < 0) return next;
  const detail =
    scope === "folder"
      ? "Changes here update this project only and leave global defaults unchanged."
      : "Changes here update global defaults. Projects with their own .pi/choco-pi-codex.json keep their settings.";
  next.splice(scopeIndex + 1, 0, theme.fg("dim", `  ${detail}`));
  return next;
}
