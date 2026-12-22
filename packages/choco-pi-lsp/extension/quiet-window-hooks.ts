import { AsyncLocalStorage } from "node:async_hooks";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import type { RuntimeValue } from "../tools/runtime-values.ts";
import { isRuntimeFunction } from "../tools/runtime-values.ts";
import { readObjectProperty } from "../clients/runtime-guards.ts";
import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { reconcileCascadeNeighborLspErrors } from "../clients/widget-state.ts";
import { getFormatService } from "../clients/format-service.ts";
import { registerCascadeTierReconcileTask } from "../clients/lsp/cascade-tier.ts";
import { buildResolvedFoundCascadeRunAsync } from "../clients/cascade-format.ts";
import { getLSPService } from "../clients/lsp/index.ts";
import { dumpActiveHandles } from "../clients/debug-handles.ts";
import { handleAgentEnd } from "../clients/runtime-agent-end.ts";
import { classifyCurrentSessionEmission } from "../clients/session-lifecycle.ts";
import {
  registerBuiltinQuietWindowTasks,
  registerQuietWindowTask,
  runQuietWindow,
} from "../clients/quiet-window.ts";
import { runWithAmbientAbortSignal } from "../clients/safe-spawn.ts";
import { logLatency } from "../clients/latency-logger.ts";
import { toRunnerDisplayPathAsync } from "../clients/dispatch/runner-context.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../clients/bounded-map.ts";
import { formatTurnSummaryLine, TURN_SUMMARY_CUSTOM_TYPE } from "../clients/turn-summary.ts";
import { renderTurnSummaryMessage } from "../clients/turn-summary-render.ts";
import type { ExtensionActivation } from "./activation.ts";
import { processState } from "./process-state.ts";
import { runInSessionOf } from "./session-scope.ts";
import {
  containStaleContext,
  dbg,
  getStableSessionId,
  notifyUi,
  snapshotSessionOwner,
} from "./shared.ts";
import type { LspStatusTheme } from "./widget-status.ts";

export function registerTurnSummaryRenderer(activation: ExtensionActivation): void {
  const { pi } = activation;
  if (isRuntimeFunction(readObjectProperty(pi, "registerMessageRenderer"))) {
    try {
      pi.registerMessageRenderer(TURN_SUMMARY_CUSTOM_TYPE, renderTurnSummaryMessage);
    } catch (registerRendererErr) {
      dbg(`turn-summary renderer registration failed: ${String(registerRendererErr)}`);
    }
  }
}

type DeferredDrainCtx = {
  cwd?: string;
  signal?: AbortSignal;
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
    setStatus?: (id: string, text: string | undefined) => void;
    theme?: LspStatusTheme;
  };
};

type Runtime = ExtensionActivation["runtime"];

async function runDeferredMutationDrain(
  activation: ExtensionActivation,
  ctx: DeferredDrainCtx,
): Promise<void> {
  const { runtime, cacheManager, getLensFlag, getLensFlagSource, updateLspStatus } = activation;
  const isOwner = snapshotSessionOwner(activation.activationState);
  const { cwd, ui } = ctx;
  const currentSessionId = getStableSessionId(ctx);
  const emission = classifyCurrentSessionEmission(ctx, currentSessionId);
  if (emission === "concurrent-secondary") {
    dbg(
      `deferred_mutation_drain: concurrent secondary session detected — skipping (sessionId=${currentSessionId})`,
    );
    logLatency({
      type: "phase",
      filePath: cwd ?? "<choco-pi-lsp>",
      phase: "agent_end_concurrent_secondary_skip",
      durationMs: 0,
      metadata: { sessionId: currentSessionId },
    });
    return;
  }
  await handleAgentEnd({
    ctxCwd: cwd,
    getFlag: (name: string, filePath?: string) => getLensFlag(name, filePath),
    getFlagSource: (name: string, filePath?: string) => getLensFlagSource(name, filePath),
    notify: (msg, level) => {
      if (isOwner()) notifyUi(ctx, msg, level);
    },
    dbg,
    runtime,
    cacheManager,
    getFormatService: () => getFormatService(runtime.telemetrySessionId, true),
    getAutofixClients: async () => {
      const { biomeClient, ruffClient } = await loadBootstrapClients();
      return { biomeClient, ruffClient };
    },
    currentSessionId,
  });
  if (isOwner() && ui?.setStatus && ui.theme) {
    updateLspStatus(ui.setStatus, ui.theme);
  }
}

function registerCascadeReconcile(runtime: Runtime): void {
  registerCascadeTierReconcileTask(() => getLSPService(), {
    onResolvedFound: async ({ filePath, diagnostics }) => {
      const generation = runtime.sessionGeneration;
      try {
        const run = await buildResolvedFoundCascadeRunAsync(runtime.projectRoot, {
          filePath,
          diagnostics,
        });
        if (run && runtime.isCurrentSession(generation)) runtime.appendCascadeRun(run);
      } catch (cause) {
        dbg(`cascade reconcile: resolved-found run failed for ${filePath}: ${String(cause)}`);
      }
    },
    onResolvedClean: ({ filePath, publishedAt }) => {
      reconcileCascadeNeighborLspErrors(filePath, [], undefined, publishedAt);
    },
  });
}

interface TurnSummaryEmitCtx {
  readonly pi: ExtensionActivation["pi"];
  readonly getLensFlag: (name: string) => boolean | string | undefined;
  readonly isLensEnabled: () => boolean;
}

const turnSummaryEmitScope = new AsyncLocalStorage<TurnSummaryEmitCtx>();

function isTurnSummaryEnabled(emitCtx: TurnSummaryEmitCtx): boolean | string | undefined {
  try {
    return emitCtx.getLensFlag("lens-turn-summary");
  } catch (err) {
    if (isStaleContextError(err)) {
      dbg(
        "turn_summary_emit: skipped — captured pi ctx is stale (session replaced/reloaded before the quiet window ran)",
      );
      return undefined;
    }
    throw err;
  }
}

type TurnSummaryDetails = ReturnType<Runtime["turnSummary"]["consume"]>;

type TurnSummaryDelivery = "delivered" | "unavailable" | "failed" | "stale";

function sendTurnSummary(
  emitCtx: TurnSummaryEmitCtx,
  line: string,
  details: TurnSummaryDetails,
): TurnSummaryDelivery {
  const hostPi = emitCtx.pi;
  if (!isRuntimeFunction(readObjectProperty(hostPi, "sendMessage"))) {
    dbg("turn-summary: pi.sendMessage unavailable on this host, skipping emit");
    return "unavailable";
  }
  try {
    hostPi.sendMessage({
      customType: TURN_SUMMARY_CUSTOM_TYPE,
      content: line,
      display: true,
      details,
    });
  } catch (sendErr) {
    if (isStaleContextError(sendErr)) {
      dbg("turn_summary_emit: skipped emit — pi ctx went stale (session replaced/reloaded)");
      return "stale";
    }
    dbg(`turn-summary sendMessage failed: ${String(sendErr)}`);
    return "failed";
  }
  return "delivered";
}

function unresolvedTurnSummaryPaths(runtime: Runtime, resolved: Map<string, string>): string[] {
  return runtime.turnSummary
    .peek()
    .map((entry) => entry.filePath)
    .filter((filePath) => !resolved.has(filePath));
}

async function resolveTurnSummaryDisplayPaths(
  runtime: Runtime,
  cwd: string,
  isCurrent: () => boolean,
): Promise<Map<string, string> | undefined> {
  const resolved = new Map<string, string>();
  let pending = unresolvedTurnSummaryPaths(runtime, resolved);
  while (pending.length > 0) {
    const displayPaths = await mapBounded(pending, FS_FAN_OUT_LIMIT, (filePath) =>
      toRunnerDisplayPathAsync(cwd, filePath),
    );
    if (!isCurrent()) return undefined;
    pending.forEach((filePath, index) => resolved.set(filePath, displayPaths[index]));
    pending = unresolvedTurnSummaryPaths(runtime, resolved);
  }
  return resolved;
}

async function emitTurnSummary(runtime: Runtime): Promise<void> {
  const emitCtx = turnSummaryEmitScope.getStore();
  if (!emitCtx || !emitCtx.isLensEnabled()) return;
  if (!isTurnSummaryEnabled(emitCtx)) return;
  if (runtime.turnSummary.isEmpty()) return;
  const summaryStart = Date.now();
  const cwd = runtime.projectRoot || process.cwd();
  const generation = runtime.sessionGeneration;
  const isCurrent = () => runtime.isCurrentSession(generation);
  const displayPaths = await resolveTurnSummaryDisplayPaths(runtime, cwd, isCurrent);
  if (!displayPaths || runtime.turnSummary.isEmpty()) return;
  const details = runtime.turnSummary.consume(
    runtime.turnIndex,
    (filePath) => displayPaths.get(filePath) ?? filePath,
  );
  if (sendTurnSummary(emitCtx, formatTurnSummaryLine(details), details) === "stale") return;
  logLatency({
    type: "phase",
    toolName: "agent_settled",
    filePath: cwd,
    phase: "turn_summary",
    durationMs: Date.now() - summaryStart,
    metadata: {
      files: details.files.length,
      diagnostics: details.counts.diagnostics,
      autofixes: details.counts.autofixes,
      formats: details.counts.formats,
    },
  });
}

async function settleAgentRun(
  activation: ExtensionActivation,
  turnSummaryEmitCtx: TurnSummaryEmitCtx,
  ctx: DeferredDrainCtx,
): Promise<void> {
  const cwd = ctx?.cwd;
  try {
    await runWithAmbientAbortSignal(ctx?.signal, () => runDeferredMutationDrain(activation, ctx));
  } catch (drainErr) {
    containStaleContext("agent_settled deferred_mutation_drain", drainErr);
  } finally {
    startQuietWindow(activation, turnSummaryEmitCtx, cwd);
    dumpActiveHandles("agent_settled");
  }
}

function startQuietWindow(
  activation: ExtensionActivation,
  turnSummaryEmitCtx: TurnSummaryEmitCtx,
  cwd: string | undefined,
): void {
  void turnSummaryEmitScope
    .run(turnSummaryEmitCtx, () => runQuietWindow({ runtime: activation.runtime, dbg, cwd }))
    .catch((cause: unknown) => {
      dbg(`quiet_window crashed: ${String(cause)}`);
    });
}

export function registerQuietWindowHooks(activation: ExtensionActivation): void {
  const { pi, runtime, activationState, getLensFlag } = activation;
  registerBuiltinQuietWindowTasks(() => runtime);
  registerCascadeReconcile(runtime);
  const turnSummaryEmitCtx: TurnSummaryEmitCtx = {
    pi,
    getLensFlag: (name: string) => getLensFlag(name),
    isLensEnabled: () => activationState.lensEnabled,
  };
  if (!processState.turnSummaryEmitRegistered) {
    processState.turnSummaryEmitRegistered = true;
    registerQuietWindowTask("turn_summary_emit", () => emitTurnSummary(runtime));
  }
  try {
    pi.on("agent_settled", async (_event: RuntimeValue, ctx: DeferredDrainCtx) => {
      if (!activationState.lensEnabled) return;
      await runInSessionOf(runtime, ctx, () => settleAgentRun(activation, turnSummaryEmitCtx, ctx));
    });
  } catch (registerErr) {
    dbg(`agent_settled registration failed (older pi host?): ${String(registerErr)}`);
  }
}
