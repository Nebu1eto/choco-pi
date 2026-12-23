import type { BoundaryRecord, BoundaryValue } from "../boundary.ts";
import type { CodeModeHostDelegation } from "./host-delegation.ts";
import { abortError, requestCancellation, throwIfAborted, toError } from "./host-operation.ts";
import { isMissingRuntimeOutcome, parseRuntimeResponse, runtimeOutcome } from "./host-protocol.ts";
import type { CodeModeHostSession } from "./host-session.ts";
import { combineUsage } from "./model-globals.ts";
import type { RuntimeResponse, ToolExecutionContext } from "./types.ts";

type FinalizeResponse = (
  response: RuntimeResponse,
  context: ToolExecutionContext,
) => RuntimeResponse;

interface CellOperation {
  readonly answered: Promise<void>;
  readonly signal: AbortSignal | undefined;
}

export class CodeModeHostCellOperations {
  private readonly session: CodeModeHostSession;
  private readonly delegation: CodeModeHostDelegation;
  private readonly finalize: FinalizeResponse;
  private readonly operations = new Map<string, Map<number, CellOperation>>();
  private readonly parkedResponses = new Map<string, RuntimeResponse>();

  constructor(
    session: CodeModeHostSession,
    delegation: CodeModeHostDelegation,
    finalize: FinalizeResponse,
  ) {
    this.session = session;
    this.delegation = delegation;
    this.finalize = finalize;
  }

  clear(): void {
    this.operations.clear();
    this.parkedResponses.clear();
  }

  async wait(
    cellId: string,
    yieldTimeMs: number,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    return this.run(
      cellId,
      context,
      signal,
      {
        method: "session/wait",
        sessionId: this.session.id,
        request: { cell_id: cellId, yield_time_ms: yieldTimeMs },
      },
      "Code-mode host returned an invalid wait outcome",
    );
  }

  async terminate(
    cellId: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse> {
    return this.run(
      cellId,
      context,
      signal,
      {
        method: "session/terminate",
        sessionId: this.session.id,
        cellId,
      },
      "Code-mode host returned an invalid termination outcome",
    );
  }

  private async run(
    cellId: string,
    context: ToolExecutionContext,
    signal: AbortSignal | undefined,
    request: BoundaryRecord,
    invalidOutcomeMessage: string,
  ): Promise<RuntimeResponse> {
    throwIfAborted(signal);
    await this.session.start();
    throwIfAborted(signal);
    await this.abortedOperationsAnswered(cellId, signal);
    throwIfAborted(signal);
    this.delegation.updateCellContext(cellId, context);
    const parked = this.parkedResponses.get(cellId);
    if (parked && (parked.kind !== "yielded" || request.method === "session/wait")) {
      this.parkedResponses.delete(cellId);
      return this.finalize(parked, context);
    }
    return this.exchange(cellId, context, signal, request, invalidOutcomeMessage);
  }

  private exchange(
    cellId: string,
    context: ToolExecutionContext,
    signal: AbortSignal | undefined,
    request: BoundaryRecord,
    invalidOutcomeMessage: string,
  ): Promise<RuntimeResponse> {
    const id = this.session.nextRequestId();
    return new Promise((resolve, reject) => {
      throwIfAborted(signal);
      const abort = () => {
        reject(requestCancellation(this.session, id));
      };
      signal?.addEventListener("abort", abort, { once: true });
      const answer = async () => {
        try {
          const value = await this.session.requestWithId(id, request, (response) => {
            this.delegation.bindResponse(response, context);
          });
          const awaited = this.retire(cellId, id);
          const response = this.readResponse(cellId, value, invalidOutcomeMessage);
          if (!signal?.aborted) resolve(this.deliver(cellId, response, context));
          else if (awaited) this.park(cellId, response, context);
        } catch (error) {
          this.retire(cellId, id);
          reject(toError(error));
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      };
      const operations = this.operations.get(cellId) ?? new Map<number, CellOperation>();
      operations.set(id, { answered: answer(), signal });
      this.operations.set(cellId, operations);
    });
  }

  private retire(cellId: string, id: number): boolean {
    const operations = this.operations.get(cellId);
    const retired = operations?.delete(id) === true;
    if (operations?.size === 0) this.operations.delete(cellId);
    return retired;
  }

  private readResponse(
    cellId: string,
    value: BoundaryValue,
    invalidOutcomeMessage: string,
  ): RuntimeResponse {
    const wrapped = runtimeOutcome(value);
    if (!wrapped) throw new Error(invalidOutcomeMessage);
    const response = parseRuntimeResponse(wrapped);
    if (!isMissingRuntimeOutcome(value)) return this.delegation.attach(response);
    response.missingCell = true;
    return this.owesOutcome(cellId) ? response : this.delegation.attach(response);
  }

  private owesOutcome(cellId: string): boolean {
    return this.operations.has(cellId) || this.parkedResponses.has(cellId);
  }

  private deliver(
    cellId: string,
    response: RuntimeResponse,
    context: ToolExecutionContext,
  ): RuntimeResponse {
    if (response.missingCell !== true && response.kind !== "yielded")
      this.operations.delete(cellId);
    const parked = this.parkedResponses.get(cellId);
    if (response.missingCell === true && !parked && this.owesOutcome(cellId)) return response;
    this.parkedResponses.delete(cellId);
    if (!parked) return this.finalize(response, context);
    const outcome = response.missingCell === true ? parked : combineResponses(parked, response);
    return this.finalize(outcome, context);
  }

  private park(cellId: string, response: RuntimeResponse, context: ToolExecutionContext): void {
    if (response.missingCell === true) {
      if (!this.owesOutcome(cellId)) this.finalize(response, context);
      return;
    }
    const parked = this.parkedResponses.get(cellId);
    this.parkedResponses.set(cellId, parked ? combineResponses(parked, response) : response);
  }

  private async abortedOperationsAnswered(
    cellId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    for (;;) {
      const operations = Array.from(this.operations.get(cellId)?.values() ?? []);
      const aborted = operations.filter((operation) => operation.signal?.aborted);
      if (aborted.length === 0) return;
      await untilAborted(Promise.all(aborted.map(({ answered }) => answered)), signal);
      throwIfAborted(signal);
    }
  }
}

function combineResponses(earlier: RuntimeResponse, later: RuntimeResponse): RuntimeResponse {
  if (earlier.kind !== "yielded")
    return later.kind === "yielded" ? combineResponses(later, earlier) : earlier;
  const combined: RuntimeResponse = {
    ...later,
    contentItems: [...earlier.contentItems, ...later.contentItems],
  };
  combined.traces ??= earlier.traces;
  combined.runningExecSessionIds ??= earlier.runningExecSessionIds;
  combined.droppedTraceCount ??= earlier.droppedTraceCount;
  combined.usage =
    earlier.usage && later.usage
      ? combineUsage(earlier.usage, later.usage)
      : (later.usage ?? earlier.usage);
  return combined;
}

function untilAborted(settled: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
    void settled.then(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    });
  });
}
