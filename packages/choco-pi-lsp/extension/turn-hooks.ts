import { adoptProjectTrustFromPorts } from "../clients/project-trust.ts";
import { readExtensionMode } from "../clients/extension-mode.ts";
import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { exportWidgetState } from "../clients/widget-state.ts";
import { saveSessionState } from "../clients/session-state-store.ts";
import { resetFormatService } from "../clients/format-service.ts";
import { recordCrossProcessTouches } from "../clients/agent-nudge.ts";
import { readCrossProcessTouchesForTurnStart } from "../clients/recent-touches.ts";
import { resetLSPService } from "../clients/lsp/index.ts";
import { buildMemorySample, shouldEmitMemorySample } from "../clients/memory-sampler.ts";
import {
  checkSmellsAndNoteOnce,
  countRecentSmells,
  shouldCheckSmellsThisTurn,
} from "../clients/smells-rollup.ts";
import {
  clearLastAnalyzedStateCache,
  flushDebouncedToolResults,
} from "../clients/runtime-tool-result.ts";
import { handleTurnEnd } from "../clients/runtime-turn.ts";
import { setAmbientAbortSignal } from "../clients/safe-spawn.ts";
import {
  getLastLoggedPhase,
  getRecentLoggedPhases,
  logLatency,
} from "../clients/latency-logger.ts";
import { emitBounded } from "../clients/bounded-telemetry.ts";
import {
  getEventLoopStats,
  resetEventLoopMonitor,
  shouldLogLoopBlock,
  shouldLogWorstBlock,
} from "../clients/event-loop-monitor.ts";
import type {
  AgentEndEvent,
  ExtensionContext,
  TurnEndEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionActivation } from "./activation.ts";
import { processState } from "./process-state.ts";
import { dbg, errorStack, notifyUi } from "./shared.ts";

const LOOP_BLOCK_IDENTITY = "<choco-pi-lsp>";

export interface AgentEndHookContext {
  readonly cwd?: string;
  readonly ui?: ExtensionContext["ui"];
  readonly signal?: AbortSignal;
}

export interface TurnHooksPi {
  on(
    event: "turn_start",
    handler: (event: TurnStartEvent, ctx: ExtensionContext) => void,
  ): () => void;
  on(
    event: "agent_end",
    handler: (event: AgentEndEvent, ctx: AgentEndHookContext) => void | Promise<void>,
  ): () => void;
  on(
    event: "turn_end",
    handler: (event: TurnEndEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): () => void;
}

export interface TurnHooksActivation {
  readonly pi: TurnHooksPi;
  readonly hostPorts: ExtensionActivation["hostPorts"];
  readonly runtime: ExtensionActivation["runtime"];
  readonly cacheManager: ExtensionActivation["cacheManager"];
  readonly activationState: ExtensionActivation["activationState"];
  readonly getLensFlag: ExtensionActivation["getLensFlag"];
  readonly rememberOwnEventCtx: ExtensionActivation["rememberOwnEventCtx"];
  readonly updateLspStatus: ExtensionActivation["updateLspStatus"];
  readonly captureLspStatusRepaint: ExtensionActivation["captureLspStatusRepaint"];
  readonly mountLensWidget: ExtensionActivation["mountLensWidget"];
}

function logEventLoopBlock(turnIndex: number): void {
  const elStats = getEventLoopStats();
  const loopMaxMs = elStats?.maxMs ?? 0;
  if (!shouldLogLoopBlock(loopMaxMs)) return;
  const suspectSystemStall = elStats?.suspectSystemStall ?? false;
  const lastPhase = getLastLoggedPhase();
  const isNewSessionWorst = shouldLogWorstBlock(loopMaxMs, processState.lastLoggedLoopWorstMs);
  emitBounded("loop_block", LOOP_BLOCK_IDENTITY, {
    type: "phase",
    durationMs: Math.round(loopMaxMs),
    metadata: {
      worstSoFar: isNewSessionWorst,
      turnIndex,
      suspectSystemStall,
      windowCpuMs: elStats?.windowCpuMs,
      windowWallMs: elStats?.windowWallMs,
      lastPhase: lastPhase?.phase,
      lastPhaseAt: lastPhase?.ts,
      recentPhases: getRecentLoggedPhases(3),
    },
  });
  if (suspectSystemStall) {
    processState.sessionSuspectedStalls += 1;
  } else if (isNewSessionWorst) {
    processState.lastLoggedLoopWorstMs = loopMaxMs;
    processState.sessionWorstRealBlockMs = Math.max(
      processState.sessionWorstRealBlockMs,
      loopMaxMs,
    );
  }
}

function emitMemorySampleIfDue(runtime: ExtensionActivation["runtime"]): void {
  if (!shouldEmitMemorySample(runtime.turnIndex)) return;
  try {
    const sample = buildMemorySample(runtime.wordIndex);
    logLatency({
      type: "phase",
      filePath: "<choco-pi-lsp>",
      phase: "memory_sample",
      durationMs: 0,
      metadata: { turnIndex: runtime.turnIndex, ...sample },
    });
  } catch {}
}

function noteSmellsIfDue(runtime: ExtensionActivation["runtime"], ctx: ExtensionContext): void {
  if (!shouldCheckSmellsThisTurn(runtime.turnIndex)) return;
  try {
    for (const note of checkSmellsAndNoteOnce(
      countRecentSmells(undefined, runtime.sessionStartedAt),
    )) {
      notifyUi(ctx, note, "warning");
    }
  } catch {}
}

function startTurn(activation: TurnHooksActivation, ctx: ExtensionContext): void {
  const { activationState, runtime } = activation;
  activation.rememberOwnEventCtx(ctx);
  adoptProjectTrustFromPorts(activation.hostPorts);
  if (
    activationState.lensWidgetVisible &&
    ctx?.ui &&
    (activationState.mountedLensWidgetUi === undefined ||
      activationState.mountedLensWidgetUi !== ctx.ui)
  ) {
    activation.mountLensWidget(ctx.ui, readExtensionMode(ctx));
  }
  runtime.beginTurn();
  clearLastAnalyzedStateCache();

  // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
  const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
  void readCrossProcessTouchesForTurnStart({ cwd })
    .then((entries) => {
      if (entries.length === 0) return;
      recordCrossProcessTouches(entries.map((e) => ({ path: e.path, reason: e.reason })));
      dbg(`turn_start: cross-process nudge — ${entries.length} file(s) from other instance(s)`);
    })
    .catch((cause: unknown) => {
      dbg(`turn_start: cross-process nudge read failed: ${String(cause)}`);
    });
}

async function finishTurn(activation: TurnHooksActivation, ctx: ExtensionContext): Promise<void> {
  const { runtime } = activation;
  const repaintLspStatus = activation.captureLspStatusRepaint(ctx);
  logEventLoopBlock(runtime.turnIndex);
  resetEventLoopMonitor();
  emitMemorySampleIfDue(runtime);
  noteSmellsIfDue(runtime, ctx);

  await flushDebouncedToolResults();
  const { testRunnerClient } = await loadBootstrapClients();
  await handleTurnEnd({
    ctxCwd: ctx.cwd,
    getFlag: (name: string) => activation.getLensFlag(name),
    dbg,
    runtime,
    cacheManager: activation.cacheManager,
    testRunnerClient,
    resetLSPService: () => {
      try {
        resetLSPService({ reason: "idle" });
      } finally {
        repaintLspStatus?.();
      }
    },
    resetFormatService,
  });
  repaintLspStatus?.();

  if (runtime.hasStableSessionId) {
    void saveSessionState(
      ctx.cwd ?? process.cwd(),
      runtime.telemetrySessionId,
      exportWidgetState(),
      runtime.readGuard.exportState(),
    );
  }
}

export function registerTurnHooks(activation: TurnHooksActivation): void {
  const { pi, activationState, updateLspStatus } = activation;
  pi.on("turn_start", (_event, ctx) => {
    startTurn(activation, ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!activationState.lensEnabled) return;
    // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
    setAmbientAbortSignal((ctx as { signal?: AbortSignal })?.signal);
    try {
      await flushDebouncedToolResults();
      if (ctx.ui) {
        const ui = ctx.ui;
        updateLspStatus((key, text) => {
          ui.setStatus(key, text);
        }, ui.theme);
      }
    } catch (agentEndErr) {
      dbg(`agent_end crashed: ${String(agentEndErr)}`);
      dbg(`agent_end crash stack: ${errorStack(agentEndErr)}`);
    } finally {
      setAmbientAbortSignal(undefined);
    }
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!activationState.lensEnabled) return;
    // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
    setAmbientAbortSignal((ctx as { signal?: AbortSignal })?.signal);
    try {
      await finishTurn(activation, ctx);
    } catch (turnEndErr) {
      dbg(`turn_end crashed: ${String(turnEndErr)}`);
      dbg(`turn_end crash stack: ${errorStack(turnEndErr)}`);
    } finally {
      setAmbientAbortSignal(undefined);
    }
  });
}
