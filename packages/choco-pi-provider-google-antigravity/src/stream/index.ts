import { setTimeout as delay } from "node:timers/promises";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  ProviderHeaders,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, hasApi } from "@earendil-works/pi-ai";
import { parseAntigravityApiKey } from "../auth/credential.ts";
import { antigravityHeaders, v1InternalUrl } from "../client/http.ts";
import type { FetchLike } from "../client/http.ts";
import { DEFAULT_ANTIGRAVITY_ENDPOINT, PROVIDER_ID, SIGN_IN_HINT } from "../config.ts";
import {
  AntigravityError,
  antigravityErrorFromHttp,
  antigravityMalformedResponse,
  antigravityNetworkError,
  formatAntigravityErrorMessage,
} from "../errors.ts";
import { ResponseAccumulator, zeroUsage } from "./accumulator.ts";
import { parseJsonBody, parseStreamChunk } from "./chunks.ts";
import {
  ENV_SYSTEM_PROMPT_PLACEMENT,
  buildAntigravityRequest,
  systemPromptPlacement,
} from "./request.ts";
import type { GoogleModel } from "./request.ts";
import { SseParser } from "./sse.ts";
import type { SseEvent } from "./sse.ts";

export const DEFAULT_HEADER_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_TRANSPORT_RETRIES = 1;
export const MAX_TRANSPORT_RETRIES = 2;
export const MAX_TRANSPORT_RETRY_DELAY_MS = 5_000;
const BASE_RETRY_DELAY_MS = 1_000;
const RESERVED_HEADERS = new Set(["authorization", "content-type", "user-agent", "host"]);

export interface AntigravityStreamDeps {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

function abortError(): Error {
  return new DOMException("Request was aborted", "AbortError");
}

const defaultSleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  delay(ms, undefined, { signal });

function emptyMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: PROVIDER_ID,
    model: model.id,
    usage: zeroUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

export function requestHeaders(
  token: string,
  ...sources: (ProviderHeaders | undefined)[]
): Headers {
  const headers = new Headers(antigravityHeaders(token));
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      if (RESERVED_HEADERS.has(name.toLowerCase())) continue;
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
  }
  return headers;
}

function headerRecord(headers: Headers) {
  return Object.fromEntries(headers.entries());
}

function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      reader.cancel().catch(() => undefined);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      cancel();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      cleanup();
      cancel();
      reject(antigravityNetworkError(`stream stalled: no data for ${idleTimeoutMs}ms`));
    }, idleTimeoutMs);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().finally(cleanup).then(resolve, reject);
  });
}

export function retryDelayFor(
  error: AntigravityError,
  attempt: number,
  maxRetries: number,
  maxDelayMs: number,
): number | undefined {
  if (!error.retryable || attempt >= maxRetries) return undefined;
  const wait = error.retryAfterMs ?? BASE_RETRY_DELAY_MS * 2 ** attempt;
  return wait <= maxDelayMs ? wait : undefined;
}

interface AttemptContext {
  url: string;
  body: string;
  headers: Headers;
  fetch: FetchLike;
  model: GoogleModel;
  options: SimpleStreamOptions | undefined;
  accumulator: ResponseAccumulator;
  headerTimeoutMs: number;
  idleTimeoutMs: number;
  now: () => number;
}

async function readChunkOrFail(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  outer: AbortSignal | undefined,
  idleTimeoutMs: number,
  failureDetail: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await readChunk(reader, signal, idleTimeoutMs);
  } catch (cause) {
    if (outer?.aborted) throw abortError();
    if (cause instanceof AntigravityError) throw cause;
    throw antigravityNetworkError(failureDetail, cause);
  }
}

async function readBodyText(
  response: Response,
  signal: AbortSignal,
  outer: AbortSignal | undefined,
  idleTimeoutMs: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const result = await readChunkOrFail(
        reader,
        signal,
        outer,
        idleTimeoutMs,
        "response body could not be read",
      );
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

class StreamAttempt {
  private readonly run: AttemptContext;
  private readonly outer: AbortSignal | undefined;
  private readonly controller = new AbortController();
  private headerTimedOut = false;
  private finished = false;
  private response: Response | undefined;

  constructor(run: AttemptContext) {
    this.run = run;
    this.outer = run.options?.signal;
  }

  private readonly forwardAbort = (): void => {
    this.controller.abort(this.outer?.reason);
  };

  private throwIfAborted(): void {
    if (this.outer?.aborted) throw abortError();
  }

  async execute(): Promise<void> {
    this.throwIfAborted();
    this.outer?.addEventListener("abort", this.forwardAbort, { once: true });
    const headerTimer = setTimeout(() => {
      this.headerTimedOut = true;
      this.controller.abort();
    }, this.run.headerTimeoutMs);
    try {
      const response = await this.fetchResponse(headerTimer);
      this.response = response;
      await this.consume(response);
    } finally {
      clearTimeout(headerTimer);
      this.outer?.removeEventListener("abort", this.forwardAbort);
      if (!this.finished) this.abandon();
    }
  }

  private abandon(): void {
    const body = this.response?.body;
    if (body && !body.locked) body.cancel().catch(() => undefined);
    this.controller.abort();
  }

  private async fetchResponse(headerTimer: ReturnType<typeof setTimeout>): Promise<Response> {
    try {
      return await this.run.fetch(this.run.url, {
        method: "POST",
        headers: this.run.headers,
        body: this.run.body,
        signal: this.controller.signal,
      });
    } catch (cause) {
      this.throwIfAborted();
      if (this.headerTimedOut) {
        throw antigravityNetworkError(`no response within ${this.run.headerTimeoutMs}ms`, cause);
      }
      throw antigravityNetworkError(cause instanceof Error ? cause.message : "fetch failed", cause);
    } finally {
      clearTimeout(headerTimer);
    }
  }

  private async consume(response: Response): Promise<void> {
    const { options, model } = this.run;
    await options?.onResponse?.(
      { status: response.status, headers: headerRecord(response.headers) },
      model,
    );
    this.throwIfAborted();
    if (!response.ok) throw await this.httpFailure(response);
    const contentType = response.headers.get("content-type") ?? "";
    if (/text\/event-stream/iu.test(contentType)) await this.consumeEventStream(response);
    else await this.consumeJsonBody(response);
  }

  private async readFinalBody(response: Response): Promise<string> {
    const text = await readBodyText(
      response,
      this.controller.signal,
      this.outer,
      this.run.idleTimeoutMs,
    );
    this.throwIfAborted();
    this.finished = true;
    return text;
  }

  private async httpFailure(response: Response): Promise<AntigravityError> {
    const text = await this.readFinalBody(response);
    return antigravityErrorFromHttp(
      response.status,
      text,
      response.headers.get("retry-after"),
      this.run.now(),
    );
  }

  private async consumeJsonBody(response: Response): Promise<void> {
    const text = await this.readFinalBody(response);
    for (const chunk of parseJsonBody(text)) {
      await this.run.options?.onProviderStreamEvent?.(chunk, this.run.model);
      this.run.accumulator.apply(chunk);
    }
  }

  private async consumeEventStream(response: Response): Promise<void> {
    if (!response.body) throw antigravityMalformedResponse("event stream has no body");
    this.run.accumulator.start();
    const reader = response.body.getReader();
    try {
      await this.pumpEvents(reader);
      this.finished = true;
    } finally {
      if (!this.finished) reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private async pumpEvents(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    const parser = new SseParser();
    for (;;) {
      const result = await readChunkOrFail(
        reader,
        this.controller.signal,
        this.outer,
        this.run.idleTimeoutMs,
        "event stream interrupted",
      );
      if (result.done) break;
      await this.handleEvents(parser.push(decoder.decode(result.value, { stream: true })));
    }
    await this.handleEvents([...parser.push(decoder.decode()), ...parser.end()]);
  }

  private async handleEvents(events: SseEvent[]): Promise<void> {
    for (const event of events) {
      const data = event.data.trim();
      if (data === "" || data === "[DONE]") continue;
      const chunk = parseStreamChunk(event.data);
      await this.run.options?.onProviderStreamEvent?.(chunk, this.run.model);
      this.run.accumulator.apply(chunk);
    }
  }
}

async function attemptOnce(run: AttemptContext): Promise<void> {
  await new StreamAttempt(run).execute();
}

interface StreamSettings {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  headerTimeoutMs: number;
  idleTimeoutMs: number;
  maxRetries: number;
  maxDelayMs: number;
  placement: ReturnType<typeof systemPromptPlacement>;
  fetch: FetchLike;
}

interface TransportRetryOptions {
  maxRetries?: number | undefined;
  maxRetryDelayMs?: number | undefined;
}

export interface TransportRetryLimits {
  maxRetries: number;
  maxDelayMs: number;
}

function maxRetryDelay(options: TransportRetryOptions | undefined): number {
  const requested = options?.maxRetryDelayMs;
  if (requested === undefined || requested <= 0) return MAX_TRANSPORT_RETRY_DELAY_MS;
  return Math.min(requested, MAX_TRANSPORT_RETRY_DELAY_MS);
}

export function transportRetryLimits(
  options: TransportRetryOptions | undefined,
): TransportRetryLimits {
  return {
    maxRetries: Math.min(
      Math.max(0, options?.maxRetries ?? DEFAULT_TRANSPORT_RETRIES),
      MAX_TRANSPORT_RETRIES,
    ),
    maxDelayMs: maxRetryDelay(options),
  };
}

function resolveStreamSettings(
  options: SimpleStreamOptions | undefined,
  deps: AntigravityStreamDeps,
): StreamSettings {
  return {
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? defaultSleep,
    headerTimeoutMs: deps.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS,
    idleTimeoutMs: deps.idleTimeoutMs ?? options?.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    ...transportRetryLimits(options),
    placement: systemPromptPlacement(
      options?.env?.[ENV_SYSTEM_PROMPT_PLACEMENT] ??
        (deps.env ?? process.env)[ENV_SYSTEM_PROMPT_PLACEMENT],
    ),
    fetch: options?.fetch ?? globalThis.fetch,
  };
}

interface StreamableRequest {
  model: GoogleModel;
  apiKey: string;
}

function requireStreamable(model: Model<Api>, apiKey: string | undefined): StreamableRequest {
  if (!hasApi(model, "google-generative-ai")) {
    throw new AntigravityError({
      kind: "invalid_request",
      detail: `model api ${model.api} is not served by the Google Antigravity transport`,
    });
  }
  if (!apiKey) {
    throw new AntigravityError({
      kind: "auth",
      detail: `no Google Antigravity credential; ${SIGN_IN_HINT}`,
    });
  }
  return { model, apiKey };
}

export function requireSerializedBody(serialized: string | undefined): string {
  const body = serialized ?? "";
  if (body === "") {
    throw new AntigravityError({
      kind: "invalid_request",
      detail: "onPayload returned a value that does not serialize to JSON",
    });
  }
  return body;
}

function assertCompletedOutput(output: AssistantMessage): void {
  if (output.stopReason === "pending") {
    throw antigravityNetworkError("event stream ended before a finish reason");
  }
  if (output.stopReason === "error") {
    throw new AntigravityError({
      kind: output.rawStopReason === "MALFORMED_RESPONSE" ? "server" : "invalid_request",
      detail: `the model stopped with finish reason ${output.rawStopReason ?? "unknown"}`,
    });
  }
}

function isCompletedStopReason(
  stopReason: AssistantMessage["stopReason"],
): stopReason is "stop" | "length" | "toolUse" {
  return stopReason === "stop" || stopReason === "length" || stopReason === "toolUse";
}

class AntigravityStreamRun {
  readonly stream = createAssistantMessageEventStream();
  private readonly output: AssistantMessage;
  private readonly model: Model<Api>;
  private readonly context: TranscriptContext;
  private readonly options: SimpleStreamOptions | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly settings: StreamSettings;
  private settled = false;

  constructor(
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    deps: AntigravityStreamDeps,
  ) {
    this.model = model;
    this.context = context;
    this.options = options;
    this.signal = options?.signal;
    this.output = emptyMessage(model);
    this.settings = resolveStreamSettings(options, deps);
  }

  private throwIfAborted(): void {
    if (this.signal?.aborted) throw abortError();
  }

  private settle(event: "done" | "error"): void {
    if (this.settled) return;
    this.settled = true;
    const { output, stream } = this;
    const stopReason = output.stopReason;
    if (event === "done" && isCompletedStopReason(stopReason)) {
      stream.push({ type: "done", reason: stopReason, message: output });
    } else {
      const reason = stopReason === "aborted" ? "aborted" : "error";
      output.stopReason = reason;
      stream.push({ type: "error", reason, error: output });
    }
    stream.end();
  }

  private async prepareAttempt(): Promise<AttemptContext> {
    const { options, output, settings } = this;
    const { model, apiKey } = requireStreamable(this.model, options?.apiKey);
    const { token, projectId } = parseAntigravityApiKey(apiKey);
    const built = buildAntigravityRequest({
      model,
      context: this.context,
      options,
      projectId,
      now: settings.now(),
      placement: settings.placement,
    });
    if (built.resolution.level !== undefined) output.providerThinkingLevel = built.resolution.level;
    const replacement = await options?.onPayload?.(built.envelope, model);
    this.throwIfAborted();
    return {
      url: v1InternalUrl(
        model.baseUrl || DEFAULT_ANTIGRAVITY_ENDPOINT,
        "streamGenerateContent",
        "alt=sse",
      ),
      body: requireSerializedBody(
        JSON.stringify(replacement === undefined ? built.envelope : replacement),
      ),
      headers: requestHeaders(token, model.headers, options?.headers),
      fetch: settings.fetch,
      model,
      options,
      accumulator: new ResponseAccumulator(output, this.stream, model),
      headerTimeoutMs: settings.headerTimeoutMs,
      idleTimeoutMs: settings.idleTimeoutMs,
      now: settings.now,
    };
  }

  private async attemptWithRetries(attempt: AttemptContext): Promise<void> {
    const { accumulator } = attempt;
    for (let retry = 0; ; retry += 1) {
      try {
        await attemptOnce(attempt);
        return;
      } catch (error) {
        if (this.signal?.aborted || accumulator.emittedContent) throw error;
        if (!(error instanceof AntigravityError)) throw error;
        const wait = retryDelayFor(
          error,
          retry,
          this.settings.maxRetries,
          this.settings.maxDelayMs,
        );
        if (wait === undefined) throw error;
        accumulator.resetAttempt();
        await this.settings.sleep(wait, this.signal);
        this.throwIfAborted();
      }
    }
  }

  private async run(): Promise<void> {
    const attempt = await this.prepareAttempt();
    await this.attemptWithRetries(attempt);
    attempt.accumulator.close();
    this.throwIfAborted();
    assertCompletedOutput(this.output);
  }

  private errorMessageFor(failure: Error | undefined): string {
    if (this.signal?.aborted) return "Request was aborted";
    if (failure instanceof AntigravityError) return failure.message;
    return formatAntigravityErrorMessage({
      kind: "malformed_response",
      detail: failure?.message ?? "unexpected transport failure",
    });
  }

  async settleRun(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      this.output.stopReason = this.signal?.aborted ? "aborted" : "error";
      this.output.errorMessage = this.errorMessageFor(error instanceof Error ? error : undefined);
      this.settle("error");
      return;
    }
    this.settle("done");
  }
}

export function streamGoogleAntigravityWith(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  deps: AntigravityStreamDeps,
): AssistantMessageEventStream {
  const run = new AntigravityStreamRun(model, context, options, deps);
  void run.settleRun();
  return run.stream;
}

export function streamGoogleAntigravity(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  return streamGoogleAntigravityWith(model, context, options, {});
}
