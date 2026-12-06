import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { claimCodeModeHost, probeCodeModeHostOwner } from "@choco-pi/code-mode/host-slot";
import type { CodeModeRegistration } from "@choco-pi/code-mode/tools/code-mode/tools";
import { registerNativeFeatures } from "./native-features.ts";
import { registerCodeModeProxyProvider } from "../providers/code-mode-proxy-provider.ts";
import { registerOpenAICodexCustomProvider } from "../providers/openai-codex-provider-registration.ts";
import { registerOpenAIPlatformImages } from "../images/openai-image-models.ts";
import { registerApplyPatchDisplayBroker } from "@choco-pi/code-mode/tools/apply-patch/display-broker";
import { registerCodexCommand } from "../ui/settings/command.ts";
import { registerCodexCodeMode } from "@choco-pi/code-mode/adapter/code-mode";
import {
  prepareCodeModeHost,
  registerCanonicalAliasEndpointPreflight,
  registerCodexEvents,
} from "./events.ts";
import { createCodexExtensionRuntime } from "./runtime.ts";
import { registerCodexTools } from "./tools.ts";
import { registerCodexUi } from "./ui.ts";
import { registerCodexTransportCleanup } from "./transport-cleanup.ts";
import { registerNativeSteeringBridge } from "./native-steering-bridge.ts";
import { resolveCodexRuntimePlan } from "../adapter/activation/runtime-plan.ts";
import { captureActiveProviderSystemPrompt } from "../adapter/provider-prompt-capture.ts";
import { withLiveCtx } from "./live-context.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { createCodexCompactionEligibility } from "./compaction-eligibility.ts";
import { publishCodexCompactionConfigReaderIfVacant } from "./compaction-config-reader.ts";
import { primeCodexConversionConfig } from "../adapter/activation/config-store.ts";
import { assertCodexRequestAllowed } from "./background-compaction.ts";
import { registerCodexWebRunSearchAdapter } from "./search-adapter.ts";
import {
  createNativeCompactionBudgetHook,
  type NativeCompactionModelLookup,
  publishNativeCompactionBudgetHook,
} from "./native-compaction-budget.ts";

export const CODEX_PACKAGE_NAME = "choco-pi-codex";

const codexSessionStartReplays: Array<(event: SessionStartEvent, ctx: ExtensionContext) => void> =
  [];

export function replayCodexSessionStart(event: SessionStartEvent, ctx: ExtensionContext): void {
  for (const replay of codexSessionStartReplays) replay(event, ctx);
}

function externallyOwnedCodeMode(): CodeModeRegistration {
  return {
    prepare: () => undefined,
    refreshPromptTools: (systemPrompt) => systemPrompt,
    checkpointNotebook: async () => {},
    shutdownHost: async () => {},
    shutdown: async () => {},
  };
}

function warnStandaloneCodeModeOwner(pi: ExtensionAPI): void {
  let warned = false;
  const sessionStarted = (_event: SessionStartEvent, ctx: ExtensionContext): void => {
    if (warned || !ctx.hasUI) return;
    warned = true;
    withLiveCtx(() => {
      ctx.ui.notify(
        "choco-pi-code-mode loaded before choco-pi-codex, so Code Mode runs without the Codex ports. Load choco-pi-codex first (choco-pi self setup restores the order).",
        "warning",
      );
    });
  };
  codexSessionStartReplays.push(sessionStarted);
  pi.on("session_start", sessionStarted);
}

type CodexExtensionRuntime = ReturnType<typeof createCodexExtensionRuntime>;
type CodexConfigListener = Parameters<typeof registerCodexCommand>[2];
type CodexConfig = Parameters<NonNullable<CodexConfigListener>>[0];

interface CompactionHookPublication {
  releaseBudget(): void;
  publishConfigReader(): void;
  withdrawConfigReader(): void;
}

interface ConfigChangeCollaborators {
  readonly runtime: CodexExtensionRuntime;
  readonly eligibility: ReturnType<typeof createCodexCompactionEligibility>;
  readonly proxyProvider: ReturnType<typeof registerCodeModeProxyProvider>;
  readonly tools: ReturnType<typeof registerCodexTools>;
  readonly ui: ReturnType<typeof registerCodexUi>;
  readonly nativeFeatures: ReturnType<typeof registerNativeFeatures>;
  readonly codeMode: CodeModeRegistration;
}

function publishCompactionHooks(
  pi: ExtensionAPI,
  runtime: CodexExtensionRuntime,
): CompactionHookPublication {
  let findModel: NativeCompactionModelLookup | undefined;
  const budgetHook = createNativeCompactionBudgetHook({
    state: () => runtime.state,
    findModel: () => findModel,
  });
  let unpublishBudget: (() => void) | undefined = publishNativeCompactionBudgetHook(budgetHook);
  let configReaderPublished = false;
  let unpublishConfigReader: (() => void) | undefined;
  const sessionStarted = (_event: SessionStartEvent, ctx: ExtensionContext): void => {
    const registry = ctx.modelRegistry;
    findModel = (provider, id) => registry.find(provider, id);
    registerOpenAIPlatformImages((name, config) => {
      pi.registerProvider(name, config);
    }, registry);
    unpublishBudget ??= publishNativeCompactionBudgetHook(budgetHook);
    if (configReaderPublished)
      unpublishConfigReader ??= publishCodexCompactionConfigReaderIfVacant();
  };
  codexSessionStartReplays.push(sessionStarted);
  pi.on("session_start", sessionStarted);
  pi.on("session_shutdown", () => {
    findModel = undefined;
    const unpublish = unpublishBudget;
    unpublishBudget = undefined;
    unpublish?.();
    const unpublishReader = unpublishConfigReader;
    unpublishConfigReader = undefined;
    unpublishReader?.();
  });
  return {
    releaseBudget: () => {
      unpublishBudget?.();
    },
    publishConfigReader: () => {
      configReaderPublished = true;
      unpublishConfigReader = publishCodexCompactionConfigReaderIfVacant();
    },
    withdrawConfigReader: () => {
      configReaderPublished = false;
      unpublishConfigReader?.();
      unpublishConfigReader = undefined;
    },
  };
}

function registerCodexProvider(pi: ExtensionAPI, runtime: CodexExtensionRuntime): void {
  registerOpenAICodexCustomProvider(pi, {
    getConfig: () => ({
      executionMode: runtime.state.executionMode,
      openai: runtime.state.config.openai,
      compaction: runtime.state.config.compaction,
    }),
    useResponsesLite: (model) =>
      resolveCodexRuntimePlan({ model }, runtime.state.config, runtime.state.executionMode)
        .transport === "responses-lite",
    turnState: runtime.state.codexTurnState,
    getDiagnostics: () => runtime.diagnosticsSink(),
    onPreparedPayload: (payload) => {
      assertCodexRequestAllowed(payload);
      runtime.captureCacheKeepaliveRequest(payload);
      if (!runtime.state.pendingActiveProviderPromptCapture) return;
      captureActiveProviderSystemPrompt(payload, runtime.state);
      runtime.state.pendingActiveProviderPromptCapture = false;
    },
  });
}

function requiresTransportReset(
  config: CodexConfig,
  previousConfig: CodexConfig,
  executionModeChanged: boolean,
): boolean {
  return (
    config.voiceFeaturesOnly !== previousConfig.voiceFeaturesOnly ||
    executionModeChanged ||
    config.prompt.heavySystemPromptOverwrite !== previousConfig.prompt.heavySystemPromptOverwrite ||
    config.openai.fast !== previousConfig.openai.fast ||
    config.compaction.responsesCompaction !== previousConfig.compaction.responsesCompaction
  );
}

function refreshDiagnosticsForConfig(
  runtime: CodexExtensionRuntime,
  ctx: ExtensionContext,
  config: CodexConfig,
  previousConfig: CodexConfig,
): void {
  if (config.openai.cacheDiagnostics === previousConfig.openai.cacheDiagnostics) return;
  void withLiveCtx(() =>
    runtime.configureDiagnostics(
      ctx,
      previousConfig.openai.cacheDiagnostics !== "status-and-log" &&
        config.openai.cacheDiagnostics === "status-and-log",
    ),
  );
}

function restartCodeModeHostForConfig(
  codeMode: CodeModeRegistration,
  ctx: ExtensionContext,
  config: CodexConfig,
  previousConfig: CodexConfig,
  executionModeChanged: boolean,
): void {
  if (config.voiceFeaturesOnly && !previousConfig.voiceFeaturesOnly) {
    void codeMode.shutdownHost().catch((cause: unknown) =>
      withLiveCtx(() => {
        ctx.ui.notify(`Could not stop Code Mode host: ${errorMessage(cause)}`, "warning");
      }),
    );
    return;
  }
  if (!executionModeChanged) return;
  void codeMode
    .shutdownHost()
    .then(() => {
      prepareCodeModeHost(codeMode, ctx);
    })
    .catch((cause: unknown) =>
      withLiveCtx(() => {
        ctx.ui.notify(`Could not switch execution mode: ${errorMessage(cause)}`, "warning");
      }),
    );
}

function applyCodexConfigChange(
  collaborators: ConfigChangeCollaborators,
  config: CodexConfig,
  ctx: ExtensionContext,
  previousConfig: CodexConfig,
): void {
  const { runtime } = collaborators;
  collaborators.eligibility.refresh();
  const executionModeChanged = config.executionMode !== previousConfig.executionMode;
  collaborators.proxyProvider.applyConfig(config, ctx.modelRegistry);
  collaborators.tools.applyConfig(config);
  collaborators.ui.applyConfig(config, ctx, previousConfig);
  if (!config.ui.steeringDeliveryStatus) collaborators.nativeFeatures.clearDeliveryStatus(ctx);
  refreshDiagnosticsForConfig(runtime, ctx, config, previousConfig);
  if (config.openai.cacheKeepalive !== previousConfig.openai.cacheKeepalive) {
    runtime.cancelCacheKeepalive();
  }
  if (requiresTransportReset(config, previousConfig, executionModeChanged)) {
    runtime.resetTransport(ctx.sessionManager.getSessionId());
  }
  restartCodeModeHostForConfig(
    collaborators.codeMode,
    ctx,
    config,
    previousConfig,
    executionModeChanged,
  );
}

async function registerCodeModeOrRollback(
  pi: ExtensionAPI,
  runtime: CodexExtensionRuntime,
  rollback: () => void,
): Promise<CodeModeRegistration> {
  try {
    return await registerCodexCodeMode(pi, runtime);
  } catch (error) {
    rollback();
    throw error;
  }
}

export async function registerCodexConversion(pi: ExtensionAPI): Promise<void> {
  codexSessionStartReplays.length = 0;
  const codeModeOwner = probeCodeModeHostOwner(pi);
  const codeModeOwnedElsewhere = codeModeOwner !== undefined;
  const standaloneCodeMode = codeModeOwner?.kind === "standalone";
  const releaseCodeModeClaim = codeModeOwner
    ? () => {}
    : claimCodeModeHost(pi, { kind: "provider", name: CODEX_PACKAGE_NAME });
  if (standaloneCodeMode) warnStandaloneCodeModeOwner(pi);
  registerCodexTransportCleanup();
  registerNativeSteeringBridge();
  if (!codeModeOwnedElsewhere) registerApplyPatchDisplayBroker(pi);
  await primeCodexConversionConfig();
  const runtime = createCodexExtensionRuntime(pi);
  const hooks = publishCompactionHooks(pi, runtime);
  const nativeFeatures = registerNativeFeatures(
    pi,
    () => runtime.state.config.openai.midTurnSteering,
    () => runtime.state.config.ui.steeringDeliveryStatus,
  );
  registerCanonicalAliasEndpointPreflight(pi, runtime);
  const searchAdapter = registerCodexWebRunSearchAdapter(pi, runtime);
  pi.on("session_shutdown", () => {
    searchAdapter.unregister();
  });
  const codeMode = codeModeOwnedElsewhere
    ? externallyOwnedCodeMode()
    : await registerCodeModeOrRollback(pi, runtime, () => {
        releaseCodeModeClaim();
        searchAdapter.unregister();
        hooks.releaseBudget();
      });
  let cleanupProxyProvider: ReturnType<typeof registerCodeModeProxyProvider> | undefined;
  const eligibility = createCodexCompactionEligibility(() => runtime.state);
  try {
    registerCodexProvider(pi, runtime);
    const proxyProvider = registerCodeModeProxyProvider(
      pi,
      () => runtime.state.config,
      () => runtime.state.executionMode,
    );
    cleanupProxyProvider = proxyProvider;
    const tools = registerCodexTools(pi, runtime, { coreTools: !codeModeOwnedElsewhere });
    const ui = registerCodexUi(pi, runtime);
    const collaborators: ConfigChangeCollaborators = {
      runtime,
      eligibility,
      proxyProvider,
      tools,
      ui,
      nativeFeatures,
      codeMode,
    };
    registerCodexCommand(pi, runtime.state, (config, ctx, previousConfig) => {
      applyCodexConfigChange(collaborators, config, ctx, previousConfig);
    });
    registerCodexEvents(pi, runtime, tools, ui, codeMode, proxyProvider, eligibility);
    eligibility.publish();
    hooks.publishConfigReader();
  } catch (registrationError) {
    releaseCodeModeClaim();
    hooks.withdrawConfigReader();
    eligibility.unpublish();
    searchAdapter.unregister();
    hooks.releaseBudget();
    try {
      try {
        cleanupProxyProvider?.shutdown();
      } finally {
        await codeMode.shutdown();
      }
    } catch (shutdownError) {
      throw new AggregateError(
        [registrationError, shutdownError],
        "Codex conversion registration and Code Mode cleanup failed",
      );
    }
    throw registrationError;
  }
}
