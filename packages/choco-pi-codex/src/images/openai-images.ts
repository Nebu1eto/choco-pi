import {
  calculateCost,
  type AssistantImages,
  type ImageApi,
  type ImageModel,
  type ImagesContext,
  type ImagesOptions,
  type ProviderImages,
  type Usage,
} from "@earendil-works/pi-ai";
import { arr, compile, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { resolveCodexApiProviderBaseUrl } from "../adapter/codex-tool-provider.ts";
import { CODEX_CLIENT_VERSION, codexUserAgent } from "../providers/openai-codex/client-identity.ts";
import { CODEX_CLI_ORIGINATOR, extractAccountId } from "../providers/openai-codex/headers.ts";

type ImageRoute = "openai-codex" | "openai";

interface ImageRequestBody {
  model: string;
  prompt: string;
  n: 1;
  size?: string;
  images?: { image_url: string }[];
}

const imagesResponseSchema = obj(
  {
    output_format: opt(str()),
    data: opt(arr(obj({ b64_json: opt(str()), generation_id: opt(str()) }, { open: true }))),
    usage: opt(
      obj(
        {
          input_tokens: opt(num()),
          output_tokens: opt(num()),
          total_tokens: opt(num()),
          input_tokens_details: opt(obj({ cached_tokens: opt(num()) }, { open: true })),
          output_tokens_details: opt(obj({ image_tokens: opt(num()) }, { open: true })),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);

type ImagesResponseUsage = NonNullable<Static<typeof imagesResponseSchema>["usage"]>;

const imagesResponseValidator = compile(imagesResponseSchema);

const errorBodyValidator = compile(
  obj({ error: obj({ message: opt(str()) }, { open: true }) }, { open: true }),
);

function outputMimeType(format: string | undefined): string {
  switch (format) {
    case "webp":
      return "image/webp";
    case "jpeg":
    case "jpg":
      return "image/jpeg";
    case undefined:
    default:
      return "image/png";
  }
}

/** Maps a Pi aspect ratio to the closest size accepted by the OpenAI and Codex image endpoints. */
export function imageSizeForAspectRatio(aspectRatio: string | undefined): string | undefined {
  if (aspectRatio === undefined) return undefined;
  switch (aspectRatio.trim()) {
    case "1:1":
      return "1024x1024";
    case "3:2":
    case "16:9":
      return "1536x1024";
    case "2:3":
    case "9:16":
      return "1024x1536";
    default:
      return "auto";
  }
}

function buildBody(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
): ImageRequestBody {
  const prompt = context.input
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
  if (prompt === "") throw new Error("Image generation requires a text prompt");
  const images = context.input.flatMap((item) =>
    item.type === "image" ? [{ image_url: `data:${item.mimeType};base64,${item.data}` }] : [],
  );
  const body: ImageRequestBody = { model: model.id, prompt, n: 1 };
  const size = options?.size ?? imageSizeForAspectRatio(options?.aspectRatio);
  if (size) body.size = size;
  if (images.length > 0) body.images = images;
  return body;
}

function headerValue(headers: Headers, name: string): string | undefined {
  const value = headers.get(name)?.trim();
  return value === "" ? undefined : value;
}

function buildHeaders(
  route: ImageRoute,
  model: ImageModel<ImageApi>,
  options: ImagesOptions | undefined,
): Headers {
  const headers = new Headers(model.headers);
  for (const [name, value] of Object.entries(options?.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  const bearer = headerValue(headers, "authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim();
  const token = options?.apiKey ?? bearer;
  if (!token) throw new Error(`No API key for provider: ${model.provider}`);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  if (route === "openai-codex") {
    headers.set(
      "ChatGPT-Account-ID",
      headerValue(headers, "chatgpt-account-id") ?? extractAccountId(token),
    );
    headers.set("originator", CODEX_CLI_ORIGINATOR);
    headers.set("User-Agent", codexUserAgent(CODEX_CLI_ORIGINATOR));
    headers.set("version", CODEX_CLIENT_VERSION);
  }
  return headers;
}

function endpointUrl(route: ImageRoute, model: ImageModel<ImageApi>, edit: boolean): string {
  const base =
    route === "openai-codex"
      ? resolveCodexApiProviderBaseUrl(model.baseUrl)
      : model.baseUrl.trim().replace(/\/+$/, "");
  return `${base}/images/${edit ? "edits" : "generations"}`;
}

function requestSignal(options: ImagesOptions | undefined): AbortSignal | undefined {
  const signals = [
    ...(options?.signal ? [options.signal] : []),
    ...(options?.timeoutMs !== undefined ? [AbortSignal.timeout(options.timeoutMs)] : []),
  ];
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

function errorMessage(status: number, text: string): string {
  let detail = text.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (errorBodyValidator.check(parsed) && parsed.error.message) detail = parsed.error.message;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

function parseUsage(model: ImageModel<ImageApi>, usage: ImagesResponseUsage): Usage {
  const cacheRead = usage.input_tokens_details?.cached_tokens ?? 0;
  const input = Math.max(0, (usage.input_tokens ?? 0) - cacheRead);
  const output = usage.output_tokens ?? 0;
  const imageOutput = usage.output_tokens_details?.image_tokens;
  const result: Usage = {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: usage.total_tokens ?? input + cacheRead + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (imageOutput !== undefined) result.imageOutput = imageOutput;
  calculateCost(model, result);
  return result;
}

type ImagesResponse = Static<typeof imagesResponseSchema>;

async function requestImages(
  route: ImageRoute,
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
): Promise<ImagesResponse> {
  const body = buildBody(model, context, options);
  const headers = buildHeaders(route, model, options);
  const replacement = await options?.onPayload?.(body, model);
  const payload: unknown = replacement === undefined ? body : replacement;
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const init: RequestInit = { method: "POST", headers, body: JSON.stringify(payload) };
  const signal = requestSignal(options);
  if (signal) init.signal = signal;
  const response = await fetchImpl(endpointUrl(route, model, body.images !== undefined), init);
  await options?.onResponse?.(
    { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
    model,
  );
  const text = await response.text();
  if (!response.ok) throw new Error(errorMessage(response.status, text));
  const parsed: unknown = JSON.parse(text);
  if (!imagesResponseValidator.check(parsed))
    throw new Error("Image response has an unexpected shape");
  return parsed;
}

function collectGeneratedImages(
  output: AssistantImages,
  model: ImageModel<ImageApi>,
  parsed: ImagesResponse,
): void {
  const mimeType = outputMimeType(parsed.output_format);
  for (const item of parsed.data ?? []) {
    if (item.b64_json) output.output.push({ type: "image", data: item.b64_json, mimeType });
    if (output.responseId === undefined && item.generation_id)
      output.responseId = item.generation_id;
  }
  if (parsed.usage) output.usage = parseUsage(model, parsed.usage);
  if (output.output.length === 0) {
    output.stopReason = "error";
    output.errorMessage = "Provider returned no images";
  }
}

async function generateImages(
  route: ImageRoute,
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
): Promise<AssistantImages> {
  const output: AssistantImages = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };
  try {
    collectGeneratedImages(output, model, await requestImages(route, model, context, options));
    return output;
  } catch (error) {
    output.output = [];
    output.stopReason = options?.signal?.aborted ? "aborted" : "error";
    output.errorMessage = error instanceof Error ? error.message : String(error);
    return output;
  }
}

/** Image generation through the ChatGPT Codex backend `/images` endpoints. Never rejects. */
export const openAICodexImages: ProviderImages = {
  generateImages: (model, context, options) =>
    generateImages("openai-codex", model, context, options),
};

/** Image generation through the OpenAI Platform `/v1/images` endpoints. Never rejects. */
export const openAIImages: ProviderImages = {
  generateImages: (model, context, options) => generateImages("openai", model, context, options),
};
