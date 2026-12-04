import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { compile, lit, obj } from "@earendil-works/pi-schema";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  readStoredCredential,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
  type ExtensionUIContext,
  AgentSessionRuntime,
} from "@earendil-works/pi-coding-agent";
import type { CodexDiagnosticsEvent } from "../src/providers/openai-codex/types.ts";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../src/adapter/activation/config.ts";
import { registerNativeFeatures } from "../src/extension/native-features.ts";
import {
  createOpenAICodexProviderStream,
  closeOpenAICodexWebSocketSessions,
} from "../src/providers/openai-codex-custom-provider.ts";
import {
  registerCodeModeTools,
  type CodeModeRegistration,
} from "@choco-pi/code-mode/tools/code-mode/tools";
import { codeModeHostBinaryPath } from "@choco-pi/code-mode/tools/code-mode/binary";

export const NATIVE_LIVE_MODEL = process.env.CHOCO_PI_NATIVE_MODEL ?? "gpt-6-astra";

const asyncCallValidator = compile(obj({ name: lit("exec"), async: lit(true) }, { open: true }));
const yieldedValidator = compile(
  obj({ codeMode: lit(true), status: lit("yielded") }, { open: true }),
);

interface NativeHostOptions {
  codeMode?: boolean;
  enabled?: boolean;
  transport?: "websocket-cached" | "sse";
  blockExec?: boolean;
  delayMs?: number;
  uiContext?: ExtensionUIContext;
  transformSteer?: boolean;
  watchdog?: boolean;
}

function createObservations() {
  return {
    steeringPhases: Array<string>(),
    requests: 0,
    automatic: 0,
    required: 0,
    asyncCalls: 0,
    yielded: 0,
    started: 0,
    finished: 0,
    textWhilePending: false,
    blocked: 0,
  };
}

type NativeObservations = ReturnType<typeof createObservations>;

interface NativeProbe {
  readonly options: NativeHostOptions;
  readonly apiKey: string;
  readonly enabled: boolean;
  readonly config: typeof DEFAULT_CODEX_CONVERSION_CONFIG;
  readonly observations: NativeObservations;
  readonly marker: string;
  codeMode: CodeModeRegistration | undefined;
}

function requireNativeLogin(options: NativeHostOptions): string {
  const credential = readStoredCredential("openai-codex");
  if (credential?.type !== "oauth" || credential.expires < Date.now() + 180000)
    throw new Error("Native probe requires an existing unexpired Codex login");
  if (options.codeMode) codeModeHostBinaryPath();
  return credential.access;
}

function nativeProbeConfig(enabled: boolean) {
  const config = structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG);
  config.openai.midTurnSteering = enabled;
  config.openai.asyncCodeMode = enabled;
  config.openai.fast = false;
  config.compaction.responsesCompaction = false;
  return config;
}

function recordNativeDiagnostic(observations: NativeObservations, event: CodexDiagnosticsEvent) {
  if (event.type === "native-steering") observations.steeringPhases.push(event.phase);
  if (event.type !== "request") return;
  observations.requests++;
  if (event.nativeSteering === "automatic") observations.automatic++;
  if (event.nativeSteering === "required") observations.required++;
}

function registerNativeProbeProvider(pi: ExtensionAPI, probe: NativeProbe): void {
  const { options, observations } = probe;
  pi.registerProvider("openai-codex", {
    api: "openai-codex-responses",
    apiKey: "probe-uses-readonly-auth",
    baseUrl: "https://chatgpt.com/backend-api",
    models: [
      {
        id: NATIVE_LIVE_MODEL,
        name: "Native feature probe",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 6000,
      },
    ],
    streamSimple: (model, context, requestOptions) =>
      createOpenAICodexProviderStream(
        model,
        context,
        {
          ...requestOptions,
          apiKey: probe.apiKey,
          transport: options.transport ?? "websocket-cached",
          timeoutMs: 30000,
          reasoningEffort: "low",
          onOutputItemDone(item) {
            if (asyncCallValidator.check(item)) observations.asyncCalls++;
          },
        },
        {
          getConfig: () => probe.config,
          useResponsesLite: () => false,
          getDiagnostics: () => (event) => {
            recordNativeDiagnostic(observations, event);
          },
        },
      ),
  });
}

async function registerDelayMarkerTools(pi: ExtensionAPI, probe: NativeProbe): Promise<void> {
  const { options, observations } = probe;
  probe.codeMode = await registerCodeModeTools(pi, {
    getTools: () => [
      {
        name: "delay_marker",
        kind: "function",
        usage: "await tools.delay_marker({})",
        description: "Return a synthetic marker after a bounded delay.",
        inputSchema: obj({}, { open: true }),
        deferLoading: false,
        async invoke(_input, _context, signal) {
          observations.started++;
          await delay(options.delayMs ?? 10000, undefined, { signal });
          signal.throwIfAborted();
          observations.finished++;
          return { marker: probe.marker, source: "synthetic" };
        },
      },
    ],
    executionKind: () => "code",
    isActive: () => true,
  });
  pi.on("tool_call", (event) => {
    if (options.blockExec && event.toolName === "exec") {
      observations.blocked++;
      return { block: true, reason: "Synthetic preflight block; do not retry." };
    }
    return undefined;
  });
  pi.on("tool_result", (event) => {
    if (yieldedValidator.check(event.details)) observations.yielded++;
  });
}

function nativeProbeExtension(probe: NativeProbe): ExtensionFactory {
  return async (pi) => {
    registerNativeFeatures(
      pi,
      () => probe.enabled,
      () => true,
    );
    if (probe.options.transformSteer) {
      pi.on("input", (event) => {
        if (event.streamingBehavior === "steer")
          return {
            action: "transform",
            text: `${event.text}\nThis input was transformed by the test.`,
          };
        return undefined;
      });
    }
    registerNativeProbeProvider(pi, probe);
    if (probe.options.codeMode) await registerDelayMarkerTools(pi, probe);
  };
}

async function createNativeSession(scratch: string, probe: NativeProbe) {
  const { options } = probe;
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: `${scratch}/models-cache.json`,
    refreshOnCreate: false,
  });
  const loader = new DefaultResourceLoader({
    cwd: scratch,
    agentDir: scratch,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [nativeProbeExtension(probe)],
    systemPromptOverride: () =>
      "Perform this bounded synthetic protocol test. Do not invent results. Follow the requested tool sequence.",
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: scratch,
    agentDir: scratch,
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(scratch),
    settingsManager: settings,
    tools: options.codeMode ? ["exec", "wait"] : [],
  });
  try {
    await session.bindExtensions(options.uiContext ? { uiContext: options.uiContext } : {});
    const model = runtime.getModel("openai-codex", NATIVE_LIVE_MODEL);
    if (!model) throw new Error("Native model not registered");
    await session.setModel(model);
  } catch (error) {
    session.dispose();
    throw error;
  }
  return { session, runtime, settings, loader };
}

function watchPendingText(session: AgentSession, observations: NativeObservations): void {
  session.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta" &&
      observations.started > observations.finished
    ) {
      observations.textWhilePending = true;
    }
  });
}

export async function createNativeHost(options: NativeHostOptions) {
  const watchdog = options.watchdog !== false;
  const apiKey = requireNativeLogin(options);
  const enabled = options.enabled ?? true;
  const probe: NativeProbe = {
    options,
    apiKey,
    enabled,
    config: nativeProbeConfig(enabled),
    observations: createObservations(),
    marker: randomUUID(),
    codeMode: undefined,
  };
  await mkdir("/tmp/choco-pi", { recursive: true });
  const scratch = await mkdtemp("/tmp/choco-pi/native-host-");
  try {
    const { session, runtime, settings, loader } = await createNativeSession(scratch, probe);
    const timer = watchdog
      ? setTimeout(() => {
          void session.abort();
        }, 120000)
      : undefined;
    watchPendingText(session, probe.observations);
    return {
      session,
      runtime: new AgentSessionRuntime(
        session,
        {
          cwd: scratch,
          agentDir: scratch,
          modelRuntime: runtime,
          settingsManager: settings,
          resourceLoader: loader,
          diagnostics: [],
        },
        () => Promise.reject(new Error("Native probe does not support session replacement")),
      ),
      marker: probe.marker,
      observations: probe.observations,
      async dispose() {
        clearTimeout(timer);
        try {
          await session.abort();
          await probe.codeMode?.shutdown();
        } finally {
          closeOpenAICodexWebSocketSessions(session.sessionId);
          session.dispose();
          await rm(scratch, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await probe.codeMode?.shutdown();
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}
