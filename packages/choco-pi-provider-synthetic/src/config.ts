import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bool, compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import {
  ResolvedSyntheticConfigSchema,
  SYNTHETIC_CONFIG_UPDATED_EVENT,
  type SyntheticConfigUpdatedPayloadSchema,
  SyntheticFeatureIdSchema,
} from "./config-events.ts";
import pkg from "../package.json" with { type: "json" };

export type SyntheticFeatureId = Static<typeof SyntheticFeatureIdSchema>;

export const isSyntheticFeatureId = compile(SyntheticFeatureIdSchema).check;

export const SYNTHETIC_CONFIG_VERSION: string = pkg.version;

const SyntheticSettingsSchema = obj(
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

const DEFAULT_SYNTHETIC_SETTINGS: SyntheticSettingValues = {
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

type SyntheticConfigUpdatedPayload = Static<typeof SyntheticConfigUpdatedPayloadSchema>;

export function emitSyntheticConfigUpdated(
  pi: ExtensionAPI,
  config: ResolvedSyntheticConfig,
): void {
  const payload: SyntheticConfigUpdatedPayload = { config };
  pi.events.emit(SYNTHETIC_CONFIG_UPDATED_EVENT, payload);
}
