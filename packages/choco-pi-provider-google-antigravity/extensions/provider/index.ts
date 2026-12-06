import { lazyStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { antigravityApiKey } from "../../src/auth/credential.ts";
import type { AntigravityOAuthConfig } from "../../src/auth/oauth.ts";
import {
  ANTIGRAVITY_IMAGES_API,
  FALLBACK_CATALOG,
  catalogToProviderModels,
} from "../../src/catalog/group.ts";
import { createAntigravityRefreshModels } from "../../src/catalog/refresh.ts";
import { registerAntigravityCompactionTokenCounter } from "../../src/compaction/token-counter.ts";
import { bindCompactionTokenCounter } from "@choco-pi/shared/compaction-token-counter-slot";
import {
  DEFAULT_ANTIGRAVITY_ENDPOINT,
  OAUTH_LOGIN_NAME,
  PROVIDER_ID,
  PROVIDER_NAME,
} from "../../src/config.ts";

let oauthModule: Promise<typeof import("../../src/auth/oauth.ts")> | undefined;

function loadOAuth(): Promise<typeof import("../../src/auth/oauth.ts")> {
  oauthModule ??= import("../../src/auth/oauth.ts");
  return oauthModule;
}

const antigravityProviderOAuth: AntigravityOAuthConfig = {
  name: OAUTH_LOGIN_NAME,
  isSubscription: true,
  login: async (callbacks) => (await loadOAuth()).antigravityOAuth.login(callbacks),
  refreshToken: async (credentials, signal) =>
    (await loadOAuth()).antigravityOAuth.refreshToken(credentials, signal),
  getApiKey: antigravityApiKey,
};

export function googleAntigravityProviderConfig(): ProviderConfig {
  return {
    name: PROVIDER_NAME,
    baseUrl: DEFAULT_ANTIGRAVITY_ENDPOINT,
    api: "google-generative-ai",
    oauth: antigravityProviderOAuth,
    models: catalogToProviderModels(FALLBACK_CATALOG),
    refreshModels: createAntigravityRefreshModels(),
    streamSimple: (model, context, options) =>
      lazyStream(
        model,
        async () => {
          const { streamGoogleAntigravity } = await import("../../src/stream/index.ts");
          return streamGoogleAntigravity(model, context, options);
        },
        undefined,
        options?.signal,
      ),
    images: {
      [ANTIGRAVITY_IMAGES_API]: {
        generateImages: async (model, context, options) => {
          const { generateAntigravityImages } = await import("../../src/images/index.ts");
          return generateAntigravityImages(model, context, options);
        },
      },
    },
  };
}

export type RegisterProvider = (name: string, config: ProviderConfig) => void;

export function registerGoogleAntigravityProvider(register: RegisterProvider): void {
  register(PROVIDER_ID, googleAntigravityProviderConfig());
}

export default function googleAntigravityProvider(pi: ExtensionAPI): void {
  registerGoogleAntigravityProvider((name, config) => {
    pi.registerProvider(name, config);
  });
  bindCompactionTokenCounter(pi, registerAntigravityCompactionTokenCounter);
}
