import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ImagesOutputContent,
  Usage,
} from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai";
import { arr, bool, compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import { parseAntigravityApiKey } from "../auth/oauth.ts";
import { ANTIGRAVITY_IMAGES_API } from "../catalog/group.ts";
import { postV1InternalText } from "../client/http.ts";
import type { FetchLike } from "../client/http.ts";
import { ANTIGRAVITY_ENDPOINTS, DEFAULT_ANTIGRAVITY_ENDPOINT, SIGN_IN_HINT } from "../config.ts";
import {
  AntigravityError,
  antigravityMalformedResponse,
  formatAntigravityErrorMessage,
} from "../errors.ts";
import {
  DEFAULT_TRANSPORT_RETRIES,
  MAX_TRANSPORT_RETRIES,
  MAX_TRANSPORT_RETRY_DELAY_MS,
  requestHeaders,
  retryDelayFor,
} from "../stream/index.ts";

export const DEFAULT_IMAGE_TIMEOUT_MS = 300_000;

const InlineDataSchema = obj({ data: str(), mimeType: str() }, { open: true });

const PartSchema = obj(
  { text: opt(str()), thought: opt(bool()), inlineData: opt(InlineDataSchema) },
  { open: true },
);

const CandidateSchema = obj(
  {
    content: opt(obj({ parts: opt(arr(PartSchema)) }, { open: true })),
    finishReason: opt(str()),
  },
  { open: true },
);

const UsageMetadataSchema = obj(
  {
    promptTokenCount: opt(num()),
    candidatesTokenCount: opt(num()),
    thoughtsTokenCount: opt(num()),
    cachedContentTokenCount: opt(num()),
    totalTokenCount: opt(num()),
    candidatesTokensDetails: opt(
      arr(obj({ modality: opt(str()), tokenCount: opt(num()) }, { open: true })),
    ),
  },
  { open: true },
);

const responseFields = {
  candidates: opt(arr(CandidateSchema)),
  usageMetadata: opt(UsageMetadataSchema),
  promptFeedback: opt(obj({ blockReason: opt(str()) }, { open: true })),
  responseId: opt(str()),
};

const ResponseSchema = obj(responseFields, { open: true });
const EnvelopeSchema = obj({ ...responseFields, response: opt(ResponseSchema) }, { open: true });
const envelopeValidator = compile(EnvelopeSchema);

type ImageResponse = Static<typeof ResponseSchema>;
type ImageUsageMetadata = Static<typeof UsageMetadataSchema>;
type ImagePart = { text: string } | { inlineData: { data: string; mimeType: string } };

interface ImageConfig {
  aspectRatio?: string;
  imageSize?: string;
}

interface ImageGenerationConfig {
  candidateCount: number;
  imageConfig?: ImageConfig;
}

/** Injectable retry sleep and request id for {@link generateAntigravityImagesWith}. */
export interface AntigravityImagesDeps {
  sleep?: ((ms: number, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  requestId?: (() => string) | undefined;
}

const defaultSleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  delay(ms, undefined, { signal });

function abortError(): Error {
  return new DOMException("Request was aborted", "AbortError");
}

function partsOf(context: ImagesContext): ImagePart[] {
  return context.input.flatMap((item): ImagePart[] => {
    if (item.type === "text") return item.text === "" ? [] : [{ text: item.text }];
    return [{ inlineData: { data: item.data, mimeType: item.mimeType } }];
  });
}

function buildImageEnvelope(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
  projectId: string,
  requestId: string,
) {
  const parts = partsOf(context);
  if (parts.length === 0) {
    throw new AntigravityError({
      kind: "invalid_request",
      detail: "image generation needs a text prompt or an input image",
    });
  }
  const imageConfig: ImageConfig = {};
  if (options?.aspectRatio) imageConfig.aspectRatio = options.aspectRatio;
  if (options?.size) imageConfig.imageSize = options.size;
  const generationConfig: ImageGenerationConfig = { candidateCount: 1 };
  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig;
  return {
    project: projectId,
    requestId,
    request: { contents: [{ role: "user", parts }], generationConfig },
    model: model.id,
    userAgent: "antigravity",
    requestType: "image_gen",
  };
}

function endpointsFor(model: ImageModel<ImageApi>): readonly string[] {
  const base = model.baseUrl || DEFAULT_ANTIGRAVITY_ENDPOINT;
  if (!ANTIGRAVITY_ENDPOINTS.includes(base)) return [base];
  return [base, ...ANTIGRAVITY_ENDPOINTS.filter((endpoint) => endpoint !== base)];
}

function usageOf(model: ImageModel<ImageApi>, metadata: ImageUsageMetadata): Usage {
  const prompt = metadata.promptTokenCount ?? 0;
  const cached = metadata.cachedContentTokenCount ?? 0;
  const thoughts = metadata.thoughtsTokenCount ?? 0;
  const candidates = metadata.candidatesTokenCount ?? 0;
  const usage: Usage = {
    input: Math.max(0, prompt - cached),
    output: candidates + thoughts,
    cacheRead: cached,
    cacheWrite: 0,
    reasoning: thoughts,
    totalTokens: metadata.totalTokenCount ?? prompt + candidates + thoughts,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const details = metadata.candidatesTokensDetails;
  if (details !== undefined) {
    usage.imageOutput = details
      .filter((detail) => detail.modality === "IMAGE")
      .reduce((sum, detail) => sum + (detail.tokenCount ?? 0), 0);
  }
  calculateCost(model, usage);
  return usage;
}

function applyResponse(
  output: AssistantImages,
  model: ImageModel<ImageApi>,
  response: ImageResponse,
): void {
  if (response.responseId) output.responseId = response.responseId;
  if (response.usageMetadata) output.usage = usageOf(model, response.usageMetadata);
  const blockReason = response.promptFeedback?.blockReason;
  if (blockReason) {
    throw new AntigravityError({
      kind: "invalid_request",
      detail: `the prompt was blocked with reason ${blockReason}`,
    });
  }
  const candidate = response.candidates?.[0];
  if (!candidate) throw antigravityMalformedResponse("the image response has no candidates");
  const finishReason = candidate.finishReason;
  if (finishReason !== undefined && finishReason !== "STOP") {
    throw new AntigravityError({
      kind: "invalid_request",
      detail: `the model stopped with finish reason ${finishReason}`,
    });
  }
  const content: ImagesOutputContent[] = [];
  for (const part of candidate.content?.parts ?? []) {
    if (part.thought === true) continue;
    if (part.text) content.push({ type: "text", text: part.text });
    if (part.inlineData?.data) {
      content.push({
        type: "image",
        data: part.inlineData.data,
        mimeType: part.inlineData.mimeType,
      });
    }
  }
  if (content.length === 0) {
    throw antigravityMalformedResponse("the image response has no text or image parts");
  }
  output.output = content;
}

/** Generates images through Cloud Code Assist with injectable dependencies; never rejects. */
export async function generateAntigravityImagesWith(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
  deps: AntigravityImagesDeps,
): Promise<AssistantImages> {
  const output: AssistantImages = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const signal = options?.signal;
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = Math.min(
    Math.max(0, options?.maxRetries ?? DEFAULT_TRANSPORT_RETRIES),
    MAX_TRANSPORT_RETRIES,
  );
  const maxDelayMs =
    options?.maxRetryDelayMs !== undefined && options.maxRetryDelayMs > 0
      ? Math.min(options.maxRetryDelayMs, MAX_TRANSPORT_RETRY_DELAY_MS)
      : MAX_TRANSPORT_RETRY_DELAY_MS;
  try {
    if (model.api !== ANTIGRAVITY_IMAGES_API) {
      throw new AntigravityError({
        kind: "invalid_request",
        detail: `model api ${model.api} is not served by the Google Antigravity image transport`,
      });
    }
    if (!options?.apiKey) {
      throw new AntigravityError({
        kind: "auth",
        detail: `no Google Antigravity credential; ${SIGN_IN_HINT}`,
      });
    }
    const { token, projectId } = parseAntigravityApiKey(options.apiKey);
    const requestId = (deps.requestId ?? randomUUID)();
    const envelope = buildImageEnvelope(model, context, options, projectId, requestId);
    const replacement = await options.onPayload?.(envelope, model);
    if (signal?.aborted) throw abortError();
    const body = JSON.stringify(replacement === undefined ? envelope : replacement) ?? "";
    if (body === "") {
      throw new AntigravityError({
        kind: "invalid_request",
        detail: "onPayload returned a value that does not serialize to JSON",
      });
    }
    const fetch: FetchLike = options.fetch ?? globalThis.fetch;
    const post = () =>
      postV1InternalText("generateContent", body, {
        token,
        validator: envelopeValidator,
        signal,
        fetch,
        endpoints: endpointsFor(model),
        timeoutMs: options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS,
        headers: requestHeaders(token, model.headers, options.headers),
        onResponse: (response) =>
          options.onResponse?.(
            { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
            model,
          ),
      });
    for (let retry = 0; ; retry += 1) {
      try {
        const value = await post();
        if (signal?.aborted) throw abortError();
        applyResponse(output, model, value.response ?? value);
        break;
      } catch (error) {
        if (signal?.aborted || !(error instanceof AntigravityError)) throw error;
        const wait = retryDelayFor(error, retry, maxRetries, maxDelayMs);
        if (wait === undefined) throw error;
        await sleep(wait, signal);
        if (signal?.aborted) throw abortError();
      }
    }
  } catch (error) {
    output.output = [];
    output.stopReason = signal?.aborted ? "aborted" : "error";
    if (signal?.aborted) output.errorMessage = "Request was aborted";
    else if (error instanceof AntigravityError) output.errorMessage = error.message;
    else {
      output.errorMessage = formatAntigravityErrorMessage({
        kind: "malformed_response",
        detail: error instanceof Error ? error.message : "unexpected image generation failure",
      });
    }
  }
  return output;
}

/** Pi `ProviderImages.generateImages` for the `google-antigravity-images` API; never rejects. */
export function generateAntigravityImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions,
): Promise<AssistantImages> {
  return generateAntigravityImagesWith(model, context, options, {});
}
