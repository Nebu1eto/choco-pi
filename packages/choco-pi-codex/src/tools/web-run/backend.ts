import { spawn } from "node:child_process";
import {
  formatNativeBinaryError,
  nativeBinaryRecoveryMessage,
} from "@choco-pi/code-mode/native-binary-error";
import type { CodexToolProvider } from "../../adapter/codex-tool-provider.ts";
import {
  codexToolProviderEnv,
  OPENAI_PLATFORM_WEB_RUN_UNSUPPORTED_REASON,
} from "../../adapter/codex-tool-provider.ts";
import type { BoundaryRecord, BoundaryValue } from "@choco-pi/code-mode/tools/boundary";
import { isNumberValue, isObjectValue, isStringValue } from "@choco-pi/code-mode/tools/boundary";

export type CodexWebRunTransportErrorKind =
  | "missing_binary"
  | "cancelled"
  | "stale_session"
  | "auth"
  | "config"
  | "request"
  | "network"
  | "quota"
  | "transport"
  | "protocol";

export class CodexWebRunTransportError extends Error {
  readonly kind: CodexWebRunTransportErrorKind;
  readonly status: number | undefined;

  constructor(
    kind: CodexWebRunTransportErrorKind,
    message: string,
    options: ErrorOptions & { status?: number | undefined } = {},
  ) {
    super(message, options);
    this.name = "CodexWebRunTransportError";
    this.kind = kind;
    this.status = options.status;
  }
}

export interface OpenAICodexWebRunRequest {
  binaryPath: string | undefined;
  params: BoundaryRecord;
  provider: CodexToolProvider;
  sessionId: string;
  model?: string | undefined;
  signal?: AbortSignal | undefined | null;
  isSessionCurrent?: (() => boolean) | undefined;
}

export interface OpenAICodexWebRunResult {
  text: string;
  details: BoundaryRecord;
}

interface WebRunRequest extends BoundaryRecord {
  id: string;
  model?: string | undefined;
}

interface StructuredFailure {
  status: number | undefined;
  code: string | undefined;
  message: string | undefined;
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
]);
const TERMINATION_GRACE_MS = 100;

function redactSecrets(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

function errorCode(value: BoundaryValue): string | undefined {
  if (!isObjectValue(value)) return undefined;
  return isStringValue(value.code) ? value.code : undefined;
}

function structuredFailure(text: string): StructuredFailure | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObjectValue(parsed)) return undefined;
  const nested = isObjectValue(parsed.error) ? parsed.error : undefined;
  const statusValue = parsed.status ?? parsed.status_code ?? nested?.status;
  const codeValue = parsed.code ?? nested?.code;
  const messageValue = parsed.message ?? nested?.message;
  return {
    status: isNumberValue(statusValue) ? statusValue : undefined,
    code: isStringValue(codeValue) ? codeValue : undefined,
    message: isStringValue(messageValue) ? messageValue : undefined,
  };
}

function classifyStructuredFailure(failure: StructuredFailure): CodexWebRunTransportErrorKind {
  if (failure.status === 401 || failure.status === 403) return "auth";
  if (failure.status === 429) return "quota";
  if (failure.status !== undefined && failure.status >= 400 && failure.status < 500)
    return "request";
  if (failure.status !== undefined && failure.status >= 500) return "transport";
  switch (failure.code) {
    case "authentication_error":
    case "invalid_api_key":
      return "auth";
    case "insufficient_quota":
    case "rate_limit_exceeded":
      return "quota";
    case "invalid_request_error":
      return "request";
    case undefined:
    default:
      return "transport";
  }
}

function assertRunnable(
  signal: AbortSignal | undefined | null,
  isSessionCurrent: (() => boolean) | undefined,
): void {
  if (signal?.aborted) throw new CodexWebRunTransportError("cancelled", "web_run was cancelled");
  if (isSessionCurrent && !isSessionCurrent())
    throw new CodexWebRunTransportError("stale_session", "web_run session is no longer current");
}

function processErrorKind(error: Error): CodexWebRunTransportErrorKind {
  const errorValue = errorCode(error);
  if (errorValue === "ENOENT") return "missing_binary";
  if (NETWORK_ERROR_CODES.has(errorValue ?? "")) return "network";
  return "transport";
}

function processFailure(
  error: Error,
  binaryPath: string,
  secrets: readonly string[],
): CodexWebRunTransportError {
  return new CodexWebRunTransportError(
    processErrorKind(error),
    redactSecrets(formatNativeBinaryError("web_run", error, { binaryPath }), secrets),
    { cause: error },
  );
}

function exitFailure(
  code: number | null,
  stderr: string,
  secrets: readonly string[],
): CodexWebRunTransportError | undefined {
  if (code === 0) return undefined;
  const redactedStderr = redactSecrets(stderr, secrets).trim();
  const detail = redactedStderr || `web_run exited with code ${code ?? "unknown"}`;
  const nativeFailure = nativeBinaryRecoveryMessage("web_run", detail);
  if (nativeFailure) return new CodexWebRunTransportError("transport", nativeFailure);
  const failure = structuredFailure(redactedStderr);
  const failureMessage = failure?.message?.trim();
  return new CodexWebRunTransportError(
    failure ? classifyStructuredFailure(failure) : "transport",
    failureMessage === undefined || failureMessage === "" ? detail : failureMessage,
    { status: failure?.status },
  );
}

function runWebRunBinary(
  binaryPath: string,
  request: WebRunRequest,
  env: NodeJS.ProcessEnv,
  secrets: readonly string[],
  signal: AbortSignal | undefined | null,
  isSessionCurrent: (() => boolean) | undefined,
): Promise<string> {
  return new Promise((resolve, reject) => {
    assertRunnable(signal, isSessionCurrent);

    let stdout = "";
    let stderr = "";
    let settled = false;
    let processError: Error | undefined;
    let terminationError: CodexWebRunTransportError | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(binaryPath, ["-"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const terminate = (error: CodexWebRunTransportError) => {
      terminationError ??= error;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
    };
    const onAbort = () => {
      terminate(new CodexWebRunTransportError("cancelled", "web_run was cancelled"));
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      processError = error;
    });
    child.on("close", (code) => {
      finish(() => {
        const failure =
          terminationError ??
          (processError
            ? processFailure(processError, binaryPath, secrets)
            : exitFailure(code, stderr, secrets));
        if (failure) reject(failure);
        else resolve(stdout);
      });
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin.on("error", (error) => {
      if (settled) return;
      processError = error;
      terminate(
        new CodexWebRunTransportError("transport", redactSecrets(error.message, secrets), {
          cause: error,
        }),
      );
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function formatWebRunOutput(parsed: BoundaryRecord): string | undefined {
  const outputText = parsed.output ?? parsed.output_text ?? parsed.text;
  if (isStringValue(outputText) && outputText.trim()) return outputText;
  if (parsed.search_results !== undefined) return JSON.stringify(parsed, null, 2);
  if (Array.isArray(parsed.content) || Array.isArray(parsed.open) || Array.isArray(parsed.find))
    return JSON.stringify(parsed, null, 2);
  return undefined;
}

async function executeCodexWebRun(
  options: OpenAICodexWebRunRequest,
  requireOpenAI: boolean,
): Promise<OpenAICodexWebRunResult> {
  const binaryPath = options.binaryPath;
  const sessionId = options.sessionId;
  const model = options.model;
  const signal = options.signal;
  const isSessionCurrent = options.isSessionCurrent;
  const params = options.params;
  const provider = options.provider;
  assertRunnable(signal, isSessionCurrent);
  if (!binaryPath)
    throw new CodexWebRunTransportError(
      "missing_binary",
      `web_run binary is not bundled for ${process.platform}-${process.arch}`,
    );
  if (requireOpenAI && provider.route !== "openai-codex")
    throw new CodexWebRunTransportError(
      "config",
      "Native OpenAI web search requires the OpenAI Codex subscription transport",
    );
  if (provider.openAIPlatform)
    throw new CodexWebRunTransportError("config", OPENAI_PLATFORM_WEB_RUN_UNSUPPORTED_REASON);
  const request: WebRunRequest = { ...params, id: sessionId };
  if (model) request.model = model;
  const stdout = await runWebRunBinary(
    binaryPath,
    request,
    codexToolProviderEnv(provider),
    [provider.token, provider.accountId],
    signal,
    isSessionCurrent,
  );
  assertRunnable(signal, isSessionCurrent);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new CodexWebRunTransportError(
      "protocol",
      "web_run returned invalid structured JSON output",
      { cause: error },
    );
  }
  if (!isObjectValue(parsed))
    throw new CodexWebRunTransportError(
      "protocol",
      "web_run returned invalid structured JSON output",
    );
  const output = formatWebRunOutput(parsed);
  if (!output) throw new CodexWebRunTransportError("protocol", "web_run search returned no output");
  return { text: output, details: parsed };
}

export function executeConfiguredCodexWebRun(
  options: OpenAICodexWebRunRequest,
): Promise<OpenAICodexWebRunResult> {
  return executeCodexWebRun(options, false);
}

export function executeOpenAICodexWebRun(
  options: OpenAICodexWebRunRequest,
): Promise<OpenAICodexWebRunResult> {
  return executeCodexWebRun(options, true);
}
