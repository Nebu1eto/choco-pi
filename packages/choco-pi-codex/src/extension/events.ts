import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import {
  isBoundaryValue,
  isJsonObject,
  type BoundaryValue,
  isBoundaryArray,
} from "@choco-pi/code-mode/runtime-values";
import { isNonNegativeInteger, isString } from "@choco-pi/code-mode/value-guards";
import { errorMessage } from "@choco-pi/shared/value-guards";

import {
  buildSessionContext,
  type BeforeAgentStartEvent,
  type BeforeProviderRequestEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  readEffectiveCodexConversionConfig,
  refreshCodexConversionConfig,
  takeCodexConversionConfigWarnings,
} from "../adapter/activation/config-store.ts";
import { syncAdapter } from "../adapter/activation/activation.ts";
import {
  isAdapterRuntime,
  resolveCodexRuntimePlan,
  resolveCodexRuntimePlanForState,
} from "../adapter/activation/runtime-plan.ts";
import {
  isNativeCompactionDetails,
  NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE,
  NATIVE_COMPACTION_DISPLAY_TEXT,
  NATIVE_COMPACTION_STRATEGY,
  type NativeCompactionDetails,
  type NativeCompactionDisplayEntry,
  type NativeCompactionUsage,
} from "../adapter/compaction/types.ts";

import { isProviderContextExcludedMessage } from "../adapter/prompt/context-filter.ts";
import { hasNoSkillsFlag } from "../adapter/prompt/skills.ts";

import type { CodeModeProxyProviderRegistration } from "../providers/code-mode-proxy-provider.ts";
import { clearApplyPatchRenderState } from "@choco-pi/code-mode/tools/apply-patch/render-state";
import type { CodeModeRegistration } from "@choco-pi/code-mode/tools/code-mode/tools";
import { formatCompactionCacheDiagnostic } from "../adapter/compaction/diagnostics.ts";
import type { CodexExtensionRuntime } from "./runtime.ts";
import type { CodexToolRegistration } from "./tools.ts";
import type { CodexUiController } from "./ui.ts";
import { clearUsageLimitSignal } from "../providers/openai-codex/usage-limit-signal.ts";
import {
  CODEX_USAGE_LIMIT_ENTRY,
  type CodexUsageLimitEntry,
  isCodexErrorAssistantMessage,
  takeCodexUsageLimitEntry,
} from "./usage-limit-entry.ts";
import { withLiveCtx } from "./live-context.ts";
import type { CodexCompactionEligibility } from "./compaction-eligibility.ts";
import {
  createCodexBackgroundIntegration,
  recordCodexRequestDecision,
  registerCodexBackgroundFactory,
  updateCodexBackgroundElision,
  willAdoptCodexBackgroundCheckpoint,
  type CodexBackgroundElisionState,
} from "./background-compaction.ts";
import { registerCodexDaybreakProbe } from "./daybreak-probe.ts";
import { resetRegisteredToolCapture } from "@choco-pi/code-mode/tools/code-mode/registered-tool-bridge";
import { isNativeSteerPending } from "../providers/openai-codex/native-steering.ts";
import { initializeCodexFastModeDefault } from "../providers/openai-codex/fast-mode-decision.ts";
import {
  assignTurnOrdinals,
  computeCut,
  eligibleToolResultChars,
  elideToolResults,
} from "./context-elision.ts";

const CONTEXT_ELISION_ENTRY = "codex-context-elision";

const loadBash = memoizedImport(() => import("@choco-pi/code-mode/shell/bash"));
const loadCompaction = memoizedImport(() => import("../adapter/compaction/compaction.ts"));
const loadCompactionDetails = memoizedImport(
  () => import("../adapter/compaction/details-store.ts"),
);
const loadLocalVersionWarning = memoizedImport(() => import("../adapter/local-version-warning.ts"));
const loadPromptBuilder = memoizedImport(() => import("../prompt/build-system-prompt.ts"));
const loadProviderRequest = memoizedImport(() => import("../adapter/provider-request.ts"));

const CODEX_TRANSPORT_API = "openai-codex-responses";

function formatCompactionUsage(usage: NativeCompactionUsage): string {
  const ratio =
    usage.inputTokens > 0
      ? `${((usage.cachedInputTokens / usage.inputTokens) * 100).toFixed(1)}%`
      : "0%";
  const tokens = (value: number) => Math.round(value).toLocaleString("en-US");
  const diagnostic = formatCompactionCacheDiagnostic(usage, usage.diagnostic);
  return `Compaction V2 · input ${tokens(usage.inputTokens)} · cache read ${tokens(usage.cachedInputTokens)} (${ratio}) · cache write ${tokens(usage.cacheWriteInputTokens)} · output ${tokens(usage.outputTokens)}${diagnostic ? ` ${diagnostic}` : ""}`;
}

function commandArg(args: BoundaryValue): string | undefined {
  if (!isJsonObject(args)) return undefined;
  const cmd = args.cmd;
  return isString(cmd) ? cmd : undefined;
}

function isToolCallOnlyAssistantMessage(message: BoundaryValue): boolean {
  if (!isJsonObject(message) || message.role !== "assistant") return false;
  const content = message.content;
  return (
    isBoundaryArray(content) &&
    content.length >= 1 &&
    content.every((part) => isJsonObject(part) && part.type === "toolCall")
  );
}

function isAbortError(error: Error | BoundaryValue): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      error.name === "ABORT_ERR" ||
      ("code" in error && error.code === "ABORT_ERR"))
  );
}

export function prepareCodeModeHost(codeMode: CodeModeRegistration, ctx: ExtensionContext): void {
  const preparation = withLiveCtx(() => codeMode.prepare(ctx));
  if (!preparation) return;
  void preparation.catch((cause: unknown) => {
    if (isAbortError(cause)) return;
    withLiveCtx(() => {
      ctx.ui.notify(`Code Mode host setup failed: ${errorMessage(cause)}`, "error");
    });
  });
}

export function registerCanonicalAliasEndpointPreflight(
  pi: ExtensionAPI,
  runtime: CodexExtensionRuntime,
): void {
  pi.on("before_agent_start", async (_event, ctx) => {
    const { state } = runtime;
    if (!isAdapterRuntime(resolveCodexRuntimePlan(ctx, state.config, state.executionMode))) {
      state.canonicalAliasEndpoint = undefined;
      return;
    }
    const { prepareCanonicalAliasEndpoint } = await loadProviderRequest();
    await prepareCanonicalAliasEndpoint(ctx, state);
    syncAdapter(pi, ctx, state);
  });
}

export function registerSessionReplacementEvents(
  pi: ExtensionAPI,
  runtime: Pick<CodexExtensionRuntime, "cancelCacheKeepalive">,
): void {
  pi.on("session_before_switch", (_event, ctx) => {
    runtime.cancelCacheKeepalive();
    resetRegisteredToolCapture(ctx);
  });
  pi.on("session_before_fork", (_event, ctx) => {
    runtime.cancelCacheKeepalive();
    resetRegisteredToolCapture(ctx);
  });
}

export function handleCodexAgentSettled(
  runtime: Pick<CodexExtensionRuntime, "armCacheKeepalive" | "state">,
  ui: Pick<CodexUiController, "refreshUsageStatus">,
  ctx: ExtensionContext,
): void {
  const { state } = runtime;
  state.pendingActiveProviderPromptCapture = false;
  state.voiceSystemPromptOverride = undefined;
  state.codexTurnState.reset();
  const hasUI = withLiveCtx(() => ctx.hasUI);
  if (hasUI === undefined) return;
  if (hasUI && !state.config.voiceFeaturesOnly) {
    void withLiveCtx(() => ui.refreshUsageStatus(ctx));
  }
  runtime.armCacheKeepalive(ctx);
}

type CodexBackgroundIntegration = ReturnType<typeof createCodexBackgroundIntegration>;

interface CodexEventsContext {
  readonly pi: ExtensionAPI;
  readonly runtime: CodexExtensionRuntime;
  readonly tools: CodexToolRegistration;
  readonly ui: CodexUiController;
  readonly codeMode: CodeModeRegistration;
  readonly proxyProvider: CodeModeProxyProviderRegistration;
  readonly eligibility: CodexCompactionEligibility | undefined;
  readonly background: CodexBackgroundIntegration;
  readonly elisionStates: Map<string, CodexBackgroundElisionState>;
}

export function registerCodexEvents(
  pi: ExtensionAPI,
  runtime: CodexExtensionRuntime,
  tools: CodexToolRegistration,
  ui: CodexUiController,
  codeMode: CodeModeRegistration,
  proxyProvider: CodeModeProxyProviderRegistration,
  eligibility?: CodexCompactionEligibility,
): void {
  registerCodexDaybreakProbe(pi);
  const { state, tracker, sessions } = runtime;
  registerCodexBackgroundFactory(true);
  const elisionStates = new Map<string, CodexBackgroundElisionState>();
  const background = createCodexBackgroundIntegration({
    state,
    onInstalled: (sessionId, epoch) => {
      updateCodexBackgroundElision(elisionStates, sessionId, epoch);
    },
    openaiServerSide: () => state.config.compaction.responsesCompaction,
    userMessageRetentionTokens: () => state.config.compaction.v2UserMessageRetention * 1_000,
    append: (customType, data) => {
      pi.appendEntry(customType, data);
    },
  });
  eligibility?.onChange(() => {
    background.invalidateSettings();
  });
  sessions.onSessionExit((sessionId) => {
    tracker.recordSessionFinished(sessionId);
  });
  registerSessionReplacementEvents(pi, runtime);
  const events: CodexEventsContext = {
    pi,
    runtime,
    tools,
    ui,
    codeMode,
    proxyProvider,
    eligibility,
    background,
    elisionStates,
  };
  registerSessionActivationEvents(events);
  registerToolTrackingEvents(events);
  registerSessionShutdownEvent(events);
  registerAgentTurnEvents(events);
  registerProviderRequestEvents(events);
  registerCompactionEvents(events);
}

function elisionFor(events: CodexEventsContext, sessionId: string): CodexBackgroundElisionState {
  let elision = events.elisionStates.get(sessionId);
  if (elision === undefined) {
    elision = { epoch: "", cut: 0 };
    events.elisionStates.set(sessionId, elision);
  }
  return elision;
}

function elisionApplies(events: CodexEventsContext, ctx: ExtensionContext): boolean {
  const { state } = events.runtime;
  const plan = resolveCodexRuntimePlan(ctx, state.config, state.executionMode);
  return isAdapterRuntime(plan) && plan.effectiveOpenAICodex;
}

function elisionCutFor(entry: SessionEntry, epoch: string): number | undefined {
  if (entry.type !== "custom" || entry.customType !== CONTEXT_ELISION_ENTRY) return undefined;
  const data = entry.data;
  if (!isJsonObject(data) || data.epoch !== epoch || !isNonNegativeInteger(data.cut)) {
    return undefined;
  }
  return data.cut;
}

function restoreElision(events: CodexEventsContext, ctx: ExtensionContext): void {
  const elision = elisionFor(events, ctx.sessionManager.getSessionId());
  const branch = ctx.sessionManager.getBranch();
  elision.epoch = branch.findLast((entry) => entry.type === "compaction")?.id ?? "";
  elision.cut = 0;
  for (const entry of branch) {
    const cut = elisionCutFor(entry, elision.epoch);
    if (cut !== undefined) elision.cut = Math.max(elision.cut, cut);
  }
}

async function guardOpaqueCheckpoint(
  events: CodexEventsContext,
  ctx: ExtensionContext,
  ownerGeneration: number,
): Promise<void> {
  const { background } = events;
  const sessionId = ctx.sessionManager.getSessionId();
  const codexTransport = ctx.model?.api === CODEX_TRANSPORT_API;
  const { codexNativeReplayApplies } = await loadProviderRequest();
  if (!background.isGenerationCurrent(ownerGeneration)) return;
  background.opaqueRefusal(ctx, sessionId, {
    served: codexNativeReplayApplies(ctx, background.requestState(events.runtime.state, sessionId)),
    codexTransport,
    site: "bind",
  });
}

async function refreshBackground(
  events: CodexEventsContext,
  ctx: ExtensionContext,
  ownerGeneration: number,
): Promise<boolean> {
  const { background } = events;
  await background.refresh(ctx, ownerGeneration);
  if (!background.isGenerationCurrent(ownerGeneration)) return false;
  await guardOpaqueCheckpoint(events, ctx, ownerGeneration);
  return background.isGenerationCurrent(ownerGeneration);
}

async function activateAdapter(
  events: CodexEventsContext,
  ctx: ExtensionContext,
  ownerGeneration: number,
): Promise<boolean> {
  const { pi, runtime, codeMode } = events;
  const { state } = runtime;
  const voiceFeaturesOnly = state.config.voiceFeaturesOnly;
  events.tools.ensureOptionalTools();
  syncAdapter(pi, ctx, state);
  await runtime.configureDiagnostics(ctx);
  if (voiceFeaturesOnly || !events.background.isGenerationCurrent(ownerGeneration)) return false;
  void withLiveCtx(() => events.ui.refreshUsageStatus(ctx));
  prepareCodeModeHost(codeMode, ctx);
  if (!state.config.prompt.heavySystemPromptOverwrite)
    void withLiveCtx(() =>
      runtime.startPrewarm(ctx, codeMode.refreshPromptTools(ctx.getSystemPrompt(), ctx)),
    );
  return true;
}

function resetSessionStartState(
  events: CodexEventsContext,
  ctx: ExtensionContext,
  sessionId: string,
): void {
  const { state } = events.runtime;
  state.config = readEffectiveCodexConversionConfig({
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
  });
  if (ctx.hasUI) {
    for (const warning of takeCodexConversionConfigWarnings()) ctx.ui.notify(warning, "warning");
  }
  initializeCodexFastModeDefault(sessionId, state.config.openai.fast);
  state.weeklyUsageLeft = undefined;
  state.executionMode = state.config.executionMode;
  state.activeProviderSystemPrompt = undefined;
  state.voiceSystemPromptOverride = undefined;
  state.canonicalAliasEndpoint = undefined;
}

async function handleSessionStart(
  events: CodexEventsContext,
  reason: string,
  ctx: ExtensionContext,
): Promise<void> {
  const { runtime, background, eligibility } = events;
  const { state, tracker, sessions } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const ownerGeneration = background.begin(ctx);
  restoreElision(events, ctx);
  events.ui.invalidateUsageStatus();
  const [{ initializeBashParser }, { extractPiPromptSkills }, { maybeWarnLocalCheckoutVersion }] =
    await Promise.all([
      loadBash(),
      loadPromptBuilder(),
      loadLocalVersionWarning(),
      refreshCodexConversionConfig(),
    ]);
  if (!background.isGenerationCurrent(ownerGeneration)) return;
  initializeBashParser();
  runtime.resetTransport(sessionId);
  state.cwd = ctx.cwd;
  resetSessionStartState(events, ctx, sessionId);
  eligibility?.publish();
  eligibility?.refresh();
  events.proxyProvider.applyConfig(state.config, ctx.modelRegistry);
  state.promptSkills = extractPiPromptSkills(ctx.getSystemPrompt());
  if (!(await refreshBackground(events, ctx, ownerGeneration))) return;
  if (!state.config.voiceFeaturesOnly) {
    sessions.setBaseEnv(runtime.execEnv());
    tracker.clear();
  }
  clearApplyPatchRenderState();
  const activated = await activateAdapter(events, ctx, ownerGeneration);
  if (activated && reason === "startup") await maybeWarnLocalCheckoutVersion(ctx);
}

async function handleModelSelect(events: CodexEventsContext, ctx: ExtensionContext): Promise<void> {
  const { runtime, background } = events;
  const { state } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const ownerGeneration = background.begin(ctx);
  const { extractPiPromptSkills } = await loadPromptBuilder();
  if (!background.isGenerationCurrent(ownerGeneration)) return;
  events.ui.invalidateUsageStatus();
  runtime.resetTransportForModelSelect(sessionId);
  state.cwd = ctx.cwd;
  state.activeProviderSystemPrompt = undefined;
  state.voiceSystemPromptOverride = undefined;
  state.canonicalAliasEndpoint = undefined;
  state.weeklyUsageLeft = undefined;
  state.promptSkills = extractPiPromptSkills(ctx.getSystemPrompt());
  events.proxyProvider.applyConfig(state.config, ctx.modelRegistry);
  if (!(await refreshBackground(events, ctx, ownerGeneration))) return;
  await activateAdapter(events, ctx, ownerGeneration);
}

async function handleSessionTree(events: CodexEventsContext, ctx: ExtensionContext): Promise<void> {
  const { pi, runtime, background, codeMode } = events;
  const { state } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const ownerGeneration = background.begin(ctx);
  restoreElision(events, ctx);
  state.activeProviderSystemPrompt = undefined;
  state.voiceSystemPromptOverride = undefined;
  runtime.resetTransport(sessionId);
  await codeMode.shutdownHost();
  if (!background.isGenerationCurrent(ownerGeneration)) return;
  if (!(await refreshBackground(events, ctx, ownerGeneration))) return;
  events.proxyProvider.applyConfig(state.config, ctx.modelRegistry);
  syncAdapter(pi, ctx, state);
  prepareCodeModeHost(codeMode, ctx);
}

function registerSessionActivationEvents(events: CodexEventsContext): void {
  const { pi } = events;
  pi.on("session_start", async (event, ctx) => {
    await handleSessionStart(events, event.reason, ctx);
  });
  pi.on("model_select", async (_event, ctx) => {
    await handleModelSelect(events, ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    await handleSessionTree(events, ctx);
  });
}

function registerToolTrackingEvents(events: CodexEventsContext): void {
  const { pi } = events;
  const { tracker } = events.runtime;
  pi.on("message_start", (event) => {
    if (event.message.role !== "toolResult" && !isToolCallOnlyAssistantMessage(event.message))
      tracker.resetExplorationGroup();
  });
  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId !== undefined) return;
    if (event.toolName !== "exec_command") {
      tracker.resetExplorationGroup();
      return;
    }
    const args: unknown = event.args;
    const command = commandArg(args);
    if (command) tracker.recordStart(event.toolCallId, command);
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolName === "exec_command") tracker.recordEnd(event.toolCallId);
  });
  pi.on("message_end", (event, ctx) => {
    if (!isCodexErrorAssistantMessage(event.message)) return;
    const entry = takeCodexUsageLimitEntry(event.message, ctx.sessionManager.getSessionId());
    if (entry) pi.appendEntry<CodexUsageLimitEntry>(CODEX_USAGE_LIMIT_ENTRY, entry);
  });
  pi.on("session_before_switch", (_event, ctx) => {
    clearUsageLimitSignal(ctx.sessionManager.getSessionId());
  });
}

async function handleSessionShutdown(
  events: CodexEventsContext,
  ctx: ExtensionContext,
): Promise<void> {
  const { runtime, proxyProvider, codeMode } = events;
  const sessionId = ctx.sessionManager.getSessionId();
  events.background.stop(sessionId);
  events.eligibility?.unpublish();
  events.elisionStates.delete(sessionId);
  runtime.cancelCacheKeepalive();
  resetRegisteredToolCapture(ctx);
  clearUsageLimitSignal(ctx.sessionManager.getSessionId());
  const failures: BoundaryValue[] = [];
  await runShutdownStep(failures, () => {
    runtime.shutdownTransport(sessionId);
  });
  await runShutdownStep(failures, () => runtime.shutdownDiagnostics());
  await runShutdownStep(failures, () => runtime.sessions.shutdown());
  await runShutdownStep(failures, () => {
    proxyProvider.shutdown();
  });
  await runShutdownStep(failures, () => codeMode.shutdown());
  const onlyFailure: unknown = failures[0];
  if (failures.length === 1) throw onlyFailure;
  if (failures.length > 1) throw new AggregateError(failures, "Codex extension shutdown failed");
}

function registerSessionShutdownEvent(events: CodexEventsContext): void {
  events.pi.on("session_shutdown", async (_event, ctx) => {
    await handleSessionShutdown(events, ctx);
  });
}

async function prepareCodexSystemPrompt(
  events: CodexEventsContext,
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<{ systemPrompt: string } | undefined> {
  const { runtime } = events;
  const { state } = runtime;
  const systemPrompt = event.systemPrompt;
  state.voiceSystemPromptOverride = undefined;
  if (!isAdapterRuntime(resolveCodexRuntimePlanForState(ctx, state))) {
    state.activeProviderSystemPrompt = undefined;
    state.pendingActiveProviderPromptCapture = false;
    return undefined;
  }
  const { resolvePromptSkills } = await loadPromptBuilder();
  const skills = resolvePromptSkills(
    event.systemPromptOptions.skills,
    hasNoSkillsFlag() ? [] : state.promptSkills,
  );
  const codexSystemPrompt = runtime.codexSystemPrompt(
    systemPrompt,
    ctx,
    skills,
    event.systemPromptOptions,
  );
  state.activeProviderSystemPrompt = codexSystemPrompt;
  state.pendingActiveProviderPromptCapture = true;
  await runtime.waitForPrewarm(ctx, codexSystemPrompt);
  return {
    systemPrompt: codexSystemPrompt,
  };
}

function recordContextElision(events: CodexEventsContext, ctx: ExtensionContext): void {
  if (!elisionApplies(events, ctx)) return;
  if (isNativeSteerPending(ctx.sessionManager.getSessionId())) return;
  const messages = buildSessionContext(ctx.sessionManager.getBranch()).messages.filter(
    (message) => !isProviderContextExcludedMessage(message),
  );
  const elision = elisionFor(events, ctx.sessionManager.getSessionId());
  const cut = computeCut({
    ordinal: assignTurnOrdinals(messages),
    priorCut: elision.cut,
    eligibleChars: messages.map(eligibleToolResultChars),
  });
  if (cut === elision.cut) return;
  events.pi.appendEntry(CONTEXT_ELISION_ENTRY, { epoch: elision.epoch, cut });
  elision.cut = cut;
}

function registerAgentTurnEvents(events: CodexEventsContext): void {
  const { pi, runtime, background } = events;
  pi.on("input", (event) => {
    if (event.streamingBehavior === undefined) runtime.state.codexTurnState.beginTurn();
  });
  pi.on("before_agent_start", (event, ctx) => prepareCodexSystemPrompt(events, event, ctx));
  pi.on("agent_start", () => {
    runtime.cancelCacheKeepalive();
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    const fence = background.fence(ctx.sessionManager.getSessionId());
    if (!background.isGenerationCurrent(fence.generation)) return;
    await guardOpaqueCheckpoint(events, ctx, fence.generation);
  });
  pi.on("turn_start", (_event, ctx) => {
    recordContextElision(events, ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    handleCodexAgentSettled(runtime, events.ui, ctx);
  });
}

async function rewriteProviderRequest(
  events: CodexEventsContext,
  event: BeforeProviderRequestEvent,
  ctx: ExtensionContext,
): Promise<BoundaryValue | undefined> {
  const { pi, runtime, background, eligibility } = events;
  const { state } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const fence = background.fence(sessionId);
  const codexTransport = ctx.model?.api === CODEX_TRANSPORT_API;
  state.cwd = ctx.cwd;
  recordCodexRequestDecision(sessionId, undefined);
  eligibility?.refresh();
  if (!isBoundaryValue(event.payload)) return undefined;
  await background.refresh(ctx, fence.generation);
  if (background.isStale(fence)) return undefined;
  const refusal = background.requestRefusal(ctx, sessionId);
  if (refusal !== undefined) {
    recordCodexRequestDecision(sessionId, refusal);
    return undefined;
  }
  const { rewriteCodexProviderRequest, CodexRequestRefusedError, codexNativeReplayApplies } =
    await loadProviderRequest();
  if (background.isStale(fence)) return undefined;
  const requestState = background.requestState(state, sessionId);
  const opaqueRefusal = background.opaqueRefusal(ctx, sessionId, {
    served: codexNativeReplayApplies(ctx, requestState),
    codexTransport,
    site: "request",
  });
  if (opaqueRefusal !== undefined) {
    recordCodexRequestDecision(sessionId, opaqueRefusal);
    return undefined;
  }
  let rewritten: BoundaryValue | undefined;
  try {
    rewritten = await rewriteCodexProviderRequest(event.payload, ctx, requestState, pi);
  } catch (cause) {
    if (!(cause instanceof CodexRequestRefusedError)) throw cause;
    recordCodexRequestDecision(sessionId, cause.message);
    return undefined;
  }
  if (background.isStale(fence)) return undefined;
  if (requestState !== state)
    state.activeProviderSystemPrompt = requestState.activeProviderSystemPrompt;
  return rewritten;
}

function registerProviderRequestEvents(events: CodexEventsContext): void {
  const { pi } = events;
  pi.on("before_provider_request", (event, ctx) => rewriteProviderRequest(events, event, ctx));
  pi.on("before_provider_headers", async (event, ctx) => {
    const { rewriteCodexProviderHeaders } = await loadProviderRequest();
    rewriteCodexProviderHeaders(event.headers, ctx, events.runtime.state);
  });
}

async function handleSessionBeforeCompact(
  events: CodexEventsContext,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
) {
  const { pi, background } = events;
  const { state } = events.runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const fence = background.fence(sessionId);
  state.cwd = ctx.cwd;
  if (!resolveCodexRuntimePlanForState(ctx, state).nativeCompaction) {
    return background.opaqueCompactionCancel(ctx, event) === undefined
      ? undefined
      : { cancel: true };
  }
  const adopting = await willAdoptCodexBackgroundCheckpoint(sessionId, event);
  if (background.isStale(fence) || adopting) return undefined;
  const refusal = background.compactionRefusal(ctx, sessionId, event);
  if (refusal !== undefined) {
    ctx.ui.notify(refusal, "error");
    return { cancel: true };
  }
  if (background.requestState(state, sessionId) !== state) return undefined;
  const { handleCodexSessionBeforeCompact } = await loadCompaction();
  if (background.isStale(fence)) return undefined;
  return handleCodexSessionBeforeCompact(event, ctx, state, pi);
}

function appendNativeCompactionDisplay(
  pi: ExtensionAPI,
  compactionEntryId: string,
  details: NativeCompactionDetails,
): void {
  pi.appendEntry<NativeCompactionDisplayEntry>(NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE, {
    content: NATIVE_COMPACTION_DISPLAY_TEXT,
    compactionEntryId,
  });
  if (details.strategy === NATIVE_COMPACTION_STRATEGY && details.usage) {
    pi.appendEntry<NativeCompactionDisplayEntry>(NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE, {
      content: formatCompactionUsage(details.usage),
      compactionEntryId,
      kind: "usage",
    });
  }
}

async function handleSessionCompact(
  events: CodexEventsContext,
  event: SessionCompactEvent,
  ctx: ExtensionContext,
): Promise<void> {
  const { pi, runtime, background } = events;
  const { state } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const fence = background.fence(sessionId);
  updateCodexBackgroundElision(events.elisionStates, sessionId, event.compactionEntry.id);
  background.invalidateReplay(sessionId);
  state.pendingPiCompactionNativeWindow = undefined;
  let nativeCompaction = false;
  const { findLatestCompactionEntry } = await loadCompactionDetails();
  if (background.isStale(fence)) return;
  const compactionEntry = findLatestCompactionEntry(ctx.sessionManager.getBranch());
  if (
    event.fromExtension &&
    compactionEntry &&
    isBoundaryValue(compactionEntry.details) &&
    isNativeCompactionDetails(compactionEntry.details)
  ) {
    nativeCompaction = true;
    appendNativeCompactionDisplay(pi, compactionEntry.id, compactionEntry.details);
  }
  const postCompactionPrompt = events.codeMode.refreshPromptTools(
    state.activeProviderSystemPrompt ?? ctx.getSystemPrompt(),
    ctx,
  );
  state.activeProviderSystemPrompt = postCompactionPrompt;
  runtime.resetTransportAfterCompaction(sessionId);
  await background.refresh(ctx, fence.generation);
  if (background.isStale(fence)) return;
  if (background.isGenerationCurrent(fence.generation))
    await guardOpaqueCheckpoint(events, ctx, fence.generation);
  if (background.isStale(fence)) return;
  await (nativeCompaction
    ? runtime.startCompactionPrewarm(ctx)
    : runtime.startPrewarm(ctx, postCompactionPrompt, true));
}

function registerCompactionEvents(events: CodexEventsContext): void {
  const { pi } = events;
  pi.on("session_before_compact", (event, ctx) => handleSessionBeforeCompact(events, event, ctx));
  pi.on("session_compact", async (event, ctx) => {
    await handleSessionCompact(events, event, ctx);
  });
  pi.on("context", (event, ctx) => {
    const messages = event.messages.filter((message) => !isProviderContextExcludedMessage(message));
    const elision = elisionFor(events, ctx.sessionManager.getSessionId());
    if (elision.cut > 0 && elisionApplies(events, ctx))
      return { messages: elideToolResults(messages, elision.cut) };
    return { messages };
  });
}

async function runShutdownStep(
  failures: BoundaryValue[],
  action: () => void | Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    failures.push(error instanceof Error ? error : String(error));
  }
}
