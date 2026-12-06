import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { codexBackgroundAccountScope, extractCodexAccountId } from "@choco-pi/shared/codex-model";
import { ANTHROPIC_BACKEND_ID } from "../anthropic/backend.ts";
import { authModeOf } from "../anthropic/capability.ts";
import { xaiAuthModeOf } from "../xai/capability.ts";
import type { BackgroundCompactionSettings, ProviderScope } from "../background/contract.ts";
import {
  CODEX_BACKEND_SETTING_ID,
  isBackendEnabled,
  XAI_BACKEND_SETTING_ID,
} from "../background/settings.ts";

type AuthRegistry = Pick<ExtensionContext["modelRegistry"], "getApiKeyAndHeaders">;

export async function resolveProviderScope(
  model: Model<Api>,
  registry: AuthRegistry,
  settings: Readonly<BackgroundCompactionSettings>,
): Promise<ProviderScope> {
  const scope: ProviderScope = { provider: model.provider, model: model.id };
  if (model.baseUrl.length > 0) scope.baseUrl = model.baseUrl;
  if (isBackendEnabled(ANTHROPIC_BACKEND_ID, settings) && model.api === "anthropic-messages") {
    await bindAnthropicAuthMode(scope, model, registry);
  }
  if (isBackendEnabled(CODEX_BACKEND_SETTING_ID, settings) && model.provider === "openai-codex") {
    await bindCodexAccount(scope, model, registry);
  }
  if (
    isBackendEnabled(XAI_BACKEND_SETTING_ID, settings) &&
    model.provider === "xai" &&
    model.api === "openai-responses"
  ) {
    await bindXaiAuthMode(scope, model, registry);
  }
  return scope;
}

async function bindAnthropicAuthMode(
  scope: ProviderScope,
  model: Model<Api>,
  registry: AuthRegistry,
): Promise<void> {
  const auth = await registry.getApiKeyAndHeaders(model);
  const mode = auth.ok ? authModeOf(auth.apiKey) : undefined;
  if (mode !== undefined) scope.authMode = mode;
}

async function bindCodexAccount(
  scope: ProviderScope,
  model: Model<Api>,
  registry: AuthRegistry,
): Promise<void> {
  const auth = await registry.getApiKeyAndHeaders(model);
  if (!auth.ok || auth.apiKey === undefined || auth.apiKey.length === 0) return;
  const accountId = readCodexAccountId(auth.apiKey);
  if (accountId === undefined) return;
  scope.authMode = "oauth";
  scope.accountScope = codexBackgroundAccountScope(accountId);
  const baseUrl = auth.baseUrl ?? model.baseUrl;
  if (baseUrl.length > 0) scope.baseUrl = baseUrl;
}

async function bindXaiAuthMode(
  scope: ProviderScope,
  model: Model<Api>,
  registry: AuthRegistry,
): Promise<void> {
  const auth = await registry.getApiKeyAndHeaders(model);
  const authMode = auth.ok ? xaiAuthModeOf(auth.apiKey) : undefined;
  if (authMode !== undefined) scope.authMode = authMode;
  const baseUrl = auth.ok ? (auth.baseUrl ?? model.baseUrl) : model.baseUrl;
  if (baseUrl.length > 0) scope.baseUrl = baseUrl;
}

function readCodexAccountId(apiKey: string): string | undefined {
  try {
    return extractCodexAccountId(apiKey);
  } catch {
    return undefined;
  }
}
