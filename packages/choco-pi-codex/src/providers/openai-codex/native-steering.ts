import { arr, compile, lit, obj, oneOf, str, union } from "@earendil-works/pi-schema";
import { isString } from "@choco-pi/shared/value-guards";
import { nativeRuntime } from "./native-runtime.ts";
import { codexDiagnosticsFailure } from "./diagnostic-failure.ts";
import {
  type CodexStreamEvent,
  isCodexStreamEvent,
  type ProtocolValue,
  type ResponsesBody,
  type WebSocketEvent,
  type WebSocketLike,
  type CodexDiagnosticsSink,
} from "./types.ts";
import { decodeWebSocketData } from "./websocket-parser.ts";
import { DEFAULT_WEBSOCKET_CLOSE_TIMEOUT_MS } from "./constants.ts";
import {
  extractWebSocketCloseError,
  extractWebSocketError,
  isWebSocketMessageTooBigError,
} from "./websocket-connection.ts";
import {
  requestBodyForWebSocketContinuationComparison,
  responseInputsEqual,
} from "./websocket-continuation.ts";
import { extractCodexTurnStateFromWebSocketEvent } from "./turn-state.ts";

const steerValidator = compile(obj({ id: str(), previous_response_id: str() }, { open: true }));
const userValidator = compile(
  obj(
    {
      role: lit("user"),
      content: union([str(), arr(obj({ type: lit("input_text"), text: str() }, { open: true }))]),
    },
    { open: true },
  ),
);
const outputValidator = compile(
  obj({ type: oneOf(["function_call_output", "custom_tool_call_output"]) }, { open: true }),
);
const incompleteValidator = compile(obj({ reason: lit("steered") }, { open: true }));

type Resolution = "automatic" | "required" | "failed";
export type SteeringStatus = "sent" | "accepted" | "applied" | "fallback";
export type SteeringObserver = (status: SteeringStatus) => void;
interface PendingSteer {
  text: string;
  target: string;
  acceptedId?: string;
  ready: Promise<Resolution>;
  resolve: (value: Resolution) => void;
  observe?: SteeringObserver | undefined;
  settled?: boolean;
}
type Preparation =
  | { kind: "automatic" }
  | { kind: "send"; body: ResponsesBody }
  | { kind: "reconnect" };

const { bySocket, byOwner } = nativeRuntime;

const TERMINAL_RESPONSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "response.completed",
  "response.done",
  "response.incomplete",
]);

function isTerminalResponseEvent(event: CodexStreamEvent): boolean {
  return isString(event.type) && TERMINAL_RESPONSE_EVENT_TYPES.has(event.type);
}

type SteerFallbackPhase = "fallback-history" | "fallback-input" | "fallback-settings";

function steerFallbackPhase(
  request: ResponsesBody,
  pending: PendingSteer,
  userCount: number,
  settingsMatch: boolean,
): SteerFallbackPhase | undefined {
  if (request.previous_response_id !== pending.target) return "fallback-history";
  if (userCount !== 1) return "fallback-input";
  if (!settingsMatch) return "fallback-settings";
  return undefined;
}

function steerPreparation(
  request: ResponsesBody,
  outputs: ResponsesBody["input"],
  resolution: Exclude<Resolution, "failed">,
): Preparation {
  if (resolution === "automatic") {
    return outputs.length === 0 ? { kind: "automatic" } : { kind: "reconnect" };
  }
  if (outputs.length === 0 || !outputs.every((item) => outputValidator.check(item)))
    return { kind: "reconnect" };
  return { kind: "send", body: { ...request, input: outputs } };
}

function matchesUser(item: ProtocolValue, text: string): boolean {
  if (!userValidator.check(item)) return false;
  const content = Array.isArray(item.content)
    ? item.content.map((part) => part.text).join("")
    : item.content;
  return content === text;
}

export class NativeSteeringConnection {
  private readonly socket: WebSocketLike;
  private readonly owner: string;
  private closed = false;
  private generating = false;
  private responseId = "";
  private pending: PendingSteer | undefined;
  private delivery: PendingSteer | undefined;
  private body: ResponsesBody | undefined;
  private readonly queue: { event: CodexStreamEvent; bytes: number }[] = [];
  private bytes = 0;
  private wake: (() => void) | undefined;
  private chain = Promise.resolve();
  private abortCleanup: (() => void) | undefined;
  private failure: Error | undefined;
  private socketError: Error | undefined;
  private socketErrorTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onMessageTooBig: (() => void) | undefined;
  private readonly trace: CodexDiagnosticsSink | undefined;
  steered = false;

  constructor(
    socket: WebSocketLike,
    owner: string,
    trace?: CodexDiagnosticsSink,
    onMessageTooBig?: () => void,
  ) {
    this.socket = socket;
    this.owner = owner;
    this.trace = trace;
    this.onMessageTooBig = onMessageTooBig;
    socket.addEventListener("message", this.onMessage);
    socket.addEventListener("close", this.onClose);
    socket.addEventListener("error", this.onError);
  }

  get hasPending(): boolean {
    return Boolean(this.pending);
  }

  steer(text: string, observe?: SteeringObserver): boolean {
    if (this.closed || !this.generating || this.pending || !text.trim() || text.length > 16384)
      return false;
    let resolve!: PendingSteer["resolve"];
    const ready = new Promise<Resolution>((done) => {
      resolve = done;
    });
    this.pending = { text, target: this.responseId, ready, resolve, observe };
    try {
      this.socket.send(
        JSON.stringify({
          type: "response.steer",
          previous_response_id: this.responseId,
          input: text,
        }),
      );
      this.trace?.({ type: "native-steering", phase: "sent" });
      this.report(this.pending, "sent");
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  private report(pending: PendingSteer | undefined, status: SteeringStatus): void {
    if (!pending || pending.settled) return;
    if (status === "applied" || status === "fallback") pending.settled = true;
    pending.observe?.(status);
  }

  begin(body: ResponsesBody, signal?: AbortSignal): void {
    this.body = body;
    this.steered = false;
    this.abortCleanup?.();
    const abort = () => {
      this.close();
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.abortCleanup = () => signal?.removeEventListener("abort", abort);
    if (signal?.aborted) this.close();
  }

  async prepare(
    request: ResponsesBody,
    fullBody: ResponsesBody,
    signal: AbortSignal | undefined,
    timeout: number,
  ): Promise<Preparation> {
    const pending = this.pending;
    if (!pending) return this.closed ? { kind: "reconnect" } : { kind: "send", body: request };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      pending.resolve("failed");
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (timeout > 0)
        timer = setTimeout(() => {
          this.close();
        }, timeout);
      if (signal?.aborted) abort();
      const resolution = await pending.ready;
      signal?.throwIfAborted();
      if (this.closed) return { kind: "reconnect" };
      this.pending = undefined;
      this.delivery = pending;
      if (resolution === "failed") return { kind: "reconnect" };
      if (!pending.acceptedId) return { kind: "reconnect" };
      return this.prepareAcceptedSteer(request, fullBody, pending, resolution);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  private prepareAcceptedSteer(
    request: ResponsesBody,
    fullBody: ResponsesBody,
    pending: PendingSteer,
    resolution: Exclude<Resolution, "failed">,
  ): Preparation {
    const users = request.input.filter((item) => matchesUser(item, pending.text));
    const outputs = request.input.filter((item) => !matchesUser(item, pending.text));
    const settingsMatch = this.settingsMatch(fullBody);
    const fallbackPhase = steerFallbackPhase(request, pending, users.length, settingsMatch);
    if (fallbackPhase) {
      this.trace?.({ type: "native-steering", phase: fallbackPhase });
      return { kind: "reconnect" };
    }
    return steerPreparation(request, outputs, resolution);
  }

  private settingsMatch(fullBody: ResponsesBody): boolean {
    if (!this.body) return false;
    return responseInputsEqual(
      [requestBodyForWebSocketContinuationComparison(this.body)],
      [requestBodyForWebSocketContinuationComparison(fullBody)],
    );
  }

  async *responseEvents(
    signal: AbortSignal | undefined,
    timeout: number,
    onTurnState?: (value: string) => void,
  ): AsyncIterable<CodexStreamEvent> {
    for (;;) {
      signal?.throwIfAborted();
      const next = this.queue.shift();
      if (next) {
        this.bytes -= next.bytes;
        const event = next.event;
        this.observeDeliveredEvent(event, onTurnState);
        yield this.steeredCompletion(event) ?? event;
        if (isTerminalResponseEvent(event)) return;
      } else {
        await this.waitForQueuedEvent(timeout);
      }
    }
  }

  private observeDeliveredEvent(
    event: CodexStreamEvent,
    onTurnState: ((value: string) => void) | undefined,
  ): void {
    if (
      event.type === "response.created" &&
      event.response?.id &&
      this.delivery &&
      event.response.id !== this.delivery.target
    ) {
      this.report(this.delivery, "applied");
      this.delivery = undefined;
    }
    const turnState = extractCodexTurnStateFromWebSocketEvent(event);
    if (turnState) onTurnState?.(turnState);
  }

  private steeredCompletion(event: CodexStreamEvent): CodexStreamEvent | undefined {
    if (
      event.type !== "response.incomplete" ||
      !this.pending ||
      event.response?.id !== this.pending.target ||
      !incompleteValidator.check(event.response.incomplete_details)
    )
      return undefined;
    this.steered = true;
    return {
      ...event,
      type: "response.completed",
      response: { ...event.response, status: "completed", incomplete_details: undefined },
    };
  }

  private async waitForQueuedEvent(timeout: number): Promise<void> {
    if (this.closed)
      throw this.failure ?? new Error("Native steering WebSocket closed before completion");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
      if (timeout > 0)
        timer = setTimeout(() => {
          this.close();
        }, timeout);
    }).finally(() => {
      if (timer) clearTimeout(timer);
      this.wake = undefined;
    });
  }

  finish(): void {
    if (!this.pending) this.close(false);
  }

  close(closeSocket = true): void {
    if (this.closed) return;
    this.closed = true;
    this.report(this.pending, "fallback");
    this.report(this.delivery, "fallback");
    this.trace?.({ type: "native-steering", phase: "closed" });
    this.generating = false;
    this.pending?.resolve("failed");
    this.abortCleanup?.();
    if (this.socketErrorTimer) clearTimeout(this.socketErrorTimer);
    this.socket.removeEventListener("message", this.onMessage);
    this.socket.removeEventListener("close", this.onClose);
    this.socket.removeEventListener("error", this.onError);
    bySocket.delete(this.socket);
    if (byOwner.get(this.owner) === this) byOwner.delete(this.owner);
    this.wake?.();
    if (closeSocket) this.socket.close();
  }

  private readonly onClose = (event: WebSocketEvent) => {
    const closeError = extractWebSocketCloseError(event);
    if (this.socketErrorTimer) clearTimeout(this.socketErrorTimer);
    void this.chain.finally(() => {
      if (this.closed) return;
      const tooBig = isWebSocketMessageTooBigError(closeError);
      this.failure = tooBig ? closeError : (this.socketError ?? closeError);
      if (tooBig) this.onMessageTooBig?.();
      this.close(false);
    });
  };
  private readonly onError = (event: WebSocketEvent) => {
    this.socketError = extractWebSocketError(event);
    if (this.socketErrorTimer) clearTimeout(this.socketErrorTimer);
    this.socketErrorTimer = setTimeout(() => {
      if (this.closed) return;
      this.failure = this.socketError;
      this.close();
    }, DEFAULT_WEBSOCKET_CLOSE_TIMEOUT_MS);
  };
  private readonly onMessage = (message: WebSocketEvent) => {
    const data = message.data;
    this.chain = this.chain
      .then(() => this.handleMessage(data))
      .catch(() => {
        this.failure = new Error("Native steering protocol failed");
        this.close();
      });
  };

  private async handleMessage(data: WebSocketEvent["data"]): Promise<void> {
    const text = await decodeWebSocketData(data);
    if (this.closed || !text) return;
    const parsed: unknown = JSON.parse(text);
    if (!isCodexStreamEvent(parsed) || !isString(parsed.type)) {
      throw new Error("Invalid native steering event");
    }
    const event = parsed;
    const pending = this.pending;
    this.trackGeneration(event, pending);
    if (pending) this.trackSteerProgress(event, pending);
    this.enqueue(event, text.length);
  }

  private trackGeneration(event: CodexStreamEvent, pending: PendingSteer | undefined): void {
    if (event.type === "response.created" && event.response?.id) {
      this.responseId = event.response.id;
      this.generating = true;
      if (pending && this.responseId !== pending.target) {
        this.trace?.({ type: "native-steering", phase: "automatic-ready" });
        pending.resolve("automatic");
      }
    }
    if (isTerminalResponseEvent(event)) this.generating = false;
  }

  private trackSteerProgress(event: CodexStreamEvent, pending: PendingSteer): void {
    if (
      event.type === "response.steer.accepted" &&
      steerValidator.check(event.steer) &&
      event.steer.previous_response_id === pending.target
    ) {
      pending.acceptedId = event.steer.id;
      this.trace?.({ type: "native-steering", phase: "accepted" });
      this.report(pending, "accepted");
    }
    if (
      event.type === "response.steer.pending" &&
      steerValidator.check(event.steer) &&
      event.steer.id === pending.acceptedId
    ) {
      this.trace?.({ type: "native-steering", phase: "required-ready" });
      pending.resolve("required");
    }
    if (event.type === "response.steer.failed") {
      this.trace?.({
        type: "native-steering",
        phase: "failed",
        failure: codexDiagnosticsFailure(event.error),
      });
      this.report(pending, "fallback");
      pending.resolve("failed");
    }
  }

  private enqueue(event: CodexStreamEvent, bytes: number): void {
    this.bytes += bytes;
    if (this.bytes > 2000000 || this.queue.length >= 10000)
      throw new Error("Native steering inbox limit exceeded");
    this.queue.push({ event, bytes });
    this.wake?.();
  }
}

export function nativeSteeringForSocket(
  socket: WebSocketLike,
): NativeSteeringConnection | undefined {
  return bySocket.get(socket);
}
export function openNativeSteering(
  socket: WebSocketLike,
  owner: string,
  trace?: CodexDiagnosticsSink,
  onMessageTooBig?: () => void,
): NativeSteeringConnection {
  const existing = bySocket.get(socket);
  if (existing) return existing;
  byOwner.get(owner)?.close();
  const connection = new NativeSteeringConnection(socket, owner, trace, onMessageTooBig);
  bySocket.set(socket, connection);
  byOwner.set(owner, connection);
  return connection;
}
export function steerNativeResponse(
  owner: string,
  text: string,
  observe?: SteeringObserver,
): boolean {
  return byOwner.get(owner)?.steer(text, observe) ?? false;
}
export function closeNativeSteering(owner?: string): void {
  if (owner) byOwner.get(owner)?.close();
  else for (const connection of byOwner.values()) connection.close();
}
export function isNativeSteerPending(owner: string): boolean {
  return byOwner.get(owner)?.hasPending ?? false;
}
