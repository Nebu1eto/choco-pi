import type {
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  SessionUpdate,
  ContentBlock,
  ToolCallContent,
} from "@agentclientprotocol/sdk/unstable";
import type { PiRpcProcessLike, PiRpcExit, PiRpcEvent } from "../pi-rpc/process.ts";
import { type FileSlashCommand, expandSlashCommand } from "./slash-commands.ts";
import {
  type EditorToolPresentation,
  ToolPresentationTracker,
  type ToolPresentationResult,
} from "../translate/tool-presentation.ts";
import { TextBoundary } from "./text-boundary.ts";
import { BackgroundWork } from "./background-work.ts";
import { errorMessage, promiseFrom } from "../boundary.ts";
import {
  type PendingExtensionUi,
  BoundedRequestIdTombstones,
  ExtensionUiBridge,
} from "./session-extension-ui.ts";
import type {
  PiPromptImage,
  PiAssistantToolCall,
  PiAssistantMessageEvent,
  PiAutoRetryStartEvent,
  PiExtensionUiRequestEvent,
  PiLifecycleEvent,
  PiPromptDisposition,
  PiToolArguments,
  PiToolExecutionEndEvent,
  PiToolExecutionStartEvent,
  PiToolExecutionUpdateEvent,
  PiToolResult,
} from "../pi-rpc/protocol.ts";
import {
  type BashToolCallParams,
  bashToolCallUpdate,
  type BashOutputParams,
  bashOutputUpdate,
  streamedToolArguments,
  toToolCallLocations,
  boundedToolRawInput,
  toToolKind,
  toolCallMeta,
  getToolPath,
  getEditOldTexts,
  findUniqueLineNumber,
  type ToolCallUpdateNotification,
} from "./session-tool-calls.ts";
import { bashResultText, bashOutputDelta, isBashTool, bashExitCode } from "./translate/bash.ts";
import { maybeAuthRequiredError } from "./auth-required.ts";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { readFile } from "node:fs/promises";
import { toolResultToText } from "./translate/pi-tools.ts";
import { isFiniteNumber } from "../boundary.ts";
import {
  type PendingTurn,
  type QueuedTurn,
  settleTurn,
  type TurnSettlement,
} from "./session-turns.ts";

export { sanitizeExtensionUiText } from "./session-extension-ui.ts";

export type AcpConnection = {
  sessionUpdate(params: SessionNotification): Promise<void>;
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  unstable_createElicitation?(params: CreateElicitationRequest): Promise<CreateElicitationResponse>;
};

export type StopReason = "end_turn" | "cancelled" | "error";

const MAX_QUEUED_TURNS = 64;
const PI_EXIT_EMIT_DRAIN_MS = 100;
const ABORT_ANSWER_HOLD_MS = 10_000;

export class PiAcpSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers: McpServer[];

  private startupInfo: string | null = null;
  private startupInfoSent = false;

  readonly proc: PiRpcProcessLike;
  private readonly conn: AcpConnection;
  private readonly fileCommands: FileSlashCommand[];
  private unsubscribeProcExit: () => void = () => {};

  private cancelRequested = false;

  private pendingTurn: PendingTurn | null = null;
  private readonly turnQueue: QueuedTurn[] = [];
  private turnQueueClosedError: Error | null = null;
  private readonly currentToolCalls = new Map<string, "pending" | "in_progress">();

  private readonly fileSnapshots = new Map<string, FileSnapshot>();
  private readonly fileMutationToolCallIds = new Set<string>();
  private readonly bashToolCallIds = new Set<string>();
  private readonly bashOutputSnapshots = new Map<string, string>();
  private readonly toolPresentations = new ToolPresentationTracker();

  private lastEmit: Promise<void> = Promise.resolve();
  private readonly emitDrain = {
    abandoned: false,
    release: Promise.withResolvers<void>(),
  };
  private readonly textBoundary = new TextBoundary();
  private assistantMessageSeq = 0;
  private extensionUiGeneration = 0;
  private extensionUiActive = true;
  private readonly pendingExtensionUi = new Map<string, PendingExtensionUi>();
  private readonly extensionUiTaskState = { active: 0 };
  private readonly settledExtensionUi = new BoundedRequestIdTombstones();
  private readonly extensionUi: ExtensionUiBridge;
  private readonly idleMs: number | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly onSettled: (() => void) | undefined;
  private readonly onExit: ((session: PiAcpSession) => void) | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleGeneration = 0;
  private agentRunning = false;
  private unansweredAborts = 0;
  private piFollowUps: string[] = [];
  private clientPrompts = 0;
  private readonly backgroundWork = new BackgroundWork();

  constructor(opts: {
    sessionId: string;
    cwd: string;
    mcpServers: McpServer[];
    proc: PiRpcProcessLike;
    conn: AcpConnection;
    fileCommands?: FileSlashCommand[];
    idleMs?: number;
    onIdle?: () => void;
    onSettled?: () => void;
    onExit?: (session: PiAcpSession) => void;
  }) {
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.mcpServers = opts.mcpServers;
    this.proc = opts.proc;
    this.conn = opts.conn;
    this.fileCommands = opts.fileCommands ?? [];
    this.idleMs = opts.idleMs;
    this.onIdle = opts.onIdle;
    this.onSettled = opts.onSettled;
    this.onExit = opts.onExit;
    this.extensionUi = new ExtensionUiBridge({
      sessionId: this.sessionId,
      conn: this.conn,
      proc: this.proc,
      pendingExtensionUi: this.pendingExtensionUi,
      settledExtensionUi: this.settledExtensionUi,
      isActive: () => this.extensionUiActive,
      generation: () => this.extensionUiGeneration,
      emit: (update) => {
        this.emit(update);
      },
    });

    this.proc.onEvent((ev) => {
      this.handlePiEvent(ev);
    });
    this.unsubscribeProcExit =
      this.proc.onExit?.((exit) => {
        this.handlePiExit(exit);
      }) ?? (() => {});
    this.armIdleTimer();
  }

  activate(): void {
    this.cancelIdleTimer();
    this.armIdleTimer();
  }

  markIdle(): void {
    this.clientPrompts = Math.max(0, this.clientPrompts - 1);
    this.releaseIfSettled();
  }

  isBusy(): boolean {
    return (
      this.pendingTurn !== null ||
      this.turnQueue.length > 0 ||
      this.clientPrompts > 0 ||
      this.agentRunning ||
      this.backgroundWork.active
    );
  }

  hasExited(): boolean {
    return this.turnQueueClosedError !== null;
  }

  reap(): void {
    this.cancelIdleTimer();
    const proc = this.proc;
    void this.closeExtensionUi().finally(() => void proc.shutdown?.());
  }

  private cancelIdleTimer(): void {
    this.idleGeneration += 1;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private releaseIfSettled(): void {
    if (!this.extensionUiActive || this.isBusy()) return;
    this.armIdleTimer();
    this.onSettled?.();
  }

  private armIdleTimer(): void {
    if (
      this.idleMs === undefined ||
      this.onIdle === undefined ||
      !this.extensionUiActive ||
      this.isBusy()
    ) {
      return;
    }
    this.cancelIdleTimer();
    const generation = this.idleGeneration;
    const onIdle = this.onIdle;
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer || this.idleGeneration !== generation || this.isBusy()) {
        return;
      }
      this.idleTimer = null;
      onIdle();
    }, this.idleMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  setStartupInfo(text: string) {
    this.startupInfo = text;
    this.startupInfoSent = false;
  }

  sendStartupInfoIfPending(): void {
    if (this.startupInfoSent || !this.startupInfo) return;
    this.startupInfoSent = true;

    this.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: this.startupInfo },
    });
  }

  async prompt(message: string, images: PiPromptImage[] = []): Promise<StopReason> {
    this.activate();
    const expandedMessage = expandSlashCommand(message, this.fileCommands);

    const turnPromise = new Promise<StopReason>((resolve, reject) => {
      const queued: QueuedTurn = { message: expandedMessage, images, resolve, reject };
      if (this.turnQueueClosedError) {
        reject(this.turnQueueClosedError);
        return;
      }

      if (this.pendingTurn || this.agentRunning || this.unansweredAborts > 0) {
        if (this.turnQueue.length >= MAX_QUEUED_TURNS) {
          reject(
            new Error(
              `Pi ACP turn queue is full (maximum ${MAX_QUEUED_TURNS} queued prompts). Wait for a queued prompt to complete before sending another.`,
            ),
          );
          return;
        }
        this.turnQueue.push(queued);
        if (!this.pendingTurn) this.cancelRequested = false;

        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Queued message (position ${this.turnQueue.length}).`,
          },
        });

        this.emit({
          sessionUpdate: "session_info_update",
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } },
        });

        return;
      }

      this.startTurn(queued);
    });

    return turnPromise;
  }

  async cancel(): Promise<void> {
    this.cancelRequested = true;

    if (this.turnQueue.length) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length);
      for (const turn of queued) settleTurn(turn, { type: "resolve", reason: "cancelled" });

      this.emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Cleared queued prompts." },
      });
      this.emit({
        sessionUpdate: "session_info_update",
        _meta: { piAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) } },
      });
    }

    const turn = this.pendingTurn;
    const abort = this.sendAbort();
    if (turn && !turn.acknowledged) turn.preflightAbort = abort.catch(() => {});
    await abort;
  }

  private async sendAbort(): Promise<void> {
    let holding = true;
    this.unansweredAborts += 1;
    const release = (): void => {
      if (!holding) return;
      holding = false;
      clearTimeout(timer);
      this.unansweredAborts -= 1;
      this.startNextQueuedTurn();
    };
    const timer = setTimeout(release, ABORT_ANSWER_HOLD_MS);
    timer.unref?.();
    try {
      await this.proc.abort?.();
    } finally {
      release();
    }
  }

  beginClientPrompt(): void {
    this.clientPrompts += 1;
    this.cancelIdleTimer();
    this.textBoundary.reset();
  }

  async sendUpdate(update: SessionUpdate): Promise<void> {
    const drain = this.emitDrain;
    if (drain.abandoned) return;
    const conn = this.conn;
    const sessionId = this.sessionId;
    const prepared = this.textBoundary.apply(update);
    const delivery = this.lastEmit.then(() => {
      if (drain.abandoned) return undefined;
      return conn.sessionUpdate({ sessionId, update: prepared });
    });
    this.lastEmit = delivery.catch(() => {});
    await delivery;
  }

  closeExtensionUi(): Promise<void> {
    return promiseFrom(() => {
      this.closeExtensionUiNow();
    });
  }

  private closeExtensionUiNow(): void {
    this.cancelIdleTimer();
    if (!this.extensionUiActive) return;
    this.extensionUiActive = false;
    this.extensionUiGeneration += 1;
    const pending = [...this.pendingExtensionUi.entries()];
    this.pendingExtensionUi.clear();
    const proc = this.proc;
    for (const [id, entry] of pending) {
      this.settledExtensionUi.add(id);
      clearTimeout(entry.timer);
      entry.release();
      try {
        void proc.sendExtensionUiResponse?.({ id, cancelled: true }).catch(() => {});
      } catch {}
    }
  }

  private emit(update: SessionUpdate, source?: string): void {
    const drain = this.emitDrain;
    if (drain.abandoned) return;
    const conn = this.conn;
    const sessionId = this.sessionId;
    const prepared = this.textBoundary.apply(update, source);
    this.lastEmit = this.lastEmit
      .then(() => {
        if (drain.abandoned) return undefined;
        return conn.sessionUpdate({ sessionId, update: prepared });
      })
      .catch(() => {});
  }

  private emitWhenReady(kind: ToolCallStart["kind"], pending: Promise<SessionUpdate>): void {
    const drain = this.emitDrain;
    if (drain.abandoned) return;
    if (kind === "tool_call") this.textBoundary.reset();
    const conn = this.conn;
    const sessionId = this.sessionId;
    this.lastEmit = this.lastEmit
      .then(async () => {
        const update = await pending;
        if (drain.abandoned) return undefined;
        return conn.sessionUpdate({ sessionId, update });
      })
      .catch(() => {});
  }

  private async flushEmits(): Promise<void> {
    const emits = this.lastEmit;
    const released = this.emitDrain.release.promise;
    await Promise.race([emits, released]);
  }

  private emitBashToolCall(params: BashToolCallParams): void {
    this.bashToolCallIds.add(params.toolCallId);
    this.emit(bashToolCallUpdate(params, this.cwd));
  }

  private emitBashOutputUpdate(params: BashOutputParams): void {
    const text = params.textOverride ?? bashResultText(params.result);
    const previous = this.bashOutputSnapshots.get(params.toolCallId) ?? "";
    const delta = bashOutputDelta(previous, text);
    this.bashOutputSnapshots.set(params.toolCallId, text);
    this.emit(bashOutputUpdate(params, delta));
  }

  private cleanupToolCall(toolCallId: string): void {
    this.currentToolCalls.delete(toolCallId);
    this.fileSnapshots.delete(toolCallId);
    this.fileMutationToolCallIds.delete(toolCallId);
    this.bashToolCallIds.delete(toolCallId);
    this.bashOutputSnapshots.delete(toolCallId);
  }

  private settlePendingTurn(
    settlement: TurnSettlement,
    options: { startNext?: boolean } = {},
  ): void {
    const pending = this.pendingTurn;
    if (!pending || pending.settling) return;
    pending.settling = true;
    void this.flushEmits().finally(() => {
      if (this.pendingTurn !== pending || !pending.settling) return;
      this.pendingTurn = null;
      settleTurn(pending, settlement);

      if (options.startNext && this.startNextQueuedTurn()) return;

      this.emit({
        sessionUpdate: "session_info_update",
        _meta: {
          piAcp: { queueDepth: this.turnQueue.length, running: this.turnQueue.length > 0 },
        },
      });
      this.releaseIfSettled();
    });
  }

  private startNextQueuedTurn(): boolean {
    if (this.pendingTurn || this.agentRunning || this.unansweredAborts > 0) return false;
    const next = this.turnQueue.shift();
    if (!next) return false;
    this.emitAgentNotice(`Starting queued message. (${this.turnQueue.length} remaining)`);
    this.startTurn(next);
    return true;
  }

  private handlePiExit(exit: PiRpcExit): void {
    this.cancelIdleTimer();
    const unsubscribe = this.unsubscribeProcExit;
    this.unsubscribeProcExit = () => {};
    unsubscribe();

    const exited = new Error(`pi process exited (code=${exit.code}, signal=${exit.signal})`);
    this.turnQueueClosedError = exited;
    const reason: StopReason = this.cancelRequested ? "cancelled" : "error";
    const drain = this.emitDrain;
    const emits = this.lastEmit;
    const timer = setTimeout(() => {
      drain.abandoned = true;
      drain.release.resolve();
    }, PI_EXIT_EMIT_DRAIN_MS);
    this.settlePendingTurn({ type: "resolve", reason });
    const queuedSettled = this.failQueuedTurns(exited);
    void Promise.all([emits, queuedSettled]).then(() => {
      clearTimeout(timer);
    });
    void this.closeExtensionUi();
    this.onExit?.(this);
  }

  private async failQueuedTurns(exited: Error): Promise<void> {
    const queued = this.turnQueue.splice(0, this.turnQueue.length);
    if (queued.length === 0) return;
    await this.flushEmits();
    this.emitAgentNotice(`${exited.message}. Queued prompts were not sent.`);
    await this.flushEmits();
    for (const turn of queued) settleTurn(turn, { type: "resolve", reason: "error" });
  }

  private startTurn(t: QueuedTurn): void {
    this.cancelRequested = false;
    const turn: PendingTurn = {
      resolve: t.resolve,
      reject: t.reject,
      settling: false,
      acknowledged: false,
    };
    this.pendingTurn = turn;
    const ownsTurn = (): boolean => this.pendingTurn === turn && !turn.settling;
    const acknowledge = (disposition?: PiPromptDisposition): void => {
      turn.acknowledged = true;
      if (!disposition || turn.disposition) return;
      turn.disposition = disposition;
      if (disposition === "queued") turn.queuedText = this.piFollowUps.at(-1);
    };

    this.emit({
      sessionUpdate: "session_info_update",
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } },
    });

    this.proc.prompt(t.message, t.images, { onResponseFrame: acknowledge }).then(
      (disposition) => {
        acknowledge(disposition);
        if (disposition === "started") {
          void turn.preflightAbort?.then(() => {
            if (ownsTurn()) this.abortCancelledRun();
          });
        }
        if (disposition !== "handled" || !ownsTurn()) return;
        const reason: StopReason = this.cancelRequested ? "cancelled" : "end_turn";
        this.settlePendingTurn({ type: "resolve", reason }, { startNext: true });
      },
      (cause: unknown) => {
        acknowledge();
        if (!ownsTurn()) return;
        const authErr = this.cancelRequested ? null : maybeAuthRequiredError(cause);
        let settlement: TurnSettlement;
        if (authErr) {
          settlement = { type: "reject", error: authErr };
        } else {
          const reason: StopReason = this.cancelRequested ? "cancelled" : "error";
          if (reason === "error") this.emitAgentNotice(errorMessage(cause));
          settlement = { type: "resolve", reason };
        }
        this.settlePendingTurn(settlement, { startNext: true });
      },
    );
  }

  private handleStreamedToolCall(toolCall: PiAssistantToolCall | undefined): void {
    const toolCallId = toolCall?.id ?? "";
    const toolName = toolCall?.name ?? "tool";
    if (!toolCallId) return;

    const rawInput = streamedToolArguments(toolCall);
    const normalized = this.toolPresentations.start({
      toolCallId,
      toolName,
      args: rawInput,
      cwd: this.cwd,
    });
    const locations = normalized.presentation.locations ?? toToolCallLocations(rawInput, this.cwd);
    const boundedInput = boundedToolRawInput(rawInput);
    const existingStatus = this.currentToolCalls.get(toolCallId);
    const status = existingStatus ?? "pending";

    if (isBashTool(toolName)) {
      if (!existingStatus) this.currentToolCalls.set(toolCallId, "pending");
      this.emitBashToolCall({
        sessionUpdate: existingStatus ? "tool_call_update" : "tool_call",
        toolCallId,
        toolName,
        args: rawInput,
        status,
        locations,
        includeTerminal: !existingStatus,
        presentation: normalized.presentation,
      });
      return;
    }

    if (!existingStatus) {
      this.currentToolCalls.set(toolCallId, "pending");
      this.emit({
        sessionUpdate: "tool_call",
        toolCallId,
        title: normalized.presentation.title ?? toolName,
        kind: toToolKind(toolName),
        status,
        locations,
        rawInput: boundedInput.rawInput,
        _meta: toolCallMeta(normalized.presentation, boundedInput),
      });
      return;
    }

    this.emit({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      locations,
      rawInput: boundedInput.rawInput,
      _meta: toolCallMeta(normalized.presentation, boundedInput),
    });
  }

  private handleAssistantMessageEvent(ame: PiAssistantMessageEvent | undefined): void {
    if (ame === undefined) return;
    const source = `assistant:${this.assistantMessageSeq}`;

    if (ame.type === "text_delta") {
      this.emit(
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ame.delta } satisfies ContentBlock,
        },
        source,
      );
      return;
    }

    if (ame.type === "thinking_delta") {
      this.emit(
        {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: ame.delta } satisfies ContentBlock,
        },
        source,
      );
      return;
    }

    if (
      ame.type === "toolcall_start" ||
      ame.type === "toolcall_delta" ||
      ame.type === "toolcall_end"
    ) {
      this.handleStreamedToolCall(ame.toolCall);
    }
  }

  private handlePiEvent(ev: PiRpcEvent): void {
    this.trackBackgroundWork(ev);
    if (isToolExecutionEvent(ev)) {
      this.handleToolExecutionEvent(ev);
      return;
    }
    if (isLifecycleEvent(ev)) {
      this.handleLifecycleEvent(ev);
      return;
    }
    switch (ev.type) {
      case "message_update":
        this.handleAssistantMessageEvent(ev.assistantMessageEvent);
        return;
      case "extension_ui_request":
        this.trackExtensionUiRequest(ev);
        return;
      case "auto_retry_start":
        this.emitAgentNotice(formatAutoRetryMessage(ev));
        return;
      case "unknown_event":
        if (ev.eventType === "message_start" || ev.eventType === "message_end") {
          this.assistantMessageSeq += 1;
        }
        return;
      case "agent_end":
        return;
      case "queue_update":
        this.handleQueueUpdate(ev.followUp);
        return;
      case "response":
        return;
      default:
        return;
    }
  }

  private handleLifecycleEvent(ev: PiLifecycleEvent): void {
    switch (ev.type) {
      case "auto_retry_end":
        this.emitAgentNotice("Retry finished, resuming.");
        return;
      case "auto_compaction_start":
        this.emitAgentNotice("Context nearing limit, running automatic compaction...");
        return;
      case "auto_compaction_end":
        this.emitAgentNotice(
          "Automatic compaction finished; context was summarized to continue the session.",
        );
        return;
      case "agent_settled":
        this.agentRunning = false;
        this.handleAgentSettled(ev.aborted === true);
        this.startNextQueuedTurn();
        this.releaseIfSettled();
        return;
      case "agent_start":
        this.agentRunning = true;
        this.cancelIdleTimer();
        return;
      case "turn_end":
        return;
    }
  }

  private handleToolExecutionEvent(ev: ToolExecutionEvent): void {
    switch (ev.type) {
      case "tool_execution_start":
        this.handleToolExecutionStart(ev);
        return;
      case "tool_execution_update":
        this.handleToolExecutionUpdate(ev);
        return;
      case "tool_execution_end":
        this.handleToolExecutionEnd(ev);
        return;
    }
  }

  private emitAgentNotice(text: string): void {
    this.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text } satisfies ContentBlock,
    });
  }

  private handleAgentSettled(aborted: boolean): void {
    const turn = this.pendingTurn;
    if (turn && !turn.acknowledged) return;
    if (aborted && turn && !turn.settling && this.isStillQueuedInPi(turn)) {
      this.emitAgentNotice(
        "Pi stopped before reading your message. The message is still in Pi's queue, and Pi will read it during its next run.",
      );
    }
    const reason: StopReason = this.cancelRequested ? "cancelled" : "end_turn";
    this.settlePendingTurn({ type: "resolve", reason }, { startNext: true });
  }

  private handleQueueUpdate(followUps: string[]): void {
    const text = this.pendingTurn?.settling === false ? this.pendingTurn.queuedText : undefined;
    const wasQueued = text !== undefined && this.piFollowUps.includes(text);
    this.piFollowUps = followUps;
    if (this.cancelRequested && wasQueued && !followUps.includes(text)) this.abortCancelledRun();
  }

  private abortCancelledRun(): void {
    void this.sendAbort().catch(() => {});
  }

  private isStillQueuedInPi(turn: PendingTurn): boolean {
    if (turn.disposition !== "queued") return false;
    return turn.queuedText === undefined || this.piFollowUps.includes(turn.queuedText);
  }

  private trackBackgroundWork(ev: PiRpcEvent): void {
    const wasActive = this.backgroundWork.active;
    this.backgroundWork.observe(ev);
    const active = this.backgroundWork.active;
    if (active === wasActive) return;
    if (active) this.cancelIdleTimer();
    else this.releaseIfSettled();
  }

  private trackExtensionUiRequest(ev: PiExtensionUiRequestEvent): void {
    const taskState = this.extensionUiTaskState;
    const task = this.extensionUi.handleExtensionUiRequest(ev);
    taskState.active += 1;
    void task.then(
      () => {
        taskState.active -= 1;
      },
      () => {
        taskState.active -= 1;
      },
    );
  }

  private handleToolExecutionStart(ev: PiToolExecutionStartEvent): void {
    const toolCallId = ev.toolCallId ?? crypto.randomUUID();
    const toolName = ev.toolName ?? "tool";
    const args = ev.args;
    const normalized = this.toolPresentations.start({
      toolCallId,
      toolName,
      args,
      cwd: this.cwd,
    });
    if (isBashTool(toolName)) {
      this.startBashToolCall(toolCallId, toolName, args, normalized.presentation);
      return;
    }

    const snapshot =
      toolName === "edit" || toolName === "write"
        ? this.snapshotFileMutation(toolCallId, args)
        : undefined;
    const fallbackLocations =
      normalized.presentation.locations ?? toToolCallLocations(args, this.cwd);
    const start = this.beginToolCall(toolCallId, toolName, args, normalized.presentation);
    if (!snapshot) {
      this.emit(start.build(fallbackLocations));
      return;
    }
    const cwd = this.cwd;
    const located = snapshot.oldText.then((oldText) => {
      const line =
        toolName === "edit" && oldText !== null ? firstUniqueEditLine(oldText, args) : undefined;
      return line === undefined ? fallbackLocations : toToolCallLocations(args, cwd, line);
    });
    this.emitWhenReady(start.kind, located.then(start.build));
  }

  private startBashToolCall(
    toolCallId: string,
    toolName: string,
    args: PiToolArguments | undefined,
    presentation: EditorToolPresentation,
  ): void {
    const locations = presentation.locations ?? toToolCallLocations(args, this.cwd);
    const existingStatus = this.currentToolCalls.get(toolCallId);
    this.currentToolCalls.set(toolCallId, "in_progress");
    this.emitBashToolCall({
      sessionUpdate: existingStatus ? "tool_call_update" : "tool_call",
      toolCallId,
      toolName,
      args,
      status: "in_progress",
      locations,
      includeTerminal: !existingStatus,
      presentation,
    });
  }

  private snapshotFileMutation(
    toolCallId: string,
    args: PiToolArguments | undefined,
  ): FileSnapshot | undefined {
    this.fileMutationToolCallIds.add(toolCallId);
    const path = getToolPath(args);
    if (!path) return undefined;
    const absolutePath = isAbsolute(path) ? path : resolvePath(this.cwd, path);
    const snapshot = { path, absolutePath, oldText: readTextOrNull(absolutePath) };
    this.fileSnapshots.set(toolCallId, snapshot);
    return snapshot;
  }

  private beginToolCall(
    toolCallId: string,
    toolName: string,
    args: PiToolArguments | undefined,
    presentation: EditorToolPresentation,
  ): ToolCallStart {
    const boundedInput = boundedToolRawInput(args);
    const alreadySurfaced = this.currentToolCalls.has(toolCallId);
    this.currentToolCalls.set(toolCallId, "in_progress");
    const rawInput = boundedInput.rawInput;
    const meta = toolCallMeta(presentation, boundedInput);
    if (alreadySurfaced) {
      return {
        kind: "tool_call_update",
        build: (locations) => ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          locations,
          rawInput,
          _meta: meta,
        }),
      };
    }
    return {
      kind: "tool_call",
      build: (locations) => ({
        sessionUpdate: "tool_call",
        toolCallId,
        title: presentation.title ?? toolName,
        kind: toToolKind(toolName),
        status: "in_progress",
        locations,
        rawInput,
        _meta: meta,
      }),
    };
  }

  private handleToolExecutionUpdate(ev: PiToolExecutionUpdateEvent): void {
    const toolCallId = ev.toolCallId ?? "";
    if (!toolCallId) return;

    const partial = ev.partialResult;
    let normalized = this.toolPresentations.update({ toolCallId, result: partial });
    if (!normalized && this.toolPresentations.isTerminal(toolCallId)) return;
    if (normalized?.text === undefined) {
      normalized =
        this.toolPresentations.update({
          toolCallId,
          result: toolResultToText(partial),
        }) ?? normalized;
    }
    if (this.bashToolCallIds.has(toolCallId)) {
      this.emitBashOutputUpdate({
        toolCallId,
        status: "in_progress",
        result: partial,
        textOverride: normalized?.text,
        presentation: normalized?.presentation,
      });
      return;
    }
    this.emitToolProgress(toolCallId, partial, normalized);
  }

  private emitToolProgress(
    toolCallId: string,
    partial: PiToolResult | undefined,
    normalized: ToolPresentationResult | undefined,
  ): void {
    const isFileMutation = this.fileMutationToolCallIds.has(toolCallId);
    const text = isFileMutation ? "" : (normalized?.text ?? toolResultToText(partial));
    const update: ToolCallUpdateNotification = {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      content: text
        ? ([{ type: "content", content: { type: "text", text } }] satisfies ToolCallContent[])
        : undefined,
      _meta: normalized ? { editorToolPresentation: normalized.presentation } : undefined,
    };
    if (!isFileMutation) update.rawOutput = partial;
    this.emit(update);
  }

  private handleToolExecutionEnd(ev: PiToolExecutionEndEvent): void {
    const toolCallId = ev.toolCallId ?? "";
    if (!toolCallId) return;

    const result = ev.result;
    const isError = ev.isError ?? false;
    if (this.toolPresentations.isTerminal(toolCallId)) return;
    this.toolPresentations.update({ toolCallId, result: toolResultToText(result) });
    const normalized = this.toolPresentations.end({ toolCallId, result, isError });
    this.emitToolEnd(toolCallId, result, isError, normalized);
    this.cleanupToolCall(toolCallId);
  }

  private emitToolEnd(
    toolCallId: string,
    result: PiToolResult | undefined,
    isError: boolean,
    normalized: ToolPresentationResult | undefined,
  ): void {
    const presentationDiffs = isError ? undefined : normalized?.presentation.diffs?.slice(0, 256);
    if (presentationDiffs?.length) {
      this.emit({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: presentationDiffs.map(({ path, oldText, newText }) => ({
          type: "diff" as const,
          path,
          oldText,
          newText,
        })),
        locations: normalized?.presentation.locations,
        _meta: { editorToolPresentation: normalized?.presentation },
      });
      return;
    }
    if (this.bashToolCallIds.has(toolCallId)) {
      this.finishBashToolCall(toolCallId, result, isError, normalized);
      return;
    }
    this.emitToolResult(toolCallId, result, isError, normalized);
  }

  private finishBashToolCall(
    toolCallId: string,
    result: PiToolResult | undefined,
    isError: boolean,
    normalized: ToolPresentationResult | undefined,
  ): void {
    if (normalized?.presentation.terminal) {
      normalized.presentation.terminal.exitCode = bashExitCode(result, isError);
    }
    this.emitBashOutputUpdate({
      toolCallId,
      status: isError ? "failed" : "completed",
      result,
      textOverride: normalized?.text,
      isError,
      presentation: normalized?.presentation,
      locations: normalized?.presentation.locations,
    });
  }

  private emitToolResult(
    toolCallId: string,
    result: PiToolResult | undefined,
    isError: boolean,
    normalized: ToolPresentationResult | undefined,
  ): void {
    const outcome = { toolCallId, result, isError, normalized };
    const snapshot = isError ? undefined : this.fileSnapshots.get(toolCallId);
    if (!snapshot) {
      this.emit(toolResultUpdate(outcome, undefined));
      return;
    }
    const update = realizedFileDiff(snapshot).then((diff) => toolResultUpdate(outcome, diff));
    this.emitWhenReady("tool_call_update", update);
  }
}

type FileSnapshot = {
  path: string;
  absolutePath: string;
  oldText: Promise<string | null>;
};

type ToolCallLocations = ReturnType<typeof toToolCallLocations>;

type ToolCallStart = {
  kind: "tool_call" | "tool_call_update";
  build: (locations: ToolCallLocations) => SessionUpdate;
};

type ToolOutcome = {
  toolCallId: string;
  result: PiToolResult | undefined;
  isError: boolean;
  normalized: ToolPresentationResult | undefined;
};

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function realizedFileDiff(snapshot: FileSnapshot): Promise<ToolCallContent[] | undefined> {
  const oldText = await snapshot.oldText;
  const newText = await readTextOrNull(snapshot.absolutePath);
  if (newText === null) return undefined;
  if (oldText !== null && newText === oldText) return undefined;
  return [{ type: "diff", path: snapshot.path, oldText, newText }];
}

function toolResultUpdate(
  { toolCallId, result, isError, normalized }: ToolOutcome,
  diff: ToolCallContent[] | undefined,
): ToolCallUpdateNotification {
  const text = toolResultToText(result);
  const content =
    diff ??
    (text
      ? ([{ type: "content", content: { type: "text", text } }] satisfies ToolCallContent[])
      : undefined);
  const update: ToolCallUpdateNotification = {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: isError ? "failed" : "completed",
    content,
    locations: normalized?.presentation.locations,
    _meta: normalized ? { editorToolPresentation: normalized.presentation } : undefined,
  };
  if (!diff) update.rawOutput = result;
  return update;
}

type ToolExecutionEvent =
  | PiToolExecutionStartEvent
  | PiToolExecutionUpdateEvent
  | PiToolExecutionEndEvent;

function isToolExecutionEvent(ev: PiRpcEvent): ev is ToolExecutionEvent {
  return (
    ev.type === "tool_execution_start" ||
    ev.type === "tool_execution_update" ||
    ev.type === "tool_execution_end"
  );
}

const LIFECYCLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "auto_retry_end",
  "auto_compaction_start",
  "auto_compaction_end",
  "agent_start",
  "turn_end",
  "agent_settled",
]);

function isLifecycleEvent(ev: PiRpcEvent): ev is PiLifecycleEvent {
  return LIFECYCLE_EVENT_TYPES.has(ev.type);
}

function firstUniqueEditLine(text: string, args: PiToolArguments | undefined): number | undefined {
  for (const needle of getEditOldTexts(args)) {
    const line = findUniqueLineNumber(text, needle);
    if (line !== undefined) return line;
  }
  return undefined;
}

function formatAutoRetryMessage(ev: PiAutoRetryStartEvent): string {
  const attempt = ev.attempt;
  const maxAttempts = ev.maxAttempts;
  const delayMs = ev.delayMs;

  if (!isFiniteNumber(attempt) || !isFiniteNumber(maxAttempts) || !isFiniteNumber(delayMs)) {
    return "Retrying...";
  }

  let delaySeconds = Math.round(delayMs / 1000);
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1;

  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`;
}
