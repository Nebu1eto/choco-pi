import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isFunctionValue, isObjectValue, isStringValue, type BoundaryRecord } from "../boundary.ts";
import { catalogBridgeToolDefinition, catalogGlobalPreamble } from "./codemode-catalog.ts";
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
import {
  createExitStoreFlushMarker,
  extractExitStoreFlush,
  readBranchStore,
  StagedStoreManager,
  storeBridgeToolDefinition,
  wrapRestrictedCodeModeSource,
} from "./session-store.ts";
import { directToolYieldTime, scopeAllToolsToDeferredCustom } from "./tool-source.ts";
import type { CodeModeToolDefinition, RuntimeResponse, ToolExecutionContext } from "./types.ts";

export { scopeAllToolsToDeferredCustom } from "./tool-source.ts";

type HostClientOptions = {
  binary: string;
  tools: CodeModeToolDefinition[];
  shutdownGraceMs?: number | undefined;
};

interface CellStoreOwner {
  readonly sessionId?: string | undefined;
  readonly hasLeafId: boolean;
  readonly leafId?: string | null | undefined;
}

interface LeafIdSnapshot {
  readonly hasLeafId: boolean;
  readonly leafId?: string | null | undefined;
}

export class CodeModeHostClient {
  private readonly tools: Map<string, CodeModeToolDefinition>;
  private readonly session: CodeModeHostSession;
  private readonly delegation: CodeModeHostDelegation;
  private readonly cells: CodeModeHostCellOperations;
  private readonly stagedStore = new StagedStoreManager();
  private readonly exitFlushMarkers = new Map<string, string>();
  private readonly cellStoreOwners = new Map<string, CellStoreOwner>();

  constructor(options: HostClientOptions) {
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]));
    let session: CodeModeHostSession;
    this.delegation = new CodeModeHostDelegation((message) => {
      session.send(message);
    });
    session = new CodeModeHostSession({
      binary: options.binary,
      shutdownGraceMs: options.shutdownGraceMs,
      onMessage: (message) => {
        this.delegation.handleMessage(message);
      },
      onFailure: () => {
        this.delegation.clear();
        this.stagedStore.clear();
        this.exitFlushMarkers.clear();
        this.cellStoreOwners.clear();
      },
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
    const storeOwner = readStoreOwner(context);
    await this.start();
    throwIfAborted(signal);
    const { code, yieldTimeMs, maxOutputTokens } = parseExecSource(source);
    const effectiveYieldTimeMs = resolveExecYieldTime(code, tools, yieldTimeMs, context);
    const id = this.session.nextRequestId();
    const initial = this.session.expectInitial(id);
    void initial.catch(() => undefined);
    const initialStore = readInitialBranchStore(context);
    const flushMarker = createExitStoreFlushMarker();
    const cellTools = this.cellToolsFor(tools, context);
    const toolSet = new Map(cellTools.map((tool) => [tool.name, tool]));
    const cellSource = buildCellSource(code, tools, context, initialStore, flushMarker);
    const started = this.session.requestWithId(
      id,
      {
        method: "session/execute",
        sessionId: this.session.id,
        request: {
          tool_call_id: `exec-${id}`,
          enabled_tools: cellTools.map(toWireToolDefinition),
          source: cellSource,
          yield_time_ms: effectiveYieldTimeMs,
          max_output_tokens: maxOutputTokens,
        },
      },
      (value) => {
        const startedCellId = executionCellId(value);
        if (startedCellId) {
          this.exitFlushMarkers.set(startedCellId, flushMarker);
          this.cellStoreOwners.set(startedCellId, storeOwner);
        }
        this.delegation.bindResponse(value, context, toolSet);
      },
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
        ...this.finalizeStoreForResponse(
          this.delegation.attach(parseRuntimeResponse(await initial)),
          context,
        ),
        maxOutputTokens: maxOutputTokens ?? 10_000,
      };
    } catch (error) {
      if (cellId) this.forgetCell(cellId);
      this.session.rejectOperation(id, toError(error));
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private cellToolsFor(
    tools: CodeModeToolDefinition[],
    context: ToolExecutionContext,
  ): CodeModeToolDefinition[] {
    return [
      ...tools,
      catalogBridgeToolDefinition(() => tools),
      storeBridgeToolDefinition(this.stagedStore),
      ...(context.extensionContext ? [modelsToolDefinition()] : []),
    ];
  }

  private forgetCell(cellId: string): void {
    this.stagedStore.discard(cellId);
    this.exitFlushMarkers.delete(cellId);
    this.cellStoreOwners.delete(cellId);
  }

  async wait(
    cellId: string,
    yieldTimeMs: number,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    const response = await this.cells.wait(cellId, yieldTimeMs, context, signal);
    return this.finalizeStoreForResponse(response, context);
  }

  async terminate(
    cellId: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    const response = await this.cells.terminate(cellId, context, signal);
    return this.finalizeStoreForResponse(response, context);
  }

  async shutdown(): Promise<void> {
    this.stagedStore.clear();
    this.exitFlushMarkers.clear();
    this.cellStoreOwners.clear();
    return this.session.shutdown();
  }

  private finalizeStoreForResponse(
    response: RuntimeResponse,
    context: ToolExecutionContext,
  ): RuntimeResponse {
    if (response.kind === "yielded") return response;
    const flushMarker = this.exitFlushMarkers.get(response.cellId);
    this.exitFlushMarkers.delete(response.cellId);
    const expectedOwner = this.cellStoreOwners.get(response.cellId);
    this.cellStoreOwners.delete(response.cellId);
    const extracted = extractExitStoreFlush(response.contentItems, flushMarker);
    const cleaned = extracted.stripped
      ? { ...response, contentItems: extracted.contentItems }
      : response;
    if (cleaned.kind === "result" && !cleaned.errorText && cleaned.missingCell !== true) {
      if (!isStoreOwnerValid(expectedOwner, context)) {
        this.stagedStore.discard(cleaned.cellId);
        return cleaned;
      }
      if (extracted.flushed) {
        for (const key of extracted.flushed.del) {
          this.stagedStore.stage(cleaned.cellId, key, undefined);
        }
        for (const [key, value] of Object.entries(extracted.flushed.set)) {
          this.stagedStore.stage(cleaned.cellId, key, value);
        }
      }
      if (!this.stagedStore.hasStaged(cleaned.cellId)) {
        this.stagedStore.discard(cleaned.cellId);
        return cleaned;
      }
      const committed = this.stagedStore.takeCommitted(
        cleaned.cellId,
        readCurrentBranchStore(context),
      );
      if (committed) context.commitStoreEntries?.(committed);
    } else {
      this.stagedStore.discard(cleaned.cellId);
    }
    return cleaned;
  }
}

function resolveExecYieldTime(
  code: string,
  tools: CodeModeToolDefinition[],
  yieldTimeMs: number | null | undefined,
  context: ToolExecutionContext,
): number {
  return Math.min(
    MAX_CODE_MODE_WAIT_MS,
    directToolYieldTime(code, tools) ??
      yieldTimeMs ??
      context.defaultYieldTimeMs ??
      DEFAULT_CODE_MODE_EXEC_YIELD_MS,
  );
}

function buildCellSource(
  code: string,
  tools: CodeModeToolDefinition[],
  context: ToolExecutionContext,
  initialStore: BoundaryRecord,
  flushMarker: string,
): string {
  const wrapped = wrapRestrictedCodeModeSource(code, initialStore, flushMarker);
  const scoped = scopeAllToolsToDeferredCustom(
    wrapped,
    tools,
    context.extensionContext,
    undefined,
    context.allTools,
  );
  const preambles = `${context.extensionContext ? modelsGlobalPreamble() : ""}${catalogGlobalPreamble()}`;
  return `${preambles}${scoped}`;
}

function readSessionId(context: ToolExecutionContext): string | undefined {
  const manager = context.extensionContext?.sessionManager;
  if (!manager || !isObjectValue(manager)) return undefined;
  const getSessionId = "getSessionId" in manager ? manager.getSessionId : undefined;
  if (!isFunctionValue(getSessionId)) return undefined;
  const value: unknown = getSessionId.call(manager);
  return isStringValue(value) ? value : undefined;
}

function readLeafId(context: ToolExecutionContext): LeafIdSnapshot {
  const manager = context.extensionContext?.sessionManager;
  if (!manager || !isObjectValue(manager)) return { hasLeafId: false };
  const getLeafId = "getLeafId" in manager ? manager.getLeafId : undefined;
  if (!isFunctionValue(getLeafId)) return { hasLeafId: false };
  const value: unknown = getLeafId.call(manager);
  if (value === null || isStringValue(value)) return { hasLeafId: true, leafId: value };
  return { hasLeafId: false };
}

function readBranchEntries(context: ToolExecutionContext): readonly SessionEntry[] | undefined {
  const manager = context.extensionContext?.sessionManager;
  if (!manager || !isObjectValue(manager)) return undefined;
  const getBranch = "getBranch" in manager ? manager.getBranch : undefined;
  if (!isFunctionValue(getBranch)) return undefined;
  const branch: unknown = getBranch.call(manager);
  return Array.isArray(branch) ? branch : undefined;
}

function readStoreOwner(context: ToolExecutionContext): CellStoreOwner {
  const leaf = readLeafId(context);
  return {
    sessionId: readSessionId(context),
    hasLeafId: leaf.hasLeafId,
    leafId: leaf.leafId,
  };
}

function isStoreOwnerValid(
  expected: CellStoreOwner | undefined,
  context: ToolExecutionContext,
): boolean {
  if (!expected) return true;
  if (expected.sessionId !== undefined && readSessionId(context) !== expected.sessionId) {
    return false;
  }
  if (!expected.hasLeafId || expected.leafId === null || expected.leafId === undefined) {
    return true;
  }
  const currentLeaf = readLeafId(context);
  if (!currentLeaf.hasLeafId) return false;
  if (currentLeaf.leafId === expected.leafId) return true;
  if (currentLeaf.leafId === null || currentLeaf.leafId === undefined) return false;
  const branch = readBranchEntries(context);
  if (!branch) return false;
  return branch.some((entry) => entry.id === expected.leafId);
}

function readInitialBranchStore(context: ToolExecutionContext): BoundaryRecord {
  return readCurrentBranchStore(context) ?? {};
}

function readCurrentBranchStore(context: ToolExecutionContext): BoundaryRecord | undefined {
  const branch = readBranchEntries(context);
  return branch ? readBranchStore(branch) : undefined;
}
