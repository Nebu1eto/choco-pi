import { readFile } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import { parseJsonValue } from "@choco-pi/shared/json";
import type { SettingsValue } from "@choco-pi/shared/agent-settings";
import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  DEFAULT_CODEX_CONVERSION_CONFIG,
  type CodexConversionConfig,
} from "../../adapter/activation/config.ts";
import {
  describeGlobalCodexConversionSettings,
  getProjectCodexConversionConfigPath,
  hasFolderCodexConversionConfig,
  readCodexConversionConfig,
  readGlobalCodexConversionSection,
  readLayeredCodexConversionConfig,
  refreshCodexConversionConfig,
  replaceGlobalCodexConversionSection,
  setProjectCodexCacheKeepalive,
  writeProjectCodexConversionText,
  type CodexConversionConfigScope,
  type CodexConversionConfigUpdate,
} from "../../adapter/activation/config-store.ts";
import {
  captureSessionOwner,
  ownsSession,
  type SessionOwner,
  withLiveCtx,
} from "../../extension/live-context.ts";
import { buildConfigSettings, type ConfigSetting, executionModeSetting } from "./config-items.ts";

export const CODEX_PREFERENCES_PROVIDER_SYMBOL = Symbol.for("choco-pi.codex-preferences-provider");
export const CODEX_SECTION_ID = "codex";
export const CODEX_OUTCOME_PREFIX = "codex:";
export const CODEX_EDIT_CONFIG_OUTCOME = `${CODEX_OUTCOME_PREFIX}edit-config`;

const OPEN_LABEL = "Open";

export type CodexSectionChange =
  | { kind: "update" }
  | { kind: "rebuild" }
  | { kind: "outcome"; outcome: string };

export interface CodexPreferencesSection {
  id: string;
  label: string;
  buildItems: () => SettingItem[];
  handleChange: (id: string, newValue: string) => CodexSectionChange;
}

export interface CodexPreferencesProvider {
  buildSections: (ctx: ExtensionContext) => CodexPreferencesSection[];
  runOutcome: (
    outcome: string,
    ctx: ExtensionContext,
  ) => Promise<{ section?: string; focusId?: string } | undefined>;
}

export interface CodexPreferencesDeps {
  effectiveConfig: (ctx: ExtensionContext) => CodexConversionConfig;
  saveAndApply: (
    ctx: ExtensionContext,
    scope: CodexConversionConfigScope,
    update: CodexConversionConfigUpdate,
  ) => Promise<boolean>;
  applyEffectiveConfig: (ctx: ExtensionContext, previousConfig: CodexConversionConfig) => void;
  getRunningConfig: () => CodexConversionConfig;
}

const SCREEN_HEADER_ROW_IDS: ReadonlySet<string> = new Set([
  "transportHeader",
  "compactionHeader",
  "diagnosticsHeader",
  "activateOnlyHeader",
]);

function withInPlaceEditor(setting: ConfigSetting, path: string): ConfigSetting {
  return {
    ...setting,
    item: {
      ...setting.item,
      description: `Edit ${path} as JSON.`,
      currentValue: OPEN_LABEL,
      values: [OPEN_LABEL],
    },
  };
}

function preferencesScope(ctx: ExtensionContext): CodexConversionConfigScope {
  return hasFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted()) ? "folder" : "global";
}

function readScopeDraft(
  ctx: ExtensionContext,
  deps: CodexPreferencesDeps,
  scope: CodexConversionConfigScope,
): CodexConversionConfig {
  const selected =
    scope === "folder"
      ? readLayeredCodexConversionConfig({ cwd: ctx.cwd, projectTrusted: true })
      : readCodexConversionConfig();
  return {
    ...selected,
    openai: {
      ...selected.openai,
      cacheKeepalive: deps.effectiveConfig(ctx).openai.cacheKeepalive,
    },
  };
}

function withCacheKeepalive(enabled: boolean): CodexConversionConfigUpdate {
  return (config) => ({ ...config, openai: { ...config.openai, cacheKeepalive: enabled } });
}

async function saveProjectCacheKeepalive(
  ctx: ExtensionContext,
  deps: CodexPreferencesDeps,
  enabled: boolean,
): Promise<boolean> {
  const owner = captureSessionOwner(ctx);
  const result = await setProjectCodexCacheKeepalive(ctx.cwd, ctx.isProjectTrusted(), enabled);
  if (!ownsSession(owner)) return false;
  if (!result.ok) {
    ctx.ui.notify(`Failed to save project cache keepalive: ${result.error}`, "error");
    return false;
  }
  deps.applyEffectiveConfig(ctx, deps.getRunningConfig());
  return true;
}

function reportUnsavedChange(ctx: ExtensionContext, message: string): void {
  withLiveCtx(() => {
    ctx.ui.notify(`Codex settings were not saved: ${message}`, "error");
  });
}

export function buildCodexPreferencesSections(
  ctx: ExtensionContext,
  deps: CodexPreferencesDeps,
): CodexPreferencesSection[] {
  const scope = preferencesScope(ctx);
  const pending = new Set<CodexConversionConfigUpdate>();
  void refreshCodexConversionConfig();

  const scopePath = (): string =>
    scope === "folder"
      ? getProjectCodexConversionConfigPath(ctx.cwd)
      : describeGlobalCodexConversionSettings();

  const readDraft = (): CodexConversionConfig =>
    [...pending].reduce((config, update) => update(config), readScopeDraft(ctx, deps, scope));

  const trackPending = (update: CodexConversionConfigUpdate, saved: Promise<boolean>): void => {
    pending.add(update);
    void saved.then(
      () => pending.delete(update),
      (cause: unknown) => {
        pending.delete(update);
        reportUnsavedChange(ctx, errorMessage(cause));
      },
    );
  };

  const buildSettings = (draft: CodexConversionConfig): ConfigSetting[] => {
    const theme = ctx.ui.theme;
    return [
      executionModeSetting(draft),
      ...buildConfigSettings("adapter", draft, theme, scopePath()).map((setting) =>
        setting.action === "edit-config" ? withInPlaceEditor(setting, scopePath()) : setting,
      ),
      ...buildConfigSettings("tools", draft, theme, scopePath()),
      ...buildConfigSettings("openai", draft, theme, scopePath()),
      ...buildConfigSettings("display", draft, theme, scopePath()),
    ];
  };

  const handleChange = (id: string, newValue: string): CodexSectionChange => {
    const definition = buildSettings(readDraft()).find(({ item }) => item.id === id);
    if (definition?.action === "edit-config") {
      return { kind: "outcome", outcome: CODEX_EDIT_CONFIG_OUTCOME };
    }
    if (definition?.action === "project-cache-keepalive") {
      const enabled = newValue === "on";
      trackPending(withCacheKeepalive(enabled), saveProjectCacheKeepalive(ctx, deps, enabled));
      return { kind: "rebuild" };
    }
    const apply = definition?.update;
    if (!apply) return { kind: "update" };
    const update: CodexConversionConfigUpdate = (config) => apply(newValue, config);
    trackPending(update, deps.saveAndApply(ctx, scope, update));
    return { kind: "rebuild" };
  };

  const rows = (): SettingItem[] =>
    buildSettings(readDraft())
      .map(({ item }) => item)
      .filter((item) => !SCREEN_HEADER_ROW_IDS.has(item.id));

  return [{ id: CODEX_SECTION_ID, label: "Codex", buildItems: rows, handleChange }];
}

function parseEditedSettings(
  ctx: ExtensionContext,
  edited: string,
): { value: SettingsValue } | undefined {
  try {
    return { value: parseJsonValue(edited) };
  } catch (error) {
    ctx.ui.notify(
      `Codex settings not saved, the document is not valid JSON: ${errorMessage(error)}`,
      "error",
    );
    return undefined;
  }
}

async function editDocument(
  owner: SessionOwner,
  title: string,
  current: string,
): Promise<{ text: string; value: SettingsValue } | undefined> {
  const { ctx } = owner;
  const edited = await ctx.ui.editor(title, current);
  if (!ownsSession(owner)) return undefined;
  if (edited === undefined) {
    ctx.ui.notify("Codex settings unchanged (edit canceled)", "info");
    return undefined;
  }
  const parsed = parseEditedSettings(ctx, edited);
  return parsed ? { text: edited, value: parsed.value } : undefined;
}

function applySavedEdit(owner: SessionOwner, deps: CodexPreferencesDeps): void {
  deps.applyEffectiveConfig(owner.ctx, deps.getRunningConfig());
  owner.ctx.ui.notify("Codex settings saved", "info");
}

async function runGlobalEditConfigOutcome(
  owner: SessionOwner,
  deps: CodexPreferencesDeps,
): Promise<void> {
  await refreshCodexConversionConfig();
  if (!ownsSession(owner)) return;
  const location = describeGlobalCodexConversionSettings();
  const current = readGlobalCodexConversionSection() ?? readCodexConversionConfig();
  const edited = await editDocument(
    owner,
    `Codex settings (${location})`,
    `${JSON.stringify(current, null, 2)}\n`,
  );
  if (!edited) return;
  const commit = await replaceGlobalCodexConversionSection(edited.value);
  if (!ownsSession(owner)) return;
  if (!commit.ok) {
    owner.ctx.ui.notify(`Could not write ${location}: ${commit.error}`, "error");
    return;
  }
  applySavedEdit(owner, deps);
}

async function readFolderDocumentText(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return `${JSON.stringify(DEFAULT_CODEX_CONVERSION_CONFIG, null, 2)}\n`;
  }
}

async function runFolderEditConfigOutcome(
  owner: SessionOwner,
  deps: CodexPreferencesDeps,
): Promise<void> {
  const filePath = getProjectCodexConversionConfigPath(owner.ctx.cwd);
  const current = await readFolderDocumentText(filePath);
  if (!ownsSession(owner)) return;
  const edited = await editDocument(owner, `Codex settings (${filePath})`, current);
  if (!edited) return;
  const written = await writeProjectCodexConversionText(filePath, edited.text);
  if (!ownsSession(owner)) return;
  if (!written.ok) {
    owner.ctx.ui.notify(`Could not write ${filePath}: ${written.error}`, "error");
    return;
  }
  applySavedEdit(owner, deps);
}

async function runEditConfigOutcome(
  ctx: ExtensionContext,
  deps: CodexPreferencesDeps,
): Promise<void> {
  const owner = captureSessionOwner(ctx);
  if (hasFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted())) {
    await runFolderEditConfigOutcome(owner, deps);
    return;
  }
  await runGlobalEditConfigOutcome(owner, deps);
}

export function registerCodexPreferencesProvider(deps: CodexPreferencesDeps): void {
  const provider: CodexPreferencesProvider = {
    buildSections: (ctx) => buildCodexPreferencesSections(ctx, deps),
    runOutcome: async (outcome, ctx) => {
      if (outcome !== CODEX_EDIT_CONFIG_OUTCOME) return undefined;
      await runEditConfigOutcome(ctx, deps);
      return { section: CODEX_SECTION_ID, focusId: "editConfig" };
    },
  };
  Object.defineProperty(globalThis, CODEX_PREFERENCES_PROVIDER_SYMBOL, {
    configurable: true,
    writable: true,
    value: provider,
  });
}
