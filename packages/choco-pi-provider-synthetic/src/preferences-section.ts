import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { Input, type SettingItem } from "@earendil-works/pi-tui";
import {
  hasSyntheticUtilityApiProxy,
  validateSyntheticUtilityApiProxyUrl,
} from "./client/utility-api.ts";
import {
  isSyntheticFeatureId,
  type ResolvedSyntheticConfig,
  SYNTHETIC_SETTING_KEYS,
  type SyntheticFeatureId,
  type SyntheticSettingValues,
} from "./config.ts";
import { writeSyntheticSettings } from "./settings-store.ts";

export const SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.synthetic-preferences-provider",
);

export type SyntheticSettingsChange = { kind: "update" } | { kind: "rebuild" };

export interface SyntheticPreferencesSection {
  id: "synthetic";
  label: "Synthetic";
  buildItems: () => SettingItem[];
  handleChange: (id: string, newValue: string) => SyntheticSettingsChange;
}

export interface SyntheticPreferencesProvider {
  buildSections: (ctx: ExtensionContext) => SyntheticPreferencesSection[];
}

type NotifyContext = Pick<ExtensionContext, "hasUI"> & {
  ui: Pick<ExtensionContext["ui"], "notify">;
};

export interface SyntheticPreferencesOptions {
  agentDir: string;
  getConfig: () => ResolvedSyntheticConfig;
  getLoadedFeatures: () => ReadonlySet<SyntheticFeatureId>;
  onSaved: (config: ResolvedSyntheticConfig) => void;
  isActive: () => boolean;
  ctx?: NotifyContext;
}

type SyntheticSettingsUpdate = Partial<SyntheticSettingValues>;

type SettingsUpdateResult =
  | { kind: "ignore" }
  | { kind: "invalid"; message: string }
  | { kind: "update"; update: SyntheticSettingsUpdate };

const SECTION_PREFIX = "synthetic.";
const ENABLED = "enabled";
const DISABLED = "disabled";

interface FeatureDefinition {
  id: SyntheticFeatureId;
  label: string;
  description: string;
}

const features: FeatureDefinition[] = [
  {
    id: "webSearch",
    label: "Web Search",
    description:
      "Toggle `synthetic_web_search`, a tool for searching online with zero data retention",
  },
  {
    id: "quotasCommand",
    label: "Quotas Command",
    description: "Toggle the `/synthetic:quotas` command, showing your quotas at a glance",
  },
  {
    id: "usageStatus",
    label: "Usage widget",
    description: "Toggle the usage widget, showing your usage at a glance",
  },
  {
    id: "quotaWarnings",
    label: "Quota Warnings",
    description:
      "Toggle warnings when your quotas reach thresholds. Thresholds: warning at 80% projected usage, high at 90%, critical at 100% for fixed windows; dynamic windows use adaptive projected thresholds based on window progress.",
  },
  {
    id: "subBarIntegration",
    label: "pi-sub-bar integration",
    description: "Integration with `@marckrenn/pi-sub-bar`",
  },
];

let writeQueue: Promise<void> = Promise.resolve();
let writeError: string | undefined;

export function surfaceSyntheticWriteError(ctx: NotifyContext): void {
  if (!writeError || !ctx.hasUI) return;
  const message = writeError;
  writeError = undefined;
  ctx.ui.notify(message, "warning");
}

export async function waitForSyntheticSettingsWrites(): Promise<void> {
  await writeQueue;
}

function toggleValue(enabled: boolean): string {
  return enabled ? ENABLED : DISABLED;
}

function parseToggle(value: string): boolean | undefined {
  if (value === ENABLED) return true;
  if (value === DISABLED) return false;
  return undefined;
}

function featureUpdate(feature: SyntheticFeatureId, enabled: boolean): SyntheticSettingsUpdate {
  const update: SyntheticSettingsUpdate = {};
  update[feature] = enabled;
  return update;
}

function featureItem(
  feature: FeatureDefinition,
  config: ResolvedSyntheticConfig,
  loaded: boolean,
): SettingItem {
  if (!loaded) {
    return {
      id: `${SECTION_PREFIX}${feature.id}`,
      label: feature.label,
      description: `${feature.description} (Not loaded by Pi)`,
      currentValue: "unavailable",
      values: [],
    };
  }
  return {
    id: `${SECTION_PREFIX}${feature.id}`,
    label: feature.label,
    description: feature.description,
    currentValue: toggleValue(config[feature.id]),
    values: [ENABLED, DISABLED],
  };
}

function proxyUrlSubmenu(config: ResolvedSyntheticConfig): SettingItem["submenu"] {
  return (_current, done) => {
    const input = new Input({ prompt: "Proxy URL (empty = direct): " });
    input.setValue(config.proxyUrl);
    input.onSubmit = (value) => {
      done(value.trim());
    };
    input.onEscape = () => {
      done();
    };
    return input;
  };
}

function proxyItems(config: ResolvedSyntheticConfig): SettingItem[] {
  const proxied = hasSyntheticUtilityApiProxy(config);
  return [
    {
      id: `${SECTION_PREFIX}proxyUrl`,
      label: "Utility API proxy URL",
      description:
        "Override the Synthetic quotas and web search API root; empty calls https://api.synthetic.new directly. The provider endpoint is not proxied.",
      currentValue: proxied ? config.proxyUrl.trim() : "direct",
      submenu: proxyUrlSubmenu(config),
    },
    {
      id: `${SECTION_PREFIX}proxyRequiresAuth`,
      label: "Proxy requires auth",
      description: proxied
        ? "When disabled, quotas and web search skip the Synthetic API key check and omit Authorization."
        : "Only effective when a proxy URL is set; direct calls always send the Synthetic API key.",
      currentValue: toggleValue(proxied ? config.proxyRequiresAuth : true),
      values: proxied ? [ENABLED, DISABLED] : [],
    },
  ];
}

function settingsUpdate(
  key: string,
  newValue: string,
  config: ResolvedSyntheticConfig,
  loadedFeatures: ReadonlySet<SyntheticFeatureId>,
): SettingsUpdateResult {
  const invalid = { kind: "invalid", message: "Invalid Synthetic setting" } as const;
  if (isSyntheticFeatureId(key)) {
    if (!loadedFeatures.has(key)) return { kind: "ignore" };
    const enabled = parseToggle(newValue);
    if (enabled === undefined) return invalid;
    return { kind: "update", update: featureUpdate(key, enabled) };
  }
  if (key === "proxyUrl") {
    const error = validateSyntheticUtilityApiProxyUrl(newValue);
    if (error !== null) return { kind: "invalid", message: error };
    const proxyUrl = newValue.trim();
    return {
      kind: "update",
      update: proxyUrl ? { proxyUrl } : { proxyUrl: "", proxyRequiresAuth: true },
    };
  }
  if (key === "proxyRequiresAuth") {
    if (!hasSyntheticUtilityApiProxy(config)) return { kind: "ignore" };
    const proxyRequiresAuth = parseToggle(newValue);
    if (proxyRequiresAuth === undefined) return invalid;
    return { kind: "update", update: { proxyRequiresAuth } };
  }
  return invalid;
}

function restoreSetting<K extends keyof SyntheticSettingValues>(
  target: SyntheticSettingValues,
  previous: Pick<SyntheticSettingValues, K>,
  update: SyntheticSettingsUpdate,
  key: K,
): void {
  if (update[key] !== undefined && target[key] === update[key]) target[key] = previous[key];
}

function revertUnchanged(
  config: ResolvedSyntheticConfig,
  update: SyntheticSettingsUpdate,
  previous: ResolvedSyntheticConfig,
): ResolvedSyntheticConfig {
  const reverted = { ...config };
  for (const key of SYNTHETIC_SETTING_KEYS) restoreSetting(reverted, previous, update, key);
  return reverted;
}

export function buildSyntheticPreferencesSection(
  options: SyntheticPreferencesOptions,
): SyntheticPreferencesSection {
  let config: ResolvedSyntheticConfig = { ...options.getConfig() };
  const agentDir = options.agentDir;
  const notify = (message: string) => {
    if (options.ctx?.hasUI) options.ctx.ui.notify(message, "warning");
  };
  return {
    id: "synthetic",
    label: "Synthetic",
    buildItems: () => {
      const loaded = options.getLoadedFeatures();
      return [
        ...features.map((feature) => featureItem(feature, config, loaded.has(feature.id))),
        ...proxyItems(config),
      ];
    },
    handleChange: (id, newValue) => {
      const key = id.startsWith(SECTION_PREFIX) ? id.slice(SECTION_PREFIX.length) : id;
      const result = settingsUpdate(key, newValue, config, options.getLoadedFeatures());
      if (result.kind === "ignore") return { kind: "rebuild" };
      if (result.kind === "invalid") {
        notify(result.message);
        return { kind: "rebuild" };
      }
      const update = result.update;
      const previous = config;
      config = { ...config, ...update };
      const persist = async () => {
        try {
          const saved = await writeSyntheticSettings(agentDir, update);
          if (options.isActive()) options.onSaved(saved);
        } catch (error) {
          writeError = `Could not save Synthetic settings: ${errorMessage(error)}`;
          config = revertUnchanged(config, update, previous);
          if (options.isActive() && options.ctx) surfaceSyntheticWriteError(options.ctx);
        }
      };
      writeQueue = writeQueue.then(persist);
      return { kind: "rebuild" };
    },
  };
}

export function registerSyntheticPreferencesProvider(
  options: Omit<SyntheticPreferencesOptions, "ctx">,
): (() => void) | undefined {
  const isRegistered = (candidate?: SyntheticPreferencesProvider): boolean => {
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL,
    );
    return candidate === undefined
      ? descriptor?.value !== undefined
      : descriptor?.value === candidate;
  };
  if (isRegistered()) return undefined;
  const provider: SyntheticPreferencesProvider = {
    buildSections: (ctx) => {
      if (!options.isActive()) return [];
      surfaceSyntheticWriteError(ctx);
      return [buildSyntheticPreferencesSection({ ...options, ctx })];
    },
  };
  Object.defineProperty(globalThis, SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL, {
    configurable: true,
    writable: true,
    value: provider,
  });
  return () => {
    if (isRegistered(provider))
      Reflect.deleteProperty(globalThis, SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL);
  };
}
