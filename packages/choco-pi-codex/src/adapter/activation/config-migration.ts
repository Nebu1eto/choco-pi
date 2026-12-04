import { isBoolean } from "@choco-pi/code-mode/value-guards";
import type { BoundaryValue, JsonObject } from "@choco-pi/code-mode/runtime-values";
import {
  DEFAULT_CODEX_CONVERSION_CONFIG,
  isObject,
  normalizeCodexVerbosity,
  normalizeProviderList,
  normalizeV2UserMessageRetention,
  type AllProvidersMode,
  type CodexConversionConfig,
} from "./config.ts";
import { normalizeExecutionMode } from "./execution-mode.ts";

type ConfigMigrationResult =
  | { migrated: false; config: BoundaryValue }
  | { migrated: true; config: BoundaryValue };

const DEFAULTS = DEFAULT_CODEX_CONVERSION_CONFIG;
const SECTIONED_CONFIG_KEYS = [
  "scope",
  "tools",
  "ui",
  "compaction",
  "notebook",
  "beta",
  "openai",
] as const;

export function migrateCodexConversionConfigIfNeeded(value: BoundaryValue): ConfigMigrationResult {
  if (!isObject(value)) return { migrated: false, config: value };
  if (isSectionedConfig(value)) return migrateBetaSection(value);
  return { migrated: true, config: migrateFlatConfig(value) };
}

function isSectionedConfig(value: JsonObject): boolean {
  if (normalizeExecutionMode(value.executionMode)) return true;
  return SECTIONED_CONFIG_KEYS.some((key) => isObject(value[key]));
}

function booleanOr(value: BoundaryValue, fallback: boolean): boolean {
  return isBoolean(value) ? value : fallback;
}

function objectOrEmpty(value: BoundaryValue): JsonObject {
  return isObject(value) ? value : {};
}

function migrateBetaSection(value: JsonObject): ConfigMigrationResult {
  const beta = isObject(value.beta) ? value.beta : undefined;
  if (!beta) return { migrated: false, config: value };
  const { beta: _beta, ...current } = value;
  const openai = objectOrEmpty(value.openai);
  const compaction = objectOrEmpty(value.compaction);
  return {
    migrated: true,
    config: {
      ...current,
      executionMode:
        normalizeExecutionMode(value.executionMode) ?? (beta.codeMode === true ? "code" : "normal"),
      openai: {
        ...openai,
        proxyResponsesLite: booleanOr(openai.proxyResponsesLite, beta.responsesLite === true),
      },
      compaction: {
        ...compaction,
        v2UserMessageRetention:
          normalizeV2UserMessageRetention(compaction.v2UserMessageRetention) ??
          normalizeV2UserMessageRetention(beta.v2UserMessageRetention) ??
          DEFAULTS.compaction.v2UserMessageRetention,
      },
    },
  };
}

function migrateFlatConfig(value: JsonObject): CodexConversionConfig {
  return {
    ...structuredClone(DEFAULTS),
    scope: migrateFlatScope(value),
    tools: migrateFlatTools(value),
    ui: migrateFlatUi(value),
    compaction: {
      responsesCompaction: booleanOr(
        value.responsesCompaction,
        DEFAULTS.compaction.responsesCompaction,
      ),
      v2UserMessageRetention: DEFAULTS.compaction.v2UserMessageRetention,
    },
    openai: migrateFlatOpenAI(value),
  };
}

function migrateFlatAllProviders(useOnAllModels: BoundaryValue): AllProvidersMode {
  if (useOnAllModels === true) return "on";
  if (useOnAllModels === false) return "off";
  return DEFAULTS.scope.allProviders;
}

function migrateFlatScope(value: JsonObject): CodexConversionConfig["scope"] {
  return {
    allProviders: migrateFlatAllProviders(value.useOnAllModels),
    additionalProviders:
      value.useAdapterProviders === true ? normalizeProviderList(value.adapterProviders) : [],
  };
}

function migrateFlatWebRun(value: JsonObject): boolean {
  if (value.adapterProviderCodexTools === false) return false;
  return booleanOr(value.webSearch, DEFAULTS.tools.webRun);
}

function migrateFlatTools(value: JsonObject): CodexConversionConfig["tools"] {
  return {
    customRustBinariesDir: DEFAULTS.tools.customRustBinariesDir,
    webRun: migrateFlatWebRun(value),
    viewImageFallback: DEFAULTS.tools.viewImageFallback,
    applyPatchOnly: booleanOr(value.applyPatchOnly, DEFAULTS.tools.applyPatchOnly),
    viewImageOnly: DEFAULTS.tools.viewImageOnly,
    webRunOnly: DEFAULTS.tools.webRunOnly,
  };
}

function migrateFlatOpenAI(value: JsonObject): CodexConversionConfig["openai"] {
  return {
    fast: booleanOr(value.fast, DEFAULTS.openai.fast),
    verbosity: normalizeCodexVerbosity(value.verbosity) ?? DEFAULTS.openai.verbosity,
    cacheKeepalive: DEFAULTS.openai.cacheKeepalive,
    midTurnSteering: DEFAULTS.openai.midTurnSteering,
    asyncCodeMode: DEFAULTS.openai.asyncCodeMode,
    proxyResponsesLite: DEFAULTS.openai.proxyResponsesLite,
    forceCachedWebSockets: booleanOr(
      value.forceCachedWebSockets,
      DEFAULTS.openai.forceCachedWebSockets,
    ),
    cacheDiagnostics: DEFAULTS.openai.cacheDiagnostics,
    webSearchModel: DEFAULTS.openai.webSearchModel,
  };
}

function migrateFlatUi(value: JsonObject): CodexConversionConfig["ui"] {
  return {
    statusLine: booleanOr(value.statusLine, DEFAULTS.ui.statusLine),
    toolRenaming: DEFAULTS.ui.toolRenaming,
    compactTools: DEFAULTS.ui.compactTools,
    codeModeDetails: DEFAULTS.ui.codeModeDetails,
    steeringDeliveryStatus: DEFAULTS.ui.steeringDeliveryStatus,
  };
}
