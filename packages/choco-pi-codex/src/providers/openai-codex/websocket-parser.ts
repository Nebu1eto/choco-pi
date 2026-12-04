import { errorMessage } from "@choco-pi/shared/value-guards";
import { isFunction, isString } from "@choco-pi/code-mode/value-guards";
import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import {
  isCodexStreamEvent,
  type CodexStreamEvent,
  type WebSocketArrayBufferData,
  type WebSocketEvent,
  type WebSocketLike,
} from "./types.ts";
import { DEFAULT_WEBSOCKET_CLOSE_TIMEOUT_MS } from "./constants.ts";
import {
  extractWebSocketCloseError,
  extractWebSocketError,
  isWebSocketMessageTooBigError,
} from "./websocket-connection.ts";
import { extractCodexTurnStateFromWebSocketEvent } from "./turn-state.ts";

function hasArrayBuffer<Value>(value: Value): value is Value & WebSocketArrayBufferData {
  return isJsonObject(value) && isFunction(value.arrayBuffer);
}

export async function decodeWebSocketData(data: WebSocketEvent["data"]): Promise<string | null> {
  if (isString(data)) return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (hasArrayBuffer(data)) {
    const arrayBuffer = await data.arrayBuffer();
    if (arrayBuffer instanceof ArrayBuffer) {
      return new TextDecoder().decode(new Uint8Array(arrayBuffer));
    }
  }
  return null;
}

interface WebSocketParseState {
  readonly signal: AbortSignal | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly onTurnState: ((value: string) => void) | undefined;
  readonly queue: CodexStreamEvent[];
  pending: (() => void) | null;
  done: boolean;
  returning: boolean;
  failed: Error | null;
  closeError: Error | null;
  sawCompletion: boolean;
  idleTimedOut: boolean;
  pendingMessages: number;
  messageChain: Promise<void>;
  socketError: Error | null;
  socketErrorTimer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
  active: boolean;
}

interface WebSocketParseListeners {
  readonly message: (event: WebSocketEvent) => void;
  readonly error: (event: WebSocketEvent) => void;
  readonly close: (event: WebSocketEvent) => void;
  readonly abort: () => void;
}

const TERMINAL_EVENT_TYPES = new Set([
  "response.completed",
  "response.done",
  "response.incomplete",
]);

function invalidateParse(state: WebSocketParseState): void {
  state.active = false;
  state.generation++;
  state.pendingMessages = 0;
}

function ownsParse(state: WebSocketParseState, owner: number): boolean {
  return state.active && state.generation === owner && !state.signal?.aborted;
}

function wakeParse(state: WebSocketParseState): void {
  if (!state.pending) return;
  const resolve = state.pending;
  state.pending = null;
  resolve();
}

function failParse(state: WebSocketParseState, error: Error | null): void {
  state.failed = error;
  state.done = true;
  invalidateParse(state);
  wakeParse(state);
}

function parseStreamEventText(text: string): CodexStreamEvent | undefined {
  try {
    const candidate: unknown = JSON.parse(text);
    return isCodexStreamEvent(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function queueDecodedMessage(
  state: WebSocketParseState,
  owner: number,
  data: WebSocketEvent["data"],
): Promise<void> {
  if (!ownsParse(state, owner)) return;
  const text = await decodeWebSocketData(data);
  if (!ownsParse(state, owner) || !text) return;
  const parsed = parseStreamEventText(text);
  if (!parsed) return;
  const turnState = extractCodexTurnStateFromWebSocketEvent(parsed);
  if (turnState) state.onTurnState?.(turnState);
  if (!ownsParse(state, owner)) return;
  if (TERMINAL_EVENT_TYPES.has(parsed.type ?? "")) {
    state.sawCompletion = true;
    state.closeError = null;
    state.done = true;
  }
  state.queue.push(parsed);
  if (state.sawCompletion) {
    invalidateParse(state);
    wakeParse(state);
  }
}

function handleWebSocketMessage(state: WebSocketParseState, event: WebSocketEvent): void {
  const owner = state.generation;
  const data = event.data;
  if (!ownsParse(state, owner)) return;
  state.pendingMessages++;
  wakeParse(state);
  state.messageChain = state.messageChain
    .then(() => queueDecodedMessage(state, owner, data))
    .catch((cause: unknown) => {
      if (!ownsParse(state, owner)) return;
      failParse(state, cause instanceof Error ? cause : new Error(errorMessage(cause)));
    })
    .finally(() => {
      if (!ownsParse(state, owner)) return;
      state.pendingMessages--;
      wakeParse(state);
    });
}

function handleWebSocketError(state: WebSocketParseState, event: WebSocketEvent): void {
  const owner = state.generation;
  if (!ownsParse(state, owner)) return;
  state.socketError = extractWebSocketError(event);
  if (state.socketErrorTimer) clearTimeout(state.socketErrorTimer);
  state.socketErrorTimer = setTimeout(() => {
    if (!ownsParse(state, owner)) return;
    failParse(state, state.socketError);
  }, DEFAULT_WEBSOCKET_CLOSE_TIMEOUT_MS);
}

function recordCloseFailure(state: WebSocketParseState, event: WebSocketEvent): void {
  const error = extractWebSocketCloseError(event);
  if (isWebSocketMessageTooBigError(error)) {
    state.failed = null;
    state.closeError = error;
    return;
  }
  if (state.socketError) {
    state.failed = state.socketError;
    return;
  }
  state.closeError = error;
}

function handleWebSocketClose(state: WebSocketParseState, event: WebSocketEvent): void {
  if (!state.active) return;
  if (state.socketErrorTimer) clearTimeout(state.socketErrorTimer);
  if (!state.sawCompletion && !state.closeError) recordCloseFailure(state, event);
  state.done = true;
  wakeParse(state);
}

function handleParseAbort(state: WebSocketParseState): void {
  invalidateParse(state);
  state.failed = new Error("Request was aborted");
  state.done = true;
  wakeParse(state);
}

function waitForWebSocketEvent(state: WebSocketParseState): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve) => {
    state.pending = resolve;
    const idleTimeoutMs = state.idleTimeoutMs;
    if (idleTimeoutMs && idleTimeoutMs > 0) {
      timeout = setTimeout(() => {
        invalidateParse(state);
        state.idleTimedOut = true;
        state.failed = new Error(`WebSocket idle timeout after ${idleTimeoutMs}ms`);
        state.done = true;
        wakeParse(state);
      }, idleTimeoutMs);
    }
  }).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function parseSettled(state: WebSocketParseState): boolean {
  if (state.failed && (state.pendingMessages === 0 || state.idleTimedOut)) return true;
  return state.done && state.pendingMessages === 0;
}

function throwUnlessCompleted(state: WebSocketParseState): void {
  if (state.failed) throw state.failed;
  if (state.closeError && !state.sawCompletion) throw state.closeError;
  if (!state.sawCompletion) {
    throw new Error("WebSocket stream closed before response.completed");
  }
}

async function* streamWebSocketEvents(
  socket: WebSocketLike,
  state: WebSocketParseState,
  listeners: WebSocketParseListeners,
): AsyncGenerator<CodexStreamEvent> {
  socket.addEventListener("message", listeners.message);
  socket.addEventListener("error", listeners.error);
  socket.addEventListener("close", listeners.close);
  state.signal?.addEventListener("abort", listeners.abort);

  try {
    for (;;) {
      if (state.returning) return;
      if (state.signal?.aborted) {
        throw new Error("Request was aborted");
      }
      const event = state.queue.shift();
      if (event) {
        yield event;
        continue;
      }
      if (parseSettled(state)) break;
      await waitForWebSocketEvent(state);
    }
    throwUnlessCompleted(state);
  } finally {
    invalidateParse(state);
    if (state.socketErrorTimer) clearTimeout(state.socketErrorTimer);
    socket.removeEventListener("message", listeners.message);
    socket.removeEventListener("error", listeners.error);
    socket.removeEventListener("close", listeners.close);
    state.signal?.removeEventListener("abort", listeners.abort);
  }
}

export function parseWebSocket(
  socket: WebSocketLike,
  signal: AbortSignal | undefined,
  idleTimeoutMs?: number,
  onTurnState?: (value: string) => void,
): AsyncIterable<CodexStreamEvent> {
  const state: WebSocketParseState = {
    signal,
    idleTimeoutMs,
    onTurnState,
    queue: [],
    pending: null,
    done: false,
    returning: false,
    failed: null,
    closeError: null,
    sawCompletion: false,
    idleTimedOut: false,
    pendingMessages: 0,
    messageChain: Promise.resolve(),
    socketError: null,
    socketErrorTimer: undefined,
    generation: 0,
    active: true,
  };
  const listeners: WebSocketParseListeners = {
    message: (event) => {
      handleWebSocketMessage(state, event);
    },
    error: (event) => {
      handleWebSocketError(state, event);
    },
    close: (event) => {
      handleWebSocketClose(state, event);
    },
    abort: () => {
      handleParseAbort(state);
    },
  };
  const iterator = streamWebSocketEvents(socket, state, listeners);
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => iterator.next(),
        return: () => {
          state.returning = true;
          invalidateParse(state);
          wakeParse(state);
          return iterator.return(undefined);
        },
      };
    },
  };
}

export async function* startWebSocketOutputOnFirstEvent(
  events: AsyncIterable<CodexStreamEvent>,
  onStart: () => void,
): AsyncIterable<CodexStreamEvent> {
  let started = false;
  for await (const event of events) {
    if (!started) {
      started = true;
      onStart();
    }
    yield event;
  }
}
