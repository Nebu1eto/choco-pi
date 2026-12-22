import type { RuntimeValue } from "../tools/runtime-values.ts";
import { logExtension } from "../clients/extension-log.ts";
import { endSessionTrust, getProjectTrustState } from "../clients/project-trust.ts";
import { readExtensionMode } from "../clients/extension-mode.ts";
import {
  releaseIdleEvictionTimers,
  resumeIdleEvictionTimers,
} from "../clients/idle-timer-release.ts";
import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { resolvePackagePath } from "../clients/package-root.ts";
import { clearWidgetState, exportWidgetState, importWidgetState } from "../clients/widget-state.ts";
import {
  dropStaleFiles,
  loadSessionState,
  saveSessionState,
  sessionStartMode,
} from "../clients/session-state-store.ts";
import { emitBusEventRollupAtSessionEnd } from "../clients/bus-events-logger.ts";
import { recordCrossProcessTouches } from "../clients/agent-nudge.ts";
import { readCrossProcessTouchesForSessionStart } from "../clients/recent-touches.ts";
import { resetLSPService } from "../clients/lsp/index.ts";
import { warmLspService } from "../clients/lsp-lazy.ts";
import { sweepOrphans } from "../clients/instance-reaper.ts";
import {
  deregisterInstanceAsync,
  readInstanceRegistry,
  registerInstance,
} from "../clients/instance-registry.ts";
import { logVanishedInstances } from "../clients/vanished-instance-marker.ts";
import { dumpActiveHandles } from "../clients/debug-handles.ts";
import { configureWarmAttach } from "../clients/warm-attach.ts";
import { checkCrossProcessLspBudget } from "../clients/lsp-budget.ts";
import { handleSessionStart } from "../clients/runtime-session.ts";
import {
  decideSessionStart,
  decrementSecondarySessionCount,
  noteSessionShutdown,
} from "../clients/session-lifecycle.ts";
import { cancelLSPIdleReset } from "../clients/runtime-turn.ts";
import {
  isFreshSessionStart,
  recordToolSetMutation,
  supportsDeferredTools,
} from "../clients/tool-set-policy.ts";
import { clearCachePrefixSession } from "../clients/cache-observability.ts";
import { logConcurrentSessionBind } from "../clients/session-start-observability.ts";
import { warmFormatters } from "../clients/formatters-lazy.ts";
import type { ExtensionActivation } from "./activation.ts";
import {
  ensureLSPConfigInitialized,
  resetDispatchBaselines,
  warmDispatchAtSessionStart,
} from "./process-state.ts";
import {
  cleanStaleTsBuildInfo,
  containStaleContext,
  dbg,
  getStableSessionId,
  log,
  notifyUi,
  settleAsync,
  snapshotSessionOwner,
} from "./shared.ts";
import { runWithSessionTrust } from "./session-scope.ts";
import type { LazyToolRegistration } from "./tool-registrations.ts";
import { readObjectProperty } from "../clients/runtime-guards.ts";
import { loadProjectLensConfig } from "../clients/project-lsp-config.ts";

type SessionStartCtx = Parameters<Parameters<ExtensionActivation["pi"]["on"]>[1]>[1];

interface PrimarySessionStart {
  readonly sessionStartFiredAt: number;
  readonly sessionReason: string | undefined;
  readonly stableSessionId: string | undefined;
  readonly ctxCwd: string | undefined;
  readonly cwd: string;
  readonly isOwner: () => boolean;
}

function invalidateSessionOwnership(activation: ExtensionActivation): void {
  activation.activationState.sessionToken += 1;
}

function claimSessionOwnership(activation: ExtensionActivation): () => boolean {
  invalidateSessionOwnership(activation);
  return snapshotSessionOwner(activation.activationState);
}

function startBackgroundWarmups(): void {
  void warmLspService().catch((cause: unknown) => {
    logExtension({
      subsystem: "lsp",
      level: "warn",
      message: `LSP warm failed: ${String(cause)}`,
    });
  });
  void warmFormatters().catch((cause: unknown) => {
    logExtension({
      subsystem: "format",
      level: "warn",
      message: `formatter warm failed: ${String(cause)}`,
    });
  });
}

function logProjectTrust(): void {
  const trustState = getProjectTrustState();
  dbg(
    `session_start: project trust = ${trustState}${trustState === "trusted" ? "" : " — project tools, tool installs and language servers are off"}`,
  );
}

function restoreLazyToolSet(
  activation: ExtensionActivation,
  lazyTools: LazyToolRegistration,
  sessionReason: string | undefined,
  ctx: SessionStartCtx,
): void {
  const { pi } = activation;
  if (!pi.getActiveTools || !pi.setActiveTools) return;
  const lazyNames = lazyTools.LAZY_TOOL_CATALOG.map((t) => t.name);
  if (activation.getLensFlag("no-lazy-tools") === true) {
    const active = pi.getActiveTools();
    const missing = lazyNames.filter((name) => !active.includes(name));
    if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
    return;
  }
  if (isFreshSessionStart(sessionReason)) {
    lazyTools.rememberedLazyTools.clear();
    return;
  }
  const active = pi.getActiveTools();
  const missing = [...lazyTools.rememberedLazyTools].filter((name) => !active.includes(name));
  if (missing.length === 0) return;
  pi.setActiveTools([...active, ...missing]);
  recordToolSetMutation({
    addedCount: missing.length,
    removedCount: 0,
    reason: "session_rebuild_restore",
    deferralApplies: supportsDeferredTools(readObjectProperty(ctx, "model")),
  });
}

function startCrossProcessHousekeeping(cwd: string): void {
  void registerInstance(cwd).catch(() => {});
  void readInstanceRegistry()
    .then((registry) => {
      logVanishedInstances(registry);
    })
    .catch(() => {})
    .finally(() => {
      void sweepOrphans();
    });
  void checkCrossProcessLspBudget();
  void readCrossProcessTouchesForSessionStart({ cwd })
    .then((entries) => {
      if (entries.length === 0) return;
      recordCrossProcessTouches(entries.map((e) => ({ path: e.path, reason: e.reason })));
      dbg(`session_start: cross-process nudge — ${entries.length} file(s) from other instance(s)`);
    })
    .catch((cause: unknown) => {
      dbg(`session_start: cross-process nudge read failed: ${String(cause)}`);
    });
}

async function runSessionStartHandler(
  activation: ExtensionActivation,
  ctx: SessionStartCtx,
  start: PrimarySessionStart,
): Promise<void> {
  const { runtime, getLensFlag, cacheManager, astGrepClient } = activation;
  try {
    await ensureLSPConfigInitialized(start.cwd);
  } catch (cfgErr) {
    dbg(`lsp config init failed: ${String(cfgErr)}`);
  }
  if (!start.isOwner()) return;
  await loadProjectLensConfig(start.cwd);
  if (!start.isOwner()) return;

  const bootstrapClientsStartedAt = Date.now();
  const {
    metricsClient,
    todoScanner,
    biomeClient,
    ruffClient,
    opengrepClient,
    testRunnerClient,
    goClient,
    rustClient,
  } = await loadBootstrapClients();
  if (!start.isOwner()) return;
  const bootstrapClientsDurationMs = Date.now() - bootstrapClientsStartedAt;
  const handlerEnteredAt = Date.now();
  await handleSessionStart({
    ctxCwd: start.ctxCwd,
    sessionStartFiredAt: start.sessionStartFiredAt,
    sessionReason: start.sessionReason,
    handlerEnteredAt,
    bootstrapClientsStartedAt,
    bootstrapClientsDurationMs,
    automaticWorkEnabled: activation.activationState.lensEnabled,
    getFlag: (name: string) => getLensFlag(name),
    notify: (msg, level) => {
      if (start.isOwner()) notifyUi(ctx, msg, level);
    },
    dbg,
    log,
    runtime,
    metricsClient,
    cacheManager,
    todoScanner,
    astGrepClient,
    biomeClient,
    ruffClient,
    opengrepClient,
    testRunnerClient,
    goClient,
    rustClient,
    ensureTool: async (name: string) =>
      (await import("../clients/installer/index.ts")).ensureTool(name),
    cleanStaleTsBuildInfo,
    resetDispatchBaselines,
    resetLSPService,
  });
}

async function adoptForkedWidgetState(
  activation: ExtensionActivation,
  start: PrimarySessionStart,
): Promise<void> {
  const { activationState, runtime } = activation;
  const { stableSessionId } = start;
  const snapshot = activationState.pendingForkSnapshot;
  if (!snapshot) return;
  clearWidgetState();
  importWidgetState(snapshot);
  const forkedFileCount = snapshot.files.length;
  activationState.pendingForkSnapshot = undefined;
  const pendingReadGuard = activationState.pendingForkReadGuard;
  activationState.pendingForkReadGuard = undefined;
  const forkReadImport = pendingReadGuard
    ? await runtime.readGuard.importStateAsync(pendingReadGuard, () => start.isOwner())
    : undefined;
  if (!start.isOwner()) return;
  if (stableSessionId) {
    void saveSessionState(
      start.cwd,
      stableSessionId,
      exportWidgetState(),
      runtime.readGuard.exportState(),
    );
  }
  dbg(
    `session_start: fork — branched ${forkedFileCount} file(s) from source` +
      (forkReadImport
        ? `, read-guard +${forkReadImport.imported} (dropped ${forkReadImport.dropped})`
        : ""),
  );
}

function discardPendingFork(activation: ExtensionActivation): void {
  activation.activationState.pendingForkSnapshot = undefined;
  activation.activationState.pendingForkReadGuard = undefined;
  clearWidgetState();
}

function rehydratedStateSummary(
  dropped: number,
  readImport: { imported: number; dropped: number },
): string {
  const droppedNote = dropped > 0 ? `, dropped ${dropped} stale` : "";
  const readNote =
    readImport.imported > 0 || readImport.dropped > 0
      ? `; read-guard +${readImport.imported} read(s) (dropped ${readImport.dropped} stale)`
      : "";
  return droppedNote + readNote;
}

async function rehydratePersistedWidgetState(
  activation: ExtensionActivation,
  start: PrimarySessionStart,
): Promise<void> {
  const { stableSessionId } = start;
  const reasonLabel = start.sessionReason ?? "startup";
  discardPendingFork(activation);
  if (!stableSessionId) {
    dbg(`session_start: ${reasonLabel} — no stable session id (clean)`);
    return;
  }
  const persisted = await loadSessionState(start.cwd, stableSessionId);
  if (!start.isOwner()) return;
  if (!persisted?.widget) {
    dbg(`session_start: ${reasonLabel} ${stableSessionId} — no persisted state (clean)`);
    return;
  }
  const fresh = await dropStaleFiles(persisted.widget, persisted.savedAt);
  if (!start.isOwner()) return;
  const dropped = persisted.widget.files.length - fresh.files.length;
  importWidgetState(fresh);
  const readImport = await activation.runtime.readGuard.importStateAsync(persisted.readGuard, () =>
    start.isOwner(),
  );
  if (!start.isOwner()) return;
  dbg(
    `session_start: ${reasonLabel} ${stableSessionId} — rehydrated ${fresh.files.length} file(s)` +
      rehydratedStateSummary(dropped, readImport),
  );
}

async function restoreWidgetStateInPlace(
  activation: ExtensionActivation,
  start: PrimarySessionStart,
): Promise<boolean> {
  const { activationState } = activation;
  const startMode = sessionStartMode(start.sessionReason, !!activationState.pendingForkSnapshot);
  if (startMode === "fork" && activationState.pendingForkSnapshot) {
    await adoptForkedWidgetState(activation, start);
    return true;
  }
  if (startMode === "keep") {
    dbg("session_start: reload — keeping widget state");
    return true;
  }
  if (startMode === "clean") {
    discardPendingFork(activation);
    dbg("session_start: new — clean widget");
    return true;
  }
  return false;
}

async function startPrimarySession(
  activation: ExtensionActivation,
  lazyTools: LazyToolRegistration,
  ctx: SessionStartCtx,
  start: PrimarySessionStart,
): Promise<void> {
  const { sessionReason, stableSessionId } = start;
  const { ui } = ctx;
  const mode = readExtensionMode(ctx);
  try {
    restoreLazyToolSet(activation, lazyTools, sessionReason, ctx);
  } catch (toolSetErr) {
    dbg(
      `dynamic tool set restore failed (older pi host lacking getActiveTools/setActiveTools, or a genuine host error): ${String(toolSetErr)}`,
    );
  }

  if (activation.activationState.lensEnabled) {
    await configureWarmAttach(start.cwd);
    if (!start.isOwner()) return;
    startCrossProcessHousekeeping(start.cwd);
  }
  activation.updateRuntimeIdentityFromCtx(ctx);
  await runSessionStartHandler(activation, ctx, start);
  if (!start.isOwner()) return;
  if (ui) {
    activation.updateLspStatus((key, text) => {
      ui.setStatus(key, text);
    }, ui.theme);
  }

  activation.runtime.setSessionLifecycle({
    sessionId: stableSessionId,
    reason: sessionReason,
  });
  const restoredInPlace = await restoreWidgetStateInPlace(activation, start);
  if (!start.isOwner()) return;
  if (!restoredInPlace) {
    await rehydratePersistedWidgetState(activation, start);
    if (!start.isOwner()) return;
  }

  if (activation.activationState.lensWidgetVisible) {
    activation.mountLensWidget(ui, mode);
  }
}

async function startSession(
  activation: ExtensionActivation,
  lazyTools: LazyToolRegistration,
  sessionReason: string | undefined,
  ctx: SessionStartCtx,
): Promise<void> {
  const { runtime } = activation;
  resumeIdleEvictionTimers();
  activation.contextInjectionHistory.clear(getStableSessionId(ctx));
  if (activation.activationState.lensEnabled) {
    warmDispatchAtSessionStart();
    startBackgroundWarmups();
  }
  activation.rememberOwnEventCtx(ctx);
  activation.refreshCtxDerivedPlumbing();
  const sessionStartFiredAt = Date.now();
  try {
    dbg("session_start fired");
    logProjectTrust();
    const stableSessionId = getStableSessionId(ctx);
    const sessionStartDecision = decideSessionStart(ctx, stableSessionId);
    if (!sessionStartDecision.runFullSessionStart) {
      runtime.adoptSecondarySession(stableSessionId);
      dbg(
        `session_start: concurrent secondary detected (count=${sessionStartDecision.secondaryCount}) — skipping handleSessionStart`,
      );
      logConcurrentSessionBind({
        secondaryCount: sessionStartDecision.secondaryCount,
        sessionReason,
        sameCwd: ctx.cwd === process.cwd(),
      });
      return;
    }
    runtime.adoptPrimarySession(stableSessionId);
    const ctxCwd: string | undefined = ctx.cwd;
    const isOwner = claimSessionOwnership(activation);
    await runtime.runInSession(stableSessionId, () =>
      startPrimarySession(activation, lazyTools, ctx, {
        sessionStartFiredAt,
        sessionReason,
        stableSessionId,
        ctxCwd,
        cwd: ctxCwd ?? process.cwd(),
        isOwner,
      }),
    );
  } catch (sessionErr) {
    containStaleContext("session_start", sessionErr);
  }
}

export function registerSessionStartHooks(
  activation: ExtensionActivation,
  lazyTools: LazyToolRegistration,
): void {
  const { pi, runtime, activationState } = activation;
  pi.on("resources_discover", (_event, _ctx) =>
    settleAsync(() => {
      const skillsDir = resolvePackagePath(import.meta.url, "skills");

      return {
        skillPaths: [skillsDir],
      };
    }),
  );

  pi.on("session_start", (event, ctx) =>
    runWithSessionTrust(ctx, () => startSession(activation, lazyTools, event.reason, ctx)),
  );

  pi.on("session_before_fork", () => {
    try {
      activationState.pendingForkSnapshot = exportWidgetState();
      activationState.pendingForkReadGuard = runtime.readGuard.exportState();
      dbg(
        `session_before_fork: stashed ${activationState.pendingForkSnapshot.files.length} file(s) + ${activationState.pendingForkReadGuard.reads.length} read-guard file(s) for the fork`,
      );
    } catch (forkErr) {
      dbg(`session_before_fork crashed: ${String(forkErr)}`);
    }
  });
}
export function registerSessionShutdown(activation: ExtensionActivation): void {
  const { pi, runtime, contextInjectionHistory } = activation;
  pi.on("session_shutdown", async (_event: RuntimeValue, ctx: RuntimeValue) => {
    const stableSessionId = getStableSessionId(ctx);
    invalidateSessionOwnership(activation);
    contextInjectionHistory.clear(stableSessionId);
    endSessionTrust(stableSessionId);
    const sessionEnd = runtime.endSession(stableSessionId);
    const shutdownClassification = noteSessionShutdown(ctx, stableSessionId);
    if (shutdownClassification === "secondary") {
      decrementSecondarySessionCount();
      dbg("session_shutdown: concurrent secondary — skipping shared-infra teardown");
      await sessionEnd;
      return;
    }
    clearCachePrefixSession(stableSessionId);

    cancelLSPIdleReset();
    const deregistration = deregisterInstanceAsync();
    resetLSPService({
      fast: true,
      processExiting: true,
      reason: "session_shutdown",
    });
    releaseIdleEvictionTimers();
    emitBusEventRollupAtSessionEnd(runtime.projectRoot);
    dumpActiveHandles("session_shutdown");
    await Promise.all([deregistration, sessionEnd]);
  });
}
