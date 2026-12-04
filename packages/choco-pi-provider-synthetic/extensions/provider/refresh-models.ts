import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type {
  buildSyntheticProviderModels,
  buildSyntheticProviderModelsFromApi,
  buildSyntheticProviderModelsFromStore,
} from "./models";
import { persistModels, readStoredModels } from "./refresh-store-compat";

type StaticModels = ReturnType<typeof buildSyntheticProviderModels>;
type BuiltModels = ReturnType<typeof buildSyntheticProviderModelsFromApi>;

export type FetchSyntheticApiModels = (
  apiKey: string | undefined,
  signal?: AbortSignal,
) => Promise<readonly unknown[]>;

const MODEL_STORE_TTL_MS = 4 * 60 * 60 * 1000;

interface CachedModels {
  models: readonly unknown[];
  checkedAt: number;
}

async function readCachedModels(context: RefreshModelsContext): Promise<CachedModels | undefined> {
  try {
    const entry = await readStoredModels(context);
    if (!entry || entry.models.length === 0) return undefined;
    return {
      models: entry.models,
      checkedAt: entry.checkedAt ?? 0,
    };
  } catch {
    return undefined;
  }
}

function isFreshCache(
  cached: CachedModels | undefined,
  context: RefreshModelsContext,
): cached is CachedModels {
  if (!cached || context.force) return false;
  return Date.now() - cached.checkedAt < MODEL_STORE_TTL_MS;
}

async function persistQuietly(context: RefreshModelsContext, models: BuiltModels): Promise<void> {
  try {
    await persistModels(context, { models, checkedAt: Date.now() });
  } catch {
    return;
  }
}

function isAbortFailure(context: RefreshModelsContext, error: Error | undefined): boolean {
  if (context.signal?.aborted) return true;
  return error instanceof DOMException && error.name === "AbortError";
}

export function createSyntheticRefreshModels(
  staticModels: StaticModels,
  fetchApiModels: FetchSyntheticApiModels,
  buildFromApi: typeof buildSyntheticProviderModelsFromApi,
  buildFromStore: typeof buildSyntheticProviderModelsFromStore,
): (context: RefreshModelsContext) => Promise<BuiltModels> {
  const fromCacheOrStatic = (cached: CachedModels | undefined): BuiltModels =>
    cached ? buildFromStore(cached.models) : staticModels;

  const fetchLive = async (context: RefreshModelsContext): Promise<BuiltModels> => {
    const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
    const apiModels = await fetchApiModels(apiKey, context.signal);
    if (apiModels.length === 0) {
      throw new Error("Synthetic models API returned an empty model list");
    }
    const models = buildFromApi(apiModels);
    context.signal?.throwIfAborted();
    await persistQuietly(context, models);
    return models;
  };

  return async (context) => {
    const cached = await readCachedModels(context);
    try {
      if (!context.allowNetwork) return fromCacheOrStatic(cached);
      if (isFreshCache(cached, context)) return buildFromStore(cached.models);
      return await fetchLive(context);
    } catch (error) {
      if (isAbortFailure(context, error instanceof Error ? error : undefined)) throw error;
      try {
        return fromCacheOrStatic(cached);
      } catch {
        return staticModels;
      }
    }
  };
}
