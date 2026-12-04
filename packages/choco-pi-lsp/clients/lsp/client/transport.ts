import type { CancellationToken, MessageConnection } from "../../deps/vscode-jsonrpc.ts";
import { CancellationTokenSource } from "../../deps/vscode-jsonrpc.ts";
import { isErrorCode, type JsonValue } from "./schemas.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export async function safeSendNotification(
  connection: MessageConnection,
  method: string,
  params: RuntimeValue,
): Promise<boolean> {
  try {
    await connection.sendNotification(method, params);
    return true;
  } catch (err) {
    if (isStreamError(err)) {
      return false;
    }
    throw err;
  }
}

export const activeRequestsByConnection = new WeakMap<MessageConnection, number>();

const MAX_REQUEST_ATTEMPTS = 2;

type RequestFailureKind = "abandoned" | "content-modified" | "fatal";

interface AbortLink {
  token: CancellationToken;
  dispose(): void;
}

export async function safeSendRequest<T = JsonValue>(
  connection: MessageConnection,
  method: string,
  params: RuntimeValue,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const abortLink = linkAbortSignal(signal);
  const send = (): Promise<T> =>
    abortLink
      ? connection.sendRequest<T>(method, params, abortLink.token)
      : connection.sendRequest<T>(method, params);
  trackActiveRequest(connection);
  try {
    return await sendRetryingContentModified(send, signal);
  } finally {
    releaseActiveRequest(connection);
    abortLink?.dispose();
  }
}

function linkAbortSignal(signal: AbortSignal | undefined): AbortLink | undefined {
  if (!signal) return undefined;
  const tokenSource = new CancellationTokenSource();
  const onAbort = (): void => {
    tokenSource.cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    token: tokenSource.token,
    dispose: () => {
      signal.removeEventListener("abort", onAbort);
      tokenSource.dispose();
    },
  };
}

function trackActiveRequest(connection: MessageConnection): void {
  activeRequestsByConnection.set(connection, (activeRequestsByConnection.get(connection) ?? 0) + 1);
}

function releaseActiveRequest(connection: MessageConnection): void {
  const remaining = (activeRequestsByConnection.get(connection) ?? 1) - 1;
  if (remaining > 0) activeRequestsByConnection.set(connection, remaining);
  else activeRequestsByConnection.delete(connection);
}

async function sendRetryingContentModified<T>(
  send: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      const failure = classifyRequestFailure(err);
      if (failure === "fatal") throw err;
      const canRetry =
        failure === "content-modified" && attempt < MAX_REQUEST_ATTEMPTS && !signal?.aborted;
      if (!canRetry) return undefined;
    }
  }
}

function classifyRequestFailure(cause: unknown): RequestFailureKind {
  if (isStreamError(cause) || isCancellationError(cause)) return "abandoned";
  if (isContentModifiedError(cause)) return "content-modified";
  return "fatal";
}

function isCancellationError(cause: unknown): boolean {
  if (!isErrorCode(cause)) return false;
  return cause.code === -32800 || cause.code === -32802;
}

function isContentModifiedError(cause: unknown): boolean {
  return isErrorCode(cause) && cause.code === -32801;
}

function isStreamError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const msg = cause.message.toLowerCase();
  const code = isErrorCode(cause) ? cause.code : undefined;
  return (
    msg.includes("stream") ||
    msg.includes("destroyed") ||
    msg.includes("closed") ||
    msg.includes("disposed") ||
    msg.includes("cancelled") ||
    code === "ERR_STREAM_DESTROYED" ||
    code === "ERR_STREAM_WRITE_AFTER_END" ||
    code === "EPIPE"
  );
}
