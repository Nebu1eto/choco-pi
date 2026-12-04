import { isCodexStreamEvent, type CodexStreamEvent } from "./types.ts";

const REQUEST_COMPRESSION_ZSTD_LEVEL = 3;

export function compressRequestBodyZstd(bodyJson: string): Uint8Array | null {
  const zlib = process.getBuiltinModule("node:zlib");
  try {
    const compressed = zlib.zstdCompressSync(bodyJson, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: REQUEST_COMPRESSION_ZSTD_LEVEL },
    });
    return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
  } catch {
    return null;
  }
}

export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request was aborted"));
      return;
    }

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Request was aborted"));
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function normalizeTimeoutMs(
  value: number | undefined,
  optionName: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${optionName}: ${String(value)}`);
  }
  return Math.floor(value);
}

interface CombinedAbortSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

export function combineAbortSignals(signals: Array<AbortSignal | undefined>): CombinedAbortSignal {
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const listener = () => {
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", listener);
    listeners.push({ signal, listener });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
    },
  };
}

interface SSEHeaderTimeout {
  signal: AbortSignal;
  clear: () => void;
  error: () => Error | undefined;
}

export function createSSEHeaderTimeout(timeoutMs: number): SSEHeaderTimeout {
  const controller = new AbortController();
  let error: Error | undefined;
  const timeout = setTimeout(() => {
    error = new Error(`Codex SSE response headers timed out after ${timeoutMs}ms`);
    controller.abort(error);
  }, timeoutMs);
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timeout);
    },
    error: () => error,
  };
}

function withIdleTimeout<T>(read: Promise<T>, idleTimeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const idleTimer = setTimeout(() => {
      reject(new Error(`Codex SSE stream idle timeout after ${idleTimeoutMs}ms`));
    }, idleTimeoutMs);
    read.then(resolve, reject).finally(() => {
      clearTimeout(idleTimer);
    });
  });
}

type SseReader = ReadableStreamDefaultReader<Uint8Array>;
type SseReadResult = Awaited<ReturnType<SseReader["read"]>>;

interface SseBuffer {
  text: string;
}

function readSseChunk(
  reader: SseReader,
  idleTimeoutMs: number | undefined,
): Promise<SseReadResult> {
  const read = reader.read();
  return idleTimeoutMs === undefined || idleTimeoutMs <= 0
    ? read
    : withIdleTimeout(read, idleTimeoutMs);
}

function throwIfRequestAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Request was aborted");
}

function decodeSseChunk(decoder: TextDecoder, result: SseReadResult): string {
  if (result.done) return decoder.decode();
  const chunk: unknown = result.value;
  if (!(chunk instanceof Uint8Array))
    throw new TypeError("Codex SSE stream chunk is not a byte array");
  return decoder.decode(chunk, { stream: true });
}

function normalizeSseBuffer(buffer: string, done: boolean): string {
  const trailingCarriageReturn = buffer.endsWith("\r");
  const complete = trailingCarriageReturn ? buffer.slice(0, -1) : buffer;
  const normalized =
    complete.replace(/\r\n/g, "\n").replace(/\r/g, "\n") + (trailingCarriageReturn ? "\r" : "");
  return done && normalized.trim() ? `${normalized}\n\n` : normalized;
}

function parseSseEventBlock(block: string): CodexStreamEvent | undefined {
  const dataLines = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (dataLines.length === 0) return undefined;
  const data = dataLines.join("\n").trim();
  if (!data || data === "[DONE]") return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    return isCodexStreamEvent(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function* drainSseEvents(buffer: SseBuffer): Generator<CodexStreamEvent> {
  let idx = buffer.text.indexOf("\n\n");
  while (idx !== -1) {
    const block = buffer.text.slice(0, idx);
    buffer.text = buffer.text.slice(idx + 2);
    const event = parseSseEventBlock(block);
    if (event) yield event;
    idx = buffer.text.indexOf("\n\n");
  }
}

async function releaseSseReader(reader: SseReader): Promise<void> {
  try {
    await reader.cancel();
  } catch {}
  try {
    reader.releaseLock();
  } catch {}
}

export async function* parseSSE(
  response: Response,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): AsyncIterable<CodexStreamEvent> {
  if (!response.body) return;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const buffer: SseBuffer = { text: "" };
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      throwIfRequestAborted(signal);
      const result = await readSseChunk(reader, idleTimeoutMs);
      throwIfRequestAborted(signal);
      buffer.text = normalizeSseBuffer(buffer.text + decodeSseChunk(decoder, result), result.done);
      yield* drainSseEvents(buffer);
      if (result.done) break;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await releaseSseReader(reader);
  }
}
