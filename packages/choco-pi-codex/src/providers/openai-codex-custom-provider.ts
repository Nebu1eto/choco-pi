import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getDeclaredTools,
  type Api,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import {
  extractAccountId,
  buildWebSocketHeaders,
  resolveCodexRequestRouting,
  resolveCodexWebSocketUrl,
} from "./openai-codex/headers.ts";
import { noThrowCodexDiagnosticsSink } from "./openai-codex/diagnostic-failure.ts";
import { DEFAULT_CODEX_BASE_URL } from "./openai-codex/constants.ts";
import { buildRequestBody } from "./openai-codex/request-body.ts";
import { openAICodexModelsWithDaybreak } from "./openai-codex/model-catalog.ts";
import {
  lazyOpenAICodexImages,
  OPENAI_CODEX_IMAGES_API,
  openAICodexImageModelConfigs,
} from "../images/openai-image-models.ts";
import {
  applyResponsesLiteRequest,
  applyResponsesLiteWebSocketMetadata,
  isResponsesLiteRequest,
  namespaceExistingResponsesLiteRequest,
  prepareResponsesLiteRequestImages,
} from "./openai-codex/responses-lite.ts";
import type {
  CodexDiagnosticsSink,
  CodexPrewarmResult,
  OpenAICodexStreamOptions,
  ResponsesBody,
} from "./openai-codex/types.ts";
import { isResponsesBody } from "./openai-codex/types.ts";
import { recordWebSocketSseFallback } from "./openai-codex/websocket.ts";
import {
  isWebSocketMessageTooBigError,
  isWebSocketForbiddenError,
  isWebSocketUnauthorizedError,
  isWebSocketUpgradeRequiredError,
} from "./openai-codex/websocket-connection.ts";
import { prewarmWebSocket } from "./openai-codex/websocket-stream.ts";
import { openaiCodexNativeOAuthProvider } from "./openai-codex/oauth.ts";
import { type CodexTurnState, withCodexTurnState } from "./openai-codex/turn-state.ts";
import {
  codexDecisionOmitsServiceTier,
  codexServiceTierForDecision,
  isCurrentCodexFastModeDecision,
  snapshotCodexFastModeDecision,
  type CodexFastModeDecision,
} from "./openai-codex/fast-mode-decision.ts";
import {
  applyCodexDaybreakAccessPrograms,
  beginCodexDaybreakRequest,
  invalidateCodexDaybreakEntitlement,
  isCurrentCodexDaybreakDecision,
  resolveCodexDaybreakTicket,
  type CodexDaybreakTicket,
} from "./openai-codex/daybreak-decision.ts";
import { withRemoteCompactionV2Feature } from "./openai-responses/compaction-v2-feature.ts";
import { normalizeResponsesToolHistory } from "./openai-responses/tool-history.ts";
import {
  createCodexTransportStream,
  getEffectiveCodexTransport,
  usesResponsesLite,
  type CodexProviderRuntimeConfig,
} from "./openai-codex/transport-recovery.ts";
import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";

export { buildRequestBody } from "./openai-codex/request-body.ts";
export { parseSSE } from "./openai-codex/sse.ts";
export { buildCachedWebSocketRequestBody } from "./openai-codex/websocket-continuation.ts";
export { closeOpenAICodexWebSocketSessions } from "./openai-codex/websocket.ts";
export type { ResponsesBody } from "./openai-codex/types.ts";

export async function prepareCodexRequestBody<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options: OpenAICodexStreamOptions | undefined,
  responsesLite: boolean,
): Promise<ResponsesBody> {
  const daybreakTicket = options?.daybreakTicket;
  const fastModeDecision = options?.fastModeDecision;
  let body = buildRequestBody(model, context, options);
  const nextBody = await options?.onPayload?.(body, model);
  if (nextBody !== undefined && isResponsesBody(nextBody)) body = nextBody;
  if (responsesLite) {
    body = isResponsesLiteRequest(body)
      ? namespaceExistingResponsesLiteRequest({ ...body, parallel_tool_calls: false })
      : applyResponsesLiteRequest(body);
    body = await prepareResponsesLiteRequestImages(body);
  }
  if (!body.previous_response_id) {
    const input = normalizeResponsesToolHistory(body.input);
    if (input !== body.input) body = { ...body, input };
  }
  const daybreak = await resolveCodexDaybreakTicket(daybreakTicket);
  return applyCodexDaybreakAccessPrograms(
    applyFrozenFastModeDecision(body, fastModeDecision),
    daybreak,
  );
}

function mintDaybreakTicket<TApi extends Api>(
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): CodexDaybreakTicket {
  return beginCodexDaybreakRequest({
    sessionId: options?.sessionId,
    model,
    credentials: {
      apiKey: options?.apiKey,
      headers: options?.headers,
      modelHeaders: model.headers,
    },
  });
}

function applyFrozenFastModeDecision(
  body: ResponsesBody,
  decision: CodexFastModeDecision | undefined,
): ResponsesBody {
  const serviceTier = decision ? codexServiceTierForDecision(decision) : undefined;
  if (serviceTier) return { ...body, service_tier: serviceTier };
  if (!decision || !codexDecisionOmitsServiceTier(decision)) return body;
  const { service_tier: _omitted, ...standard } = body;
  return standard;
}

interface CodexWebSocketPrewarmDependencies {
  getConfig?: () => CodexProviderRuntimeConfig | undefined;
  useResponsesLite?: (model: Model<Api>) => boolean;
  turnState?: CodexTurnState | undefined;
  getDiagnostics?: (() => CodexDiagnosticsSink | undefined) | undefined;
  preparedBody?: ResponsesBody | undefined;
  preserveContinuation?: boolean | undefined;
  prewarmTransport?: typeof prewarmWebSocket | undefined;
}

function prewarmStreamOptions(
  options: OpenAICodexStreamOptions,
  runtimeConfig: CodexProviderRuntimeConfig | undefined,
  grammarToolInputProperties: OpenAICodexStreamOptions["grammarToolInputProperties"],
): OpenAICodexStreamOptions {
  const effectiveOptions = runtimeConfig?.compaction?.responsesCompaction
    ? {
        ...options,
        grammarToolInputProperties,
        headers: withRemoteCompactionV2Feature(options.headers),
      }
    : { ...options, grammarToolInputProperties };
  effectiveOptions.asyncCodeMode =
    runtimeConfig?.executionMode === "code" && runtimeConfig.openai.asyncCodeMode;
  return effectiveOptions;
}

function prewarmHeaders<TApi extends Api>(
  model: Model<TApi>,
  effectiveOptions: OpenAICodexStreamOptions,
  identity: { readonly accountId: string; readonly apiKey: string; readonly sessionId: string },
  body: ResponsesBody,
): ReturnType<typeof buildWebSocketHeaders> {
  const routing = resolveCodexRequestRouting({
    model: body.model,
    serviceTier: body.service_tier === null ? undefined : body.service_tier,
  });
  return buildWebSocketHeaders(
    model.headers,
    effectiveOptions.headers,
    identity.accountId,
    identity.apiKey,
    identity.sessionId,
    routing.originator,
    routing.routingHint,
    {
      requestKind: "prewarm",
      model: body.model,
      reasoningEffort: body.reasoning?.effort ?? undefined,
    },
  );
}

function recoverPrewarmFailure<TApi extends Api>(
  error: BoundaryValue,
  model: Model<TApi>,
  options: OpenAICodexStreamOptions,
  identity: { readonly apiKey: string; readonly sessionId: string },
): boolean {
  if (isWebSocketUnauthorizedError(error) || isWebSocketForbiddenError(error))
    invalidateCodexDaybreakEntitlement(identity.apiKey, model.baseUrl);
  if (
    options.signal?.aborted ||
    (!isWebSocketUpgradeRequiredError(error) && !isWebSocketMessageTooBigError(error))
  )
    return false;
  recordWebSocketSseFallback(identity.sessionId);
  return true;
}

async function resolvePrewarmBody<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  effectiveOptions: OpenAICodexStreamOptions,
  request: {
    readonly preparedBody: ResponsesBody | undefined;
    readonly responsesLite: boolean;
    readonly fastModeDecision: CodexFastModeDecision;
    readonly daybreakTicket: CodexDaybreakTicket;
  },
): Promise<ResponsesBody | undefined> {
  const preparedBody = request.preparedBody
    ? structuredClone(request.preparedBody)
    : await prepareCodexRequestBody(model, context, effectiveOptions, request.responsesLite);
  const daybreak = await resolveCodexDaybreakTicket(request.daybreakTicket);
  const body = applyCodexDaybreakAccessPrograms(
    applyFrozenFastModeDecision(preparedBody, request.fastModeDecision),
    daybreak,
  );
  if (!isCurrentCodexFastModeDecision(request.fastModeDecision)) return undefined;
  if (!daybreak || !isCurrentCodexDaybreakDecision(daybreak)) return undefined;
  return body;
}

export async function prewarmOpenAICodexWebSocket<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options: OpenAICodexStreamOptions,
  deps: CodexWebSocketPrewarmDependencies,
): Promise<CodexPrewarmResult | undefined> {
  const runtimeConfig = deps.getConfig?.();
  const fastModeDecision = snapshotCodexFastModeDecision(
    options.sessionId,
    model,
    runtimeConfig?.openai.fast === true,
  );
  const serviceTier = codexServiceTierForDecision(fastModeDecision);
  const daybreakTicket = mintDaybreakTicket(model, options);
  options = {
    ...options,
    fastModeDecision,
    daybreakTicket,
  };
  if (serviceTier) options.serviceTier = serviceTier;
  if (
    getEffectiveCodexTransport(options.transport, runtimeConfig?.openai, options.sessionId) ===
    "sse"
  )
    return undefined;
  const { apiKey, sessionId } = options;
  if (!apiKey || !sessionId) return undefined;
  const responsesLite = usesResponsesLite(model, deps.useResponsesLite, runtimeConfig, false);
  const grammarToolInputProperties = createGrammarToolInputProperties(
    getDeclaredTools(context.messages),
    responsesLite,
  );
  const effectiveOptions = prewarmStreamOptions(options, runtimeConfig, grammarToolInputProperties);
  const body = await resolvePrewarmBody(model, context, effectiveOptions, {
    preparedBody: deps.preparedBody,
    responsesLite,
    fastModeDecision,
    daybreakTicket,
  });
  if (!body) return undefined;
  const accountId = extractAccountId(apiKey);
  const headers = prewarmHeaders(model, effectiveOptions, { accountId, apiKey, sessionId }, body);
  const turnState = deps.preserveContinuation ? undefined : deps.turnState;
  const websocketBody = withCodexTurnState(
    responsesLite ? applyResponsesLiteWebSocketMetadata(body) : body,
    turnState,
  );
  const diagnostics = noThrowCodexDiagnosticsSink(deps.getDiagnostics?.());
  try {
    return await (deps.prewarmTransport ?? prewarmWebSocket)(
      resolveCodexWebSocketUrl(model.baseUrl),
      websocketBody,
      headers,
      accountId,
      effectiveOptions,
      turnState,
      diagnostics,
      deps.preserveContinuation,
    );
  } catch (error) {
    if (recoverPrewarmFailure(error, model, options, { apiKey, sessionId })) return undefined;
    throw error;
  }
}

type TransportDependencies = Parameters<typeof createCodexTransportStream>[3];

export interface OpenAICodexProviderOptions {
  getConfig?: () => CodexProviderRuntimeConfig | undefined;
  useResponsesLite?: (model: Model<Api>) => boolean;
  turnState?: CodexTurnState | undefined;
  onPreparedPayload?: ((payload: ResponsesBody) => void) | undefined;
  getDiagnostics?: (() => CodexDiagnosticsSink | undefined) | undefined;
}

function createTransportDependencies(options: OpenAICodexProviderOptions): TransportDependencies {
  const dependencies: TransportDependencies = {
    prepareRequestBody: prepareCodexRequestBody,
  };
  if (options.getConfig) dependencies.getConfig = options.getConfig;
  if (options.useResponsesLite) dependencies.useResponsesLite = options.useResponsesLite;
  if (options.turnState) dependencies.turnState = options.turnState;
  if (options.onPreparedPayload) dependencies.onPreparedPayload = options.onPreparedPayload;
  if (options.getDiagnostics) dependencies.getDiagnostics = options.getDiagnostics;
  return dependencies;
}

export function createOpenAICodexProviderStream<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  streamOptions: OpenAICodexStreamOptions | undefined,
  options: OpenAICodexProviderOptions,
) {
  const backgroundLane = streamOptions?.backgroundCompactionLane === true;
  const runtimeConfig = backgroundLane ? undefined : options.getConfig?.();
  const fastModeDecision = backgroundLane
    ? undefined
    : snapshotCodexFastModeDecision(
        streamOptions?.sessionId,
        model,
        runtimeConfig?.openai.fast === true,
      );
  const serviceTier = fastModeDecision ? codexServiceTierForDecision(fastModeDecision) : undefined;
  const upstreamOnResponse = streamOptions?.onResponse;
  const daybreakApiKey = streamOptions?.apiKey;
  const daybreakBaseUrl = model.baseUrl;
  const effectiveStreamOptions: OpenAICodexStreamOptions = {
    ...streamOptions,
    fastModeDecision,
    daybreakTicket: backgroundLane ? undefined : mintDaybreakTicket(model, streamOptions),
    onResponse: async (response, responseModel) => {
      if (response.status === 401 || response.status === 403)
        invalidateCodexDaybreakEntitlement(daybreakApiKey, daybreakBaseUrl);
      await upstreamOnResponse?.(response, responseModel);
    },
  };
  if (serviceTier) effectiveStreamOptions.serviceTier = serviceTier;
  return createCodexTransportStream(
    model,
    context,
    effectiveStreamOptions,
    createTransportDependencies(options),
  );
}

export function registerOpenAICodexCustomProvider(
  pi: ExtensionAPI,
  options: OpenAICodexProviderOptions,
): void {
  pi.registerProvider("openai-codex", {
    api: "openai-codex-responses",
    baseUrl: DEFAULT_CODEX_BASE_URL,
    models: [...openAICodexModelsWithDaybreak(), ...openAICodexImageModelConfigs()],
    images: { [OPENAI_CODEX_IMAGES_API]: lazyOpenAICodexImages },
    oauth: openaiCodexNativeOAuthProvider,
    streamSimple: (model, context, streamOptions) =>
      createOpenAICodexProviderStream(model, context, streamOptions, options),
  });
}
