import { Buffer } from "node:buffer";
import type {
  AnyModel,
  AssistantImages,
  ImageApi,
  ImageContent,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ProviderImages,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ModelRegistry,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";

/** Provider id that owns the xAI Imagine models. */
export const XAI_PROVIDER = "xai";
/** Image API id served by this extension. */
export const XAI_IMAGES_API = "xai-images";
/** Default xAI REST endpoint for image requests. */
export const XAI_BASE_URL = "https://api.x.ai/v1";
/** Default request timeout in milliseconds. */
export const XAI_IMAGES_TIMEOUT_MS = 300_000;
/** Largest accepted reference image, in decoded bytes. */
export const XAI_MAX_EDIT_IMAGE_BYTES = 400 * 1024;

type ImageModelConfig = Extract<ProviderModelConfig, { type: "image" }>;

function imageModel(id: string, name: string): ImageModelConfig {
  return {
    id,
    name,
    type: "image",
    api: XAI_IMAGES_API,
    baseUrl: XAI_BASE_URL,
    input: ["text", "image"],
    output: ["image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** xAI Imagine models, default first. */
export const XAI_IMAGE_MODELS: readonly ImageModelConfig[] = [
  imageModel("grok-imagine-image-quality", "Grok Imagine Image (Quality)"),
  imageModel("grok-imagine-image", "Grok Imagine Image"),
];

const EDIT_MIME_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png"]);
const ERROR_DETAIL_LIMIT = 500;

const open = { open: true } as const;
const imagesResponse = compile(obj({ data: arr(obj({ b64_json: opt(str()) }, open)) }, open));
const errorText = compile(obj({ error: str() }, open));
const errorObject = compile(obj({ error: obj({ message: str() }, open) }, open));

interface ImageReference {
  readonly url: string;
}

interface GeneratePayload {
  readonly model: string;
  readonly prompt: string;
  readonly n: 1;
  readonly aspect_ratio: string;
  readonly resolution: string;
  readonly response_format: "b64_json";
}

interface EditPayload {
  readonly model: string;
  readonly prompt: string;
  readonly response_format: "b64_json";
  readonly image?: ImageReference;
  readonly images?: readonly ImageReference[];
  readonly aspect_ratio?: string;
}

interface PreparedRequest {
  readonly ok: true;
  readonly endpoint: "generations" | "edits";
  readonly payload: GeneratePayload | EditPayload;
}

interface Rejected {
  readonly ok: false;
  readonly message: string;
}

interface PreparedReference {
  readonly ok: true;
  readonly reference: ImageReference;
}

function resultFor(model: ImageModel<ImageApi>): AssistantImages {
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function failed(result: AssistantImages, message: string, aborted = false): AssistantImages {
  result.output = [];
  result.stopReason = aborted ? "aborted" : "error";
  result.errorMessage = message;
  return result;
}

function promptOf(context: ImagesContext): string {
  return context.input
    .flatMap((item) => (item.type === "text" ? [item.text.trim()] : []))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function resolutionOf(size: string | undefined): string {
  const normalized = size?.trim().toLowerCase();
  return normalized === undefined || normalized === "" ? "1k" : normalized;
}

function referenceOf(image: ImageContent): PreparedReference | Rejected {
  if (!EDIT_MIME_TYPES.has(image.mimeType)) {
    return {
      ok: false,
      message: `xAI image edits accept image/jpeg or image/png references, not ${image.mimeType}`,
    };
  }
  const bytes = Buffer.byteLength(image.data, "base64");
  if (bytes > XAI_MAX_EDIT_IMAGE_BYTES) {
    return {
      ok: false,
      message: `xAI image edit reference is ${bytes} bytes; the limit is ${XAI_MAX_EDIT_IMAGE_BYTES} bytes`,
    };
  }
  return { ok: true, reference: { url: `data:${image.mimeType};base64,${image.data}` } };
}

function prepare(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
): PreparedRequest | Rejected {
  const prompt = promptOf(context);
  if (prompt === "") return { ok: false, message: "xAI image generation requires a text prompt" };
  const images = context.input.flatMap((item) => (item.type === "image" ? [item] : []));
  if (images.length === 0) {
    return {
      ok: true,
      endpoint: "generations",
      payload: {
        model: model.id,
        prompt,
        n: 1,
        aspect_ratio: options?.aspectRatio ?? "auto",
        resolution: resolutionOf(options?.size),
        response_format: "b64_json",
      },
    };
  }
  const references: ImageReference[] = [];
  for (const image of images) {
    const prepared = referenceOf(image);
    if (!prepared.ok) return prepared;
    references.push(prepared.reference);
  }
  const [single] = references;
  const payload: EditPayload =
    references.length === 1 && single !== undefined
      ? { model: model.id, prompt, response_format: "b64_json", image: single }
      : { model: model.id, prompt, response_format: "b64_json", images: references };
  return {
    ok: true,
    endpoint: "edits",
    payload:
      options?.aspectRatio === undefined
        ? payload
        : { ...payload, aspect_ratio: options.aspectRatio },
  };
}

function requestHeaders(
  model: ImageModel<ImageApi>,
  apiKey: string,
  options: ImagesOptions | undefined,
): Headers {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  headers.set("authorization", `Bearer ${apiKey}`);
  for (const [name, value] of Object.entries(model.headers ?? {})) headers.set(name, value);
  for (const [name, value] of Object.entries(options?.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return headers;
}

/** Detect the image MIME type of base64 data from its magic bytes; defaults to JPEG. */
export function detectImageMimeType(data: string): string {
  const head = Buffer.from(data.slice(0, 24), "base64");
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (
    head.subarray(0, 4).toString("latin1") === "RIFF" &&
    head.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/jpeg";
}

async function errorDetail(response: Response): Promise<string> {
  const text = (await response.text()).trim();
  let detail = text;
  try {
    const body: unknown = JSON.parse(text);
    if (errorText.check(body)) detail = body.error;
    else if (errorObject.check(body)) detail = body.error.message;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const bounded =
    detail.length > ERROR_DETAIL_LIMIT ? `${detail.slice(0, ERROR_DETAIL_LIMIT)}...` : detail;
  return bounded === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${bounded}`;
}

type XaiRequest = {
  model: ImageModel<ImageApi>;
  apiKey: string;
  options: ImagesOptions | undefined;
  signal: AbortSignal;
};

async function postImages(request: XaiRequest, prepared: PreparedRequest): Promise<Response> {
  const { model, apiKey, options, signal } = request;
  const replaced = await options?.onPayload?.(prepared.payload, model);
  const payload = replaced === undefined ? prepared.payload : replaced;
  const send = options?.fetch ?? globalThis.fetch;
  const baseUrl = model.baseUrl.replace(/\/+$/, "");
  const response = await send(`${baseUrl}/images/${prepared.endpoint}`, {
    method: "POST",
    headers: requestHeaders(model, apiKey, options),
    body: JSON.stringify(payload),
    signal,
  });
  await options?.onResponse?.(
    { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
    model,
  );
  return response;
}

async function collectImages(
  result: AssistantImages,
  response: Response,
): Promise<AssistantImages> {
  if (!response.ok) {
    return failed(result, `xAI image request failed: ${await errorDetail(response)}`);
  }
  const body: unknown = await response.json();
  if (!imagesResponse.check(body))
    return failed(result, "xAI image response has an unexpected shape");
  for (const item of body.data) {
    const data = item.b64_json;
    if (data === undefined || data === "") continue;
    result.output.push({ type: "image", data, mimeType: detectImageMimeType(data) });
  }
  if (result.output.length === 0) return failed(result, "xAI returned no images");
  return result;
}

async function requestImages(
  result: AssistantImages,
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
  signal: AbortSignal,
): Promise<AssistantImages> {
  if (options?.signal?.aborted === true) return failed(result, "xAI image request aborted", true);
  const apiKey = options?.apiKey;
  if (apiKey === undefined || apiKey === "") {
    return failed(result, `No API key for provider: ${model.provider}`);
  }
  const prepared = prepare(model, context, options);
  if (!prepared.ok) return failed(result, prepared.message);
  const response = await postImages({ model, apiKey, options, signal }, prepared);
  return collectImages(result, response);
}

/**
 * Generate or edit images through xAI Imagine. Text-only input calls `/images/generations`;
 * input with image references calls `/images/edits`. Never rejects.
 */
export async function generateXaiImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions,
): Promise<AssistantImages> {
  const result = resultFor(model);
  const timeoutMs = options?.timeoutMs ?? XAI_IMAGES_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal =
    options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    return await requestImages(result, model, context, options, signal);
  } catch (error) {
    if (options?.signal?.aborted === true) return failed(result, "xAI image request aborted", true);
    if (timeout.aborted) return failed(result, `xAI image request timed out after ${timeoutMs} ms`);
    return failed(result, error instanceof Error ? error.message : String(error));
  }
}

/** xAI Imagine implementation of the Pi `ProviderImages` contract. */
export const xaiImages: ProviderImages = { generateImages: generateXaiImages };

function definitionOf(model: AnyModel): ProviderModelConfig {
  const definition: ProviderModelConfig = { ...model };
  delete definition.baseUrl;
  return definition;
}

/** Registry surface needed to augment the built-in `xai` provider. */
export type XaiImagesRegistry = Pick<ModelRegistry, "getProvider" | "getRegisteredProviderConfig">;

/** The `xai` provider registration that appends Imagine models to an existing catalog. */
export function xaiImagesProviderConfig(current: readonly AnyModel[]): ProviderConfig {
  const existingImageIds = new Set(
    current.flatMap((model) => (model.type === "image" ? [model.id] : [])),
  );
  return {
    images: { [XAI_IMAGES_API]: xaiImages },
    models: [
      ...current.map(definitionOf),
      ...XAI_IMAGE_MODELS.filter((model) => !existingImageIds.has(model.id)),
    ],
  };
}

/** Augment the built-in `xai` provider with Imagine models without dropping existing models. */
export function registerXaiPlatformImages(
  register: (name: string, config: ProviderConfig) => void,
  registry: XaiImagesRegistry,
): boolean {
  if (registry.getRegisteredProviderConfig(XAI_PROVIDER)?.images?.[XAI_IMAGES_API]) return false;
  const provider = registry.getProvider(XAI_PROVIDER);
  if (!provider) return false;
  const current = provider.getAllModels?.() ?? provider.getModels();
  register(XAI_PROVIDER, xaiImagesProviderConfig(current));
  return true;
}

/** Register xAI Imagine image models and their `xai-images` implementation on session start. */
export default function xaiImagesExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    registerXaiPlatformImages((name, config) => {
      pi.registerProvider(name, config);
    }, ctx.modelRegistry);
  });
}
