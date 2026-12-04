import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { getCachedWebSearchConfig, loadWebSearchConfig } from "./config-loader.ts";
import { hasCredentialSource, resolveCredential, redactCredential } from "./credential-source.ts";
import { parseJsonValue } from "@choco-pi/shared/json";
import { isStringValue } from "./value-guards.ts";

const DEFAULT_API_HOST = "https://www.datalab.to";
const API_PREFIX = "/api/v1";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 300;
const CLEANUP_TIMEOUT_MS = 5_000;

export type DatalabMode = "fast" | "balanced" | "accurate";
export type DatalabProcessingLocation = "eu" | "us";

export const DATALAB_MODE_VALUES = new Set<DatalabMode>(["fast", "balanced", "accurate"]);
export const DATALAB_LOCATION_VALUES = new Set<DatalabProcessingLocation>(["eu", "us"]);
export const DEFAULT_DATALAB_MODE: DatalabMode = "balanced";
export const DEFAULT_PROCESSING_LOCATION: DatalabProcessingLocation = "us";
export const DEFAULT_DATALAB_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject {
  [key: string]: JsonValue | undefined;
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function isNumber(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function primitiveString(value: JsonValue | undefined): string | null {
  return isStringValue(value) ? value : null;
}

function normalizeString(value: JsonValue | undefined): string | null {
  const stringValue = primitiveString(value);
  if (stringValue === null) return null;
  const normalized = stringValue.trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeFileId(value: JsonValue | undefined): string | null {
  if (isNumber(value) && Number.isFinite(value)) return String(value);
  return normalizeString(value);
}

export function isDatalabApiAvailable(): boolean {
  return hasCredentialSource({
    provider: "Datalab",
    configuredValue: getCachedWebSearchConfig().datalabApiKey,
    environmentValue: process.env.DATALAB_API_KEY,
  });
}

export async function getDatalabApiKey(signal?: AbortSignal): Promise<string | null> {
  const config = await loadWebSearchConfig();
  return resolveCredential({
    provider: "Datalab",
    configuredValue: config.datalabApiKey,
    environmentValue: process.env.DATALAB_API_KEY,
    signal,
  });
}

export function getDatalabApiBase(): string {
  const normalized = normalizeString(process.env.DATALAB_API_BASE)?.replace(/\/+$/, "");
  if (normalized) return normalized;
  return `${DEFAULT_API_HOST}${API_PREFIX}`;
}

export function getDatalabProcessingLocation(): DatalabProcessingLocation {
  const value =
    normalizeString(process.env.DATALAB_PROCESSING_LOCATION) ?? DEFAULT_PROCESSING_LOCATION;
  const normalized = value.toLowerCase();
  if (normalized !== "eu" && normalized !== "us") {
    throw new Error(
      `Failed to parse DATALAB_PROCESSING_LOCATION: expected "eu" or "us", got "${value}"`,
    );
  }
  return normalized;
}

export function normalizeDatalabMode(value: RuntimeValue): DatalabMode {
  if (!isStringValue(value)) return DEFAULT_DATALAB_MODE;
  const raw = value.trim();
  if (!raw) return DEFAULT_DATALAB_MODE;
  const normalized = raw.toLowerCase();
  if (normalized === "fast" || normalized === "balanced" || normalized === "accurate")
    return normalized;
  throw new Error(
    `Failed to parse datalab mode: expected "fast", "balanced", or "accurate", got "${value}"`,
  );
}

export interface DatalabPDFExtractOptions {
  maxPages: number;
  title: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  mode?: DatalabMode;
  processingLocation?: DatalabProcessingLocation;
}

export interface DatalabPDFExtractResult {
  markdown: string;
  pages: number;
  parseQualityScore?: number;
}

interface DatalabUploadRequest extends JsonObject {
  file_id?: JsonValue;
  upload_url?: JsonValue;
  reference?: JsonValue;
}

interface DatalabConfirmResponse extends JsonObject {
  file_id?: JsonValue;
  reference?: JsonValue;
}

interface DatalabConversionState extends JsonObject {
  status?: JsonValue;
  request_check_url?: JsonValue;
  markdown?: JsonValue;
  page_count?: JsonValue;
  parse_quality_score?: JsonValue;
  error?: JsonValue;
}

interface DatalabFile {
  id: string;
  reference: string | null;
}

function conversionTimeoutMs(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : DEFAULT_TIMEOUT_MS;
}

async function requireDatalabApiKey(signal: AbortSignal | undefined): Promise<string> {
  signal?.throwIfAborted();
  const apiKey = await getDatalabApiKey(signal);
  signal?.throwIfAborted();
  if (!apiKey) {
    throw new Error("Datalab PDF conversion requires a configured Datalab API key");
  }
  return apiKey;
}

export async function extractPDFViaDatalab(
  buffer: ArrayBuffer,
  options: DatalabPDFExtractOptions,
): Promise<DatalabPDFExtractResult> {
  const apiKey = await requireDatalabApiKey(options.signal);
  const mode = options.mode ?? normalizeDatalabMode(process.env.DATALAB_MODE);
  const processingLocation = options.processingLocation ?? getDatalabProcessingLocation();
  const deadline = Date.now() + conversionTimeoutMs(options.timeoutMs);

  const upload = await requestUploadUrl({
    apiKey,
    title: options.title,
    processingLocation,
    signal: options.signal,
    deadline,
  });
  const uploadUrl = primitiveString(upload.upload_url);
  if (!uploadUrl) {
    throw new Error("Datalab PDF conversion failed: missing upload_url");
  }
  const uploadFileId = normalizeFileId(upload.file_id);
  if (!uploadFileId) {
    throw new Error("Datalab PDF conversion failed: missing file_id");
  }

  const file: DatalabFile = { id: uploadFileId, reference: normalizeString(upload.reference) };
  try {
    await uploadPdf(apiKey, uploadUrl, buffer, options.signal, deadline);
    const reference = await confirmDatalabFile(apiKey, file, options.signal, deadline);
    const submitted = await submitConversion(apiKey, reference, mode, options, deadline);
    return await awaitConversion(apiKey, submitted, options.signal, deadline);
  } finally {
    void deleteDatalabFile(apiKey, file.id);
  }
}

async function uploadPdf(
  apiKey: string,
  uploadUrl: string,
  buffer: ArrayBuffer,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<void> {
  const put = await fetchDatalab(
    uploadUrl,
    {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: new Blob([buffer], { type: "application/pdf" }),
      signal: withTimeout(signal, remaining(deadline)),
    },
    apiKey,
  );
  if (!put.ok) {
    throw new Error(`Datalab PDF upload failed: HTTP ${put.status} ${put.statusText}`);
  }
}

async function confirmDatalabFile(
  apiKey: string,
  file: DatalabFile,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<string> {
  const confirmed = await confirmUpload(apiKey, file.id, signal, deadline);
  file.id = normalizeFileId(confirmed.file_id) ?? file.id;
  file.reference = normalizeString(confirmed.reference) ?? file.reference;
  if (!file.reference) {
    throw new Error("Datalab PDF conversion failed: missing file reference");
  }
  return file.reference;
}

async function submitConversion(
  apiKey: string,
  reference: string,
  mode: DatalabMode,
  options: DatalabPDFExtractOptions,
  deadline: number,
): Promise<DatalabConversionState> {
  const form = new FormData();
  form.append("file_url", reference);
  form.append("output_format", "markdown");
  form.append("mode", mode);
  form.append("max_pages", String(options.maxPages));
  form.append("paginate", "true");

  const submit = await fetchDatalab(
    `${getDatalabApiBase()}/convert`,
    {
      method: "POST",
      headers: { "x-api-key": apiKey },
      body: form,
      signal: withTimeout(options.signal, remaining(deadline)),
    },
    apiKey,
  );
  return readJsonResponse(submit, apiKey);
}

function settledConversion(state: DatalabConversionState): DatalabPDFExtractResult | null {
  if (state.status === "complete") return toResult(state);
  if (state.status === "failed") {
    throw new Error(`Datalab PDF conversion failed: ${datalabErrorText(state.error)}`);
  }
  return null;
}

async function awaitConversion(
  apiKey: string,
  submitted: DatalabConversionState,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<DatalabPDFExtractResult> {
  const immediate = settledConversion(submitted);
  if (immediate) return immediate;
  const checkUrl = normalizeCheckUrl(submitted.request_check_url);
  while (Date.now() < deadline) {
    await sleep(Math.min(DEFAULT_POLL_INTERVAL_MS, remaining(deadline)), signal);
    if (Date.now() >= deadline) break;
    const poll = await fetchDatalab(
      checkUrl,
      {
        method: "GET",
        headers: { "x-api-key": apiKey },
        signal: withTimeout(signal, remaining(deadline)),
      },
      apiKey,
    );
    const settled = settledConversion(await readJsonResponse(poll, apiKey));
    if (settled) return settled;
  }
  throw new Error("Datalab PDF conversion timed out");
}

async function requestUploadUrl(options: {
  apiKey: string;
  title: string;
  processingLocation: DatalabProcessingLocation;
  signal: AbortSignal | undefined;
  deadline: number;
}): Promise<DatalabUploadRequest> {
  const { apiKey, title, processingLocation, signal, deadline } = options;
  const response = await fetchDatalab(
    `${getDatalabApiBase()}/files/upload`,
    {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        filename: `${datalabFilename(title)}.pdf`,
        content_type: "application/pdf",
        processing_location: processingLocation,
      }),
      signal: withTimeout(signal, remaining(deadline)),
    },
    apiKey,
  );
  return readJsonResponse(response, apiKey);
}

async function confirmUpload(
  apiKey: string,
  fileId: string,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<DatalabConfirmResponse> {
  const response = await fetchDatalab(
    `${getDatalabApiBase()}/files/${encodeURIComponent(fileId)}/confirm`,
    {
      method: "GET",
      headers: { "x-api-key": apiKey },
      signal: withTimeout(signal, remaining(deadline)),
    },
    apiKey,
  );
  return readJsonResponse(response, apiKey);
}

async function deleteDatalabFile(apiKey: string, fileId: string): Promise<void> {
  try {
    await fetchDatalab(
      `${getDatalabApiBase()}/files/${encodeURIComponent(fileId)}`,
      {
        method: "DELETE",
        headers: { "x-api-key": apiKey },
        signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      },
      apiKey,
    );
  } catch {}
}

function toResult(state: DatalabConversionState): DatalabPDFExtractResult {
  const markdown = normalizeString(state.markdown);
  if (!markdown) {
    throw new Error("Datalab PDF conversion returned empty markdown");
  }
  const quality = state.parse_quality_score;
  const result: DatalabPDFExtractResult = {
    markdown,
    pages: numericField(state.page_count) ?? countPageMarkers(markdown),
  };
  if (isNumber(quality) && Number.isFinite(quality)) result.parseQualityScore = quality;
  return result;
}

function numericField(value: JsonValue | undefined): number | null {
  return isNumber(value) && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function countPageMarkers(markdown: string): number {
  return [...markdown.matchAll(/^<!-- Page (\d+) -->$/gm)].length;
}

function normalizeCheckUrl(value: JsonValue | undefined): string {
  const stringValue = primitiveString(value);
  if (!stringValue?.trim()) {
    throw new Error("Datalab PDF conversion failed: missing request_check_url");
  }
  const apiBase = getDatalabApiUrl();
  let checkUrl: URL;
  try {
    checkUrl = new URL(stringValue.trim(), apiBase);
  } catch {
    throw new Error("Datalab PDF conversion failed: invalid request_check_url");
  }
  if (checkUrl.origin !== apiBase.origin) {
    throw new Error("Datalab PDF conversion failed: request_check_url has an unexpected origin");
  }
  return checkUrl.toString();
}

function getDatalabApiUrl(): URL {
  try {
    return new URL(getDatalabApiBase());
  } catch {
    throw new Error("Failed to parse DATALAB_API_BASE: expected an absolute URL");
  }
}

function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

function datalabErrorText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "unknown error";
  if (isStringValue(value)) return value;
  return JSON.stringify(value);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const aborted = await new Promise<boolean>((resolve) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onTimeout = () => {
      cleanup();
      resolve(false);
    };
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(true);
    };
    const timer = setTimeout(onTimeout, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  if (aborted) signal?.throwIfAborted();
}

async function fetchDatalab(url: string, init: RequestInit, apiKey: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: init.redirect ?? "error" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactCredential(message, apiKey);
    if (redacted === message) throw error;
    const redactedError = new Error(redacted);
    if (error instanceof Error) redactedError.name = error.name;
    throw redactedError;
  }
}

async function readJsonResponse(response: Response, apiKey: string): Promise<JsonObject> {
  const text = await readResponseText(response);
  if (!response.ok) {
    const detail = text.trim().slice(0, MAX_ERROR_BODY_BYTES);
    const message = detail
      ? `Datalab PDF conversion failed: HTTP ${response.status} ${response.statusText}: ${detail}`
      : `Datalab PDF conversion failed: HTTP ${response.status} ${response.statusText}`;
    throw new Error(redactCredential(message, apiKey));
  }
  return parseJsonRecord(text);
}

function parseJsonRecord(text: string): JsonObject {
  let parsed: JsonValue;
  try {
    parsed = parseJsonValue(text);
  } catch (error) {
    throw new Error("Datalab PDF conversion returned invalid JSON", { cause: error });
  }
  if (!isJsonObject(parsed)) {
    throw new Error("Datalab PDF conversion returned invalid JSON object");
  }
  return parsed;
}

async function readResponseText(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    throw new Error("Datalab PDF conversion response too large");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytesRead = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Datalab PDF conversion response too large");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

function datalabFilename(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "document"
  );
}
