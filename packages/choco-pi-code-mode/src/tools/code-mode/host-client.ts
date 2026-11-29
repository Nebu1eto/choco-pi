import { CodeModeHostCellOperations } from "./host-cell-operations.ts";
import { CodeModeHostDelegation } from "./host-delegation.ts";
import { abortError, cancelOperation, throwIfAborted, toError } from "./host-operation.ts";
import {
  DEFAULT_CODE_MODE_EXEC_YIELD_MS,
  executionCellId,
  parseExecSource,
  parseRuntimeResponse,
  toWireToolDefinition,
} from "./host-protocol.ts";
import { MAX_CODE_MODE_WAIT_MS } from "../exec/shell.ts";
import { CodeModeHostSession } from "./host-session.ts";
import { modelsGlobalPreamble, modelsToolDefinition } from "./model-globals.ts";
import { directToolYieldTime, scopeAllToolsToDeferredCustom } from "./tool-source.ts";
import type { CodeModeToolDefinition, RuntimeResponse, ToolExecutionContext } from "./types.ts";

export { scopeAllToolsToDeferredCustom } from "./tool-source.ts";

type HostClientOptions = {
  binary: string;
  tools: CodeModeToolDefinition[];
  shutdownGraceMs?: number | undefined;
};

export class CodeModeHostClient {
  private readonly tools: Map<string, CodeModeToolDefinition>;
  private readonly session: CodeModeHostSession;
  private readonly delegation: CodeModeHostDelegation;
  private readonly cells: CodeModeHostCellOperations;

  constructor(options: HostClientOptions) {
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]));
    let session: CodeModeHostSession;
    this.delegation = new CodeModeHostDelegation((message) => session.send(message));
    session = new CodeModeHostSession({
      binary: options.binary,
      shutdownGraceMs: options.shutdownGraceMs,
      onMessage: (message) => this.delegation.handleMessage(message),
      onFailure: () => this.delegation.clear(),
    });
    this.session = session;
    this.cells = new CodeModeHostCellOperations(session, this.delegation);
  }

  async start(): Promise<void> {
    return this.session.start();
  }

  async execute(
    source: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
    tools: CodeModeToolDefinition[] = [...this.tools.values()],
  ): Promise<RuntimeResponse> {
    throwIfAborted(signal);
    await this.start();
    throwIfAborted(signal);
    const { code, yieldTimeMs, maxOutputTokens } = parseExecSource(source);
    const effectiveYieldTimeMs = Math.min(
      MAX_CODE_MODE_WAIT_MS,
      directToolYieldTime(code, tools) ??
        yieldTimeMs ??
        context.defaultYieldTimeMs ??
        DEFAULT_CODE_MODE_EXEC_YIELD_MS,
    );
    const id = this.session.nextRequestId();
    const initial = this.session.expectInitial(id);
    void initial.catch(() => undefined);
    const cellTools = context.extensionContext ? [...tools, modelsToolDefinition()] : tools;
    const toolSet = new Map(cellTools.map((tool) => [tool.name, tool]));
    const scoped = scopeAllToolsToDeferredCustom(code, tools, context.extensionContext);
    const started = this.session.requestWithId(
      id,
      {
        method: "session/execute",
        sessionId: this.session.id,
        request: {
          tool_call_id: `exec-${id}`,
          enabled_tools: cellTools.map(toWireToolDefinition),
          source: context.extensionContext ? `${modelsGlobalPreamble()}${scoped}` : scoped,
          yield_time_ms: effectiveYieldTimeMs,
          max_output_tokens: maxOutputTokens,
        },
      },
      (value) => this.delegation.bindResponse(value, context, toolSet),
    );
    let cellId: string | undefined;
    const abort = () => {
      cancelOperation(this.session, id);
      if (cellId) void this.terminate(cellId, context).catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const startedValue = await started;
      cellId = executionCellId(startedValue);
      if (signal?.aborted) {
        abort();
        throw abortError();
      }
      return {
        ...this.delegation.attach(parseRuntimeResponse(await initial)),
        maxOutputTokens: maxOutputTokens ?? 10_000,
      };
    } catch (error) {
      this.session.rejectOperation(id, toError(error));
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async wait(
    cellId: string,
    yieldTimeMs: number,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    return this.cells.wait(cellId, yieldTimeMs, context, signal);
  }

  async terminate(
    cellId: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    return this.cells.terminate(cellId, context, signal);
  }

  async shutdown(): Promise<void> {
    return this.session.shutdown();
  }
}
