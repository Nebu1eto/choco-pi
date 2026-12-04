import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  getDeclaredTools,
  type Model,
  type TranscriptContext,
  type ProviderHeaders,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, lit, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type {
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import type { APIError as OpenAIAPIError } from "openai";
import type { CodexConversionConfig } from "../adapter/activation/config.ts";
import type { ExecutionMode } from "../adapter/activation/execution-mode.ts";
import { isCodeModeRuntime, resolveCodexRuntimePlan } from "../adapter/activation/runtime-plan.ts";
import {
  isCodexStreamEvent,
  isProtocolObject,
  type CodexStreamEvent,
  type ProtocolObject,
  type ResponsesBody,
} from "./openai-codex/types.ts";
import {
  type ResponsesLiteCompatibleBody,
  supportsResponsesLiteModel,
} from "./openai-codex/responses-lite.ts";

const loadOpenAI = memoizedImport(() => import("openai"));
const loadConstrainedSampling = memoizedImport(() => import("./constrained-sampling.ts"));
const loadRequestBody = memoizedImport(() => import("./openai-codex/request-body.ts"));
const loadResponsesLite = memoizedImport(() => import("./openai-codex/responses-lite.ts"));
const loadStreamEvents = memoizedImport(() => import("./openai-codex/stream-events.ts"));

const proxyRequestValidator = compile(
  obj(
    {
      model: str(),
      stream: lit(true),
      input: arr(unknown()),
      instructions: opt(str()),
      tools: opt(arr(unknown())),
      parallel_tool_calls: opt(bool()),
      reasoning: opt(obj({}, { open: true })),
      client_metadata: opt(map(str())),
    },
    { open: true },
  ),
);

type ProxyRequestBody = ResponsesLiteCompatibleBody & ResponseCreateParamsStreaming;

function isProxyRequestBody<Value>(value: Value): value is Value & ProxyRequestBody {
  return isProtocolObject(value) && proxyRequestValidator.check(value);
}

function proxyRequestViolations(value: ProtocolObject): string {
  return proxyRequestValidator
    .errors(value)
    .map((violation) => `${violation.path || "/"} ${violation.message}`)
    .join("; ");
}

async function payloadAfterHook<TApi extends Api>(
  body: ResponsesBody,
  model: Model<TApi>,
  options: SimpleStreamOptions | undefined,
): Promise<ProxyRequestBody> {
  const replacement = await options?.onPayload?.(body, model);
  const payload = replacement === undefined ? body : replacement;
  if (isProxyRequestBody(payload)) return payload;
  const source = replacement === undefined ? "The Responses request" : "The onPayload replacement";
  const reason = isProtocolObject(payload)
    ? proxyRequestViolations(payload)
    : "it is not a JSON object";
  throw new Error(`${source} cannot be sent as a streaming Responses request: ${reason}`);
}

async function* codexStreamEvents(
  events: AsyncIterable<ResponseStreamEvent>,
): AsyncGenerator<CodexStreamEvent> {
  for await (const event of events) {
    if (isCodexStreamEvent(event)) yield event;
  }
}

function assertSuccessfulOutput(
  assertion: (output: AssistantMessage) => void,
  output: AssistantMessage,
): asserts output is AssistantMessage & { stopReason: "stop" | "length" | "toolUse" } {
  assertion(output);
}

interface OpenAIRequestOptions {
  signal?: AbortSignal;
  timeout?: number;
  maxRetries: number;
}

function initialAssistantMessage<TApi extends Api>(model: Model<TApi>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function mergeHeaders(...groups: Array<ProviderHeaders | undefined>): ProviderHeaders {
  const headers = new Map<string, { name: string; value: string | null }>();
  for (const group of groups) {
    for (const [name, value] of Object.entries(group ?? {})) {
      headers.set(name.toLowerCase(), { name, value });
    }
  }
  return Object.fromEntries([...headers.values()].map(({ name, value }) => [name, value]));
}

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
  const expected = name.toLowerCase();
  return Object.entries(headers ?? {}).some(
    ([key, value]) => key.toLowerCase() === expected && value !== null && value.trim() !== "",
  );
}

interface ClientAuth {
  apiKey: string;
  headers: ProviderHeaders;
}

function clientAuth(
  provider: string,
  apiKey: string | undefined,
  headers: ProviderHeaders,
): ClientAuth {
  if (apiKey) return { apiKey, headers };
  if (hasHeader(headers, "authorization")) return { apiKey: "unused", headers };
  if (hasHeader(headers, "cf-aig-authorization")) {
    return { apiKey: "unused", headers: mergeHeaders(headers, { Authorization: null }) };
  }
  throw new Error(`No API key for provider: ${provider}`);
}

async function reportErrorResponse<TApi extends Api>(
  error: BoundaryValue,
  options: SimpleStreamOptions | undefined,
  model: Model<TApi>,
  APIError: typeof import("openai").APIError,
): Promise<void> {
  if (!isOpenAIAPIError(error, APIError) || error.status === undefined || !error.headers) return;
  await options?.onResponse?.(
    {
      status: error.status,
      headers: Object.fromEntries(error.headers.entries()),
    },
    model,
  );
}

function isOpenAIAPIError(
  error: BoundaryValue,
  APIError: typeof import("openai").APIError,
): error is OpenAIAPIError {
  return error instanceof APIError;
}

type OpenAIModule = Awaited<ReturnType<typeof loadOpenAI>>;
type ConstrainedSamplingModule = Awaited<ReturnType<typeof loadConstrainedSampling>>;
type RequestBodyModule = Awaited<ReturnType<typeof loadRequestBody>>;
type ResponsesLiteModule = Awaited<ReturnType<typeof loadResponsesLite>>;
type AssistantEventStream = ReturnType<typeof createAssistantMessageEventStream>;

async function applyResponsesLite(
  body: ProxyRequestBody,
  headers: ProviderHeaders,
  lite: ResponsesLiteModule,
) {
  const liteRequest = lite.isResponsesLiteRequest(body)
    ? lite.namespaceExistingResponsesLiteRequest({ ...body, parallel_tool_calls: false })
    : lite.applyResponsesLiteRequest(body);
  return {
    body: await lite.prepareResponsesLiteRequestImages(liteRequest),
    headers: mergeHeaders(headers, { [lite.RESPONSES_LITE_HEADER]: "true" }),
  };
}

async function buildProxyRequest<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  modules: {
    constrained: ConstrainedSamplingModule;
    requestBody: RequestBodyModule;
    lite: ResponsesLiteModule;
  },
) {
  const grammarToolInputProperties = modules.constrained.createGrammarToolInputProperties(
    getDeclaredTools(context.messages),
    true,
  );
  const effectiveOptions = { ...options, grammarToolInputProperties };
  const headers = mergeHeaders(model.headers, options?.headers);
  const body = await payloadAfterHook(
    modules.requestBody.buildRequestBody(model, context, effectiveOptions),
    model,
    options,
  );
  if (!supportsResponsesLiteModel(model)) return { effectiveOptions, body, headers };
  return { effectiveOptions, ...(await applyResponsesLite(body, headers, modules.lite)) };
}

function openAIRequestOptions(options: SimpleStreamOptions | undefined): OpenAIRequestOptions {
  const requestOptions: OpenAIRequestOptions = { maxRetries: options?.maxRetries ?? 0 };
  if (options?.signal) requestOptions.signal = options.signal;
  if (options?.timeoutMs !== undefined) requestOptions.timeout = options.timeoutMs;
  return requestOptions;
}

async function createProxyResponse<TApi extends Api>(
  openai: OpenAIModule,
  body: ProxyRequestBody,
  headers: ProviderHeaders,
  model: Model<TApi>,
  options: SimpleStreamOptions | undefined,
) {
  const auth = clientAuth(model.provider, options?.apiKey, headers);
  const client = new openai.default({
    apiKey: auth.apiKey,
    baseURL: model.baseUrl,
    defaultHeaders: auth.headers,
  });
  try {
    return await client.responses.create(body, openAIRequestOptions(options)).withResponse();
  } catch (error) {
    await reportErrorResponse(error, options, model, openai.APIError);
    throw error;
  }
}

function failProxyStream(
  output: AssistantMessage,
  stream: AssistantEventStream,
  options: SimpleStreamOptions | undefined,
  errorMessage: string,
): void {
  for (const block of output.content) {
    if ("partialJson" in block) delete block.partialJson;
  }
  output.stopReason = options?.signal?.aborted ? "aborted" : "error";
  output.errorMessage = errorMessage;
  stream.push({ type: "error", reason: output.stopReason, error: output });
  stream.end();
}

export function streamCodeModeResponsesProxy<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) {
  const stream = createAssistantMessageEventStream();
  const output = initialAssistantMessage(model);

  void (async () => {
    try {
      const [openai, constrained, requestBody, lite, streamEvents] = await Promise.all([
        loadOpenAI(),
        loadConstrainedSampling(),
        loadRequestBody(),
        loadResponsesLite(),
        loadStreamEvents(),
      ]);
      const request = await buildProxyRequest(model, context, options, {
        constrained,
        requestBody,
        lite,
      });
      const response = await createProxyResponse(
        openai,
        request.body,
        request.headers,
        model,
        options,
      );
      await options?.onResponse?.(
        {
          status: response.response.status,
          headers: Object.fromEntries(response.response.headers.entries()),
        },
        model,
      );
      stream.push({ type: "start", partial: output });
      await streamEvents.processCodexResponsesStream(
        codexStreamEvents(response.data),
        output,
        stream,
        model,
        request.effectiveOptions,
      );
      if (options?.signal?.aborted) throw new Error("Request was aborted");
      assertSuccessfulOutput(streamEvents.assertSuccessfulCodexOutput, output);
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      failProxyStream(
        output,
        stream,
        options,
        error instanceof Error ? error.message : String(error),
      );
    }
  })();

  return stream;
}

export interface CodeModeProxyProviderRegistration {
  applyConfig(config: CodexConversionConfig, modelRegistry: CodeModeModelRegistry): void;
  shutdown(): void;
}

type CodeModeModelRegistry = Pick<
  ModelRegistry,
  "getAll" | "getProvider" | "getRegisteredProviderConfig"
>;
type RegisteredProviderConfig = Parameters<ExtensionAPI["registerProvider"]>[1];
type RegistryProviderConfig = NonNullable<
  ReturnType<CodeModeModelRegistry["getRegisteredProviderConfig"]>
>;
type RegistryModelConfig = NonNullable<RegistryProviderConfig["models"]>[number];
type RegisteredModelConfig = NonNullable<RegisteredProviderConfig["models"]>[number];

function toRegisteredModelConfig(model: RegistryModelConfig): RegisteredModelConfig {
  if (model.type === "image" || model.type === "classifier") return model;
  const { samplingParams, ...rest } = model;
  return samplingParams === undefined ? rest : { ...rest, samplingParams };
}

function withoutModelSources(
  config: RegistryProviderConfig,
): Omit<RegistryProviderConfig, "models" | "refreshModels"> {
  const copy = { ...config };
  delete copy.models;
  delete copy.refreshModels;
  return copy;
}

function toRegisteredProviderConfig(config: RegistryProviderConfig): RegisteredProviderConfig {
  const registered: RegisteredProviderConfig = withoutModelSources(config);
  if (config.models) registered.models = config.models.map(toRegisteredModelConfig);
  if (config.refreshModels)
    registered.refreshModels = async (context) =>
      ((await config.refreshModels?.(context)) ?? []).map(toRegisteredModelConfig);
  return registered;
}

function configuredProxyProviders(
  config: CodexConversionConfig,
  executionMode?: ExecutionMode,
): Set<string> {
  const mode = executionMode ?? config.executionMode;
  const enabled = mode === "code" || mode === "notebook";
  return new Set(
    !config.voiceFeaturesOnly && enabled && config.openai.proxyResponsesLite
      ? config.scope.additionalProviders.filter((provider) => provider !== "openai-codex")
      : [],
  );
}

function resolveProviderIds(
  configuredProviders: Set<string>,
  modelRegistry: CodeModeModelRegistry,
): Set<string> {
  const resolved = new Set<string>();
  for (const model of modelRegistry.getAll()) {
    if (
      model.api === "openai-responses" &&
      configuredProviders.has(model.provider.trim().toLowerCase())
    )
      resolved.add(model.provider);
  }
  return resolved;
}

export function registerCodeModeProxyProvider(
  pi: Pick<ExtensionAPI, "registerProvider" | "unregisterProvider">,
  getConfig: () => CodexConversionConfig,
  getExecutionMode: () => ExecutionMode | undefined = () => undefined,
): CodeModeProxyProviderRegistration {
  const registeredProviders = new Map<
    string,
    {
      previous: RegistryProviderConfig | undefined;
      overlayStream: NonNullable<RegisteredProviderConfig["streamSimple"]>;
      modelRegistry: CodeModeModelRegistry;
    }
  >();
  const restoreProvider = (
    provider: string,
    registration: NonNullable<ReturnType<typeof registeredProviders.get>>,
  ) => {
    const current = registration.modelRegistry.getRegisteredProviderConfig(provider);
    if (!current || current.streamSimple !== registration.overlayStream) return;
    const restored = toRegisteredProviderConfig(current);
    if (registration.previous?.streamSimple)
      restored.streamSimple = registration.previous.streamSimple;
    else delete restored.streamSimple;
    if (registration.previous?.api) restored.api = registration.previous.api;
    else if (!registration.previous?.streamSimple && current.api === "openai-responses")
      delete restored.api;
    pi.unregisterProvider(provider);
    if (Object.keys(restored).length > 0) pi.registerProvider(provider, restored);
  };
  const shutdown = () => {
    for (const [provider, registration] of registeredProviders)
      restoreProvider(provider, registration);
    registeredProviders.clear();
  };
  const applyConfig = (config: CodexConversionConfig, modelRegistry: CodeModeModelRegistry) => {
    const configuredProviders = configuredProxyProviders(config, getExecutionMode());
    const desiredProviders = resolveProviderIds(configuredProviders, modelRegistry);
    for (const provider of desiredProviders) {
      if (registeredProviders.has(provider)) continue;
      const previous = modelRegistry.getRegisteredProviderConfig(provider);
      if (previous?.streamSimple && previous.api !== "openai-responses") continue;
      const fallbackProvider = modelRegistry.getProvider(provider);
      if (!fallbackProvider) throw new Error(`Cannot overlay missing provider: ${provider}`);
      const overlayStream: NonNullable<RegisteredProviderConfig["streamSimple"]> = (
        model,
        context,
        options,
      ) =>
        isCodeModeRuntime(resolveCodexRuntimePlan({ model }, getConfig(), getExecutionMode()))
          ? streamCodeModeResponsesProxy(model, context, options)
          : fallbackProvider.streamSimple(model, context, options);
      pi.registerProvider(provider, {
        api: "openai-responses",
        streamSimple: overlayStream,
      });
      registeredProviders.set(provider, { previous, overlayStream, modelRegistry });
    }
    for (const [provider, registration] of registeredProviders) {
      if (desiredProviders.has(provider)) continue;
      restoreProvider(provider, registration);
      registeredProviders.delete(provider);
    }
  };

  return { applyConfig, shutdown };
}
