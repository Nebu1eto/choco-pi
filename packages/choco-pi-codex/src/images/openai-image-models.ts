import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import type { AssistantImages, ImageApi, ImageModel, ProviderImages } from "@earendil-works/pi-ai";
import type {
  ModelRegistry,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { OPENAI_PLATFORM_BASE_URL } from "../adapter/openai-sign-in.ts";
import { DEFAULT_CODEX_BASE_URL } from "../providers/openai-codex/constants.ts";

const loadImages = memoizedImport(() => import("./openai-images.ts"));

/** Image API served by the ChatGPT Codex backend. */
export const OPENAI_CODEX_IMAGES_API = "openai-codex-images";
/** Image API served by the OpenAI Platform. */
export const OPENAI_IMAGES_API = "openai-images";
/** Primary image model registered on `openai-codex` and `openai`. */
export const GPT_IMAGE_MODEL_ID = "gpt-image-2";
/** Fallback image model retained for transparent backgrounds. */
export const GPT_IMAGE_TRANSPARENT_MODEL_ID = "gpt-image-1.5";

const OPENAI_PROVIDER = "openai";

function lazyImages(
  select: (module: Awaited<ReturnType<typeof loadImages>>) => ProviderImages,
): ProviderImages {
  return {
    async generateImages(model, context, options) {
      try {
        return await select(await loadImages()).generateImages(model, context, options);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return lazyImageErrorResult(model, message, options?.signal?.aborted);
      }
    },
  };
}

function lazyImageErrorResult(
  model: ImageModel<ImageApi>,
  errorMessage: string,
  aborted?: boolean,
): AssistantImages {
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/** Lazily loaded `openai-codex-images` implementation. */
export const lazyOpenAICodexImages = lazyImages((module) => module.openAICodexImages);
/** Lazily loaded `openai-images` implementation. */
export const lazyOpenAIImages = lazyImages((module) => module.openAIImages);

/** Image model catalog entries for the `openai-codex` provider (`gpt-image-2` primary, `gpt-image-1.5` for transparent backgrounds). */
export function openAICodexImageModelConfigs(): ProviderModelConfig[] {
  return [
    {
      type: "image",
      id: GPT_IMAGE_MODEL_ID,
      name: "GPT Image 2",
      api: OPENAI_CODEX_IMAGES_API,
      baseUrl: DEFAULT_CODEX_BASE_URL,
      input: ["text", "image"],
      output: ["image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      type: "image",
      id: GPT_IMAGE_TRANSPARENT_MODEL_ID,
      name: "GPT Image 1.5",
      api: OPENAI_CODEX_IMAGES_API,
      baseUrl: DEFAULT_CODEX_BASE_URL,
      input: ["text", "image"],
      output: ["image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ];
}

/** Image model catalog entries for the built-in `openai` provider (`gpt-image-2` primary, `gpt-image-1.5` for transparent backgrounds). */
export function openAIImageModelConfigs(): ProviderModelConfig[] {
  return [
    {
      type: "image",
      id: GPT_IMAGE_MODEL_ID,
      name: "GPT Image 2",
      api: OPENAI_IMAGES_API,
      baseUrl: OPENAI_PLATFORM_BASE_URL,
      input: ["text", "image"],
      output: ["image"],
      cost: { input: 5, output: 10, cacheRead: 1.25, cacheWrite: 0, imageOutput: 32 },
    },
    {
      type: "image",
      id: GPT_IMAGE_TRANSPARENT_MODEL_ID,
      name: "GPT Image 1.5",
      api: OPENAI_IMAGES_API,
      baseUrl: OPENAI_PLATFORM_BASE_URL,
      input: ["text", "image"],
      output: ["image"],
      cost: { input: 5, output: 10, cacheRead: 1.25, cacheWrite: 0, imageOutput: 32 },
    },
  ];
}

/** Registry surface needed to augment the built-in `openai` provider. */
export type OpenAIImagesRegistry = Pick<
  ModelRegistry,
  "getProvider" | "getRegisteredProviderConfig"
>;

/**
 * Adds `gpt-image-2` and `gpt-image-1.5` and the `openai-images` implementation to the built-in `openai` provider.
 * Extension `models` replace a provider's whole catalog, so the current catalog is carried over.
 * Returns whether a registration was made.
 */
export function registerOpenAIPlatformImages(
  register: (name: string, config: ProviderConfig) => void,
  registry: OpenAIImagesRegistry,
): boolean {
  if (registry.getRegisteredProviderConfig(OPENAI_PROVIDER)?.images?.[OPENAI_IMAGES_API])
    return false;
  const provider = registry.getProvider(OPENAI_PROVIDER);
  if (!provider) return false;
  const current = provider.getAllModels?.() ?? provider.getModels();
  const existingImageIds = new Set(
    current.flatMap((model) => (model.type === "image" ? [model.id] : [])),
  );
  const additions = openAIImageModelConfigs().filter((model) => !existingImageIds.has(model.id));
  const models: ProviderModelConfig[] = [...current, ...additions];
  register(OPENAI_PROVIDER, { models, images: { [OPENAI_IMAGES_API]: lazyOpenAIImages } });
  return true;
}
