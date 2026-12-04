import { isBoolean, isNumber, isString } from "@choco-pi/code-mode/value-guards";
import { conditionalProperties, isBoundaryArray } from "@choco-pi/code-mode/runtime-values";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { JsonObject, BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { normalizeExecutionMode, type ExecutionMode } from "./execution-mode.ts";

export type CodexVerbosity = "low" | "medium" | "high";
export type CacheDiagnosticsMode = "off" | "status" | "status-and-log";
export type AllProvidersMode = "off" | "on" | "extras";
export type HelperModel =
  | "gpt-6.1-terra"
  | "gpt-6.1-sol"
  | "gpt-6-sol"
  | "gpt-6-luna"
  | "gpt-5.6-luna"
  | "gpt-5.6-terra"
  | "gpt-5.6-sol";
export type WebSearchModel = HelperModel;
export type V2UserMessageRetention = 16 | 32 | 64;
export const MIN_NOTEBOOK_HEAP_MIB = 256;
export const MAX_NOTEBOOK_HEAP_MIB = 65_536;

export const WEB_SEARCH_MODELS: readonly WebSearchModel[] = [
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-sol",
];
export const V2_USER_MESSAGE_RETENTION_OPTIONS: readonly V2UserMessageRetention[] = [16, 32, 64];

export interface CodexConversionConfig {
  executionMode: ExecutionMode;
  voiceFeaturesOnly: boolean;
  prompt: { heavySystemPromptOverwrite: boolean };
  scope: { allProviders: AllProvidersMode; additionalProviders: string[] };
  tools: {
    customRustBinariesDir: string;
    webRun: boolean;
    viewImageFallback: boolean;
    applyPatchOnly: boolean;
    viewImageOnly: boolean;
    webRunOnly: boolean;
  };
  ui: {
    statusLine: boolean;
    toolRenaming: boolean;
    compactTools: boolean;
    codeModeDetails: boolean;
    steeringDeliveryStatus: boolean;
  };
  compaction: {
    responsesCompaction: boolean;
    v2UserMessageRetention: V2UserMessageRetention;
  };
  notebook: { maxHeapMiB: number; profile?: string | undefined };
  openai: {
    fast: boolean;
    verbosity: CodexVerbosity;
    cacheKeepalive: boolean;
    proxyResponsesLite: boolean;
    forceCachedWebSockets: boolean;
    midTurnSteering: boolean;
    asyncCodeMode: boolean;
    cacheDiagnostics: CacheDiagnosticsMode;
    webSearchModel: WebSearchModel;
  };
}

export const DEFAULT_CODEX_CONVERSION_CONFIG: CodexConversionConfig = {
  executionMode: "code",
  voiceFeaturesOnly: false,
  prompt: { heavySystemPromptOverwrite: false },
  scope: { allProviders: "on", additionalProviders: [] },
  tools: {
    customRustBinariesDir: "",
    webRun: true,
    viewImageFallback: false,
    applyPatchOnly: false,
    viewImageOnly: false,
    webRunOnly: false,
  },
  ui: {
    statusLine: true,
    toolRenaming: true,
    compactTools: false,
    codeModeDetails: false,
    steeringDeliveryStatus: false,
  },
  compaction: { responsesCompaction: false, v2UserMessageRetention: 64 },
  notebook: { maxHeapMiB: 4_096 },
  openai: {
    fast: false,
    verbosity: "low",
    cacheKeepalive: false,
    proxyResponsesLite: false,
    forceCachedWebSockets: true,
    midTurnSteering: true,
    asyncCodeMode: true,
    cacheDiagnostics: "off",
    webSearchModel: "gpt-6.1-terra",
  },
};

export function isObject(value: BoundaryValue): value is JsonObject {
  return isJsonObject(value);
}

export function normalizeAllProvidersMode(value: BoundaryValue): AllProvidersMode | undefined {
  if (value === true) return "on";
  if (value === false) return "off";
  return value === "off" || value === "on" || value === "extras" ? value : undefined;
}

export function normalizeCodexVerbosity(value: BoundaryValue): CodexVerbosity | undefined {
  if (!isString(value)) return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "low" || normalized === "medium" || normalized === "high"
    ? normalized
    : undefined;
}

export function normalizeCacheDiagnosticsMode(
  value: BoundaryValue,
): CacheDiagnosticsMode | undefined {
  return value === "off" || value === "status" || value === "status-and-log" ? value : undefined;
}

export function normalizeWebSearchModel(value: BoundaryValue): WebSearchModel | undefined {
  return WEB_SEARCH_MODELS.find((model) => model === value);
}

export function normalizeV2UserMessageRetention(
  value: BoundaryValue,
): V2UserMessageRetention | undefined {
  return value === 16 || value === 32 || value === 64 ? value : undefined;
}

export function normalizeProviderList(value: BoundaryValue): string[] {
  if (!isBoundaryArray(value)) return [];
  const providers = new Set<string>();
  for (const entry of value) {
    if (!isString(entry)) continue;
    const normalized = entry.trim().toLowerCase();
    if (normalized) providers.add(normalized);
  }
  return [...providers];
}

function bool(value: BoundaryValue, fallback: boolean): boolean {
  return isBoolean(value) ? value : fallback;
}

function optionalString(value: BoundaryValue): string | undefined {
  if (!isString(value)) return undefined;
  const normalized = value.trim();
  return normalized && Buffer.byteLength(normalized) <= 512 ? normalized : undefined;
}

function integerInRange(
  value: BoundaryValue,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  return isNumber(value) && Number.isSafeInteger(value) && value >= minimum && value <= maximum
    ? value
    : fallback;
}

export function normalizeCustomRustBinariesDir(value: BoundaryValue): string {
  return optionalString(value) ?? "";
}

export function normalizeCodexConversionConfig(value: BoundaryValue): CodexConversionConfig {
  if (!isObject(value)) return structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG);
  return {
    executionMode:
      normalizeExecutionMode(value.executionMode) ?? DEFAULT_CODEX_CONVERSION_CONFIG.executionMode,
    voiceFeaturesOnly: bool(
      value.voiceFeaturesOnly,
      DEFAULT_CODEX_CONVERSION_CONFIG.voiceFeaturesOnly,
    ),
    prompt: normalizePromptSection(objectOrEmpty(value.prompt)),
    scope: normalizeScopeSection(objectOrEmpty(value.scope)),
    tools: normalizeToolsSection(objectOrEmpty(value.tools)),
    ui: normalizeUiSection(objectOrEmpty(value.ui)),
    compaction: normalizeCompactionSection(objectOrEmpty(value.compaction)),
    notebook: normalizeNotebookSection(objectOrEmpty(value.notebook)),
    openai: normalizeOpenAISection(objectOrEmpty(value.openai)),
  };
}

function objectOrEmpty(value: BoundaryValue): JsonObject {
  return isObject(value) ? value : {};
}

function normalizePromptSection(prompt: JsonObject): CodexConversionConfig["prompt"] {
  return {
    heavySystemPromptOverwrite: bool(
      prompt.heavySystemPromptOverwrite,
      DEFAULT_CODEX_CONVERSION_CONFIG.prompt.heavySystemPromptOverwrite,
    ),
  };
}

function normalizeScopeSection(scope: JsonObject): CodexConversionConfig["scope"] {
  return {
    allProviders:
      normalizeAllProvidersMode(scope.allProviders) ??
      DEFAULT_CODEX_CONVERSION_CONFIG.scope.allProviders,
    additionalProviders: normalizeProviderList(scope.additionalProviders),
  };
}

function normalizeToolsSection(tools: JsonObject): CodexConversionConfig["tools"] {
  const defaults = DEFAULT_CODEX_CONVERSION_CONFIG.tools;
  return {
    customRustBinariesDir: normalizeCustomRustBinariesDir(tools.customRustBinariesDir),
    webRun: bool(tools.webRun, defaults.webRun),
    viewImageFallback: bool(tools.viewImageFallback, defaults.viewImageFallback),
    applyPatchOnly: bool(tools.applyPatchOnly, defaults.applyPatchOnly),
    viewImageOnly: bool(tools.viewImageOnly, defaults.viewImageOnly),
    webRunOnly: bool(tools.webRunOnly, defaults.webRunOnly),
  };
}

function normalizeUiSection(ui: JsonObject): CodexConversionConfig["ui"] {
  const defaults = DEFAULT_CODEX_CONVERSION_CONFIG.ui;
  return {
    statusLine: bool(ui.statusLine, defaults.statusLine),
    toolRenaming: bool(ui.toolRenaming, bool(ui.toolRendering, defaults.toolRenaming)),
    compactTools: bool(ui.compactTools, defaults.compactTools),
    codeModeDetails: bool(ui.codeModeDetails, defaults.codeModeDetails),
    steeringDeliveryStatus: bool(ui.steeringDeliveryStatus, defaults.steeringDeliveryStatus),
  };
}

function normalizeCompactionSection(compaction: JsonObject): CodexConversionConfig["compaction"] {
  const defaults = DEFAULT_CODEX_CONVERSION_CONFIG.compaction;
  return {
    responsesCompaction: bool(compaction.responsesCompaction, defaults.responsesCompaction),
    v2UserMessageRetention:
      normalizeV2UserMessageRetention(compaction.v2UserMessageRetention) ??
      defaults.v2UserMessageRetention,
  };
}

function normalizeNotebookSection(notebook: JsonObject): CodexConversionConfig["notebook"] {
  const notebookProfile = normalizeNotebookProfile(notebook.profile);
  return {
    maxHeapMiB: integerInRange(
      notebook.maxHeapMiB,
      DEFAULT_CODEX_CONVERSION_CONFIG.notebook.maxHeapMiB,
      MIN_NOTEBOOK_HEAP_MIB,
      MAX_NOTEBOOK_HEAP_MIB,
    ),
    ...conditionalProperties(Boolean(notebookProfile), { profile: notebookProfile }),
  };
}

function normalizeOpenAISection(openai: JsonObject): CodexConversionConfig["openai"] {
  const defaults = DEFAULT_CODEX_CONVERSION_CONFIG.openai;
  return {
    fast: bool(openai.fast, defaults.fast),
    verbosity: normalizeCodexVerbosity(openai.verbosity) ?? defaults.verbosity,
    cacheKeepalive: bool(openai.cacheKeepalive, defaults.cacheKeepalive),
    proxyResponsesLite: bool(openai.proxyResponsesLite, defaults.proxyResponsesLite),
    forceCachedWebSockets: bool(openai.forceCachedWebSockets, defaults.forceCachedWebSockets),
    midTurnSteering: bool(openai.midTurnSteering, true),
    asyncCodeMode: bool(openai.asyncCodeMode, true),
    cacheDiagnostics:
      normalizeCacheDiagnosticsMode(openai.cacheDiagnostics) ?? defaults.cacheDiagnostics,
    webSearchModel: normalizeWebSearchModel(openai.webSearchModel) ?? defaults.webSearchModel,
  };
}

function normalizeNotebookProfile(value: BoundaryValue): string | undefined {
  const name = optionalString(value);
  return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : undefined;
}
