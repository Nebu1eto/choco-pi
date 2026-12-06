import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  buildSyntheticProviderModels,
  buildSyntheticProviderModelsFromApi,
  buildSyntheticProviderModelsFromStore,
} from "./models.ts";
import type { FetchSyntheticApiModels } from "./refresh-models.ts";
import { registerSyntheticCompactionTokenCounter } from "../../src/compaction/token-counter.ts";
import { bindCompactionTokenCounter } from "@choco-pi/shared/compaction-token-counter-slot";

interface ProviderRuntime {
  activateSyntheticProvider(
    pi: ExtensionAPI,
    registerProvider: (pi: ExtensionAPI) => void,
  ): Promise<void>;
}

let runtimePromise: Promise<ProviderRuntime> | undefined;
let refreshModelsModule: Promise<typeof import("./refresh-models.ts")> | undefined;

function loadRuntime(): Promise<ProviderRuntime> {
  runtimePromise ??= import("./runtime.ts");
  return runtimePromise;
}

const fetchSyntheticApiModels: FetchSyntheticApiModels = async (apiKey, signal) => {
  const { SyntheticClient } = await import("../../src/client/synthetic-client.ts");
  const client = new SyntheticClient({ apiKey });
  const result = await client.models({ signal });
  return result.data ?? [];
};

function createLazyRefreshModels(
  staticModels: ReturnType<typeof buildSyntheticProviderModels>,
): NonNullable<ProviderConfig["refreshModels"]> {
  let refresh:
    | ReturnType<typeof import("./refresh-models.ts").createSyntheticRefreshModels>
    | undefined;
  return async (context) => {
    if (!refresh) {
      refreshModelsModule ??= import("./refresh-models.ts");
      const { createSyntheticRefreshModels } = await refreshModelsModule;
      refresh ??= createSyntheticRefreshModels(
        staticModels,
        fetchSyntheticApiModels,
        buildSyntheticProviderModelsFromApi,
        buildSyntheticProviderModelsFromStore,
      );
    }
    return refresh(context);
  };
}

export function registerSyntheticProvider(pi: ExtensionAPI): void {
  const staticModels = buildSyntheticProviderModels();
  const config: ProviderConfig = {
    baseUrl: "https://api.synthetic.new/openai/v1",
    apiKey: "$SYNTHETIC_API_KEY",
    api: "openai-completions",
    headers: {
      Referer: "https://pi.dev",
      "X-Title": "@choco-pi/provider-synthetic",
    },
    models: staticModels,
    refreshModels: createLazyRefreshModels(staticModels),
  };

  const provider = getApiProvider("openai-completions");
  if (provider?.streamSimple) {
    config.streamSimple = provider.streamSimple;
  }

  pi.registerProvider("synthetic", config);
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const runtime = await loadRuntime();
  await runtime.activateSyntheticProvider(pi, registerSyntheticProvider);
  bindCompactionTokenCounter(pi, registerSyntheticCompactionTokenCounter);
}
