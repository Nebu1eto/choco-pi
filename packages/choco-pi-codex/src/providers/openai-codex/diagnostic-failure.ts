import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { isString, isNumber } from "@choco-pi/code-mode/value-guards";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import type {
  CodexDiagnosticsFailure,
  CodexDiagnosticsFailureCategory,
  CodexDiagnosticsSink,
} from "./types.ts";

type DiagnosticRecord = JsonObject;

function record(value: BoundaryValue): DiagnosticRecord | undefined {
  return isJsonObject(value) ? value : undefined;
}

function safeCode(value: BoundaryValue): string | undefined {
  return isString(value) && /^[a-z0-9_.-]{1,64}$/i.test(value) ? value : undefined;
}

function statusCode(value: BoundaryValue): number | undefined {
  const parsed = isString(value) && /^\d{3}$/.test(value) ? Number(value) : value;
  return isNumber(parsed) && Number.isInteger(parsed) && parsed >= 100 && parsed <= 599
    ? parsed
    : undefined;
}

function category(description: string): CodexDiagnosticsFailureCategory {
  if (/abort/i.test(description)) return "aborted";
  if (/401|403|unauthori[sz]ed|forbidden|authentication|token expired/i.test(description))
    return "authentication";
  if (/websocket_connection_limit_reached|connection limit/i.test(description))
    return "connection_limit";
  if (/1009|message too big/i.test(description)) return "message_too_big";
  if (/previous_response_not_found|previous response.*not found/i.test(description))
    return "previous_response_missing";
  if (/server_is_overloaded|slow_down|overload/i.test(description)) return "overload";
  if (/rate.?limit|429/i.test(description)) return "rate_limit";
  if (/timed? out|timeout/i.test(description)) return "timeout";
  if (/protocol|invalid response|unhandled.*status/i.test(description)) return "protocol";
  if (/websocket|socket|connection|network|fetch/i.test(description)) return "connection";
  if (description) return "transport";
  return "unknown";
}

interface DiagnosticLayers {
  readonly outer: DiagnosticRecord | undefined;
  readonly payload: DiagnosticRecord | undefined;
  readonly responseError: DiagnosticRecord | undefined;
}

function diagnosticLayers(error: BoundaryValue): DiagnosticLayers {
  const outer = record(error);
  const payload = record(outer?.payload);
  const response = record(payload?.response);
  return { outer, payload, responseError: record(response?.error) };
}

function failureCode({ outer, payload, responseError }: DiagnosticLayers): string | undefined {
  return (
    safeCode(outer?.code) ??
    safeCode(payload?.code) ??
    safeCode(responseError?.code) ??
    safeCode(responseError?.type)
  );
}

function failureStatus({ outer, payload, responseError }: DiagnosticLayers): number | undefined {
  return (
    statusCode(outer?.status) ?? statusCode(payload?.status) ?? statusCode(responseError?.status)
  );
}

function errorText(error: BoundaryValue): string | undefined {
  if (error instanceof Error) return error.message;
  return isString(error) ? error : undefined;
}

export function codexDiagnosticsFailure(error: BoundaryValue): CodexDiagnosticsFailure {
  const layers = diagnosticLayers(error);
  const code = failureCode(layers);
  const status = failureStatus(layers);
  const description = [
    error instanceof Error ? error.name : undefined,
    errorText(error),
    code,
    status,
  ]
    .filter((value) => value !== undefined)
    .join(" ");
  const failure: CodexDiagnosticsFailure = { category: category(description) };
  if (code) failure.code = code;
  if (status !== undefined) failure.status = status;
  return failure;
}

export function noThrowCodexDiagnosticsSink(
  sink: CodexDiagnosticsSink | undefined,
): CodexDiagnosticsSink | undefined {
  if (!sink) return undefined;
  return (event) => {
    try {
      sink(event);
    } catch {}
  };
}
