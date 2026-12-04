import { parseJsonValue } from "@choco-pi/shared/json";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import { hasRuntimeType, type RuntimeValue } from "./parsing.ts";

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { piStateRoot } from "@choco-pi/shared/pi-paths";

export type BrowserDefaultProfilePolicy = "explicit-only" | "authenticated-only" | "always";
export type AgentBrowserConfigScope = "global" | "project" | "override" | "env-fallback";
export type ConfigLayerScope = "global" | "project" | "override";
export type CredentialSourceKind = "literal" | "env" | "command";
export type WebSearchProvider = "exa" | "brave";
export type WebSearchProviderConfigKey = "exaApiKey" | "braveApiKey";
export interface WebSearchProviderDescriptor {
  provider: WebSearchProvider;
  apiKeyEnv: string;
  configKey: WebSearchProviderConfigKey;
  label: string;
}
export interface BrowserDefaultProfileConfig {
  name: string;
  policy?: BrowserDefaultProfilePolicy;
}
export interface WebSearchConfig {
  enabled?: boolean;
  preferredProvider?: WebSearchProvider;
  braveApiKey?: string;
  exaApiKey?: string;
}
export interface BrowserConfig {
  defaultProfile?: BrowserDefaultProfileConfig;
  executablePath?: string;
}
export interface AgentBrowserConfig {
  version?: 1;
  webSearch?: WebSearchConfig;
  browser?: BrowserConfig;
}
export interface ConfigLayer {
  config: AgentBrowserConfig;
  path: string;
  scope: ConfigLayerScope;
}
export interface CredentialSource {
  kind: CredentialSourceKind;
  provider?: WebSearchProvider;
  rawValue: string;
  scope: AgentBrowserConfigScope;
}
export interface WebSearchCredentialSources {
  exa?: CredentialSource;
  brave?: CredentialSource;
}
export interface AgentBrowserConfigPaths {
  global: string;
  project: string;
  override?: string;
}
export interface AgentBrowserConfigLoadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  includeProjectConfig?: boolean;
}
export interface AgentBrowserConfigState {
  browserDefaultProfile?: Required<BrowserDefaultProfileConfig>;
  browserDefaultProfileScope?: ConfigLayerScope;
  browserExecutablePath?: string;
  browserExecutablePathScope?: ConfigLayerScope;
  trustedBrowserDefaultProfile?: Required<BrowserDefaultProfileConfig>;
  trustedBrowserDefaultProfileScope?: ConfigLayerScope;
  trustedBrowserExecutablePath?: string;
  trustedBrowserExecutablePathScope?: ConfigLayerScope;
  config: AgentBrowserConfig;
  webSearchCredentialSources: WebSearchCredentialSources;
  webSearchEnabled: boolean;
  webSearchPreferredProvider: WebSearchProvider;
  errors: string[];
  layers: ConfigLayer[];
  paths: AgentBrowserConfigPaths;
  projectConfigIncluded: boolean;
  warnings: string[];
}
export interface ConfigFileSummary {
  scope: string;
  path: string;
  exists: boolean;
}

export interface WebSearchCredentialSourcesOptions {
  env: NodeJS.ProcessEnv;
  layers: ConfigLayer[];
  mergedConfig: AgentBrowserConfig;
}

export interface AgentBrowserConfigStateOptions extends WebSearchCredentialSourcesOptions {
  errors: string[];
  paths: AgentBrowserConfigPaths;
  projectConfigIncluded?: boolean;
  warnings: string[];
}

interface ConfigLayerCandidate {
  path: string;
  scope: ConfigLayerScope;
}

const BROWSER_DEFAULT_PROFILE_POLICIES: readonly BrowserDefaultProfilePolicy[] = [
  "explicit-only",
  "authenticated-only",
  "always",
];

const CONFIG_DIR_NAME = ".pi";

export const AGENT_BROWSER_CONFIG_ENV = "PI_AGENT_BROWSER_CONFIG";
export const BRAVE_API_KEY_ENV = "BRAVE_API_KEY";
export const EXA_API_KEY_ENV = "EXA_API_KEY";
export const CONFIG_RELATIVE_PATH = [
  CONFIG_DIR_NAME,
  "config",
  "pi-agent-browser-native",
  "config.json",
];
export const GLOBAL_CONFIG_RELATIVE_PATH = [
  CONFIG_DIR_NAME,
  "config",
  "pi-agent-browser-native",
  "config.json",
];
export const SECRET_COMMAND_TIMEOUT_MS = 15_000;

export const WEB_SEARCH_PROVIDER_DESCRIPTORS: Readonly<
  Record<WebSearchProvider, WebSearchProviderDescriptor>
> = Object.freeze({
  exa: Object.freeze({
    provider: "exa",
    apiKeyEnv: EXA_API_KEY_ENV,
    configKey: "exaApiKey",
    label: "Exa",
  }),
  brave: Object.freeze({
    provider: "brave",
    apiKeyEnv: BRAVE_API_KEY_ENV,
    configKey: "braveApiKey",
    label: "Brave Search",
  }),
});
export const WEB_SEARCH_PROVIDERS: readonly WebSearchProvider[] = Object.freeze(["exa", "brave"]);
export const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProvider = "exa";
export const WEB_SEARCH_PROVIDER_CONFIG_KEYS: Readonly<
  Record<WebSearchProvider, WebSearchProviderConfigKey>
> = Object.freeze({
  exa: WEB_SEARCH_PROVIDER_DESCRIPTORS.exa.configKey,
  brave: WEB_SEARCH_PROVIDER_DESCRIPTORS.brave.configKey,
});
export const WEB_SEARCH_PROVIDER_ENV_VARS: Readonly<Record<WebSearchProvider, string>> =
  Object.freeze({
    exa: WEB_SEARCH_PROVIDER_DESCRIPTORS.exa.apiKeyEnv,
    brave: WEB_SEARCH_PROVIDER_DESCRIPTORS.brave.apiKeyEnv,
  });

export function isWebSearchProvider(value: RuntimeValue): value is WebSearchProvider {
  return (
    hasRuntimeType(value, "string") && WEB_SEARCH_PROVIDERS.some((provider) => provider === value)
  );
}

function isBrowserDefaultProfilePolicy(value: string): value is BrowserDefaultProfilePolicy {
  return BROWSER_DEFAULT_PROFILE_POLICIES.some((policy) => policy === value);
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  return value;
}

export function getWebSearchProviderDescriptor(
  provider: WebSearchProvider,
): WebSearchProviderDescriptor {
  const descriptor = WEB_SEARCH_PROVIDER_DESCRIPTORS[provider];
  if (!descriptor) throw new Error(`Unknown web-search provider: ${provider}`);
  return descriptor;
}

export function getWebSearchProviderLabel(provider: WebSearchProvider): string {
  return getWebSearchProviderDescriptor(provider).label;
}

export function getWebSearchProviderEnvVar(provider: WebSearchProvider): string {
  return getWebSearchProviderDescriptor(provider).apiKeyEnv;
}

export function getWebSearchProviderConfigKey(
  provider: WebSearchProvider,
): WebSearchProviderConfigKey {
  return getWebSearchProviderDescriptor(provider).configKey;
}

export function getGlobalAgentBrowserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home =
    nonEmptyString(env.HOME?.trim()) ?? nonEmptyString(env.USERPROFILE?.trim()) ?? homedir();
  const [, ...relativeToStateRoot] = GLOBAL_CONFIG_RELATIVE_PATH;
  return join(piStateRoot(env, home), ...relativeToStateRoot);
}

export function getProjectAgentBrowserConfigPath(cwd: string = process.cwd()): string {
  return resolve(cwd, ...CONFIG_RELATIVE_PATH);
}

export function getAgentBrowserConfigPaths(
  options: Pick<AgentBrowserConfigLoadOptions, "cwd" | "env"> = {},
): AgentBrowserConfigPaths {
  const env = options.env ?? process.env;
  const override = env[AGENT_BROWSER_CONFIG_ENV]?.trim();
  const global = getGlobalAgentBrowserConfigPath(env);
  const project = getProjectAgentBrowserConfigPath(options.cwd);
  return override ? { global, override: resolve(override), project } : { global, project };
}

export function mergeAgentBrowserConfig(
  base: AgentBrowserConfig,
  override: AgentBrowserConfig,
): AgentBrowserConfig {
  return {
    ...base,
    ...override,
    browser: {
      ...base.browser,
      ...override.browser,
      defaultProfile: override.browser?.defaultProfile ?? base.browser?.defaultProfile,
    },
    webSearch: {
      ...base.webSearch,
      ...override.webSearch,
    },
  };
}

function validateString(value: RuntimeValue, path: string, errors: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (!hasRuntimeType(value, "string")) {
    errors.push(`${path} must be a string.`);
    return undefined;
  }
  return value;
}

function validateBoolean(value: RuntimeValue, path: string, errors: string[]): boolean | undefined {
  if (value === undefined) return undefined;
  if (!hasRuntimeType(value, "boolean")) {
    errors.push(`${path} must be a boolean.`);
    return undefined;
  }
  return value;
}

export function validateWebSearchProvider(
  value: RuntimeValue,
  path: string,
  errors: string[],
): WebSearchProvider | undefined {
  if (value === undefined) return undefined;
  const provider = validateString(value, path, errors)?.trim();
  if (provider === undefined) return undefined;
  if (!isWebSearchProvider(provider)) {
    errors.push(`${path} must be one of ${WEB_SEARCH_PROVIDERS.join(", ")}.`);
    return undefined;
  }
  return provider;
}

function validateBrowserDefaultProfile(
  value: RuntimeValue,
  path: string,
  errors: string[],
): Required<BrowserDefaultProfileConfig> | undefined {
  if (value === undefined) return undefined;
  if (!isRuntimeRecord(value)) {
    errors.push(`${path} must be an object.`);
    return undefined;
  }
  const name = validateString(value.name, `${path}.name`, errors)?.trim();
  if (!name) {
    errors.push(`${path}.name must not be blank.`);
    return undefined;
  }
  const rawPolicy = validateString(value.policy, `${path}.policy`, errors);
  const policy = rawPolicy ?? "authenticated-only";
  if (!isBrowserDefaultProfilePolicy(policy)) {
    errors.push(`${path}.policy must be one of explicit-only, authenticated-only, always.`);
    return undefined;
  }
  return { name, policy };
}

export function isPlaintextCredentialValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  return Boolean(trimmed) && !trimmed.startsWith("!") && !trimmed.startsWith("$");
}

export function isProjectSafeCredentialValueForProvider(
  rawValue: string,
  _provider: WebSearchProvider,
): boolean {
  return rawValue.trim().length > 0;
}

const RECOGNIZED_CONFIG_KEYS = ["version", "webSearch", "browser"];

function validateWebSearchConfig(
  rawWebSearch: RuntimeValue,
  path: string,
  errors: string[],
): WebSearchConfig | undefined {
  if (!isRuntimeRecord(rawWebSearch)) {
    errors.push(`${path}.webSearch must be an object.`);
    return undefined;
  }
  const webSearch: WebSearchConfig = {};
  const enabled = validateBoolean(rawWebSearch.enabled, `${path}.webSearch.enabled`, errors);
  if (enabled !== undefined) webSearch.enabled = enabled;
  const preferredProvider = validateWebSearchProvider(
    rawWebSearch.preferredProvider,
    `${path}.webSearch.preferredProvider`,
    errors,
  );
  if (preferredProvider) webSearch.preferredProvider = preferredProvider;
  for (const provider of WEB_SEARCH_PROVIDERS) {
    const descriptor = getWebSearchProviderDescriptor(provider);
    const apiKey = validateString(
      rawWebSearch[descriptor.configKey],
      `${path}.webSearch.${descriptor.configKey}`,
      errors,
    );
    if (apiKey !== undefined) webSearch[descriptor.configKey] = apiKey;
  }
  return Object.keys(webSearch).length > 0 ? webSearch : undefined;
}

function validateBrowserConfig(
  rawBrowser: RuntimeValue,
  path: string,
  errors: string[],
): BrowserConfig | undefined {
  if (!isRuntimeRecord(rawBrowser)) {
    errors.push(`${path}.browser must be an object.`);
    return undefined;
  }
  const browser: BrowserConfig = {};
  const defaultProfile = validateBrowserDefaultProfile(
    rawBrowser.defaultProfile,
    `${path}.browser.defaultProfile`,
    errors,
  );
  if (defaultProfile) browser.defaultProfile = defaultProfile;
  const executablePath = validateString(
    rawBrowser.executablePath,
    `${path}.browser.executablePath`,
    errors,
  )?.trim();
  if (executablePath) browser.executablePath = executablePath;
  return browser;
}

export function validateAgentBrowserConfig(
  value: RuntimeValue,
  path: string,
  errors: string[],
  warnings: string[],
): AgentBrowserConfig | undefined {
  if (!isRuntimeRecord(value)) {
    errors.push(`${path} must contain a JSON object.`);
    return undefined;
  }
  if (value.version !== undefined && value.version !== 1) {
    errors.push(`${path}.version must be 1 when present.`);
  }
  const config: AgentBrowserConfig = value.version === 1 ? { version: 1 } : {};
  if (value.webSearch !== undefined) {
    const webSearch = validateWebSearchConfig(value.webSearch, path, errors);
    if (webSearch) config.webSearch = webSearch;
  }
  if (value.browser !== undefined) {
    const browser = validateBrowserConfig(value.browser, path, errors);
    if (browser) config.browser = browser;
  }
  for (const key of Object.keys(value)) {
    if (!RECOGNIZED_CONFIG_KEYS.includes(key)) {
      warnings.push(
        `${path}.${key} is not a recognized pi-agent-browser-native config field and was ignored.`,
      );
    }
  }
  return config;
}

export function parseAgentBrowserConfigLayer(
  raw: string,
  path: string,
  scope: ConfigLayerScope,
  errors: string[],
  warnings: string[],
): ConfigLayer | undefined {
  let parsed: RuntimeValue;
  try {
    parsed = parseJsonValue(raw);
  } catch (error) {
    errors.push(
      `Could not parse ${scope} config ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  const config = validateAgentBrowserConfig(parsed, path, errors, warnings);
  return config ? { config, path, scope } : undefined;
}

export function classifyCredentialSource(
  rawValue: string,
  scope: AgentBrowserConfigScope,
  provider?: WebSearchProvider,
): CredentialSource | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("!")) return { kind: "command", provider, rawValue: trimmed, scope };
  if (trimmed.includes("$")) return { kind: "env", provider, rawValue: trimmed, scope };
  return { kind: "literal", provider, rawValue: trimmed, scope };
}

function getBrowserDefaultProfile(
  config: AgentBrowserConfig,
): Required<BrowserDefaultProfileConfig> | undefined {
  const profile = config.browser?.defaultProfile;
  if (!profile?.name.trim()) return undefined;
  return { name: profile.name.trim(), policy: profile.policy ?? "authenticated-only" };
}

function getBrowserExecutablePath(config: AgentBrowserConfig): string | undefined {
  return nonEmptyString(config.browser?.executablePath?.trim());
}

function getBrowserDefaultProfileScope(layers: ConfigLayer[]): ConfigLayerScope | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer?.config.browser?.defaultProfile !== undefined) return layer.scope;
  }
  return undefined;
}

function getBrowserExecutablePathScope(layers: ConfigLayer[]): ConfigLayerScope | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer?.config.browser?.executablePath !== undefined) return layer.scope;
  }
  return undefined;
}

function getTrustedBrowserDefaultProfile(
  layers: ConfigLayer[],
): { profile: Required<BrowserDefaultProfileConfig>; scope: ConfigLayerScope } | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (!layer) continue;
    const profile = getBrowserDefaultProfile(layer.config);
    if (profile) return { profile, scope: layer.scope };
  }
  return undefined;
}

function getTrustedBrowserExecutablePath(
  layers: ConfigLayer[],
): { executablePath: string; scope: ConfigLayerScope } | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (!layer) continue;
    const executablePath = getBrowserExecutablePath(layer.config);
    if (executablePath) return { executablePath, scope: layer.scope };
  }
  return undefined;
}

function getWebSearchCredentialScope(
  layers: ConfigLayer[],
  key: WebSearchProviderConfigKey,
): ConfigLayerScope {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer?.config.webSearch?.[key] !== undefined) return layer.scope;
  }
  return "global";
}

export function buildWebSearchCredentialSources(
  options: WebSearchCredentialSourcesOptions,
): WebSearchCredentialSources {
  const sources: WebSearchCredentialSources = {};
  for (const provider of WEB_SEARCH_PROVIDERS) {
    const descriptor = getWebSearchProviderDescriptor(provider);
    const apiKey = options.mergedConfig.webSearch?.[descriptor.configKey];
    if (apiKey !== undefined) {
      sources[provider] = classifyCredentialSource(
        apiKey,
        getWebSearchCredentialScope(options.layers, descriptor.configKey),
        provider,
      );
    }
    if (!sources[provider] && options.env[descriptor.apiKeyEnv]?.trim()) {
      sources[provider] = {
        kind: "literal",
        provider,
        rawValue: options.env[descriptor.apiKeyEnv] ?? "",
        scope: "env-fallback",
      };
    }
  }
  return sources;
}

export function buildAgentBrowserConfigState(
  options: AgentBrowserConfigStateOptions,
): AgentBrowserConfigState {
  const webSearchCredentialSources = buildWebSearchCredentialSources(options);
  const trustedBrowserDefaultProfile = getTrustedBrowserDefaultProfile(options.layers);
  const trustedBrowserExecutablePath = getTrustedBrowserExecutablePath(options.layers);
  return {
    browserDefaultProfile: getBrowserDefaultProfile(options.mergedConfig),
    browserDefaultProfileScope: getBrowserDefaultProfileScope(options.layers),
    browserExecutablePath: getBrowserExecutablePath(options.mergedConfig),
    browserExecutablePathScope: getBrowserExecutablePathScope(options.layers),
    trustedBrowserDefaultProfile: trustedBrowserDefaultProfile?.profile,
    trustedBrowserDefaultProfileScope: trustedBrowserDefaultProfile?.scope,
    trustedBrowserExecutablePath: trustedBrowserExecutablePath?.executablePath,
    trustedBrowserExecutablePathScope: trustedBrowserExecutablePath?.scope,
    config: options.mergedConfig,
    webSearchCredentialSources,
    webSearchEnabled: options.mergedConfig.webSearch?.enabled !== false,
    webSearchPreferredProvider:
      options.mergedConfig.webSearch?.preferredProvider ?? DEFAULT_WEB_SEARCH_PROVIDER,
    errors: options.errors,
    layers: options.layers,
    paths: options.paths,
    projectConfigIncluded:
      options.projectConfigIncluded ?? options.layers.some((layer) => layer.scope === "project"),
    warnings: options.warnings,
  };
}

function readConfigLayerSync(
  path: string,
  scope: ConfigLayerScope,
  errors: string[],
  warnings: string[],
): ConfigLayer | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error && hasRuntimeType(error, "object") && "code" in error && error.code === "ENOENT")
      return undefined;
    errors.push(
      `Could not read ${scope} config ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  return parseAgentBrowserConfigLayer(raw, path, scope, errors, warnings);
}

export function loadAgentBrowserConfigStateSync(
  options: AgentBrowserConfigLoadOptions = {},
): AgentBrowserConfigState {
  const env = options.env ?? process.env;
  const paths = getAgentBrowserConfigPaths({ cwd: options.cwd, env });
  const includeProjectConfig = options.includeProjectConfig !== false;
  const errors: string[] = [];
  const warnings: string[] = [];
  const projectCandidates: ConfigLayerCandidate[] = includeProjectConfig
    ? [{ path: paths.project, scope: "project" }]
    : [];
  const overrideCandidates: ConfigLayerCandidate[] = paths.override
    ? [{ path: paths.override, scope: "override" }]
    : [];
  const layerCandidates: ConfigLayerCandidate[] = [
    { path: paths.global, scope: "global" },
    ...projectCandidates,
    ...overrideCandidates,
  ];
  const layers: ConfigLayer[] = [];
  let mergedConfig: AgentBrowserConfig = {};
  for (const candidate of layerCandidates) {
    const layer = readConfigLayerSync(candidate.path, candidate.scope, errors, warnings);
    if (!layer) continue;
    layers.push(layer);
    mergedConfig = mergeAgentBrowserConfig(mergedConfig, layer.config);
  }
  return buildAgentBrowserConfigState({
    env,
    errors,
    layers,
    mergedConfig,
    paths,
    projectConfigIncluded: includeProjectConfig,
    warnings,
  });
}

export function resolveEnvInterpolations(
  rawValue: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let output = "";
  for (let index = 0; index < rawValue.length; index += 1) {
    const char = rawValue.charAt(index);
    if (char !== "$") {
      output += char;
      continue;
    }
    const next = rawValue[index + 1];
    if (next === "$") {
      output += "$";
      index += 1;
      continue;
    }
    if (next === "!") {
      output += "!";
      index += 1;
      continue;
    }
    let name = "";
    if (next === "{") {
      const end = rawValue.indexOf("}", index + 2);
      if (end === -1) return undefined;
      name = rawValue.slice(index + 2, end);
      index = end;
    } else {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rawValue.slice(index + 1));
      if (!match) {
        output += "$";
        continue;
      }
      name = match[1] ?? "";
      index += name.length;
    }
    if (!name) return undefined;
    const value = env[name];
    if (value === undefined) return undefined;
    output += value;
  }
  return output;
}

export function getWebSearchProviderOrder(
  state: Pick<AgentBrowserConfigState, "webSearchPreferredProvider">,
  requestedProvider?: WebSearchProvider | "auto",
): WebSearchProvider[] {
  if (requestedProvider && requestedProvider !== "auto") return [requestedProvider];
  const preferred = state.webSearchPreferredProvider;
  return [preferred, ...WEB_SEARCH_PROVIDERS.filter((provider) => provider !== preferred)];
}

export function getWebSearchCredentialSource(
  state: Pick<AgentBrowserConfigState, "webSearchCredentialSources">,
  provider: WebSearchProvider,
): CredentialSource | undefined {
  return state.webSearchCredentialSources[provider];
}

export function hasPotentialCredentialSource(
  source: CredentialSource | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!source) return false;
  if (source.kind === "command") return true;
  if (source.kind === "env") return Boolean(resolveEnvInterpolations(source.rawValue, env)?.trim());
  return Boolean(source.rawValue.trim());
}

export function canRegisterWebSearchTool(
  state: Pick<
    AgentBrowserConfigState,
    "errors" | "webSearchCredentialSources" | "webSearchEnabled"
  >,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!state.webSearchEnabled || state.errors.length > 0) return false;
  return WEB_SEARCH_PROVIDERS.some((provider) =>
    hasPotentialCredentialSource(state.webSearchCredentialSources[provider], env),
  );
}

export function getCredentialSourceSummary(
  source: CredentialSource | undefined,
  provider?: WebSearchProvider,
): string {
  if (!source) return "not configured";
  if (source.kind === "command") return `configured via command (${source.scope})`;
  if (source.kind === "env") return `configured via environment interpolation (${source.scope})`;
  if (source.scope === "env-fallback") {
    return `configured via ${getWebSearchProviderEnvVar(provider ?? source.provider ?? DEFAULT_WEB_SEARCH_PROVIDER)} environment fallback`;
  }
  return `configured as plaintext ${source.scope} value [redacted]`;
}

export function formatBrowserProfileStatus(
  state: Pick<AgentBrowserConfigState, "browserDefaultProfile" | "browserDefaultProfileScope">,
): string {
  const profile = state.browserDefaultProfile;
  if (!profile) return "not configured";
  const scope = state.browserDefaultProfileScope ?? "unknown";
  return `${profile.name} (policy: ${profile.policy}; ${scope})`;
}

export function formatBrowserExecutableStatus(
  state: Pick<AgentBrowserConfigState, "browserExecutablePath" | "browserExecutablePathScope">,
): string {
  const executablePath = state.browserExecutablePath;
  if (!executablePath) return "not configured";
  const scope = state.browserExecutablePathScope ?? "unknown";
  return `${executablePath} (${scope})`;
}

export function summarizeConfigFiles(
  state: Pick<AgentBrowserConfigState, "paths">,
  exists: (path: string) => boolean = existsSync,
): ConfigFileSummary[] {
  const overrideEntries: Array<[string, string]> = state.paths.override
    ? [["override", state.paths.override]]
    : [];
  const entries: Array<[string, string]> = [
    ["global", state.paths.global],
    ["project", state.paths.project],
    ...overrideEntries,
  ];
  return entries.map(([scope, path]) => ({ scope, path, exists: exists(path) }));
}
