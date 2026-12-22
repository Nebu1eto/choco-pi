import { ApiError } from "./errors.ts";
import {
  asFigmaRecord,
  isStringValue,
  parseFigmaJson,
  type FigmaValue,
} from "../src/figma-values.ts";

type HeadersInput = ConstructorParameters<typeof Headers>[0];

export interface HttpClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  headers?: HeadersInput | (() => HeadersInput | Promise<HeadersInput>);
  service?: string;
}

export interface RequestJsonOptions extends Omit<RequestInit, "body" | "headers"> {
  body?: FigmaValue;
  headers?: HeadersInput;
  timeoutMs?: number;
}

export interface HttpClient {
  request(path: string, options?: RequestJsonOptions): Promise<FigmaValue>;
  get(path: string, options?: RequestJsonOptions): Promise<FigmaValue>;
  post(path: string, body?: FigmaValue, options?: RequestJsonOptions): Promise<FigmaValue>;
  download(url: string, options?: RequestJsonOptions): Promise<ArrayBuffer>;
}

export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  async function mergedHeaders(extra?: HeadersInput): Promise<Headers> {
    const headers = new Headers(
      isHeadersFactory(options.headers) ? await options.headers() : (options.headers ?? undefined),
    );
    if (extra) {
      new Headers(extra).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    return headers;
  }

  async function request(
    path: string,
    requestOptions: RequestJsonOptions = {},
  ): Promise<FigmaValue> {
    const url = buildUrl(options.baseUrl, path);
    const { body, headers: extraHeaders, timeoutMs, ...initOptions } = requestOptions;
    const headers = await mergedHeaders(extraHeaders);
    const init: RequestInit = { ...initOptions, headers };

    if (body !== undefined) {
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      init.body = isStringValue(body) ? body : JSON.stringify(body);
    }

    return fetchWithTimeout(
      url,
      init,
      (response) => parseResponse(response, options.service),
      timeoutMs ?? options.timeoutMs,
    );
  }

  async function download(
    url: string,
    requestOptions: RequestJsonOptions = {},
  ): Promise<ArrayBuffer> {
    const { body: _body, headers: _headers, timeoutMs, ...initOptions } = requestOptions;
    return fetchWithTimeout(
      url,
      initOptions,
      async (response) => {
        if (!response.ok) {
          throw new ApiError(
            response.statusText || `HTTP ${response.status}`,
            response.status,
            await safeBody(response),
            options.service,
          );
        }
        return response.arrayBuffer();
      },
      timeoutMs ?? options.timeoutMs,
    );
  }

  return {
    request,
    get: (path, requestOptions) => request(path, { ...requestOptions, method: "GET" }),
    post: (path, body, requestOptions) =>
      request(path, { ...requestOptions, method: "POST", body }),
    download,
  };
}

function buildUrl(baseUrl: string | undefined, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!baseUrl) return path;
  return `${baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}

async function fetchWithTimeout<T>(
  url: string,
  init: RequestInit,
  consume: (response: Response) => Promise<T>,
  timeoutMs = 30_000,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const upstream = init.signal;
  const abort = () => {
    controller.abort(upstream?.reason);
  };
  upstream?.addEventListener("abort", abort, { once: true });

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    timeout.refresh();
    return await consume(
      observeBody(response, controller.signal, () => {
        timeout.refresh();
      }),
    );
  } finally {
    clearTimeout(timeout);
    upstream?.removeEventListener("abort", abort);
  }
}

function observeBody(response: Response, signal: AbortSignal, onData: () => void): Response {
  if (!response.body) return response;
  const observer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      onData();
      controller.enqueue(chunk);
    },
  });
  return new Response(response.body.pipeThrough(observer, { signal }), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function parseResponse(response: Response, service?: string): Promise<FigmaValue> {
  const body = await safeBody(response);
  if (!response.ok) {
    throw new ApiError(
      extractErrorMessage(body) ?? response.statusText ?? `HTTP ${response.status}`,
      response.status,
      body,
      service,
    );
  }
  return body;
}

async function safeBody(response: Response): Promise<FigmaValue> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return parseFigmaJson(text);
  } catch {
    return text;
  }
}

function extractErrorMessage(body: FigmaValue): string | undefined {
  const record = asFigmaRecord(body);
  if (isStringValue(record.message)) return record.message;
  if (isStringValue(record.err)) return record.err;
  const errors = record.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = asFigmaRecord(errors[0]);
    if (isStringValue(first.message)) return first.message;
  }
  return undefined;
}

function isHeadersFactory(
  value: HttpClientOptions["headers"],
): value is () => HeadersInput | Promise<HeadersInput> {
  return value instanceof Function;
}
