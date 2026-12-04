import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import {
  conditionalProperties,
  isBoundaryValue,
  type BoundaryValue,
} from "@choco-pi/code-mode/runtime-values";
import {
  buildSessionContext,
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import type { CodexConversionConfig } from "../adapter/activation/config.ts";
import { isAdapterRuntime, resolveCodexRuntimePlan } from "../adapter/activation/runtime-plan.ts";
import type { AdapterState } from "../adapter/activation/state.ts";
import type { ExecutionMode } from "../adapter/activation/execution-mode.ts";
import { isProviderContextExcludedMessage } from "../adapter/prompt/context-filter.ts";
import type {
  CodexPrewarmUsage,
  OpenAICodexStreamOptions,
  ResponsesBody,
} from "../providers/openai-codex/types.ts";
import { getActiveToolsInActiveOrder } from "../adapter/active-tools.ts";
import type { LazyCodexDiagnostics } from "../diagnostics/lazy.ts";
import { withLiveCtx } from "./live-context.ts";
import { contextModel } from "../context-model.ts";
import { projectForcedPromptContext } from "../adapter/forced-prompt-projection.ts";

export type CodexContext = ExtensionContext;

export type CodexPrewarmResult =
  | { status: "ready"; usage?: CodexPrewarmUsage | undefined; socketReused?: boolean | undefined }
  | { status: "skipped" }
  | { status: "aborted" }
  | { status: "failed"; error: Error };

type PrewarmKind = "ordinary" | "keepalive";
type PrewarmAuth = Extract<Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>, { ok: true }>;

export interface PrewarmHost {
  readonly pi: ExtensionAPI;
  readonly state: AdapterState;
  readonly diagnostics: LazyCodexDiagnostics;
  readonly keepaliveIntervalMs: number;
  codexSystemPrompt(systemPrompt: string, ctx: CodexContext): string;
}

export interface PrewarmScheduler {
  start(
    ctx: CodexContext,
    systemPrompt?: string,
    prepared?: boolean,
  ): Promise<CodexPrewarmResult> | undefined;
  startCurrentContext(ctx: CodexContext, force: boolean): Promise<CodexPrewarmResult> | undefined;
  identity(ctx: CodexContext, systemPrompt: string): string | undefined;
  armKeepalive(ctx: CodexContext): void;
  cancelKeepalive(): void;
  captureKeepaliveRequest(payload: ResponsesBody): void;
  reset(sessionId: string): void;
}

interface PrewarmRequest {
  readonly systemPrompt: string;
  readonly prepared: boolean;
  readonly messages: Context["messages"];
  readonly rewriteFinalRequest: boolean;
  readonly force: boolean;
  readonly kind: PrewarmKind;
  readonly preparedBody?: ResponsesBody | undefined;
}

interface PrewarmPlan {
  readonly model: Model<Api>;
  readonly config: CodexConversionConfig;
  readonly executionMode: ExecutionMode;
  readonly preparedSystemPrompt: string;
  readonly tools: NonNullable<Context["tools"]>;
  readonly reasoning: Partial<Pick<OpenAICodexStreamOptions, "reasoning">>;
  readonly identity: string;
  readonly key: string;
}

interface PrewarmState {
  controller: AbortController | undefined;
  promise: Promise<CodexPrewarmResult> | undefined;
  transportSettlement: Promise<BoundaryValue> | undefined;
  pendingKey: string | undefined;
  prewarmedIdentity: string | undefined;
  activeKind: PrewarmKind | undefined;
  keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
  keepaliveEpoch: number;
  keepaliveRequest: ResponsesBody | undefined;
  owningSessionId: string | undefined;
}

interface PrewarmAttempt {
  readonly host: PrewarmHost;
  readonly prewarm: PrewarmState;
  readonly ctx: CodexContext;
  readonly plan: PrewarmPlan;
  readonly request: PrewarmRequest;
  readonly controller: AbortController;
}

const loadOpenAICodexProvider = memoizedImport(
  () => import("../providers/openai-codex-custom-provider.ts"),
);
const loadProviderRequest = memoizedImport(() => import("../adapter/provider-request.ts"));

const ABORTED = { status: "aborted" } as const;

export function captureSessionOwnedKeepaliveRequest(
  current: ResponsesBody | undefined,
  ownerSessionId: string | undefined,
  payload: ResponsesBody,
): ResponsesBody | undefined {
  if (!ownerSessionId || payload.client_metadata?.session_id !== ownerSessionId) return current;
  return structuredClone(payload);
}

export function normalizePrewarmContext(
  systemPrompt: string,
  tools: NonNullable<Context["tools"]>,
  messages: Context["messages"],
): ReturnType<typeof normalizeContext> {
  return projectForcedPromptContext(systemPrompt, tools, messages);
}

function prewarmReasoningOption(
  level: ReturnType<ExtensionAPI["getThinkingLevel"]>,
): Partial<Pick<OpenAICodexStreamOptions, "reasoning">> {
  return level === "off" ? {} : { reasoning: level };
}

export function createPrewarmScheduler(host: PrewarmHost): PrewarmScheduler {
  const prewarm: PrewarmState = {
    controller: undefined,
    promise: undefined,
    transportSettlement: undefined,
    pendingKey: undefined,
    prewarmedIdentity: undefined,
    activeKind: undefined,
    keepaliveTimer: undefined,
    keepaliveEpoch: 0,
    keepaliveRequest: undefined,
    owningSessionId: undefined,
  };
  return {
    start: (ctx, systemPrompt = ctx.getSystemPrompt(), prepared = false) =>
      startPrewarm(host, prewarm, ctx, ordinaryRequest(systemPrompt, prepared)),
    startCurrentContext: (ctx, force) => currentContextPrewarm(host, prewarm, ctx, force),
    identity: (ctx, systemPrompt) =>
      buildPrewarmPlan(host, ctx, ordinaryRequest(systemPrompt, true))?.identity,
    armKeepalive: (ctx) => {
      cancelKeepalive(prewarm);
      scheduleKeepalive(host, prewarm, ctx, prewarm.keepaliveEpoch);
    },
    cancelKeepalive: () => {
      cancelKeepalive(prewarm);
    },
    captureKeepaliveRequest: (payload) => {
      if (!host.state.config.openai.cacheKeepalive) return;
      prewarm.keepaliveRequest = captureSessionOwnedKeepaliveRequest(
        prewarm.keepaliveRequest,
        prewarm.owningSessionId,
        payload,
      );
    },
    reset: (sessionId) => {
      resetPrewarm(prewarm, sessionId);
    },
  };
}

function ordinaryRequest(systemPrompt: string, prepared: boolean): PrewarmRequest {
  return {
    systemPrompt,
    prepared,
    messages: [],
    rewriteFinalRequest: false,
    force: false,
    kind: "ordinary",
  };
}

function resetPrewarm(prewarm: PrewarmState, sessionId: string): void {
  prewarm.owningSessionId = sessionId;
  cancelKeepalive(prewarm);
  prewarm.controller?.abort();
  prewarm.controller = undefined;
  prewarm.pendingKey = undefined;
  prewarm.prewarmedIdentity = undefined;
  prewarm.keepaliveRequest = undefined;
}

function buildPrewarmPlan(
  host: PrewarmHost,
  ctx: CodexContext,
  request: PrewarmRequest,
): PrewarmPlan | undefined {
  const { pi, state } = host;
  const model = contextModel(ctx);
  const config = structuredClone(state.config);
  const executionMode = state.executionMode;
  const runtimePlan = resolveCodexRuntimePlan(ctx, config, executionMode);
  if (
    !model ||
    !runtimePlan.codexTransport ||
    !isAdapterRuntime(runtimePlan) ||
    !config.openai.forceCachedWebSockets
  )
    return undefined;
  const preparedSystemPrompt = request.prepared
    ? request.systemPrompt
    : host.codexSystemPrompt(request.systemPrompt, ctx);
  const tools = getActiveToolsInActiveOrder(pi, true);
  const reasoning = prewarmReasoningOption(pi.getThinkingLevel());
  const identity = JSON.stringify({
    model: { provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl },
    systemPrompt: preparedSystemPrompt,
    tools,
    reasoning,
    openai: config.openai,
    compaction: config.compaction,
    executionMode,
  });
  const key = JSON.stringify({
    identity,
    messages: request.messages,
    rewriteFinalRequest: request.rewriteFinalRequest,
  });
  return { model, config, executionMode, preparedSystemPrompt, tools, reasoning, identity, key };
}

function startPrewarm(
  host: PrewarmHost,
  prewarm: PrewarmState,
  ctx: CodexContext,
  request: PrewarmRequest,
): Promise<CodexPrewarmResult> | undefined {
  const plan = buildPrewarmPlan(host, ctx, request);
  if (!plan) return undefined;
  const prewarmKey = plan.key;
  if (prewarm.pendingKey === prewarmKey) return prewarm.promise;
  if (!request.force && !prewarm.pendingKey && prewarm.prewarmedIdentity === plan.identity)
    return undefined;
  const previousTransportSettlement = prewarm.transportSettlement;
  prewarm.prewarmedIdentity = undefined;
  prewarm.controller?.abort();
  const controller = new AbortController();
  prewarm.controller = controller;
  prewarm.activeKind = request.kind;
  prewarm.pendingKey = prewarmKey;
  const attempt: PrewarmAttempt = { host, prewarm, ctx, plan, request, controller };
  const promise = runPrewarm(attempt, previousTransportSettlement).finally(() => {
    if (prewarm.promise === promise) {
      prewarm.promise = undefined;
      if (prewarm.pendingKey === prewarmKey) prewarm.pendingKey = undefined;
    }
    if (prewarm.controller === controller) {
      prewarm.controller = undefined;
      prewarm.activeKind = undefined;
    }
  });
  prewarm.promise = promise;
  return promise;
}

async function runPrewarm(
  attempt: PrewarmAttempt,
  previousTransportSettlement: Promise<BoundaryValue> | undefined,
): Promise<CodexPrewarmResult> {
  const { ctx, plan, controller } = attempt;
  const aborted = (): boolean => controller.signal.aborted;
  if (previousTransportSettlement) await previousTransportSettlement.catch(() => undefined);
  if (aborted()) return ABORTED;
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(plan.model);
  if (aborted()) return ABORTED;
  if (!auth.ok) return { status: "failed", error: new Error(auth.error) } as const;
  if (!auth.apiKey)
    return {
      status: "failed",
      error: new Error(`No API key found for "${plan.model.provider}"`),
    } as const;
  try {
    return await prewarmOverWebSocket(attempt, auth, auth.apiKey);
  } catch (error) {
    if (aborted()) return ABORTED;
    const failure = error instanceof Error ? error : new Error(String(error));
    if (process.env.PI_DEBUG === "1") {
      console.warn(`[pi-codex-conversion] WebSocket prewarm failed: ${failure.message}`);
    }
    return { status: "failed", error: failure } as const;
  }
}

async function prewarmOverWebSocket(
  attempt: PrewarmAttempt,
  auth: PrewarmAuth,
  apiKey: string,
): Promise<CodexPrewarmResult> {
  const { prewarm, ctx, plan, request, controller } = attempt;
  const requestModel = auth.baseUrl ? { ...plan.model, baseUrl: auth.baseUrl } : plan.model;
  const [{ prewarmOpenAICodexWebSocket }, providerRequest] = await Promise.all([
    loadOpenAICodexProvider(),
    loadProviderRequest(),
  ]);
  const transportSettlement = prewarmOpenAICodexWebSocket(
    requestModel,
    normalizePrewarmContext(plan.preparedSystemPrompt, plan.tools, request.messages),
    {
      apiKey,
      ...conditionalProperties(Boolean(auth.headers), { headers: auth.headers }),
      ...conditionalProperties(Boolean(auth.env), { env: auth.env }),
      sessionId: ctx.sessionManager.getSessionId(),
      signal: controller.signal,
      ...plan.reasoning,
      textVerbosity: plan.config.openai.verbosity,
      onPayload: (body) => {
        if (!isBoundaryValue(body)) return undefined;
        const requestState = {
          ...attempt.host.state,
          config: plan.config,
          executionMode: plan.executionMode,
        };
        return request.rewriteFinalRequest
          ? providerRequest.rewriteCodexProviderRequest(body, ctx, requestState)
          : providerRequest.rewriteCodexPrewarmProviderRequest(body, ctx, requestState);
      },
    },
    prewarmProviderDependencies(attempt),
  );
  prewarm.transportSettlement = transportSettlement;
  try {
    const result = await transportSettlement;
    if (controller.signal.aborted) return ABORTED;
    if (!result) return { status: "skipped" } as const;
    prewarm.prewarmedIdentity = plan.identity;
    return {
      status: "ready",
      ...conditionalProperties(Boolean(result.usage), { usage: result.usage }),
      socketReused: result.socketReused,
    } as const;
  } finally {
    if (prewarm.transportSettlement === transportSettlement)
      prewarm.transportSettlement = undefined;
  }
}

function prewarmProviderDependencies(attempt: PrewarmAttempt) {
  const { host, plan, request } = attempt;
  const { config, executionMode } = plan;
  return {
    getConfig: () => ({
      executionMode,
      openai: config.openai,
      compaction: config.compaction,
    }),
    useResponsesLite: (currentModel: Model<Api>) =>
      resolveCodexRuntimePlan({ model: currentModel }, config, executionMode).transport ===
      "responses-lite",
    turnState: host.state.codexTurnState,
    getDiagnostics: () => host.diagnostics.sink(),
    ...conditionalProperties(Boolean(request.preparedBody), {
      preparedBody: request.preparedBody,
      preserveContinuation: true,
    }),
  };
}

function currentContextPrewarm(
  host: PrewarmHost,
  prewarm: PrewarmState,
  ctx: CodexContext,
  force: boolean,
): Promise<CodexPrewarmResult> | undefined {
  const { state } = host;
  if (force && prewarm.keepaliveRequest) {
    return startPrewarm(host, prewarm, ctx, {
      systemPrompt: state.activeProviderSystemPrompt ?? ctx.getSystemPrompt(),
      prepared: state.activeProviderSystemPrompt !== undefined,
      messages: [],
      rewriteFinalRequest: false,
      force: true,
      kind: "keepalive",
      preparedBody: prewarm.keepaliveRequest,
    });
  }
  const messages = buildSessionContext(ctx.sessionManager.getBranch()).messages.filter(
    (message) => !isProviderContextExcludedMessage(message),
  );
  const activeSystemPrompt = state.activeProviderSystemPrompt;
  return startPrewarm(host, prewarm, ctx, {
    systemPrompt: activeSystemPrompt ?? ctx.getSystemPrompt(),
    prepared: activeSystemPrompt !== undefined,
    messages: convertToLlm(messages),
    rewriteFinalRequest: true,
    force,
    kind: force ? "keepalive" : "ordinary",
  });
}

function cancelKeepalive(prewarm: PrewarmState): void {
  prewarm.keepaliveEpoch++;
  if (prewarm.keepaliveTimer) clearTimeout(prewarm.keepaliveTimer);
  prewarm.keepaliveTimer = undefined;
  if (prewarm.activeKind === "keepalive") prewarm.controller?.abort();
}

function scheduleKeepalive(
  host: PrewarmHost,
  prewarm: PrewarmState,
  ctx: CodexContext,
  epoch: number,
): void {
  if (!host.state.config.openai.cacheKeepalive) return;
  if (prewarm.keepaliveTimer) clearTimeout(prewarm.keepaliveTimer);
  prewarm.keepaliveTimer = setTimeout(() => {
    try {
      const completed = withLiveCtx(() => fireKeepalive(host, prewarm, ctx, epoch));
      if (!completed) cancelKeepalive(prewarm);
    } catch {
      cancelKeepalive(prewarm);
    }
  }, host.keepaliveIntervalMs);
  prewarm.keepaliveTimer.unref();
}

function fireKeepalive(
  host: PrewarmHost,
  prewarm: PrewarmState,
  ctx: CodexContext,
  epoch: number,
): true {
  prewarm.keepaliveTimer = undefined;
  if (epoch !== prewarm.keepaliveEpoch || !ctx.isIdle()) return true;
  const keepalive = currentContextPrewarm(host, prewarm, ctx, true);
  if (!keepalive) return true;
  void keepalive
    .then((result) => {
      const continuationCompleted = withLiveCtx(() =>
        reportKeepalive(host, prewarm, ctx, epoch, result),
      );
      if (!continuationCompleted) cancelKeepalive(prewarm);
    })
    .catch(() => {
      cancelKeepalive(prewarm);
    });
  return true;
}

function reportKeepalive(
  host: PrewarmHost,
  prewarm: PrewarmState,
  ctx: CodexContext,
  epoch: number,
  result: CodexPrewarmResult,
): true {
  if (
    epoch !== prewarm.keepaliveEpoch ||
    result.status === "aborted" ||
    result.status === "skipped"
  )
    return true;
  if (result.status === "failed") {
    ctx.ui.notify(`Codex cache keepalive failed: ${result.error.message}`, "warning");
    scheduleKeepalive(host, prewarm, ctx, epoch);
    return true;
  }
  ctx.ui.notify(
    `Codex cache keepalive refreshed · WS ${result.socketReused ? "reused" : "new"}`,
    "info",
  );
  scheduleKeepalive(host, prewarm, ctx, epoch);
  return true;
}
