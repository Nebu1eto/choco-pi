import {
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { createScratchWarner, loadScratchGrants, scratchEnv } from "@choco-pi/shared/scratch-path";
import { int, obj, opt, type Static, str } from "@earendil-works/pi-schema";

import { inChildSessionContext } from "../../choco-pi-subagents/src/child-context.ts";
import { isRegisteredChildSession } from "./child-session.ts";
import { hostParams } from "./schema-bridge.ts";
import { ShellNotificationGate } from "./notification-gate.ts";
import {
  printWaitLimitMs,
  PRINT_WAIT_ENV,
  waitForBackgroundSettle,
} from "@choco-pi/shared/print-settle-wait";
import { ShellManager } from "./shell-manager.ts";
import {
  isStopShellsRequest,
  mayTriggerTurn,
  readStopState,
  STOP_CONTROL_REPORT_CHANNEL,
  STOP_CONTROL_STOP_SHELLS_CHANNEL,
  type StopReport,
  type StopShellsRequest,
} from "@choco-pi/shared/stop-control";
import type {
  ShellChangeEvent,
  ShellResult,
  ShellTimerScheduler,
  StopShellResult,
} from "./shell-manager.ts";
import { isStaleContextError, STALE_CONTEXT_ERROR_PREFIX } from "@choco-pi/shared/lifecycle";
import { isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { deleteGlobalSlot, readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import {
  lifecycleKindForChange,
  SHELL_LIFECYCLE_CHANNELS,
  shellLifecyclePayload,
  type ShellLifecycleKind,
  type ShellLifecyclePayload,
} from "./lifecycle-events.ts";
import { viewCompletion, viewList, viewRead, viewShell } from "./tool-view.ts";
import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  registerBackgroundWorkParticipant,
} from "@choco-pi/shared/background-work";
import { createShellsBackgroundWorkParticipant } from "./background-work.ts";
import {
  SHELL_REMINDER_INTERVAL_ENV,
  SHELL_REMINDER_TYPE,
  ShellReminderSchedule,
  shellReminderIntervalMs,
} from "./shell-reminder.ts";
import {
  boundGroupedTails,
  buildCompletionDetails,
  buildReminderDetails,
  renderShellCompletion,
  renderShellReminder,
  SHELL_NOTIFICATION_TYPE,
  type ShellCompletionDetails,
  shellReminderContent,
  type ShellReminderDetails,
} from "./shell-notifications.ts";
import { openShellsOverlay, type ShellsUICtx } from "./ui/shells-overlay.ts";
import { createShellSectionProvider, findShellSectionHost } from "./ui/shell-section.ts";
import type { ShellSectionRegistration } from "../../choco-pi-subagents/src/ui/shell-section-contract.ts";

export const MANAGER_KEY = Symbol.for("choco-pi-shells:manager");

const SHELL_START_REFUSED =
  "shell_start refused: the user stopped this session's work (/stop). Ask the user to run /resume-work.";
const SHELLS_COMMAND_USAGE = "Usage: /shells [list | read <id> | stop <id>]";

export interface ShellsExtensionOptions {
  reminderIntervalMs?: number;
  now?: () => number;
  scheduleTimer?: ShellTimerScheduler;
}

export interface ProcessRegistry {
  current(): ShellManager | undefined;
  install(manager: ShellManager): void;
  clear(): void;
}

const SHELL_MANAGER_METHODS = [
  "onChange",
  "pendingCompletions",
  "hasRunning",
  "isCompletionAcknowledged",
  "acknowledgeCompletion",
  "start",
  "read",
  "stop",
  "list",
  "toolCallIdOf",
  "cleanupOwner",
  "dispose",
] as const;

function isShellManager(value: RuntimeValue): value is ShellManager {
  return (
    isRuntimeRecord(value) &&
    SHELL_MANAGER_METHODS.every((method) => value[method] instanceof Function)
  );
}

export const PROCESS_SHELL_MANAGER_SLOT: ProcessRegistry = {
  current() {
    const manager = readGlobalSlot(MANAGER_KEY);
    return isShellManager(manager) ? manager : undefined;
  },
  install(manager) {
    writeGlobalSlot(MANAGER_KEY, manager);
  },
  clear() {
    deleteGlobalSlot(MANAGER_KEY);
  },
};

function viewedResult<Result>(value: Result, view: RuntimeValue) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(view, null, 2) ?? "null",
      },
    ],
    details: value,
  };
}

function jsonResult<Result>(value: Result) {
  return viewedResult(value, value);
}

const startSchema = obj(
  {
    command: str({
      minLength: 1,
      description:
        "Long-running shell command to run in the background. Leave stdout and stderr unredirected: the manager captures both for shell_read and the Shells viewer, and output redirected to a file is invisible there. Use `| tee file` when a file copy is also needed.",
    }),
    cwd: opt(
      str({
        minLength: 1,
        description: "Working directory; relative paths resolve from the calling session cwd.",
      }),
    ),
    name: opt(str({ minLength: 1, description: "Optional display name." })),
  },
  { open: false },
);

const readSchema = obj(
  {
    shell_id: str({ minLength: 1, description: "Managed shell identifier." }),
    stdout_offset: opt(
      int({
        minimum: 0,
        description: "Absolute stdout byte cursor returned as stdout.next_offset by a prior read.",
      }),
    ),
    stderr_offset: opt(
      int({
        minimum: 0,
        description: "Absolute stderr byte cursor returned as stderr.next_offset by a prior read.",
      }),
    ),
    max_bytes: opt(
      int({
        minimum: 1,
        maximum: 262_144,
        description: "Maximum bytes returned from each stream.",
      }),
    ),
  },
  { open: false },
);

const stopSchema = obj(
  {
    shell_id: str({ minLength: 1, description: "Managed shell identifier to stop." }),
  },
  { open: false },
);

const listSchema = obj({}, { open: false });

function validReminderInterval(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

type StartShellParams = Static<typeof startSchema>;
type ReadShellParams = Static<typeof readSchema>;
type StopShellParams = Static<typeof stopSchema>;
type ShellSectionProvider = ReturnType<typeof createShellSectionProvider>;

interface ShellRequester {
  requesterId: string;
  isAdmin: boolean;
}

interface ShellsCommandRequest extends ShellRequester {
  ctx: ExtensionCommandContext;
  shellId: string | undefined;
}

function emitStopReport(pi: ExtensionAPI, report: StopReport): void {
  try {
    pi.events.emit(STOP_CONTROL_REPORT_CHANNEL, report);
  } catch (error) {
    if (isStaleContextError(error)) return;
    queueMicrotask(() => {
      throw error;
    });
  }
}

function stopFailures(
  targets: readonly string[],
  results: readonly PromiseSettledResult<StopShellResult>[],
): string[] {
  const failures: string[] = [];
  results.forEach((result, index) => {
    const shellId = targets[index];
    if (result.status === "rejected") {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      failures.push(`${shellId}: ${reason}`);
    } else if (result.value.error !== undefined) {
      failures.push(`${shellId}: ${result.value.error}`);
    }
  });
  return failures;
}

function stopSettlementReport(requestId: string, failures: readonly string[]): StopReport {
  if (failures.length === 0) return { requestId, participant: "shells", phase: "settled" };
  return {
    requestId,
    participant: "shells",
    phase: "failed",
    detail: `shell stop failed: ${failures.join("; ")}`,
  };
}

function prettyJson(value: RuntimeValue): string {
  return JSON.stringify(value, null, 2) ?? "null";
}

function registerNotificationRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<ShellCompletionDetails>(
    SHELL_NOTIFICATION_TYPE,
    (message, _options, theme) =>
      message.details ? new Text(renderShellCompletion(message.details, theme), 0, 0) : undefined,
  );

  pi.registerMessageRenderer<ShellReminderDetails>(
    SHELL_REMINDER_TYPE,
    (message, _options, theme) =>
      message.details ? new Text(renderShellReminder(message.details, theme), 0, 0) : undefined,
  );
}

export class ShellsActivation {
  private readonly pi: ExtensionAPI;
  private readonly registry: ProcessRegistry;
  private readonly loadedInChildContext: boolean;
  private isChildActivation: boolean;
  private readonly manager: ShellManager;
  private shellSectionProvider: ShellSectionProvider | undefined;
  private shellSectionRegistration: ShellSectionRegistration | undefined;
  private rootSessionId: string | undefined;
  private rootUI: ShellsUICtx | undefined;
  private currentSessionId: string | undefined;
  private shuttingDown = false;
  private readonly shellStartEpochs = new Map<string, number>();
  private unsubscribeStopShells: (() => void) | undefined;
  private completionDeliveries = 0;
  private readonly reminderNow: () => number;
  private reminderOwner: string | undefined;
  private unregisterBackgroundWork: (() => void) | undefined;
  private readonly backgroundWorkParticipant: ReturnType<
    typeof createShellsBackgroundWorkParticipant
  >;
  private readonly notificationGate: ShellNotificationGate;
  private readonly unsubscribeCompletions: () => void;
  private lifecycleEventsActive = true;
  private readonly unsubscribeLifecycle: () => void;
  private readonly reminders: ShellReminderSchedule;
  private readonly unsubscribeReminders: () => void;
  private scratchGrants: Promise<string[]> | undefined;
  private readonly scratchWarner: ReturnType<typeof createScratchWarner>;
  private shutdownHandled = false;

  constructor(pi: ExtensionAPI, options: ShellsExtensionOptions, registry: ProcessRegistry) {
    this.pi = pi;
    this.loadedInChildContext = inChildSessionContext();
    this.isChildActivation = this.loadedInChildContext;
    this.registry = registry;
    this.manager = ShellsActivation.adoptManager(registry);
    this.reminderNow = options.now ?? Date.now;
    this.backgroundWorkParticipant = createShellsBackgroundWorkParticipant(() =>
      registry.current(),
    );
    this.notificationGate = new ShellNotificationGate({
      manager: this.manager,
      flush: (completed) => {
        this.flushCompletions(completed);
      },
      appendEntry: (type, data) => {
        pi.appendEntry(type, data);
      },
      delivered: (shells) => {
        for (const ownerId of new Set(shells.map((shell) => shell.ownerId))) {
          this.emitBackgroundWorkChanged(ownerId);
        }
      },
    });
    this.unsubscribeCompletions = this.manager.onChange((event) => {
      this.enqueueCompletion(event);
    });
    this.unsubscribeLifecycle = this.manager.onChange((event) => {
      this.forwardLifecycleChange(event);
    });
    this.reminders = new ShellReminderSchedule({
      intervalMs:
        validReminderInterval(options.reminderIntervalMs) ??
        shellReminderIntervalMs(process.env[SHELL_REMINDER_INTERVAL_ENV]),
      now: this.reminderNow,
      scheduleTimer: options.scheduleTimer,
      remind: (shellId) => this.sendReminder(shellId),
    });
    this.unsubscribeReminders = this.manager.onChange((event) => {
      this.trackReminder(event);
    });
    this.scratchWarner = createScratchWarner({
      grants: () => (this.scratchGrants ??= loadScratchGrants()),
    });
  }

  private static adoptManager(registry: ProcessRegistry): ShellManager {
    const existing = registry.current();
    if (existing) return existing;
    const created = new ShellManager();
    registry.install(created);
    return created;
  }

  register(): void {
    const pi = this.pi;
    registerNotificationRenderers(pi);
    pi.on("session_start", (_event, ctx) => {
      this.handleSessionStart(ctx);
    });
    pi.on("agent_start", () => {
      this.notificationGate.agentStart();
    });
    pi.on("agent_end", () => {
      this.notificationGate.agentEnd();
    });
    pi.on("turn_end", () => {
      this.notificationGate.turnEnd();
    });
    pi.on("agent_before_settle", async (_event, ctx) => {
      await this.waitForPrintSettle(ctx);
    });
    if (!this.loadedInChildContext) {
      pi.on("tool_execution_start", (_event, ctx) => {
        this.handleToolExecutionStart(ctx);
      });
    }
    pi.registerTool(shellStartTool(this));
    pi.registerTool(shellReadTool(this));
    pi.registerTool(shellStopTool(this));
    pi.registerTool(shellListTool(this));
    pi.registerCommand("shells", {
      description: "List, read, or stop managed shells",
      handler: (args, ctx) => this.runShellsCommand(args, ctx),
    });
    pi.on("session_shutdown", async (event, ctx) => {
      await this.handleShutdown(event, ctx);
    });
  }

  private isChildSession(sessionId: string): boolean {
    if (!this.isChildActivation && isRegisteredChildSession(sessionId)) {
      this.isChildActivation = true;
    }
    return this.isChildActivation;
  }

  private requesterFor(ctx: ExtensionContext): ShellRequester {
    const requesterId = ctx.sessionManager.getSessionId();
    return { requesterId, isAdmin: !this.isChildSession(ctx.sessionManager.getSessionId()) };
  }

  private isCurrentOwner(ownerId: string): boolean {
    return this.currentSessionId !== undefined && ownerId === this.currentSessionId;
  }

  private startEpochOf(shellId: string, stopRoot: string): number {
    return this.shellStartEpochs.get(shellId) ?? readStopState(stopRoot).epoch;
  }

  private completionMayTriggerTurn(completed: readonly ShellResult[]): boolean {
    const stopRoot = this.isChildActivation ? undefined : this.currentSessionId;
    if (stopRoot === undefined) return true;
    return completed.every((shell) =>
      mayTriggerTurn(stopRoot, this.startEpochOf(shell.shellId, stopRoot)),
    );
  }

  private flushCompletions(completed: ShellResult[]): void {
    if (this.shuttingDown) {
      throw new Error(STALE_CONTEXT_ERROR_PREFIX);
    }
    if (completed.length === 0) return;
    const shells = completed.map((shell) => buildCompletionDetails(this.manager, shell));
    if (shells.length === 0) return;
    boundGroupedTails(shells);
    const details: ShellCompletionDetails = { shells };
    const triggerTurn = this.completionMayTriggerTurn(completed);
    for (const shell of completed) this.shellStartEpochs.delete(shell.shellId);
    try {
      this.pi.sendMessage<ShellCompletionDetails>(
        {
          customType: SHELL_NOTIFICATION_TYPE,
          content: `<shell-completion>${JSON.stringify(viewCompletion(details))}</shell-completion>\nUse shell_read with the reported cursors (pass stdout.next_offset as stdout_offset and stderr.next_offset as stderr_offset) only when more output is needed.`,
          display: true,
          details,
        },
        { deliverAs: "steer", triggerTurn },
      );
      this.completionDeliveries += 1;
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
      this.shuttingDown = true;
      throw error;
    }
  }

  private enqueueCompletion(event: ShellChangeEvent): void {
    if (event.type !== "end" || this.shuttingDown || !this.isCurrentOwner(event.shell.ownerId)) {
      return;
    }
    this.notificationGate.enqueue(event.shell);
  }

  private emitWhileAttached(
    channel: string,
    payload: ShellLifecyclePayload | { rootSessionId: string },
  ): void {
    if (!this.lifecycleEventsActive) return;
    try {
      this.pi.events.emit(channel, payload);
    } catch (error) {
      if (isStaleContextError(error)) {
        this.detachLifecycle();
        return;
      }
      queueMicrotask(() => {
        throw error;
      });
    }
  }

  private emitLifecycle(kind: ShellLifecycleKind, payload: ShellLifecyclePayload): void {
    this.emitWhileAttached(SHELL_LIFECYCLE_CHANNELS[kind], payload);
  }

  private emitBackgroundWorkChanged(rootSessionId: string): void {
    this.emitWhileAttached(BACKGROUND_WORK_CHANGED_CHANNEL, { rootSessionId });
  }

  private forwardLifecycleChange(event: ShellChangeEvent): void {
    if (!this.lifecycleEventsActive || !this.isCurrentOwner(event.shell.ownerId)) return;
    const kind = lifecycleKindForChange(event);
    if (kind === undefined) return;
    this.emitLifecycle(
      kind,
      shellLifecyclePayload(event.shell, this.manager.toolCallIdOf(event.shell.shellId)),
    );
    this.emitBackgroundWorkChanged(event.shell.ownerId);
  }

  private detachLifecycle(): void {
    this.lifecycleEventsActive = false;
    this.unsubscribeLifecycle();
  }

  private reminderDetails(ownerId: string, shellId: string): ShellReminderDetails | undefined {
    try {
      return buildReminderDetails(this.manager, ownerId, shellId, this.reminderNow());
    } catch {
      return undefined;
    }
  }

  private reminderMayTriggerTurn(ownerId: string, shellId: string): boolean {
    if (this.isChildActivation) return true;
    return mayTriggerTurn(ownerId, this.startEpochOf(shellId, ownerId));
  }

  private sendReminder(shellId: string): boolean {
    const ownerId = this.reminderOwner;
    if (this.shuttingDown || ownerId === undefined) return false;
    const details = this.reminderDetails(ownerId, shellId);
    if (details === undefined) return false;
    const triggerTurn = this.reminderMayTriggerTurn(ownerId, shellId);
    try {
      this.pi.sendMessage<ShellReminderDetails>(
        {
          customType: SHELL_REMINDER_TYPE,
          content: shellReminderContent(details),
          display: true,
          details,
        },
        { deliverAs: "steer", triggerTurn },
      );
    } catch (error) {
      if (error instanceof Error && isStaleContextError(error)) {
        this.shuttingDown = true;
        this.reminders.stop();
        return false;
      }
      console.error("[choco-pi-shells] Shell reminder delivery failed", error);
    }
    return true;
  }

  private trackReminder(event: ShellChangeEvent): void {
    const owner = this.reminderOwner;
    if (this.shuttingDown || owner === undefined || event.shell.ownerId !== owner) return;
    if (event.type === "start" && event.shell.state === "running") {
      this.reminders.arm(event.shell.shellId, event.shell.startedAt);
      return;
    }
    if (event.type === "end") this.reminders.disarm(event.shell.shellId);
  }

  private runningShellsOf(ownerId: string): ShellResult[] {
    return this.manager
      .list({ requesterId: ownerId, isAdmin: false })
      .shells.filter((shell) => shell.state === "running");
  }

  private syncReminders(ownerId: string, force: boolean): void {
    if (this.shuttingDown || (!force && this.reminderOwner === ownerId)) return;
    this.reminders.clear();
    this.reminderOwner = ownerId;
    for (const shell of this.runningShellsOf(ownerId)) {
      this.reminders.arm(shell.shellId, shell.startedAt);
    }
  }

  private emitLostForOwner(ownerId: string | undefined): void {
    if (ownerId === undefined) return;
    for (const shell of this.runningShellsOf(ownerId)) {
      this.emitLifecycle(
        "lost",
        shellLifecyclePayload(shell, this.manager.toolCallIdOf(shell.shellId)),
      );
    }
  }

  private releaseShellSection(): void {
    this.shellSectionRegistration?.unregister();
    this.shellSectionProvider?.dispose();
    this.shellSectionRegistration = undefined;
    this.shellSectionProvider = undefined;
  }

  private shellSectionFor(sessionId: string): ShellSectionProvider {
    if (this.shellSectionProvider && this.rootSessionId === sessionId) {
      return this.shellSectionProvider;
    }
    this.releaseShellSection();
    this.rootSessionId = sessionId;
    this.shellSectionProvider = createShellSectionProvider({
      manager: this.manager,
      rootSessionId: sessionId,
    });
    return this.shellSectionProvider;
  }

  private bindRootUI(ui: ShellsUICtx, sessionId: string): void {
    if (this.isChildActivation) return;
    this.rootUI = ui;
    const provider = this.shellSectionFor(sessionId);
    if (this.shellSectionRegistration) return;
    const host = findShellSectionHost();
    if (host) this.shellSectionRegistration = host.registerShellSection(provider);
  }

  private handleStopShells(payload: StopShellsRequest): void {
    const requesterId = this.currentSessionId;
    if (this.shuttingDown || this.isChildActivation || requesterId === undefined) return;
    if (payload.rootSessionId !== requesterId) return;
    const requestId = payload.requestId;
    const targets = [...new Set(payload.ownerSessionIds)].flatMap((ownerId) =>
      this.runningShellsOf(ownerId).map((shell) => shell.shellId),
    );
    const stops = targets.map((shellId) =>
      this.manager.stop({ requesterId, isAdmin: true, shellId }),
    );
    emitStopReport(this.pi, {
      requestId,
      participant: "shells",
      phase: "acknowledged",
      counts: { shells: targets.length },
    });
    void Promise.allSettled(stops).then((results) => {
      emitStopReport(this.pi, stopSettlementReport(requestId, stopFailures(targets, results)));
    });
  }

  private subscribeStopShells(): void {
    if (this.isChildActivation || this.unsubscribeStopShells !== undefined) return;
    this.unsubscribeStopShells = this.pi.events.on(STOP_CONTROL_STOP_SHELLS_CHANNEL, (data) => {
      if (isStopShellsRequest(data)) this.handleStopShells(data);
    });
  }

  private handleSessionStart(ctx: ExtensionContext): void {
    this.scratchGrants = undefined;
    this.scratchWarner.reset();
    const sessionId = ctx.sessionManager.getSessionId();
    this.currentSessionId = sessionId;
    this.isChildSession(sessionId);
    this.subscribeStopShells();
    this.notificationGate.sessionStart(sessionId, ctx.sessionManager.getEntries());
    if (!this.isChildActivation) {
      this.unregisterBackgroundWork ??= registerBackgroundWorkParticipant(
        this.backgroundWorkParticipant,
      );
    }
    this.syncReminders(sessionId, true);
    if (!this.isChildActivation && ctx.hasUI) this.bindRootUI(ctx.ui, sessionId);
  }

  private async waitForPrintSettle(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "print" && ctx.mode !== "json") return;
    const ownerId = this.currentSessionId;
    if (ownerId === undefined || this.isChildSession(ownerId)) return;
    const maxWaitMs = printWaitLimitMs(process.env[PRINT_WAIT_ENV]);
    const outcome = await waitForBackgroundSettle({
      isBusy: () => this.manager.hasRunning(ownerId) || this.notificationGate.hasPending(),
      deliveries: () => this.completionDeliveries,
      isCancelled: () =>
        this.shuttingDown || this.currentSessionId !== ownerId || readStopState(ownerId).closed,
      maxWaitMs,
    });
    if (outcome === "timeout") {
      console.error(
        `[choco-pi-shells] Background shells still running after ${maxWaitMs} ms; exiting without their completion. Set ${PRINT_WAIT_ENV} to change the limit.`,
      );
    }
  }

  private resumeOwnerDelivery(ownerId: string): void {
    this.notificationGate.activateOwner(ownerId);
    this.syncReminders(ownerId, false);
  }

  private handleToolExecutionStart(ctx: ExtensionContext): void {
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.isChildSession(sessionId)) return;
    this.currentSessionId = sessionId;
    this.resumeOwnerDelivery(sessionId);
    if (!ctx.hasUI) return;
    this.bindRootUI(ctx.ui, sessionId);
  }

  async startShell(toolCallId: string, params: StartShellParams, ctx: ExtensionContext) {
    try {
      const ownerId = ctx.sessionManager.getSessionId();
      this.currentSessionId = ownerId;
      this.isChildSession(ownerId);
      this.resumeOwnerDelivery(ownerId);
      const startState = this.isChildActivation ? undefined : readStopState(ownerId);
      if (startState?.closed === true) return jsonResult({ error: SHELL_START_REFUSED });
      const cwd = resolve(ctx.cwd, params.cwd ?? ".");
      const started = this.manager.start({
        ownerId,
        command: params.command,
        cwd,
        name: params.name,
        toolCallId,
        env: scratchEnv(ownerId),
      });
      if (startState !== undefined) this.shellStartEpochs.set(started.shellId, startState.epoch);
      const warnings = await this.scratchWarner.check({
        sessionId: ownerId,
        toolName: "shell_start",
        cwd,
        destinations: [{ path: cwd, directory: true }],
      });
      return viewedResult(
        warnings.length === 0 ? started : { ...started, warnings },
        warnings.length === 0 ? viewShell(started) : { ...viewShell(started), warnings },
      );
    } catch (error) {
      return jsonResult({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  readShell(params: ReadShellParams, ctx: ExtensionContext) {
    try {
      const result = this.manager.read({
        ...this.requesterFor(ctx),
        shellId: params.shell_id,
        stdoutOffset: params.stdout_offset,
        stderrOffset: params.stderr_offset,
        maxBytes: params.max_bytes,
      });
      return viewedResult(result, viewRead(result));
    } catch (error) {
      return jsonResult({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  async stopShell(params: StopShellParams, ctx: ExtensionContext) {
    try {
      const result = await this.manager.stop({
        ...this.requesterFor(ctx),
        shellId: params.shell_id,
      });
      return viewedResult(result, viewShell(result));
    } catch (error) {
      return jsonResult({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  listShells(ctx: ExtensionContext) {
    try {
      const result = this.manager.list(this.requesterFor(ctx));
      return viewedResult(result, viewList(result));
    } catch (error) {
      return jsonResult({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async listShellsCommand(request: ShellsCommandRequest): Promise<void> {
    const { ctx, requesterId, isAdmin } = request;
    if (!this.isChildActivation && ctx.mode === "tui") {
      this.bindRootUI(ctx.ui, requesterId);
      await openShellsOverlay(this.rootUI ?? ctx.ui, this.manager, requesterId);
      return;
    }
    const result = this.manager.list({ requesterId, isAdmin });
    ctx.ui.notify(prettyJson(viewList(result)), "info");
  }

  private readShellCommand(request: ShellsCommandRequest): void {
    const { ctx, requesterId, isAdmin, shellId } = request;
    if (!shellId) {
      ctx.ui.notify("Usage: /shells read <id>", "warning");
      return;
    }
    const result = this.manager.read({ requesterId, isAdmin, shellId });
    ctx.ui.notify(prettyJson(viewRead(result)), "info");
  }

  private async stopShellCommand(request: ShellsCommandRequest): Promise<void> {
    const { ctx, requesterId, isAdmin, shellId } = request;
    if (!shellId) {
      ctx.ui.notify("Usage: /shells stop <id>", "warning");
      return;
    }
    const result = await this.manager.stop({ requesterId, isAdmin, shellId });
    if (this.shuttingDown) return;
    ctx.ui.notify(prettyJson(viewShell(result)), "info");
  }

  private async dispatchShellsCommand(
    action: string | undefined,
    request: ShellsCommandRequest,
  ): Promise<void> {
    if (!action || action === "list") {
      await this.listShellsCommand(request);
      return;
    }
    if (action === "read") {
      this.readShellCommand(request);
      return;
    }
    if (action === "stop") {
      await this.stopShellCommand(request);
      return;
    }
    request.ctx.ui.notify(SHELLS_COMMAND_USAGE, "warning");
  }

  private async runShellsCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const [action, shellId] = args.trim().split(/\s+/, 2);
    const requesterId = ctx.sessionManager.getSessionId();
    const isAdmin = !this.isChildSession(requesterId);
    try {
      await this.dispatchShellsCommand(action, { ctx, requesterId, isAdmin, shellId });
    } catch (error) {
      if (this.shuttingDown) return;
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }

  private stopDeliveries(): void {
    this.notificationGate.shutdown();
    this.shuttingDown = true;
    this.reminders.stop();
    this.unsubscribeReminders();
    this.reminderOwner = undefined;
    this.unsubscribeCompletions();
    this.unsubscribeStopShells?.();
    this.unsubscribeStopShells = undefined;
    this.shellStartEpochs.clear();
  }

  private async cleanupChildOwner(ownerId: string): Promise<void> {
    try {
      await this.manager.cleanupOwner(ownerId);
    } finally {
      this.detachLifecycle();
    }
  }

  private releaseRootUI(): void {
    this.releaseShellSection();
    this.rootUI = undefined;
    this.rootSessionId = undefined;
  }

  private async shutdownRoot(reason: SessionShutdownEvent["reason"]): Promise<void> {
    if (reason !== "quit") {
      if (reason !== "reload") this.emitLostForOwner(this.currentSessionId);
      this.detachLifecycle();
      return;
    }
    if (this.registry.current() !== this.manager) {
      this.detachLifecycle();
      return;
    }
    this.registry.clear();
    this.unregisterBackgroundWork?.();
    this.unregisterBackgroundWork = undefined;
    try {
      await this.manager.dispose();
    } finally {
      this.detachLifecycle();
    }
  }

  private async handleShutdown(event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> {
    if (this.shutdownHandled) return;
    this.shutdownHandled = true;
    this.stopDeliveries();
    const shutdownSessionId = this.currentSessionId ?? ctx.sessionManager.getSessionId();
    if (this.isChildSession(shutdownSessionId)) {
      await this.cleanupChildOwner(shutdownSessionId);
      return;
    }
    this.releaseRootUI();
    await this.shutdownRoot(event.reason);
  }
}

function shellStartTool(activation: ShellsActivation) {
  return defineTool({
    name: "shell_start",
    label: "Start shell",
    description:
      "Start a managed long-running background process. Exit is delivered as a shell-completion notification; do not poll. Keep stdout and stderr on the process (no `> file` redirection); the manager captures both and the Shells viewer shows them live.",
    promptSnippet: "Start a managed long-running background process.",
    parameters: hostParams(startSchema),
    execute: (toolCallId, params, _signal, _onUpdate, ctx) =>
      activation.startShell(toolCallId, params, ctx),
  });
}

function shellReadTool(activation: ShellsActivation) {
  return defineTool({
    name: "shell_read",
    label: "Read shell output",
    description: "Read managed process output from absolute byte cursors.",
    promptSnippet: "Read available output from a managed process.",
    parameters: hostParams(readSchema),
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) =>
      Promise.resolve(activation.readShell(params, ctx)),
  });
}

function shellStopTool(activation: ShellsActivation) {
  return defineTool({
    name: "shell_stop",
    label: "Stop shell",
    description: "Stop a managed shell process.",
    promptSnippet: "Stop a managed shell process.",
    parameters: hostParams(stopSchema),
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) => activation.stopShell(params, ctx),
  });
}

function shellListTool(activation: ShellsActivation) {
  return defineTool({
    name: "shell_list",
    label: "List shells",
    description: "List managed shell processes visible to this session.",
    promptSnippet: "List managed processes visible to this session.",
    parameters: hostParams(listSchema),
    execute: (_toolCallId, _params, _signal, _onUpdate, ctx) =>
      Promise.resolve(activation.listShells(ctx)),
  });
}
