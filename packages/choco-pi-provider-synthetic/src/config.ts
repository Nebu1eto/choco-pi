import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bool, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import pkg from "../package.json" with { type: "json" };

export const SyntheticFeatureIdSchema = oneOf([
  "webSearch",
  "quotasCommand",
  "subBarIntegration",
  "usageStatus",
  "quotaWarnings",
]);

export type SyntheticFeatureId = Static<typeof SyntheticFeatureIdSchema>;

export const isSyntheticFeatureId = compile(SyntheticFeatureIdSchema).check;

export const SYNTHETIC_EXTENSIONS_REQUEST_EVENT = "synthetic:extensions:request" as const;

export const SYNTHETIC_EXTENSIONS_REGISTER_EVENT = "synthetic:extensions:register" as const;

export const SyntheticExtensionsRegisterPayloadSchema = obj(
  { feature: SyntheticFeatureIdSchema },
  { open: true },
);

export const isSyntheticExtensionsRegisterPayload = compile(
  SyntheticExtensionsRegisterPayloadSchema,
).check;

export type SyntheticExtensionsRegisterPayload = Static<
  typeof SyntheticExtensionsRegisterPayloadSchema
>;

export const SYNTHETIC_CONFIG_VERSION: string = pkg.version;

export const SyntheticSettingsSchema = obj(
  {
    webSearch: opt(bool()),
    quotasCommand: opt(bool()),
    usageStatus: opt(bool()),
    quotaWarnings: opt(bool()),
    subBarIntegration: opt(bool()),
    proxyUrl: opt(str()),
    proxyRequiresAuth: opt(bool()),
  },
  { open: true },
);

export type SyntheticSettings = Static<typeof SyntheticSettingsSchema>;

export const isSyntheticSettings = compile(SyntheticSettingsSchema).check;

export const ResolvedSyntheticConfigSchema = obj(
  {
    configVersion: str(),
    webSearch: bool(),
    quotasCommand: bool(),
    usageStatus: bool(),
    quotaWarnings: bool(),
    subBarIntegration: bool(),
    proxyUrl: str(),
    proxyRequiresAuth: bool(),
  },
  { open: true },
);

export type ResolvedSyntheticConfig = Static<typeof ResolvedSyntheticConfigSchema>;

export interface SyntheticSettingValues {
  webSearch: boolean;
  quotasCommand: boolean;
  usageStatus: boolean;
  quotaWarnings: boolean;
  subBarIntegration: boolean;
  proxyUrl: string;
  proxyRequiresAuth: boolean;
}

export const SYNTHETIC_SETTING_KEYS = [
  "webSearch",
  "quotasCommand",
  "usageStatus",
  "quotaWarnings",
  "subBarIntegration",
  "proxyUrl",
  "proxyRequiresAuth",
] as const satisfies readonly (keyof SyntheticSettingValues)[];

export const DEFAULT_SYNTHETIC_SETTINGS: SyntheticSettingValues = {
  webSearch: true,
  quotasCommand: true,
  usageStatus: false,
  quotaWarnings: false,
  subBarIntegration: true,
  proxyUrl: "",
  proxyRequiresAuth: true,
};

export function resolveSyntheticConfig(settings: SyntheticSettings): ResolvedSyntheticConfig {
  return {
    configVersion: SYNTHETIC_CONFIG_VERSION,
    webSearch: settings.webSearch ?? DEFAULT_SYNTHETIC_SETTINGS.webSearch,
    quotasCommand: settings.quotasCommand ?? DEFAULT_SYNTHETIC_SETTINGS.quotasCommand,
    usageStatus: settings.usageStatus ?? DEFAULT_SYNTHETIC_SETTINGS.usageStatus,
    quotaWarnings: settings.quotaWarnings ?? DEFAULT_SYNTHETIC_SETTINGS.quotaWarnings,
    subBarIntegration: settings.subBarIntegration ?? DEFAULT_SYNTHETIC_SETTINGS.subBarIntegration,
    proxyUrl: settings.proxyUrl ?? DEFAULT_SYNTHETIC_SETTINGS.proxyUrl,
    proxyRequiresAuth: settings.proxyRequiresAuth ?? DEFAULT_SYNTHETIC_SETTINGS.proxyRequiresAuth,
  };
}

export const SYNTHETIC_CONFIG_UPDATED_EVENT = "synthetic:config:updated" as const;

export const SyntheticConfigUpdatedPayloadSchema = obj(
  { config: ResolvedSyntheticConfigSchema },
  { open: true },
);

export const isSyntheticConfigUpdatedPayload = compile(SyntheticConfigUpdatedPayloadSchema).check;

export type SyntheticConfigUpdatedPayload = Static<typeof SyntheticConfigUpdatedPayloadSchema>;

export function emitSyntheticConfigUpdated(
  pi: ExtensionAPI,
  config: ResolvedSyntheticConfig,
): void {
  const payload: SyntheticConfigUpdatedPayload = { config };
  pi.events.emit(SYNTHETIC_CONFIG_UPDATED_EVENT, payload);
}
