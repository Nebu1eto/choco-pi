import { inChildSessionContext, isChildSessionId } from "../child-context.ts";
import { describeScratchChange, setPreviousScratchDir } from "@choco-pi/shared/scratch-path";
import { ensureEnabledModels } from "../enabled-models.ts";
import { SUBAGENT_JOURNAL_ENTRY, reduceJournal } from "../revival-journal.ts";
import { compile, obj, arr, str } from "@earendil-works/pi-schema";
import { isDormantRunUnfinished } from "../result-read.ts";
import { installProgramStatusBridge } from "../program-status-bridge.ts";
import { registerSubagentPreferencesProvider } from "../preferences-section.ts";
import {
  parseSubagentMessageNotification,
  renderAgentMessageNotification,
} from "../ui/notification-render.ts";
import { registerRpcHandlers } from "../cross-extension-rpc.ts";
import { createMentionProvider, mentionRoster } from "../ui/agent-mention.ts";
import { getConfig } from "../agent-types.ts";
import { ROOT_AGENT_PATH } from "../messaging.ts";
import {
  printWaitLimitMs,
  PRINT_WAIT_ENV,
  waitForBackgroundSettle,
} from "@choco-pi/shared/print-settle-wait";
import { readStopState } from "@choco-pi/shared/stop-control";
import { publishedManagerEntry, unpublishManagerEntry } from "./registry.ts";
import type { LegacyProjectNoticeDelivery } from "@choco-pi/shared/agent-settings";
import { createMainCompactionActivity } from "../compaction-activity.ts";
import { announceLegacyProjectSettings } from "../settings.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime } from "./runtime.ts";

let replaySubagentsSessionStartHandler:
  | ((event: SessionStartEvent, ctx: ExtensionContext) => void)
  | undefined;

export function replaySubagentsSessionStart(event: SessionStartEvent, ctx: ExtensionContext): void {
  replaySubagentsSessionStartHandler?.(event, ctx);
}

function noticeDelivery(
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  generation: number,
): LegacyProjectNoticeDelivery {
  return {
    hasUI: ctx.hasUI,
    deliver: (notice) => {
      if (generation !== rt.state.revivalGeneration) return false;
      try {
        ctx.ui.notify(notice, "warning");
        return true;
      } catch (error) {
        console.warn("[choco-pi-subagents] Legacy settings notice failed:", error);
        return false;
      }
    },
  };
}

const isPendingNotifications = compile(obj({ keys: arr(str()) }, { open: true })).check;

type ScratchChangeInput = Parameters<typeof describeScratchChange>[0];

type MainCompaction = ReturnType<typeof createMainCompactionActivity>;

function beginSessionStart(pi: ExtensionAPI, rt: SubagentsRuntime, ctx: ExtensionContext): number {
  rt.state.activeMentionCloneGeneration = ++rt.state.nextMentionCloneGeneration;
  const generation = ++rt.state.revivalGeneration;
  rt.state.currentCtx = ctx;
  const startedSessionId = ctx.sessionManager.getSessionId();
  rt.core.manager.setUsageSink({
    rootSessionId: startedSessionId,
    append: (record) => {
      pi.appendUsage(record);
    },
  });
  if (rt.registry.ownsManagerRegistry) {
    rt.state.activeRootSessionId = startedSessionId;
    rt.stopControl.subscribeStopControl();
    rt.backgroundWork.register();
  }
  return generation;
}

function announceScratchChange(pi: ExtensionAPI, input: ScratchChangeInput): void {
  if (inChildSessionContext() || isChildSessionId(input.currentSessionId)) return;
  const change = describeScratchChange(input);
  if (!change) return;
  setPreviousScratchDir(input.currentSessionId, change.previousScratchDir);
  pi.sendMessage(
    { customType: "choco-pi-scratch", content: change.notice, display: true },
    { deliverAs: "nextTurn" },
  );
}

function bindSessionJournal(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  rootSessionId: string,
): void {
  if (!rt.state.journalActive) {
    rt.core.manager.setJournalSink(undefined);
    return;
  }
  const sessionManager = ctx.sessionManager;
  rt.core.manager.setJournalSink({
    rootSessionId,
    append: (data) => {
      pi.appendEntry(SUBAGENT_JOURNAL_ENTRY, data);
    },
    reportError: (agentId, error) => {
      console.error(
        `[choco-pi-subagents] Subagent journal write failed for ${agentId}: ${error.message}`,
      );
    },
  });
  rt.core.manager.setJournalLookup(
    (id) => reduceJournal(sessionManager.getEntries(), rootSessionId).get(id)?.agent,
  );
  rt.core.manager.hydrateDormant(
    [...reduceJournal(sessionManager.getEntries(), rootSessionId).values()].map(
      (snapshot) => snapshot.agent,
    ),
  );
  rt.workflowResume.hydrate(ctx, rootSessionId);
}

function savedPendingNotificationKeys(ctx: ExtensionContext): string[] {
  const pendingEntry = ctx.sessionManager
    .getEntries()
    .findLast(
      (entry) => entry.type === "custom" && entry.customType === "subagent-notification-pending",
    );
  const pendingData = pendingEntry?.type === "custom" ? pendingEntry.data : undefined;
  return isPendingNotifications(pendingData) ? pendingData.keys : [];
}

function isUndeliveredNotification(rt: SubagentsRuntime, key: string): boolean {
  const record = rt.core.manager.getRecord(key);
  if (record !== undefined) return !record.resultConsumed;
  const dormant = rt.core.manager.getDormant(key);
  return (
    dormant !== undefined &&
    dormant.parentAgentId === undefined &&
    !dormant.resultConsumed &&
    !isDormantRunUnfinished(dormant.status)
  );
}

function restorePendingNotifications(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
): void {
  const pendingKeys = savedPendingNotificationKeys(ctx);
  rt.notifications.notificationGate.start(
    ctx.sessionManager.getSessionId(),
    pendingKeys.filter((key) => isUndeliveredNotification(rt, key)),
  );
  if (pendingKeys.length > 0) pi.appendEntry("subagent-notification-pending", { keys: [] });
}

function bindSessionUI(rt: SubagentsRuntime, ctx: ExtensionContext, generation: number): void {
  if (!ctx.hasUI) return;
  rt.views.fleet.setUICtx(ctx.ui);
  rt.views.focus.setUICtx(ctx.ui);
  rt.views.sideConversations.setUICtx(ctx.ui, ctx.mode === "tui");
  void announceLegacyProjectSettings(getAgentDir(), ctx.cwd, noticeDelivery(rt, ctx, generation));
}

function isBackgroundBusy(rt: SubagentsRuntime): boolean {
  return (
    rt.core.manager.hasRunning() ||
    rt.notifications.notificationGate.hasPending() ||
    rt.notifications.workflowNudges.size > 0
  );
}

function rebindProgramStatus(rt: SubagentsRuntime, ctx: ExtensionContext): void {
  rt.state.programStatus?.dispose();
  rt.state.programStatus = undefined;
  if (!rt.registry.ownsManagerRegistry || ctx.mode !== "tui" || !ctx.hasUI) return;
  rt.state.programStatus = installProgramStatusBridge(ctx.ui, {
    isBackgroundBusy: () => isBackgroundBusy(rt),
    isRootIdle: () => {
      try {
        return ctx.isIdle() && !ctx.hasPendingMessages();
      } catch {
        return false;
      }
    },
  });
}

function registerPreferencesProviderOnce(rt: SubagentsRuntime): void {
  if (!rt.registry.ownsManagerRegistry || rt.state.unregisterPreferencesProvider) return;
  rt.state.unregisterPreferencesProvider = registerSubagentPreferencesProvider((providerCtx) =>
    rt.settingsMenu.createSettingsController(providerCtx),
  );
}

function subscribeMessageNotifications(pi: ExtensionAPI, rt: SubagentsRuntime): void {
  rt.state.messageNotificationUnsubscribe ??= pi.events.on("subagents:message", (payload) => {
    const message = parseSubagentMessageNotification(payload);
    if (!message) return;
    if (message.to === ROOT_AGENT_PATH) {
      rt.state.programStatus?.hold.expectWake();
      rt.state.completionDeliveries += 1;
    }
    const notificationCtx = rt.state.currentCtx;
    if (!notificationCtx?.hasUI) return;
    notificationCtx.ui.notify(
      renderAgentMessageNotification(message, notificationCtx.ui.theme),
      "info",
    );
  });
}

function registerRpcOnce(pi: ExtensionAPI, rt: SubagentsRuntime): void {
  if (rt.state.rpcHandle) return;
  rt.state.rpcHandle = registerRpcHandlers({
    events: pi.events,
    pi,
    getCtx: () => rt.state.currentCtx,
    manager: {
      spawn: rt.registry.spawnTopLevel,
      abort: (id) => {
        const record = rt.core.manager.getRecord(id);
        return !record?.parentAgentId && rt.core.manager.abort(id);
      },
    },
    refreshAgents: () => rt.reloadCustomAgents(),
  });
  pi.events.emit("subagents:ready", {});
}

function registerMentionProviderOnce(rt: SubagentsRuntime, ctx: ExtensionContext): void {
  if (ctx.mode !== "tui" || rt.state.mentionProviderRegistered) return;
  rt.state.mentionProviderRegistered = true;
  ctx.ui.addAutocompleteProvider((current) =>
    createMentionProvider(
      current,
      () =>
        mentionRoster(
          rt.core.manager,
          rt.mentions.mentionTypes(),
          (type) => getConfig(type).displayName,
        ),
      rt.preferences.isAgentMentionsEnabled,
    ),
  );
}

export function installSessionStart(pi: ExtensionAPI, rt: SubagentsRuntime) {
  const sessionStarted = (event: SessionStartEvent, ctx: ExtensionContext): void => {
    const generation = beginSessionStart(pi, rt, ctx);
    announceScratchChange(pi, {
      reason: event.reason,
      previousSessionFile: event.previousSessionFile,
      currentSessionId: ctx.sessionManager.getSessionId(),
    });
    void ensureEnabledModels(ctx.cwd);
    rt.sessionLifecycle.mainCompaction.bind(ctx.sessionManager.getSessionId());
    rt.state.journalActive = rt.revival.journalEligible(ctx);
    const rootSessionId = ctx.sessionManager.getSessionId();
    bindSessionJournal(pi, rt, ctx, rootSessionId);
    restorePendingNotifications(pi, rt, ctx);
    bindSessionUI(rt, ctx, generation);
    rebindProgramStatus(rt, ctx);
    registerPreferencesProviderOnce(rt);
    subscribeMessageNotifications(pi, rt);
    if (!rt.state.journalActive) {
      rt.core.manager.cancelUsageLimitWaits("Session switched; usage-limit wait cancelled.");
      rt.core.manager.clearCompleted(true);
    }
    registerRpcOnce(pi, rt);
    if (rt.preferences.isSchedulingEnabled() && !rt.scheduling.scheduler.isActive())
      rt.scheduling.startScheduler(ctx);
    registerMentionProviderOnce(rt, ctx);
    if (rt.state.journalActive) rt.revival.scheduleRevival(ctx, rootSessionId, generation);
  };
  replaySubagentsSessionStartHandler = sessionStarted;
  pi.on("session_start", sessionStarted);
}

async function waitForPrintSettle(rt: SubagentsRuntime, ctx: ExtensionContext): Promise<void> {
  if (!rt.registry.ownsManagerRegistry || (ctx.mode !== "print" && ctx.mode !== "json")) return;
  const rootSessionId = rt.state.activeRootSessionId;
  if (rootSessionId === undefined) return;
  const generation = rt.state.revivalGeneration;
  const maxWaitMs = printWaitLimitMs(process.env[PRINT_WAIT_ENV]);
  const outcome = await waitForBackgroundSettle({
    isBusy: () => isBackgroundBusy(rt),
    deliveries: () => rt.state.completionDeliveries,
    isCancelled: () =>
      generation !== rt.state.revivalGeneration ||
      rt.state.activeRootSessionId !== rootSessionId ||
      readStopState(rootSessionId).closed,
    maxWaitMs,
  });
  if (outcome === "timeout") {
    console.error(
      `[choco-pi-subagents] Background agents still running after ${maxWaitMs} ms; exiting without their completion. Set ${PRINT_WAIT_ENV} to change the limit.`,
    );
  }
}

function quiesceSession(rt: SubagentsRuntime, mainCompaction: MainCompaction): void {
  rt.state.activeMentionCloneGeneration = undefined;
  mainCompaction.bind(undefined);
  rt.state.programStatus?.dispose();
  rt.state.programStatus = undefined;
  rt.state.revivalGeneration++;
  rt.agentReloader.invalidate();
  if (rt.state.revivalTimer !== undefined) clearTimeout(rt.state.revivalTimer);
  rt.state.revivalTimer = undefined;
  rt.revival.revivalTrackers.clear();
}

function releaseSessionHandles(rt: SubagentsRuntime): void {
  rt.background.removeHookContinuationListener();
  rt.state.unregisterPreferencesProvider?.();
  rt.state.unregisterPreferencesProvider = undefined;
  rt.state.messageNotificationUnsubscribe?.();
  rt.state.messageNotificationUnsubscribe = undefined;
  rt.state.rpcHandle?.unsubSpawn();
  rt.state.rpcHandle?.unsubStop();
  rt.state.rpcHandle?.unsubPing();
  rt.state.rpcHandle = undefined;
  rt.state.currentCtx = undefined;
  rt.backgroundWork.dispose();
  rt.stopControl.unsubscribeStopControl();
  rt.state.activeRootSessionId = undefined;
  if (rt.registry.ownsManagerRegistry && publishedManagerEntry() === rt.registry.registryEntry) {
    unpublishManagerEntry();
  }
}

async function settleSessionWork(rt: SubagentsRuntime, suspend: boolean): Promise<void> {
  rt.scheduling.stopScheduler();
  if (suspend) rt.workflowRuntime.workflowManager.suspendAll();
  rt.workflowRuntime.workflowManager.dispose();
  rt.workflowRuntime.workflowAdmissions.clear();
  if (suspend) {
    rt.core.manager.flushJournal();
    await rt.core.manager.suspendAll();
  } else {
    rt.core.manager.abortAll();
  }
  rt.notifications.groupJoin.dispose();
  rt.notifications.clearNudges();
  rt.views.sideConversations.dispose();
  rt.views.focus.dispose();
  rt.views.fleet.dispose();
  rt.core.manager.dispose(suspend ? { suspend: true } : undefined);
}

async function shutdownSession(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  mainCompaction: MainCompaction,
): Promise<void> {
  quiesceSession(rt, mainCompaction);
  const suspend = rt.state.journalActive;
  rt.state.journalActive = false;
  const pendingKeys = rt.notifications.notificationGate.shutdown();
  if (pendingKeys.length > 0) {
    pi.appendEntry("subagent-notification-pending", { keys: pendingKeys });
  }
  releaseSessionHandles(rt);
  await settleSessionWork(rt, suspend);
}

export function installSessionLifecycle(pi: ExtensionAPI, rt: SubagentsRuntime) {
  pi.on("session_before_switch", () => {
    rt.views.sideConversations.dismiss();
    rt.views.focus.unfocus();
    rt.scheduling.stopScheduler();
  });

  pi.on("agent_start", () => {
    rt.notifications.notificationGate.agentStart();
    rt.state.programStatus?.hold.rootRunStarted();
  });
  pi.on("agent_end", () => {
    rt.notifications.notificationGate.agentEnd();
  });
  pi.on("turn_end", () => {
    rt.notifications.notificationGate.turnEnd();
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    await waitForPrintSettle(rt, ctx);
  });

  const mainCompaction = createMainCompactionActivity();
  pi.on("session_before_compact", () => {
    mainCompaction.hostStarted();
  });
  pi.on("session_compact", () => {
    mainCompaction.hostEnded();
  });
  pi.on("session_compact_failed", () => {
    mainCompaction.hostEnded();
  });

  pi.on("session_shutdown", async () => {
    await shutdownSession(pi, rt, mainCompaction);
  });

  return { mainCompaction };
}
