import { isString } from "@choco-pi/code-mode/value-guards";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isCanonicalCodexSubscriptionModel, isOpenAICodexModel } from "../prompt/codex-model.ts";
import { isOpenAISubscriptionSignInModel } from "../openai-sign-in.ts";

export const DEFAULT_SUPPORTED_PROVIDERS = ["openai", "openai-codex"] as const;
export const DEFAULT_SUPPORTED_APIS = ["openai-responses", "openai-codex-responses"] as const;

type DefaultSupportedApi = (typeof DEFAULT_SUPPORTED_APIS)[number];

type RuntimeModel = Model<Api>;

type NativeCompactionFailureReason =
  | "disabled"
  | "missing-model"
  | "unsupported-provider"
  | "unsupported-api"
  | "missing-base-url"
  | "missing-api-key"
  | "unsupported-payload"
  | "payload-model-mismatch"
  | "openai-subscription-sign-in";

export type NativeCompactionSupportOptions = {
  enabled?: boolean | undefined;
  supportedProviders?: readonly string[] | undefined;
  supportedApis?: readonly string[] | undefined;
};

export type ResponsesCompatibleRequestPayload = {
  model: string;
  input: BoundaryValue[];
  instructions?: BoundaryValue | undefined;
  [key: string]: BoundaryValue;
};

export type NativeCompactionRuntime = {
  provider: string;
  api: DefaultSupportedApi;
  apiFamily: DefaultSupportedApi;
  codexTransport: boolean;
  model: string;
  baseUrl: string;
  apiKey?: string | undefined;
  headers?: ProviderHeaders | undefined;
  payload?: ResponsesCompatibleRequestPayload | undefined;
  currentModel: RuntimeModel;
};

export type NativeCompactionEnvironmentFailure = {
  ok: false;
  reason: NativeCompactionFailureReason;
  provider?: string | undefined;
  api?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
};

export type NativeCompactionEnvironmentSuccess = {
  ok: true;
  runtime: NativeCompactionRuntime;
};

export type NativeCompactionEnvironmentResolution =
  | NativeCompactionEnvironmentFailure
  | NativeCompactionEnvironmentSuccess;

function normalizeConfiguredSet(
  values: readonly string[] | undefined,
  defaults: readonly string[],
): Set<string> {
  const source = values && values.length > 0 ? values : defaults;
  return new Set(source.map((value) => value.trim()).filter((value) => value.length > 0));
}

function normalizeConfiguredProviderSet(values: readonly string[] | undefined): Set<string> {
  return new Set(
    [...normalizeConfiguredSet(values, DEFAULT_SUPPORTED_PROVIDERS)].map((value) =>
      value.toLowerCase(),
    ),
  );
}

export function normalizeBaseUrl(baseUrl: string | undefined | null): string | undefined {
  const normalized = baseUrl?.trim().replace(/\/+$/, "");
  return normalized === "" ? undefined : normalized;
}

async function resolveRequestAuth(
  ctx: ExtensionContext,
  model: RuntimeModel,
): Promise<{
  apiKey?: string | undefined;
  headers?: ProviderHeaders | undefined;
  baseUrl?: string | undefined;
}> {
  // SAFETY: Pi's ModelRegistry owns this optional auth method, and it is checked before invocation.
  const modelRegistry = ctx.modelRegistry as {
    getApiKeyAndHeaders?: (currentModel: RuntimeModel) =>
      | Promise<
          | {
              ok: true;
              apiKey?: string | undefined;
              headers?: ProviderHeaders | undefined;
              baseUrl?: string | undefined;
            }
          | { ok: false; error: string }
        >
      | undefined;
  };

  if (!(modelRegistry.getApiKeyAndHeaders instanceof Function)) {
    return {};
  }

  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  return auth?.ok ? { apiKey: auth.apiKey, headers: auth.headers, baseUrl: auth.baseUrl } : {};
}

export function isSupportedApi(api: string): api is DefaultSupportedApi {
  return DEFAULT_SUPPORTED_APIS.some((supportedApi) => supportedApi === api);
}

export function isResponsesCompatiblePayload(
  payload: BoundaryValue,
): payload is ResponsesCompatibleRequestPayload {
  if (!isJsonObject(payload)) {
    return false;
  }

  const candidate = payload;
  return isString(candidate.model!) && Array.isArray(candidate.input!);
}

interface RuntimeModelDescriptor {
  provider?: string | undefined;
  api?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
}

export function getRuntimeModelDescriptor(model: RuntimeModel | undefined): RuntimeModelDescriptor {
  if (!model) {
    const descriptor = {} satisfies RuntimeModelDescriptor;
    return descriptor;
  }

  const descriptor = {
    provider: model.provider,
    api: model.api,
    model: model.id,
    baseUrl: normalizeBaseUrl(model.baseUrl),
  } satisfies RuntimeModelDescriptor;
  return descriptor;
}

interface SupportedCompactionIdentity {
  provider: string;
  api: DefaultSupportedApi;
  model: string;
}

interface SupportedCompactionModel {
  ok: true;
  currentModel: RuntimeModel;
  descriptor: RuntimeModelDescriptor;
  identity: SupportedCompactionIdentity;
  providerSupported: boolean;
}

type CompactionPayloadResolution =
  | { ok: true; payload: ResponsesCompatibleRequestPayload | undefined }
  | { ok: false; reason: "unsupported-payload" | "payload-model-mismatch" };

function compactionFailure(
  reason: NativeCompactionFailureReason,
  descriptor?: RuntimeModelDescriptor,
): NativeCompactionEnvironmentFailure {
  return { ok: false, reason, ...descriptor };
}

function resolveSupportedCompactionModel(
  ctx: ExtensionContext,
  options: NativeCompactionSupportOptions,
): SupportedCompactionModel | NativeCompactionEnvironmentFailure {
  const currentModel = ctx.model;
  const descriptor = getRuntimeModelDescriptor(currentModel);
  const { provider, api, model } = descriptor;
  if (!currentModel || !provider || !api || !model) {
    return compactionFailure("missing-model", descriptor);
  }
  const supportedApis = normalizeConfiguredSet(options.supportedApis, DEFAULT_SUPPORTED_APIS);
  if (!supportedApis.has(api) || !isSupportedApi(api)) {
    return compactionFailure("unsupported-api", descriptor);
  }
  const supportedProviders = normalizeConfiguredProviderSet(options.supportedProviders);
  const providerSupported = supportedProviders.has(provider.trim().toLowerCase());
  if (!providerSupported && !isCanonicalCodexSubscriptionModel(currentModel)) {
    return compactionFailure("unsupported-provider", descriptor);
  }
  if (isOpenAISubscriptionSignInModel(currentModel, ctx.modelRegistry)) {
    return compactionFailure("openai-subscription-sign-in", descriptor);
  }
  return {
    ok: true,
    currentModel,
    descriptor,
    identity: { provider, api, model },
    providerSupported,
  };
}

function resolveCompactionPayload(
  payload: BoundaryValue | undefined,
  model: string,
): CompactionPayloadResolution {
  if (payload === undefined) return { ok: true, payload: undefined };
  if (!isResponsesCompatiblePayload(payload)) return { ok: false, reason: "unsupported-payload" };
  if (payload.model !== model) return { ok: false, reason: "payload-model-mismatch" };
  return { ok: true, payload };
}

export async function resolveNativeCompactionEnvironment(
  ctx: ExtensionContext,
  options: NativeCompactionSupportOptions = {},
  payload?: BoundaryValue,
): Promise<NativeCompactionEnvironmentResolution> {
  if (options.enabled === false) return compactionFailure("disabled");
  const supported = resolveSupportedCompactionModel(ctx, options);
  if (!supported.ok) return supported;
  const { currentModel, descriptor, identity } = supported;

  const { apiKey, headers, baseUrl: authBaseUrl } = await resolveRequestAuth(ctx, currentModel);
  const effectiveBaseUrl = normalizeBaseUrl(authBaseUrl) ?? descriptor.baseUrl;
  if (!effectiveBaseUrl) return compactionFailure("missing-base-url", descriptor);
  const canonicalSubscription = isCanonicalCodexSubscriptionModel({
    ...currentModel,
    baseUrl: effectiveBaseUrl,
  });
  if (!canonicalSubscription && !supported.providerSupported) {
    return compactionFailure("unsupported-provider", descriptor);
  }
  const codexTransport = isOpenAICodexModel(currentModel) || canonicalSubscription;

  const requestPayload = resolveCompactionPayload(payload, identity.model);
  if (!requestPayload.ok) return compactionFailure(requestPayload.reason, descriptor);

  const resolvedApiKey = apiKey ?? bearerToken(headers);
  if (!resolvedApiKey) return compactionFailure("missing-api-key", descriptor);

  return {
    ok: true,
    runtime: {
      provider: identity.provider,
      api: identity.api,
      apiFamily: identity.api,
      codexTransport,
      model: identity.model,
      baseUrl: effectiveBaseUrl,
      apiKey: resolvedApiKey,
      headers,
      payload: requestPayload.payload,
      currentModel: authBaseUrl ? { ...currentModel, baseUrl: effectiveBaseUrl } : currentModel,
    },
  };
}

function bearerToken(headers: ProviderHeaders | undefined): string | undefined {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== "authorization" || !isString(value)) continue;
    const match = /^Bearer\s+(.+)$/i.exec(value.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return undefined;
}
