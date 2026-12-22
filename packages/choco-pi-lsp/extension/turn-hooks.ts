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
  countRecentSmellsAsync,
  shouldCheckSmellsThisTurn,
} from "../clients/smells-rollup.ts";
import { flushDebouncedToolResults } from "../clients/runtime-tool-result.ts";
import { handleTurnEnd } from "../clients/runtime-turn.ts";
import { runWithAmbientAbortSignal } from "../clients/safe-spawn.ts";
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
import { runInSessionOf } from "./session-scope.ts";
import { containStaleContext, dbg, notifyUi, snapshotSessionOwner } from "./shared.ts";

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

async function noteSmellsIfDue(
  runtime: ExtensionActivation["runtime"],
  ctx: ExtensionContext,
  isOwner: () => boolean,
): Promise<void> {
  if (!shouldCheckSmellsThisTurn(runtime.turnIndex)) return;
  let counts: Awaited<ReturnType<typeof countRecentSmellsAsync>>;
  try {
    counts = await countRecentSmellsAsync(undefined, runtime.sessionStartedAt);
  } catch (cause) {
    dbg(`turn_end: smell count failed: ${String(cause)}`);
    return;
  }
  if (!isOwner()) return;
  for (const note of checkSmellsAndNoteOnce(counts)) {
    notifyUi(ctx, note, "warning");
  }
}

function startTurn(activation: TurnHooksActivation, ctx: ExtensionContext): void {
  const { activationState, runtime } = activation;
  activation.rememberOwnEventCtx(ctx);
  if (
    activationState.lensWidgetVisible &&
    ctx?.ui &&
    (activationState.mountedLensWidgetUi === undefined ||
      activationState.mountedLensWidgetUi !== ctx.ui)
  ) {
    activation.mountLensWidget(ctx.ui, readExtensionMode(ctx));
  }
  runtime.beginTurn();

  const cwd = ctx?.cwd ?? process.cwd();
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
  const isOwner = snapshotSessionOwner(activation.activationState);
  const ctxCwd: string | undefined = ctx.cwd;
  const repaintLspStatus = activation.captureLspStatusRepaint(ctx);
  logEventLoopBlock(runtime.turnIndex);
  resetEventLoopMonitor();
  emitMemorySampleIfDue(runtime);
  await noteSmellsIfDue(runtime, ctx, isOwner);
  if (!isOwner()) return;

  await flushDebouncedToolResults(runtime.turnSessionId);
  if (!isOwner()) return;
  const { testRunnerClient } = await loadBootstrapClients();
  if (!isOwner()) return;
  await handleTurnEnd({
    ctxCwd,
    getFlag: (name: string) => activation.getLensFlag(name),
    dbg,
    runtime,
    cacheManager: activation.cacheManager,
    testRunnerClient,
    resetLSPService: () => {
      try {
        resetLSPService({ reason: "idle" });
      } finally {
        if (isOwner()) repaintLspStatus?.();
      }
    },
    resetFormatService,
  });
  if (!isOwner()) return;
  repaintLspStatus?.();

  if (runtime.hasStableSessionId && runtime.isPrimarySession) {
    void saveSessionState(
      ctxCwd ?? process.cwd(),
      runtime.turnSessionId,
      exportWidgetState(),
      runtime.readGuard.exportState(),
    );
  }
}

async function finishAgentRun(
  activation: TurnHooksActivation,
  ctx: AgentEndHookContext,
): Promise<void> {
  const isOwner = snapshotSessionOwner(activation.activationState);
  const ui = ctx.ui;
  await flushDebouncedToolResults(activation.runtime.turnSessionId);
  if (!ui || !isOwner()) return;
  activation.updateLspStatus((key, text) => {
    ui.setStatus(key, text);
  }, ui.theme);
}

export function registerTurnHooks(activation: TurnHooksActivation): void {
  const { pi, activationState, runtime } = activation;
  pi.on("turn_start", (_event, ctx) => {
    runInSessionOf(runtime, ctx, () => {
      startTurn(activation, ctx);
    });
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!activationState.lensEnabled) return;
    try {
      await runInSessionOf(runtime, ctx, () =>
        runWithAmbientAbortSignal(ctx?.signal, () => finishAgentRun(activation, ctx)),
      );
    } catch (agentEndErr) {
      containStaleContext("agent_end", agentEndErr);
    }
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!activationState.lensEnabled) return;
    try {
      await runInSessionOf(runtime, ctx, () =>
        runWithAmbientAbortSignal(ctx?.signal, () => finishTurn(activation, ctx)),
      );
    } catch (turnEndErr) {
      containStaleContext("turn_end", turnEndErr);
    }
  });
}
