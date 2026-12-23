import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";
import type { CodexConversionConfig } from "../adapter/activation/config.ts";
import {
  getCodexConversionConfigPath,
  readEffectiveCodexConversionConfig,
} from "../adapter/activation/config-store.ts";
import { resolveCodexRuntimePlanForState } from "../adapter/activation/runtime-plan.ts";
import type { AdapterState } from "../adapter/activation/state.ts";
import { getPiCodexRuntimeShell } from "@choco-pi/code-mode/runtime-shell";
import {
  buildCodexSystemPrompt,
  type PiSystemPromptOptions,
} from "../prompt/build-system-prompt.ts";
import {
  cleanupOpenAICodexTransportSession,
  resetIdleOpenAICodexTransportSession,
  resetOpenAICodexTransportSession,
} from "../providers/openai-codex/transport-cleanup.ts";
import { createCodexTurnState } from "../providers/openai-codex/turn-state.ts";
import type { ResponsesBody } from "../providers/openai-codex/types.ts";
import { createExecCommandTracker } from "@choco-pi/code-mode/tools/exec/command-state";
import { createLazyExecSessionManager } from "@choco-pi/code-mode/tools/exec/lazy-session-manager";
import type { ExecSessionManager } from "@choco-pi/code-mode/tools/exec/session-manager";
import { getBundledToolBinaryPath } from "@choco-pi/code-mode/tools/native/binary";
import { createLazyCodexDiagnostics } from "../diagnostics/lazy.ts";
import type { CodexDiagnosticsSink } from "../providers/openai-codex/types.ts";
import type { CodeModePorts } from "@choco-pi/code-mode/ports";
import { createCodexCodeModePorts } from "./code-mode-ports.ts";
import {
  createPrewarmScheduler,
  type CodexContext,
  type CodexPrewarmResult,
} from "./runtime-prewarm.ts";

export { captureSessionOwnedKeepaliveRequest, normalizePrewarmContext } from "./runtime-prewarm.ts";

export interface CodexExtensionRuntime {
  state: AdapterState;
  tracker: ReturnType<typeof createExecCommandTracker>;
  sessions: ExecSessionManager;
  codeMode: CodeModePorts;
  execEnv(config?: CodexConversionConfig): NodeJS.ProcessEnv;
  codexSystemPrompt(
    basePrompt: string,
    ctx: CodexContext,
    skills?: AdapterState["promptSkills"],
    systemPromptOptions?: PiSystemPromptOptions,
  ): string;
  startPrewarm(
    ctx: CodexContext,
    systemPrompt?: string,
    prepared?: boolean,
  ): Promise<CodexPrewarmResult> | undefined;
  startCompactionPrewarm(ctx: CodexContext): Promise<CodexPrewarmResult> | undefined;
  startKeepalivePrewarm(ctx: CodexContext): Promise<CodexPrewarmResult> | undefined;
  armCacheKeepalive(ctx: CodexContext): void;
  cancelCacheKeepalive(): void;
  captureCacheKeepaliveRequest(payload: ResponsesBody): void;
  resetTransport(sessionId: string): void;
  resetTransportForModelSelect(sessionId: string): void;
  resetTransportAfterCompaction(sessionId: string): void;
  shutdownTransport(sessionId: string): void;
  waitForPrewarm(ctx: CodexContext, systemPrompt: string): Promise<CodexPrewarmResult> | undefined;
  prewarmIdentity(ctx: CodexContext, systemPrompt: string): string | undefined;
  configureDiagnostics(ctx: CodexContext, announceLog?: boolean): Promise<void>;
  diagnosticsSink(): CodexDiagnosticsSink | undefined;
  shutdownDiagnostics(): Promise<void>;
}

interface CodexExtensionRuntimeOptions {
  cacheKeepaliveIntervalMs?: number | undefined;
}

const CACHE_KEEPALIVE_INTERVAL_MS = 25 * 60 * 1000;

function createInitialAdapterState(): AdapterState {
  const initialConfig = readEffectiveCodexConversionConfig({
    cwd: process.cwd(),
    projectTrusted: false,
  });
  return {
    enabled: false,
    cwd: process.cwd(),
    promptSkills: [],
    config: initialConfig,
    executionMode: initialConfig.executionMode,
    codexTurnState: createCodexTurnState(),
  };
}

function createExecSessions(state: AdapterState): ExecSessionManager {
  return createLazyExecSessionManager({
    env: { ...process.env, PI_CODEX_MODEL: state.config.openai.webSearchModel },
    bridgeBinaryPath: () =>
      getBundledToolBinaryPath("exec_bridge", {}, state.config.tools.customRustBinariesDir),
  });
}

export function createCodexExtensionRuntime(
  pi: ExtensionAPI,
  options: CodexExtensionRuntimeOptions = {},
): CodexExtensionRuntime {
  const state = createInitialAdapterState();
  const tracker = createExecCommandTracker();
  const sessions = createExecSessions(state);
  const diagnostics = createLazyCodexDiagnostics();
  const prewarm = createPrewarmScheduler({
    pi,
    state,
    diagnostics,
    keepaliveIntervalMs: options.cacheKeepaliveIntervalMs ?? CACHE_KEEPALIVE_INTERVAL_MS,
    codexSystemPrompt: (systemPrompt, ctx) => runtime.codexSystemPrompt(systemPrompt, ctx),
  });

  const runtime: CodexExtensionRuntime = {
    state,
    tracker,
    sessions,
    codeMode: createCodexCodeModePorts(() => runtime.state),
    execEnv(config = state.config) {
      return { ...process.env, PI_CODEX_MODEL: config.openai.webSearchModel };
    },
    codexSystemPrompt(basePrompt, ctx, skills = state.promptSkills, systemPromptOptions) {
      const plan = resolveCodexRuntimePlanForState(ctx, state);
      return buildCodexSystemPrompt(basePrompt, {
        skills,
        shell: getPiCodexRuntimeShell(ctx),
        mode: plan.prompt ?? "normal",
        heavySystemPromptOverwrite: state.config.prompt.heavySystemPromptOverwrite,
        systemPromptOptions,
      });
    },
    startPrewarm: (ctx, systemPrompt, prepared) => prewarm.start(ctx, systemPrompt, prepared),
    startCompactionPrewarm: (ctx) => prewarm.startCurrentContext(ctx, false),
    startKeepalivePrewarm: (ctx) => prewarm.startCurrentContext(ctx, true),
    armCacheKeepalive: (ctx) => {
      prewarm.armKeepalive(ctx);
    },
    cancelCacheKeepalive: () => {
      prewarm.cancelKeepalive();
    },
    captureCacheKeepaliveRequest: (payload) => {
      prewarm.captureKeepaliveRequest(payload);
    },
    resetTransport(sessionId) {
      prewarm.reset(sessionId);
      state.codexTurnState.reset();
      resetOpenAICodexTransportSession(sessionId);
    },
    resetTransportForModelSelect(sessionId) {
      prewarm.reset(sessionId);
      state.codexTurnState.reset();
      resetIdleOpenAICodexTransportSession(sessionId);
    },
    resetTransportAfterCompaction(sessionId) {
      runtime.resetTransport(sessionId);
    },
    shutdownTransport(sessionId) {
      runtime.resetTransport(sessionId);
      cleanupOpenAICodexTransportSession(sessionId);
    },
    waitForPrewarm(ctx, systemPrompt) {
      return runtime.startPrewarm(ctx, systemPrompt, true);
    },
    prewarmIdentity: (ctx, systemPrompt) => prewarm.identity(ctx, systemPrompt),
    configureDiagnostics(ctx, announceLog = false) {
      return diagnostics.configure({
        mode: state.config.openai.cacheDiagnostics,
        active: ctx.model?.provider === "openai-codex",
        ctx,
        agentDir: dirname(getCodexConversionConfigPath()),
        announceLog,
      });
    },
    diagnosticsSink: () => diagnostics.sink(),
    shutdownDiagnostics: () => diagnostics.shutdown(),
  };
  return runtime;
}
