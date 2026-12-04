import { isString } from "@choco-pi/code-mode/value-guards";
import { conditionalProperties } from "@choco-pi/code-mode/runtime-values";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { DEFAULT_CODEX_BASE_URL } from "../providers/openai-codex/constants.ts";
import { CODEX_CLI_ORIGINATOR, extractAccountId } from "../providers/openai-codex/headers.ts";
import { CODEX_CLIENT_VERSION, codexUserAgent } from "../providers/openai-codex/client-identity.ts";
import {
  OPENAI_PLATFORM_BASE_URL,
  isOpenAIPlatformModel,
  isOpenAISubscriptionSignInModel,
} from "./openai-sign-in.ts";
import {
  isCanonicalCodexAliasModel,
  isCanonicalCodexBaseUrl,
  isCanonicalCodexSubscriptionModel,
  isCodexTransportModel,
  isOpenAICodexModel,
} from "./prompt/codex-model.ts";

export const CODEX_TOOL_PROVIDER_UNSUPPORTED_MESSAGE =
  "web_run requires an OpenAI Responses provider or /login openai (Sign in with ChatGPT)";

export const CODEX_TOOL_PROVIDER_LOGIN_HINT =
  "run /login openai (Sign in with ChatGPT) or configure an openai API key; legacy fallback: /login openai-codex";

export const OPENAI_PLATFORM_WEB_RUN_UNSUPPORTED_REASON =
  "web_run needs the ChatGPT backend /alpha/search route, which api.openai.com does not serve; provider openai (Sign in with ChatGPT or API key) cannot run native web_run. Select an openai-codex (legacy) model to use it";

export interface CodexToolProvider {
  route: "openai-codex" | "configured-responses";
  baseUrl: string;
  responsesUrl: string;
  searchUrl: string;
  model: string | undefined;
  token: string;
  accountId: string;
  openAIPlatform?: { subscriptionSignIn: boolean };
}

export type CodexToolProviderErrorKind = "missing_credentials" | "auth" | "config" | "unsupported";

export type CodexToolCapability = "responses" | "search";

export interface CodexToolProviderOptions {
  capability?: CodexToolCapability | undefined;
}

export class CodexToolProviderError extends Error {
  readonly kind: CodexToolProviderErrorKind;

  constructor(kind: CodexToolProviderErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexToolProviderError";
    this.kind = kind;
  }
}

export type CodexToolProviderModelRegistry = Pick<
  ModelRegistry,
  "find" | "getAvailable" | "getAll" | "getApiKeyAndHeaders"
> &
  Partial<Pick<ModelRegistry, "isUsingOAuth">>;

export interface CodexToolProviderContext {
  model: Model<Api> | undefined;
  modelRegistry: CodexToolProviderModelRegistry;
}

export type AllowConfiguredCodexToolProvider = (model: Model<Api> | undefined) => boolean;

const OPENAI_CODEX_PROVIDER = "openai-codex";
const OPENAI_PROVIDER = "openai";
const PREFERRED_TOOL_MODEL_IDS = [
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-sol",
  "gpt-5.5",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
];

export function resolveCodexApiProviderBaseUrl(modelBaseUrl: string | undefined): string {
  const trimmed = modelBaseUrl?.trim();
  const base = trimmed === undefined || trimmed === "" ? DEFAULT_CODEX_BASE_URL : trimmed;
  const normalized = base.replace(/\/+$/, "");
  const url = URL.parse(normalized);
  if (url && (url.pathname === "" || url.pathname === "/")) return `${normalized}/api/codex`;
  if (normalized.endsWith("/codex/responses")) return normalized.slice(0, -"/responses".length);
  if (normalized.endsWith("/codex")) return normalized;
  if (normalized.endsWith("/backend-api") || normalized.endsWith("/api"))
    return `${normalized}/codex`;
  return normalized;
}

export function resolveCodexResponsesUrl(providerBaseUrl: string): string {
  const base = providerBaseUrl.replace(/\/+$/, "");
  if (base.endsWith("/codex/responses")) return base;
  return `${resolveCodexApiProviderBaseUrl(base)}/responses`;
}

export function resolveCodexSearchUrl(providerBaseUrl: string): string {
  const normalized = providerBaseUrl.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/alpha/search")) return normalized;
  const base = normalized.endsWith("/responses")
    ? normalized.slice(0, -"/responses".length)
    : resolveCodexApiProviderBaseUrl(normalized);
  return `${base}/alpha/search`;
}

function headerValue(headers: ProviderHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return isString(value) ? value : undefined;
  }
  return undefined;
}

function isResponsesModel(model: Model<Api> | undefined): boolean {
  return Boolean(model?.api.includes("responses"));
}

function isUsableOpenAICodexModel(model: Model<Api> | undefined): boolean {
  return isOpenAICodexModel(model) && isResponsesModel(model);
}

function firstOpenAICodexModel(models: Model<Api>[]): Model<Api> | undefined {
  return models.find(isUsableOpenAICodexModel);
}

function isUsableOpenAIPlatformModel(model: Model<Api> | undefined): boolean {
  return isOpenAIPlatformModel(model) && isResponsesModel(model);
}

export function resolveOpenAIPlatformAuthModel(
  registry: Pick<CodexToolProviderModelRegistry, "find" | "getAvailable">,
  preferredModelId?: string,
): Model<Api> | undefined {
  const available = registry.getAvailable().filter((model) => isUsableOpenAIPlatformModel(model));
  if (available.length === 0) return undefined;
  const ids = preferredModelId
    ? [preferredModelId, ...PREFERRED_TOOL_MODEL_IDS]
    : PREFERRED_TOOL_MODEL_IDS;
  for (const id of ids) {
    const found = registry.find(OPENAI_PROVIDER, id);
    if (
      found &&
      isUsableOpenAIPlatformModel(found) &&
      available.some((model) => model.id === found.id)
    )
      return found;
  }
  return available[0];
}

function resolveOpenAICodexAuthModel(
  registry: CodexToolProviderModelRegistry,
  preferredModelId?: string,
): Model<Api> | undefined {
  const direct = preferredModelId
    ? registry.find(OPENAI_CODEX_PROVIDER, preferredModelId)
    : undefined;
  if (isUsableOpenAICodexModel(direct)) return direct;
  const preferred = PREFERRED_TOOL_MODEL_IDS.map((id) =>
    registry.find(OPENAI_CODEX_PROVIDER, id),
  ).find((model): model is Model<Api> => isUsableOpenAICodexModel(model));
  if (preferred) return preferred;
  const available = firstOpenAICodexModel(registry.getAvailable());
  return available ?? firstOpenAICodexModel(registry.getAll());
}

function resolveCodexToolAuthModel(
  ctx: CodexToolProviderContext,
  allowConfiguredProvider?: AllowConfiguredCodexToolProvider,
): Model<Api> {
  const model = ctx.model;
  if (model && isCodexTransportModel(model) && isResponsesModel(model)) return model;
  if (model && isUsableOpenAIPlatformModel(model)) return model;
  if (model && isResponsesModel(model) && allowConfiguredProvider?.(model)) return model;
  const openAIModel = resolveOpenAIPlatformAuthModel(ctx.modelRegistry, ctx.model?.id);
  if (openAIModel) return openAIModel;
  const openAICodexModel = resolveOpenAICodexAuthModel(ctx.modelRegistry, ctx.model?.id);
  if (openAICodexModel) return openAICodexModel;
  throw new CodexToolProviderError(
    "missing_credentials",
    `${CODEX_TOOL_PROVIDER_UNSUPPORTED_MESSAGE}; ${CODEX_TOOL_PROVIDER_LOGIN_HINT}`,
  );
}

function assertCapability(model: Model<Api>, capability: CodexToolCapability | undefined): void {
  if (capability === "search" && isOpenAIPlatformModel(model))
    throw new CodexToolProviderError("unsupported", OPENAI_PLATFORM_WEB_RUN_UNSUPPORTED_REASON);
}

function resolveConfiguredResponsesUrl(modelBaseUrl: string | undefined): string {
  const base = modelBaseUrl?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("Configured Responses provider is missing a base URL");
  return base.endsWith("/responses") ? base : `${base}/responses`;
}

export async function resolveCodexToolProvider(
  ctx: CodexToolProviderContext,
  allowConfiguredProvider?: AllowConfiguredCodexToolProvider,
  options: CodexToolProviderOptions = {},
): Promise<CodexToolProvider> {
  const model = resolveCodexToolAuthModel(ctx, allowConfiguredProvider);
  assertCapability(model, options.capability);
  return resolveCodexToolProviderForModel(ctx.modelRegistry, model);
}

export async function resolveOpenAICodexToolProvider(
  modelRegistry: CodexToolProviderModelRegistry,
): Promise<CodexToolProvider> {
  const openAIModel = resolveOpenAIPlatformAuthModel(modelRegistry);
  if (openAIModel) assertCapability(openAIModel, "search");
  const model = resolveOpenAICodexAuthModel(modelRegistry);
  if (!model) {
    throw new CodexToolProviderError(
      "missing_credentials",
      `${CODEX_TOOL_PROVIDER_UNSUPPORTED_MESSAGE}; ${CODEX_TOOL_PROVIDER_LOGIN_HINT}`,
    );
  }
  return resolveCodexToolProviderForModel(modelRegistry, model, true);
}

type ToolProviderAuth = Extract<
  Awaited<ReturnType<CodexToolProviderModelRegistry["getApiKeyAndHeaders"]>>,
  { ok: true }
>;

function resolveToolProviderTransport(
  model: Model<Api>,
  resolvedBaseUrl: string,
  requireOpenAI: boolean,
): boolean {
  const stockOpenAICodex = isOpenAICodexModel(model);
  const canonicalSubscription = isCanonicalCodexSubscriptionModel({
    ...model,
    baseUrl: resolvedBaseUrl,
  });
  const canonicalAlias = isCanonicalCodexAliasModel(model);
  if (canonicalAlias && !isCanonicalCodexBaseUrl(resolvedBaseUrl)) {
    throw new CodexToolProviderError(
      "config",
      "Canonical OpenAI Codex subscription auth is required.",
    );
  }
  const codexTransport = stockOpenAICodex || canonicalSubscription;
  if (requireOpenAI && (!codexTransport || !isCanonicalCodexBaseUrl(resolvedBaseUrl))) {
    throw new CodexToolProviderError(
      "config",
      "Resolved credential is not a canonical OpenAI Codex subscription.",
    );
  }
  return codexTransport;
}

function resolveToolProviderToken(auth: ToolProviderAuth, codexTransport: boolean): string {
  const authorization = headerValue(auth.headers, "Authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim();
  const token = codexTransport ? (auth.apiKey ?? authorization) : (authorization ?? auth.apiKey);
  if (!token)
    throw new CodexToolProviderError(
      "missing_credentials",
      CODEX_TOOL_PROVIDER_UNSUPPORTED_MESSAGE,
    );
  return token;
}

function resolveToolProviderBaseUrl(resolvedBaseUrl: string, codexTransport: boolean): string {
  const baseUrl = codexTransport
    ? resolveCodexApiProviderBaseUrl(resolvedBaseUrl)
    : resolvedBaseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl)
    throw new CodexToolProviderError(
      "config",
      "Configured Responses provider is missing a base URL",
    );
  return baseUrl;
}

function toolProviderAccountId(
  auth: ToolProviderAuth,
  token: string,
  codexTransport: boolean,
): string {
  return (
    headerValue(auth.headers, "chatgpt-account-id") ??
    (codexTransport ? extractAccountId(token) : "")
  );
}

async function resolveCodexToolProviderForModel(
  modelRegistry: CodexToolProviderModelRegistry,
  model: Model<Api>,
  requireOpenAI: boolean = false,
): Promise<CodexToolProvider> {
  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new CodexToolProviderError("auth", auth.error);
  const resolvedBaseUrl = auth.baseUrl ?? model.baseUrl;
  const codexTransport = resolveToolProviderTransport(model, resolvedBaseUrl, requireOpenAI);
  const token = resolveToolProviderToken(auth, codexTransport);
  const baseUrl = resolveToolProviderBaseUrl(resolvedBaseUrl, codexTransport);
  const responsesUrl = codexTransport
    ? resolveCodexResponsesUrl(baseUrl)
    : resolveConfiguredResponsesUrl(baseUrl);
  const openAIPlatform =
    !codexTransport &&
    isOpenAIPlatformModel(model) &&
    baseUrl.replace(/\/+$/, "") === OPENAI_PLATFORM_BASE_URL;
  return {
    route: codexTransport ? "openai-codex" : "configured-responses",
    baseUrl,
    responsesUrl,
    searchUrl: resolveCodexSearchUrl(responsesUrl),
    model: model.id,
    token,
    accountId: openAIPlatform ? "" : toolProviderAccountId(auth, token, codexTransport),
    ...conditionalProperties(openAIPlatform, {
      openAIPlatform: {
        subscriptionSignIn: isOpenAISubscriptionSignInModel(model, {
          isUsingOAuth: (candidate) => modelRegistry.isUsingOAuth?.(candidate) ?? false,
        }),
      },
    }),
  };
}

export function codexToolProviderHeaders(provider: CodexToolProvider): Headers {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${provider.token}`);
  if (!provider.openAIPlatform) headers.set("ChatGPT-Account-ID", provider.accountId);
  headers.set("originator", CODEX_CLI_ORIGINATOR);
  headers.set("User-Agent", codexUserAgent(CODEX_CLI_ORIGINATOR));
  headers.set("version", CODEX_CLIENT_VERSION);
  headers.set("content-type", "application/json");
  return headers;
}

export function codexToolProviderEnv(provider: CodexToolProvider): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODEX_ACCESS_TOKEN: provider.token,
    PI_CODEX_ACCOUNT_ID: provider.accountId,
    PI_CODEX_BASE_URL: provider.baseUrl,
    PI_CODEX_RESPONSES_URL: provider.responsesUrl,
    PI_CODEX_SEARCH_URL: provider.searchUrl,
    ...conditionalProperties(Boolean(provider.model), { PI_CODEX_MODEL: provider.model }),
  };
  if (provider.route === "configured-responses") delete env.PI_CODEX_AGENT_IDENTITY_JWT;
  return env;
}
