import { compile, nullable, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  isBoolean,
  isRuntimeRecord,
  isNumber,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "./lib/runtime-values.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ProviderConfig,
  type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

type ApexApi = "openai-completions" | "openai-responses";
type ModelInput = Array<"text" | "image">;
type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];
type ApexModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export type ApexModelDefaults = {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ModelInput;
};

export type ApexModelOverride = Partial<ApexModelDefaults> & { name?: string };

const isApexProviderConfig = compile(
  obj(
    {
      baseUrl: opt(nullable(str())),
      api: opt(unknown()),
      defaults: opt(unknown()),
      overrides: opt(unknown()),
    },
    { open: true },
  ),
).check;

type ApexProviderConfig = {
  baseUrl?: string | null;
  api?: RuntimeValue;
  defaults?: RuntimeValue;
  overrides?: RuntimeValue;
};

type ApexCatalog = {
  baseUrl: string;
  api: ApexApi;
  defaults: ApexModelDefaults;
  overrides: Record<string, RuntimeValue>;
  initialModels: ApexModelConfig[];
};

const PROVIDER_ID = "callstack-apex";
const PROFILE_CONFIG_PATH = fileURLToPath(new URL("./apex-provider.json", import.meta.url));
const DISCOVERY_TIMEOUT_MS = 10_000;
const MODEL_STORE_TTL_MS = 4 * 60 * 60 * 1000;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const FALLBACK_DEFAULTS: ApexModelDefaults = {
  contextWindow: 128000,
  maxTokens: 16384,
  reasoning: false,
  input: ["text"],
};

function positiveInteger(value: RuntimeValue): number | undefined {
  return isNumber(value) && Number.isInteger(value) && value > 0 ? value : undefined;
}

function firstPositiveInteger(...values: unknown[]): number | undefined {
  for (const value of values) {
    const integer = positiveInteger(value);
    if (integer !== undefined) return integer;
  }
  return undefined;
}

function normalizeInput(value: RuntimeValue, fallback: ModelInput): ModelInput {
  if (!Array.isArray(value)) return [...fallback];
  const input = [
    ...new Set(
      value.filter((item): item is "text" | "image" => item === "text" || item === "image"),
    ),
  ];
  return input.length > 0 ? input : [...fallback];
}

function modelEntries(payload: RuntimeValue): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRuntimeRecord(payload)) return [];
  if (Array.isArray(payload.data)) return payload.data;
  return Array.isArray(payload.models) ? payload.models : [];
}

function featureEnabled(model: RuntimeRecord, feature: string): boolean | undefined {
  if (!Array.isArray(model.supported_features)) return undefined;
  return model.supported_features.includes(feature);
}

function apiReasoning(model: RuntimeRecord): boolean | undefined {
  if (isBoolean(model.reasoning)) return model.reasoning;
  if (isBoolean(model.supports_reasoning)) return model.supports_reasoning;
  return featureEnabled(model, "reasoning");
}

function trimmedName(value: RuntimeValue): string | undefined {
  return isString(value) && value.trim() ? value.trim() : undefined;
}

function recordOrEmpty(value: RuntimeValue): RuntimeRecord {
  return isRuntimeRecord(value) ? value : {};
}

function normalizeApexModel(
  model: RuntimeRecord,
  id: string,
  defaults: ApexModelDefaults,
  override: RuntimeRecord,
): ApexModelConfig {
  const apiInput = normalizeInput(model.input ?? model.input_modalities, defaults.input);
  return {
    id,
    name: trimmedName(override.name) ?? trimmedName(model.name) ?? id,
    reasoning: isBoolean(override.reasoning)
      ? override.reasoning
      : (apiReasoning(model) ?? defaults.reasoning),
    input: Array.isArray(override.input) ? normalizeInput(override.input, apiInput) : apiInput,
    cost: ZERO_COST,
    contextWindow:
      positiveInteger(override.contextWindow) ??
      firstPositiveInteger(model.contextWindow, model.context_window, model.context_length) ??
      defaults.contextWindow,
    maxTokens:
      positiveInteger(override.maxTokens) ??
      firstPositiveInteger(model.maxTokens, model.max_tokens, model.max_output_length) ??
      defaults.maxTokens,
  };
}

export function normalizeApexModels(
  payload: RuntimeValue,
  defaults: ApexModelDefaults,
  overrides: Record<string, RuntimeValue>,
): ApexModelConfig[] {
  const seen = new Set<string>();
  const models: ApexModelConfig[] = [];
  for (const entry of modelEntries(payload)) {
    if (!isRuntimeRecord(entry) || !isString(entry.id)) continue;
    const id = entry.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(normalizeApexModel(entry, id, defaults, recordOrEmpty(overrides[id])));
  }
  return models;
}

async function readConfig(cwd: string): Promise<ApexProviderConfig> {
  const configPaths = [
    join(cwd, ".pi", "extensions", "apex-provider.json"),
    join(getAgentDir(), "extensions", "apex-provider.json"),
    PROFILE_CONFIG_PATH,
  ];
  for (const configPath of configPaths) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(configPath, "utf8"));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      continue;
    }
    if (!isApexProviderConfig(parsed)) {
      throw new Error(`${configPath} must contain a JSON object whose baseUrl is a string`);
    }
    return parsed;
  }
  throw new Error("apex-provider.json was not found");
}

function resolveDefaults(config: ApexProviderConfig): ApexModelDefaults {
  const defaults = recordOrEmpty(config.defaults);
  return {
    contextWindow: positiveInteger(defaults.contextWindow) ?? FALLBACK_DEFAULTS.contextWindow,
    maxTokens: positiveInteger(defaults.maxTokens) ?? FALLBACK_DEFAULTS.maxTokens,
    reasoning: isBoolean(defaults.reasoning) ? defaults.reasoning : FALLBACK_DEFAULTS.reasoning,
    input: normalizeInput(defaults.input, FALLBACK_DEFAULTS.input),
  };
}

function resolveBaseUrl(config: ApexProviderConfig): string | undefined {
  const fromEnv = process.env.CALLSTACK_APEX_BASE_URL?.trim();
  const value = fromEnv === undefined || fromEnv === "" ? config.baseUrl?.trim() : fromEnv;
  if (!value) return undefined;
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Apex baseUrl must be an HTTP(S) URL without credentials, query, or fragment");
  }
  return url.toString().replace(/\/$/, "");
}

function describeApi(api: RuntimeValue): string {
  return isString(api) ? api : JSON.stringify(api);
}

function resolveApi(config: ApexProviderConfig): ApexApi {
  if (config.api === undefined || config.api === "openai-completions") return "openai-completions";
  if (config.api === "openai-responses") return "openai-responses";
  throw new Error(`Unsupported Apex API type: ${describeApi(config.api)}`);
}

async function discoverApexModels(
  baseUrl: string,
  apiKey: string,
  defaults: ApexModelDefaults,
  overrides: Record<string, RuntimeValue>,
  signal: AbortSignal,
): Promise<ApexModelConfig[]> {
  const response = await fetch(`${baseUrl}/models`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    signal,
  });
  if (!response.ok) throw new Error(`Apex model discovery failed: HTTP ${response.status}`);

  const body: unknown = await response.json();
  const models = normalizeApexModels(body, defaults, overrides);
  if (models.length === 0) throw new Error("Apex model discovery returned no valid models");
  return models;
}

async function discoverInitialModels(
  baseUrl: string,
  defaults: ApexModelDefaults,
  overrides: Record<string, RuntimeValue>,
): Promise<ApexModelConfig[]> {
  const environmentApiKey = process.env.CALLSTACK_APEX_API_KEY?.trim();
  if (!environmentApiKey || process.env.PI_OFFLINE !== undefined) return [];
  try {
    return await discoverApexModels(
      baseUrl,
      environmentApiKey,
      defaults,
      overrides,
      AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    );
  } catch {
    return [];
  }
}

function storedApexModel(model: ApexModelConfig, catalog: ApexCatalog): Model<Api> {
  return {
    id: model.id,
    name: model.name,
    api: catalog.api,
    provider: PROVIDER_ID,
    baseUrl: catalog.baseUrl,
    reasoning: model.reasoning,
    input: model.input,
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

function persistModels(
  context: RefreshContext,
  catalog: ApexCatalog,
  models: ApexModelConfig[],
): Promise<boolean> {
  return context.publish({
    persist: {
      models: models.map((model) => storedApexModel(model, catalog)),
      checkedAt: Date.now(),
    },
  });
}

function isStoredCatalogFresh(context: RefreshContext, cached: ApexModelConfig[]): boolean {
  const checkedAt = context.stored?.checkedAt;
  return (
    cached.length > 0 &&
    !context.force &&
    checkedAt !== undefined &&
    checkedAt !== 0 &&
    Date.now() - checkedAt < MODEL_STORE_TTL_MS
  );
}

async function refreshOffline(
  context: RefreshContext,
  catalog: ApexCatalog,
  fallback: ApexModelConfig[],
): Promise<ApexModelConfig[]> {
  if (catalog.initialModels.length > 0 && !context.signal.aborted) {
    try {
      await persistModels(context, catalog, catalog.initialModels);
    } catch {}
  }
  return fallback;
}

async function refreshOnline(
  context: RefreshContext,
  catalog: ApexCatalog,
  apiKey: string,
  fallback: ApexModelConfig[],
): Promise<ApexModelConfig[]> {
  try {
    const models = await discoverApexModels(
      catalog.baseUrl,
      apiKey,
      catalog.defaults,
      catalog.overrides,
      context.signal,
    );
    context.signal.throwIfAborted();
    await persistModels(context, catalog, models);
    return models;
  } catch (error) {
    if (context.signal.aborted) throw error;
    if (fallback.length > 0) return fallback;
    throw error;
  }
}

async function syncApexModels(
  context: RefreshContext,
  catalog: ApexCatalog,
): Promise<ApexModelConfig[]> {
  const cached = normalizeApexModels(
    context.stored?.models ?? [],
    catalog.defaults,
    catalog.overrides,
  );
  const fallback = catalog.initialModels.length > 0 ? catalog.initialModels : cached;
  if (!context.allowNetwork) return refreshOffline(context, catalog, fallback);
  if (isStoredCatalogFresh(context, cached)) return cached;
  const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
  if (!apiKey) return fallback;
  return refreshOnline(context, catalog, apiKey, fallback);
}

async function runApexRefreshCommand(context: ExtensionCommandContext): Promise<void> {
  const result = await context.modelRegistry.refresh({
    allowNetwork: process.env.PI_OFFLINE === undefined,
    force: true,
    providers: [PROVIDER_ID],
  });
  const error = result.errors.get(PROVIDER_ID);
  if (error) {
    context.ui.notify(error.message, "error");
    return;
  }
  const count = context.modelRegistry
    .getAll()
    .filter((model) => model.provider === PROVIDER_ID).length;
  context.ui.notify(`Refreshed ${count} Apex model${count === 1 ? "" : "s"}`, "info");
}

export default async function apexProvider(pi: ExtensionAPI): Promise<void> {
  const config = await readConfig(process.cwd());
  const baseUrl = resolveBaseUrl(config);
  if (!baseUrl) return;

  const defaults = resolveDefaults(config);
  const overrides = recordOrEmpty(config.overrides);
  const initialModels = await discoverInitialModels(baseUrl, defaults, overrides);
  const catalog: ApexCatalog = {
    baseUrl,
    api: resolveApi(config),
    defaults,
    overrides,
    initialModels,
  };

  pi.registerProvider(PROVIDER_ID, {
    name: "Callstack Apex",
    baseUrl,
    apiKey: "$CALLSTACK_APEX_API_KEY",
    api: catalog.api,
    models: catalog.initialModels,
    refreshModels: (context) => syncApexModels(context, catalog),
  });

  pi.on("session_start", async (_event, context) => {
    if (catalog.initialModels.length > 0 || process.env.PI_OFFLINE !== undefined) return;
    if (!context.modelRegistry.getProviderAuthStatus(PROVIDER_ID).configured) return;
    await context.modelRegistry.refresh({ allowNetwork: true, providers: [PROVIDER_ID] });
  });

  pi.registerCommand("apex-refresh", {
    description: "Refresh Callstack Apex models",
    handler: (_args, context) => runApexRefreshCommand(context),
  });
}
