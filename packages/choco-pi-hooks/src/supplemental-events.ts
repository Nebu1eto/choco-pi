import crypto from "node:crypto";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { HookEventName, JsonObject, MergedHookResult } from "./types.ts";
import { isStringValue, parseRuntimeRecord } from "./validation.ts";
import { toJsonValue } from "./json-boundary.ts";
import { rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export type HookDispatch = (
  event: HookEventName,
  ctx: ExtensionContext,
  extra?: JsonObject,
  signal?: AbortSignal,
) => Promise<MergedHookResult>;

interface SupplementalLifecycle {
  setContext(ctx: ExtensionContext): void;
  getContext(): ExtensionContext | undefined;
  captureGeneration(): number;
  isCurrentGeneration(token: number): boolean;
  getBackgroundTasks(): JsonObject[];
  dispose(): void;
}

export interface SupplementalOptions {
  isSubagentSession?: () => boolean;
}

function memoryType(filePath: string, cwd: string): string {
  if (filePath.includes(`${path.sep}ClaudeCode${path.sep}`)) return "Managed";
  const relative = path.relative(cwd, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "User";
  return path.basename(filePath).includes(".local.") ? "Local" : "Project";
}

function toolCalls(event: TurnEndEvent): JsonObject[] {
  return event.toolResults.map((result) => ({
    tool_name: result.toolName,
    tool_use_id: result.toolCallId,
    tool_response: toJsonValue(result.content),
  }));
}

type RuntimeRecord = NonNullable<ReturnType<typeof parseRuntimeRecord>>;

function optionalText(value: RuntimeValue): string | undefined {
  return isStringValue(value) ? value : undefined;
}

class SupplementalEvents implements SupplementalLifecycle {
  private readonly pi: ExtensionAPI;
  private readonly dispatch: HookDispatch;
  private readonly options: SupplementalOptions;
  private context: ExtensionContext | undefined;
  private readonly loadedInstructions = new Set<string>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly backgroundTasks = new Map<string, JsonObject>();
  private displayOriginal = "";
  private displayRendered = "";
  private displayPending = "";
  private displayIndex = 0;
  private displayMessageId = "";
  private displayTurnId: string = crypto.randomUUID();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private generation = 0;

  constructor(pi: ExtensionAPI, dispatch: HookDispatch, options: SupplementalOptions) {
    this.pi = pi;
    this.dispatch = dispatch;
    this.options = options;
  }

  private isSubagent(): boolean {
    return this.options.isSubagentSession?.() === true;
  }

  private runDetached(promise: Promise<unknown>): void {
    void promise.catch(rethrowUnlessStaleContext);
  }

  register(): void {
    const pi = this.pi;
    pi.on("agent_settled", (_event, ctx) => {
      this.onAgentSettled(ctx);
    });
    pi.on("input", () => {
      if (this.disposed) return;
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    });
    pi.registerMarkdownTransformer((markdown, renderContext) =>
      renderContext.messageType === "assistant" &&
      this.displayOriginal.length > 0 &&
      markdown === this.displayOriginal
        ? this.displayRendered
        : markdown,
    );
    pi.on("message_start", (event) => {
      if (this.disposed || event.message.role !== "assistant") return;
      this.resetDisplay();
    });
    pi.on("turn_start", () => {
      if (this.disposed) return;
      this.displayTurnId = crypto.randomUUID();
    });
    pi.on("turn_end", (event, ctx) => this.onTurnEnd(event, ctx));
    pi.on("before_agent_start", (event, ctx) => {
      this.onBeforeAgentStart(event.systemPromptOptions.contextFiles ?? [], ctx);
    });
    pi.on("message_update", (event, ctx) => this.onMessageUpdate(event.assistantMessageEvent, ctx));
    pi.on("message_end", async (event, ctx) => {
      if (this.disposed || this.isSubagent()) return;
      if (event.message.role !== "assistant") return;
      await this.flushDisplay(ctx);
    });
    this.unsubscribers.push(
      pi.events.on("subagents:started", (payload) => {
        this.onSubagentStarted(payload);
      }),
      pi.events.on("subagents:completed", (payload) => {
        this.onSubagentStopped(payload);
      }),
      pi.events.on("subagents:failed", (payload) => {
        this.onSubagentStopped(payload);
      }),
      pi.events.on("choco-pi-hooks:instructions-loaded", (payload) => {
        this.onInstructionsLoaded(payload);
      }),
    );
  }

  private onAgentSettled(ctx: ExtensionContext): void {
    if (this.disposed) return;
    this.context = ctx;
    if (this.isSubagent()) return;
    const generationToken = this.generation;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.isCurrentGeneration(generationToken)) return;
      if (this.backgroundTasks.size) return;
      this.runDetached(
        this.dispatch("Notification", ctx, {
          notification_type: "idle_prompt",
          message: "Claude is waiting for your input",
        }),
      );
    }, 60_000);
    this.idleTimer.unref?.();
  }

  private resetDisplay(): void {
    this.displayOriginal = "";
    this.displayRendered = "";
    this.displayPending = "";
    this.displayIndex = 0;
    this.displayMessageId = crypto.randomUUID();
  }

  private async onTurnEnd(event: TurnEndEvent, ctx: ExtensionContext): Promise<void> {
    if (this.disposed) return;
    this.context = ctx;
    if (!event.toolResults.length) return;
    const generationToken = this.generation;
    const hasUI = ctx.hasUI;
    const ui = ctx.ui;
    const result = await this.dispatch("PostToolBatch", ctx, { tool_calls: toolCalls(event) });
    if (!this.isCurrentGeneration(generationToken)) return;
    if (result.blocked || !result.continue) {
      if (hasUI && result.reason) ui.notify(result.reason, "warning");
      ctx.abort();
      return;
    }
    if (result.additionalContext.length)
      this.pi.sendMessage(
        {
          customType: "choco-pi-hooks",
          content: result.additionalContext.join("\n"),
          display: false,
        },
        { deliverAs: "steer" },
      );
  }

  private onBeforeAgentStart(
    contextFiles: ReadonlyArray<{ path: string }>,
    ctx: ExtensionContext,
  ): void {
    if (this.disposed) return;
    this.context = ctx;
    const generationToken = this.generation;
    const cwd = ctx.cwd;
    const files = contextFiles.filter((file) => !this.loadedInstructions.has(file.path));
    for (const file of files) this.loadedInstructions.add(file.path);
    this.runDetached(this.announceInstructionFiles(files, ctx, cwd, generationToken));
  }

  private async announceInstructionFiles(
    files: ReadonlyArray<{ path: string }>,
    ctx: ExtensionContext,
    cwd: string,
    generationToken: number,
  ): Promise<void> {
    for (const file of files) {
      await this.dispatch("InstructionsLoaded", ctx, {
        file_path: file.path,
        memory_type: memoryType(file.path, cwd),
        load_reason: "session_start",
      });
      if (!this.isCurrentGeneration(generationToken)) return;
    }
  }

  private async displayBatch(ctx: ExtensionContext, delta: string, final: boolean): Promise<void> {
    const generationToken = this.generation;
    const result = await this.dispatch("MessageDisplay", ctx, {
      turn_id: this.displayTurnId,
      message_id: this.displayMessageId,
      index: this.displayIndex++,
      final,
      delta,
    });
    if (!this.isCurrentGeneration(generationToken)) return;
    this.displayOriginal += delta;
    this.displayRendered += result.displayContent ?? delta;
  }

  private async onMessageUpdate(
    assistantMessageEvent: RuntimeValue,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (this.disposed || this.isSubagent()) return;
    this.context = ctx;
    const streamEvent = parseRuntimeRecord(assistantMessageEvent);
    if (streamEvent?.type !== "text_delta" || !isStringValue(streamEvent.delta)) return;
    this.displayPending += streamEvent.delta;
    const cut = this.displayPending.lastIndexOf("\n");
    if (cut < 0) return;
    const batch = this.displayPending.slice(0, cut + 1);
    this.displayPending = this.displayPending.slice(cut + 1);
    await this.displayBatch(ctx, batch, false);
  }

  private async flushDisplay(ctx: ExtensionContext): Promise<void> {
    this.context = ctx;
    if (this.displayIndex === 0 && !this.displayPending) return;
    const rest = this.displayPending;
    this.displayPending = "";
    await this.displayBatch(ctx, rest, true);
  }

  private onSubagentStarted(payload: RuntimeValue): void {
    const ctx = this.context;
    const data = parseRuntimeRecord(payload);
    if (!ctx || !data) return;
    const id = optionalText(data.id);
    if (id)
      this.backgroundTasks.set(id, {
        id,
        type: "subagent",
        status: "running",
        description: isStringValue(data.description) ? data.description : "",
        agent_type: optionalText(data.type),
      });
  }

  private onSubagentStopped(payload: RuntimeValue): void {
    const ctx = this.context;
    const generationToken = this.generation;
    const data = parseRuntimeRecord(payload);
    if (!ctx || !data) return;
    const agentId = optionalText(data.id);
    if (agentId) this.backgroundTasks.delete(agentId);
    const workflowId = optionalText(data.workflowId);
    if (!workflowId) return;
    this.runDetached(this.notifyWorkflowTeammateIdle(ctx, data, workflowId, generationToken));
  }

  private async notifyWorkflowTeammateIdle(
    ctx: ExtensionContext,
    data: RuntimeRecord,
    workflowId: string,
    generationToken: number,
  ): Promise<void> {
    const agentId = optionalText(data.id);
    const idle = await this.dispatch("TeammateIdle", ctx, {
      teammate_name: agentId,
      team_name: workflowId,
    });
    if (!this.isCurrentGeneration(generationToken)) return;
    let completion: MergedHookResult | undefined;
    const workflowStep = optionalText(data.workflowStepId);
    if (workflowStep)
      completion = await this.dispatch("TaskCompleted", ctx, {
        task_id: workflowStep,
        task_subject: isStringValue(data.description) ? data.description : workflowStep,
        teammate_name: agentId,
        team_name: workflowId,
      });
    if (!this.isCurrentGeneration(generationToken)) return;
    const blocked = [idle, completion].find((result) => result?.blocked);
    if (blocked?.reason && agentId)
      this.pi.events.emit("choco-pi-hooks:subagent-continue", {
        id: agentId,
        reason: blocked.reason,
      });
  }

  private onInstructionsLoaded(payload: RuntimeValue): void {
    const ctx = this.context;
    const data = parseRuntimeRecord(payload);
    const filePath = optionalText(data?.filePath);
    if (!ctx || !data || !filePath || this.loadedInstructions.has(filePath)) return;
    this.loadedInstructions.add(filePath);
    this.runDetached(
      this.dispatch("InstructionsLoaded", ctx, {
        file_path: filePath,
        memory_type: isStringValue(data.memoryType) ? data.memoryType : "Project",
        load_reason: isStringValue(data.loadReason) ? data.loadReason : "nested_traversal",
        trigger_file_path: optionalText(data.triggerFilePath),
        parent_file_path: optionalText(data.parentFilePath),
      }),
    );
  }

  setContext(ctx: ExtensionContext): void {
    if (this.disposed) return;
    this.context = ctx;
  }

  getContext(): ExtensionContext | undefined {
    return this.context;
  }

  captureGeneration(): number {
    return this.generation;
  }

  isCurrentGeneration(token: number): boolean {
    return !this.disposed && this.generation === token;
  }

  getBackgroundTasks(): JsonObject[] {
    return [...this.backgroundTasks.values()];
  }

  dispose(): void {
    if (this.disposed) return;
    this.generation += 1;
    this.disposed = true;
    this.context = undefined;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
  }
}

export function registerSupplementalEvents(
  pi: ExtensionAPI,
  dispatch: HookDispatch,
  options: SupplementalOptions = {},
): SupplementalLifecycle {
  const events = new SupplementalEvents(pi, dispatch, options);
  events.register();
  return events;
}
