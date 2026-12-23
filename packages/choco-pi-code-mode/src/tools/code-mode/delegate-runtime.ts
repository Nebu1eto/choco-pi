import type { BoundaryRecord, BoundaryValue } from "../boundary.ts";
import { CATALOG_TOOL_NAME } from "./catalog-tool-name.ts";
import { runCustomTool } from "./custom-tool-runner.ts";
import { isCustomToolDefinition, type DelegateRequestMessage } from "./host-protocol.ts";
import { CodeModeModelCalls, MODELS_TOOL_NAME } from "./model-globals.ts";
import { runCodeModeToolObservers, runCodeModeToolPreflight } from "./nested-tool-preflight.ts";
import { STORE_BRIDGE_TOOL_NAME } from "./session-store.ts";
import { authoredToolLabel, codeModeNameForToolIdentity } from "./tool-identity.ts";
import { CodeModeTraceStore } from "./trace-store.ts";
import { toolResultFromValue, truncateTraceText } from "./trace-values.ts";
import type {
  CodeModeToolDefinition,
  RuntimeResponse,
  RuntimeToolTrace,
  ToolExecutionContext,
} from "./types.ts";

const MAX_TRACE_ERROR_CHARS = 16_384;
const MAX_NOTIFICATION_CHARS = 16_384;
const MAX_NOTIFICATIONS_PER_CELL = 100;

interface DelegateController {
  cellId?: string | undefined;
  controller: AbortController;
}

type SendMessage = (message: BoundaryValue) => void;

interface ToolCompletion {
  readonly cellId: string;
  readonly toolName: string;
  readonly input: BoundaryValue;
  readonly context: ToolExecutionContext;
  readonly trace: RuntimeToolTrace;
}

export class CodeModeDelegateRuntime {
  private readonly traceRuntimeGeneration = crypto.randomUUID();
  private readonly cellContexts = new Map<string, ToolExecutionContext>();
  private readonly cellTools = new Map<string, Map<string, CodeModeToolDefinition>>();
  private readonly controllers = new Map<string, DelegateController>();
  private readonly notifications = new Map<string, string[]>();
  private readonly traces = new CodeModeTraceStore();
  private readonly models = new CodeModeModelCalls();
  private readonly cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly send: SendMessage;

  constructor(send: SendMessage) {
    this.send = send;
  }

  bindCell(
    cellId: string,
    context: ToolExecutionContext,
    tools?: Map<string, CodeModeToolDefinition>,
  ): void {
    this.cellContexts.set(cellId, context);
    if (tools) this.cellTools.set(cellId, tools);
  }

  updateCellContext(cellId: string, context: ToolExecutionContext): void {
    if (this.cellContexts.has(cellId)) this.cellContexts.set(cellId, context);
  }

  closeCell(cellId: string): void {
    this.cellContexts.delete(cellId);
    this.cellTools.delete(cellId);
    const previous = this.cleanupTimers.get(cellId);
    if (previous) clearTimeout(previous);
    this.cleanupTimers.set(
      cellId,
      setTimeout(() => {
        this.cleanupTimers.delete(cellId);
        this.notifications.delete(cellId);
        this.traces.delete(cellId);
        this.models.delete(cellId);
      }, 1_000),
    );
  }

  clear(): void {
    for (const { controller } of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.cellContexts.clear();
    this.cellTools.clear();
    this.traces.clear();
    this.models.clear();
    this.notifications.clear();
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer);
    this.cleanupTimers.clear();
  }

  cancel(id: number): void {
    const key = hostControllerKey(id);
    const pending = this.controllers.get(key);
    this.controllers.delete(key);
    pending?.controller.abort();
  }

  cancelCell(cellId: string): void {
    for (const [key, pending] of this.controllers) {
      if (pending.cellId !== cellId) continue;
      this.controllers.delete(key);
      pending.controller.abort();
    }
  }

  handleRequest(message: DelegateRequestMessage): void {
    const key = hostControllerKey(message.id);
    if (this.controllers.has(key))
      throw new Error(`Duplicate code-mode delegate request: ${message.id}`);
    const controller = new AbortController();
    const cellId =
      message.request.type === "notification/send"
        ? message.request.cellId
        : message.request.invocation.cell_id;
    this.controllers.set(key, { cellId, controller });
    void this.invoke(message, key, controller);
  }

  async invokeDirect(
    cellId: string,
    requestId: number,
    toolName: string,
    input: BoundaryValue,
  ): Promise<BoundaryValue> {
    const key = directControllerKey(cellId, requestId);
    if (this.controllers.has(key))
      throw new Error(`Duplicate code-mode delegate request: ${requestId}`);
    const controller = new AbortController();
    this.controllers.set(key, { cellId, controller });
    try {
      return await this.invokeTool(cellId, toolName, input, String(requestId), controller);
    } finally {
      this.controllers.delete(key);
    }
  }

  notifyDirect(cellId: string, value: string): void {
    const context = this.cellContexts.get(cellId);
    if (!context) throw new Error("Code-mode notification cell is unavailable");
    const notifications = this.notifications.get(cellId) ?? [];
    const text = value.slice(0, MAX_NOTIFICATION_CHARS);
    notifications.push(text);
    if (notifications.length > MAX_NOTIFICATIONS_PER_CELL)
      notifications.splice(0, notifications.length - MAX_NOTIFICATIONS_PER_CELL);
    this.notifications.set(cellId, notifications);
    context.onUpdate?.({
      content: [{ type: "text", text }],
      details: { cellId, notification: true },
    });
  }

  attach(response: RuntimeResponse): RuntimeResponse {
    const cleanupTimer = this.cleanupTimers.get(response.cellId);
    if (cleanupTimer) clearTimeout(cleanupTimer);
    this.cleanupTimers.delete(response.cellId);
    const notifications = this.notifications.get(response.cellId) ?? [];
    this.notifications.delete(response.cellId);
    const withTraces = this.traces.attach(this.models.attach(response));
    if (notifications.length === 0) return withTraces;
    return {
      ...withTraces,
      contentItems: [
        ...notifications.map((text) => ({ type: "input_text" as const, text })),
        ...withTraces.contentItems,
      ],
    };
  }

  private async invoke(
    message: DelegateRequestMessage,
    key: string,
    controller: AbortController,
  ): Promise<void> {
    const request = message.request;
    if (request.type === "notification/send") {
      this.handleNotification(message.id, key, request);
      return;
    }
    const invocation = request.invocation;
    const cellId = invocation.cell_id;
    const toolName = codeModeNameForToolIdentity(invocation.tool_name);
    const input = invocation.input;
    try {
      const result = await this.invokeTool(
        cellId,
        toolName,
        input,
        invocation.runtime_tool_call_id,
        controller,
      );
      this.respond(message.id, {
        status: "ok",
        value: { type: "tool/result", result },
      });
    } catch (error) {
      this.respond(message.id, {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.controllers.delete(key);
    }
  }

  private async invokeTool(
    cellId: string,
    toolName: string,
    input: BoundaryValue,
    traceId: string,
    controller: AbortController,
  ): Promise<BoundaryValue> {
    const tool = this.cellTools.get(cellId)?.get(toolName);
    const context = this.cellContexts.get(cellId);
    if (!tool) throw new Error(`Unknown custom tool: ${toolName}`);
    if (!context) throw new Error("Code-mode cell context is unavailable");
    if (tool.name === MODELS_TOOL_NAME)
      return this.invokeModels(cellId, context, input, traceId, controller);
    if (tool.name === CATALOG_TOOL_NAME && !isCustomToolDefinition(tool)) {
      return tool.invoke(input, context, controller.signal);
    }
    if (tool.name === STORE_BRIDGE_TOOL_NAME && !isCustomToolDefinition(tool)) {
      return tool.invoke(input, { ...context, toolCallId: cellId }, controller.signal);
    }
    return this.invokeTracedTool(cellId, tool, input, traceId, context, controller);
  }

  private async invokeTracedTool(
    cellId: string,
    tool: CodeModeToolDefinition,
    input: BoundaryValue,
    traceId: string,
    context: ToolExecutionContext,
    controller: AbortController,
  ): Promise<BoundaryValue> {
    const trace = this.traces.start(
      cellId,
      `${this.traceRuntimeGeneration}:${cellId}:${traceId}`,
      tool.name,
      input,
      authoredToolLabel(tool.name, tool.label),
    );
    const invocationContext = this.tracedContext(cellId, context, trace);
    try {
      const warnings = await runCodeModeToolPreflight(
        tool.name,
        input,
        invocationContext,
        controller.signal,
      );
      for (const warning of warnings) this.notifyDirect(cellId, warning);
      if (isCustomToolDefinition(tool)) this.traces.emitUpdate(cellId, context);
      controller.signal.throwIfAborted();
    } catch (error) {
      this.failTrace(
        cellId,
        context,
        trace,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
    const completion = { cellId, toolName: tool.name, input, context: invocationContext, trace };
    let result: BoundaryValue;
    try {
      result = isCustomToolDefinition(tool)
        ? await runCustomTool(tool, input, invocationContext.cwd, controller.signal)
        : await tool.invoke(input, invocationContext, controller.signal);
      trace.result ??= this.traces.captureResult(cellId, trace, toolResultFromValue(result));
      trace.status = "done";
      this.traces.emitUpdate(cellId, context);
    } catch (error) {
      this.failTrace(
        cellId,
        context,
        trace,
        error instanceof Error ? error.message : String(error),
      );
      await this.observeCompletion(completion, true, controller.signal);
      throw error;
    }
    await this.observeCompletion(completion, false, controller.signal);
    return result;
  }

  private tracedContext(
    cellId: string,
    context: ToolExecutionContext,
    trace: RuntimeToolTrace,
  ): ToolExecutionContext {
    return {
      ...context,
      toolCallId: trace.id,
      onUpdate: (update) => {
        trace.result = this.traces.captureResult(cellId, trace, update);
        this.traces.emitUpdate(cellId, context);
      },
      captureResult: (result) => {
        trace.result = this.traces.captureResult(cellId, trace, result);
        this.traces.emitUpdate(cellId, context);
      },
      refreshTrace: () => {
        this.traces.emitUpdate(cellId, context);
      },
    };
  }

  private failTrace(
    cellId: string,
    context: ToolExecutionContext,
    trace: RuntimeToolTrace,
    message: string,
  ): void {
    trace.status = "error";
    trace.error = truncateTraceText(message, MAX_TRACE_ERROR_CHARS);
    this.traces.emitUpdate(cellId, context);
  }

  private async observeCompletion(
    completion: ToolCompletion,
    isError: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const { cellId, toolName, input, context, trace } = completion;
    const failures = await runCodeModeToolObservers(
      { toolName, input, result: trace.result, isError },
      context,
      signal,
    );
    for (const failure of failures) {
      try {
        this.notifyDirect(cellId, failure);
      } catch {
        return;
      }
    }
  }

  private invokeModels(
    cellId: string,
    context: ToolExecutionContext,
    input: BoundaryValue,
    traceId: string,
    controller: AbortController,
  ): Promise<BoundaryValue> {
    const extensionContext = context.extensionContext;
    if (!extensionContext) throw new Error("models.* needs a Pi session");
    const catalog = extensionContext.modelRegistry;
    const sessionId = extensionContext.sessionManager.getSessionId();
    return this.models.invoke(
      cellId,
      catalog,
      sessionId,
      input,
      controller.signal,
      (name, model) => {
        const trace = this.traces.start(
          cellId,
          `${this.traceRuntimeGeneration}:${cellId}:${traceId}`,
          name,
          model,
        );
        this.traces.emitUpdate(cellId, context);
        return (outcome) => {
          trace.status = outcome.status === "ok" ? "done" : "error";
          if (outcome.status !== "ok")
            trace.error = truncateTraceText(outcome.error ?? outcome.status, MAX_TRACE_ERROR_CHARS);
          this.traces.emitUpdate(cellId, context);
        };
      },
    );
  }

  private handleNotification(
    id: number,
    key: string,
    request: Extract<DelegateRequestMessage["request"], { type: "notification/send" }>,
  ): void {
    const cellId = request.cellId;
    try {
      this.notifyDirect(cellId, request.text);
    } catch (error) {
      this.respond(id, {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      this.controllers.delete(key);
      return;
    }
    this.respond(id, {
      status: "ok",
      value: { type: "notification/delivered" },
    });
    this.controllers.delete(key);
  }

  private respond(id: number, result: BoundaryRecord): void {
    try {
      this.send({ type: "delegate/response", id, result });
    } catch (error) {
      try {
        this.send({
          type: "delegate/response",
          id,
          result: {
            status: "error",
            message: `Failed to serialize nested tool result: ${error instanceof Error ? error.message : String(error)}`,
          },
        });
      } catch {
        this.cancel(id);
      }
    }
  }
}

function hostControllerKey(id: number): string {
  return `host:${id}`;
}

function directControllerKey(cellId: string, requestId: number): string {
  return `direct:${cellId}:${requestId}`;
}
