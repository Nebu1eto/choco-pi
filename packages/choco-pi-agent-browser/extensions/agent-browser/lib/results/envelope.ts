import { parseJsonValue } from "@choco-pi/shared/json";
import { readFile } from "node:fs/promises";

import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRecord, isRuntimeArray, type RuntimeRecord } from "../parsing.ts";
import { detectConfirmationRequired } from "./confirmation.ts";
import { validateUpstreamErrorCode } from "./categories.ts";
import type { AgentBrowserBatchResult, AgentBrowserEnvelope } from "./contracts.ts";
import { stringifyUnknown } from "./text.ts";

function hasStructuredBatchStepFailure<Value>(
  data: Value,
): data is Value & AgentBrowserBatchResult[] {
  return isRuntimeArray(data) && data.some((item) => isRecord(item) && item.success === false);
}

export function isAgentBrowserEnvelope<Value>(value: Value): value is Value & AgentBrowserEnvelope {
  return isRecord(value) && hasRuntimeType(value.success, "boolean");
}

async function readEnvelopeSource(options: {
  stdout: string;
  stdoutPath?: string;
}): Promise<string> {
  if (!options.stdoutPath) {
    return options.stdout;
  }

  try {
    return await readFile(options.stdoutPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`agent-browser output spill file could not be read: ${message}`);
  }
}

function extractEnvelopeErrorText(error: RuntimeValue): string | undefined {
  if (hasRuntimeType(error, "string")) {
    return error.trim() || undefined;
  }
  if (hasRuntimeType(error, "number") || hasRuntimeType(error, "boolean")) {
    return String(error);
  }
  if (isRuntimeArray(error)) {
    const parts = error
      .map((item) => extractEnvelopeErrorText(item) ?? stringifyUnknown(item))
      .filter((item) => item.length > 0);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!isRecord(error)) {
    return error == null ? undefined : stringifyUnknown(error);
  }

  for (const key of ["message", "error", "details", "cause", "stderr"] as const) {
    const value = extractEnvelopeErrorText(error[key]);
    if (value) return value;
  }

  const fallback = stringifyUnknown(error).trim();
  return fallback.length > 0 && fallback !== "{}" ? fallback : undefined;
}

const UPSTREAM_ERROR_CODE_MAX_DEPTH = 3;

function findUpstreamErrorCode(error: RuntimeValue, depth: number): string | undefined {
  if (!isRecord(error) || depth > UPSTREAM_ERROR_CODE_MAX_DEPTH) return undefined;
  const direct = hasRuntimeType(error.code, "string")
    ? validateUpstreamErrorCode(error.code)
    : undefined;
  if (direct) return direct;
  for (const key of ["error", "cause", "details"] as const) {
    const nested = findUpstreamErrorCode(error[key], depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

export function extractUpstreamErrorCode(
  envelope: AgentBrowserEnvelope | undefined,
): string | undefined {
  if (envelope?.success !== false) return undefined;
  const top = findUpstreamErrorCode(envelope.error, 0);
  if (top) return top;
  if (!isRuntimeArray(envelope.data)) return undefined;
  for (const step of envelope.data) {
    if (isRecord(step) && step.success === false) {
      const nested = findUpstreamErrorCode(step.error, 0);
      if (nested) return nested;
    }
  }
  return undefined;
}

type EnvelopeParseResult = { envelope?: AgentBrowserEnvelope; parseError?: string };

function getPluginEnvelope(parsed: RuntimeRecord<RuntimeValue>): AgentBrowserEnvelope | undefined {
  const keys = Object.keys(parsed);
  if (keys.length !== 1) return undefined;
  if (keys[0] === "plugins" && Array.isArray(parsed.plugins)) {
    return { success: true, data: { plugins: parsed.plugins } };
  }
  if (keys[0] === "plugin" && isRecord(parsed.plugin) && !Array.isArray(parsed.plugin)) {
    return { success: true, data: { plugin: parsed.plugin } };
  }
  return undefined;
}

function liftTopLevelEnvelopeData(parsed: AgentBrowserEnvelope): AgentBrowserEnvelope {
  if (Object.hasOwn(parsed, "data")) return parsed;
  const { success, error, ...topLevelData } = parsed;
  return Object.keys(topLevelData).length > 0 ? { error, success, data: topLevelData } : parsed;
}

function interpretEnvelopeJson(parsed: RuntimeValue): EnvelopeParseResult {
  if (isRuntimeArray(parsed)) {
    return {
      envelope: {
        success: parsed.every((item) => !isRecord(item) || item.success !== false),
        data: parsed,
      },
    };
  }
  if (!isRecord(parsed)) {
    return { parseError: "agent-browser returned JSON, but it was not an object envelope." };
  }
  const pluginEnvelope = getPluginEnvelope(parsed);
  if (pluginEnvelope) return { envelope: pluginEnvelope };
  if (!("success" in parsed)) {
    return {
      parseError: "agent-browser returned an invalid JSON envelope: missing boolean success field.",
    };
  }
  if (!isAgentBrowserEnvelope(parsed)) {
    return {
      parseError: "agent-browser returned an invalid JSON envelope: success field must be boolean.",
    };
  }
  return { envelope: liftTopLevelEnvelopeData(parsed) };
}

export async function parseAgentBrowserEnvelope(
  options: string | { stdout: string; stdoutPath?: string },
): Promise<EnvelopeParseResult> {
  let stdout: string;
  try {
    stdout = hasRuntimeType(options, "string") ? options : await readEnvelopeSource(options);
  } catch (error) {
    return { parseError: error instanceof Error ? error.message : String(error) };
  }

  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { parseError: "agent-browser returned no JSON output." };
  }

  try {
    return interpretEnvelopeJson(parseJsonValue(trimmed));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { parseError: `agent-browser returned invalid JSON: ${message}` };
  }
}

function buildInvocationLabel(options: { command?: string; effectiveArgs?: string[] }): string {
  if (options.effectiveArgs && options.effectiveArgs.length > 0) {
    return `agent-browser ${options.effectiveArgs.join(" ")}`;
  }
  if (options.command && options.command.trim().length > 0) {
    return `agent-browser ${options.command.trim()}`;
  }
  return "agent-browser";
}

function appendWrapperRecoveryHint(message: string, wrapperRecoveryHint?: string): string {
  const hint = wrapperRecoveryHint?.trim();
  return hint ? `${message}\n${hint}` : message;
}

function buildFailureFallback(options: {
  command?: string;
  effectiveArgs?: string[];
  exitCode: number;
  wrapperRecoveryHint?: string;
}): string {
  const invocation = buildInvocationLabel(options);
  const exitSuffix = options.exitCode !== 0 ? ` (exit code ${options.exitCode})` : "";
  return appendWrapperRecoveryHint(
    `${invocation} reported failure${exitSuffix}.`,
    options.wrapperRecoveryHint,
  );
}

function buildExitCodeFallback(options: {
  command?: string;
  effectiveArgs?: string[];
  exitCode: number;
  wrapperRecoveryHint?: string;
}): string {
  const invocation = buildInvocationLabel(options);
  return appendWrapperRecoveryHint(
    `${invocation} exited with code ${options.exitCode}.`,
    options.wrapperRecoveryHint,
  );
}

function buildWatchdogTimeoutMessage(options: { timeoutMs?: number }): string {
  const timeoutText =
    options.timeoutMs === undefined
      ? "the wrapper watchdog"
      : `the ${options.timeoutMs}ms wrapper watchdog`;
  const ipcTiming =
    options.timeoutMs !== undefined && options.timeoutMs <= 30_000
      ? "before the upstream CLI entered its 30s IPC retry path"
      : "after waiting beyond the upstream CLI's 30s IPC retry window";
  return [
    `agent-browser exceeded ${timeoutText} and was stopped ${ipcTiming}.`,
    "Prefer a condition wait or split long work into shorter calls; for legitimately long opens or captures, pass agent_browser timeout_ms with a bounded higher value and inspect details.timeoutPartialProgress before retrying.",
  ].join(" ");
}

function isUpstreamIpcReadTimeoutMessage(message: string): boolean {
  return /Failed to read: Resource temporarily unavailable(?: \(os error \d+\))?.*daemon may be busy or unresponsive/i.test(
    message,
  );
}

function buildUpstreamIpcReadTimeoutMessage(): string {
  return [
    "agent-browser hit the upstream CLI 30s IPC read timeout while waiting for the daemon response.",
    'The daemon may still be alive; do not blindly retry a non-idempotent command. Prefer a shorter command, split long waits, or retry with session_mode: "fresh" after checking tab list.',
  ].join(" ");
}

function maybeAppendStaleRefHint(message: string, args?: string[]): string {
  const usedRef = args?.some((arg) => /^@e\d+\b/.test(arg)) ?? false;
  if (!usedRef || !/could not locate element|element not found|no element/i.test(message)) {
    return message;
  }
  return [
    message,
    'This @ref may be stale after navigation, scrolling, or a DOM update. Run `agent_browser` with `{ "args": ["snapshot", "-i"] }` again and retry with a current ref, or use a stable `find` locator.',
  ].join("\n");
}

interface AgentBrowserErrorTextOptions {
  aborted: boolean;
  command?: string;
  effectiveArgs?: string[];
  envelope?: AgentBrowserEnvelope;
  exitCode: number;
  parseError?: string;
  plainTextInspection: boolean;
  spawnError?: Error;
  staleRefArgs?: string[];
  stderr: string;
  timedOut?: boolean;
  timeoutMs?: number;
  wrapperRecoveryHint?: string;
}

function getEnvelopeFailureText(
  options: AgentBrowserErrorTextOptions,
  envelope: AgentBrowserEnvelope,
): string | undefined {
  const reportsStructuredFailure =
    hasStructuredBatchStepFailure(envelope.data) || detectConfirmationRequired(envelope.data);
  if (reportsStructuredFailure && envelope.error === undefined) return undefined;
  const envelopeErrorText = extractEnvelopeErrorText(envelope.error);
  if (envelopeErrorText && isUpstreamIpcReadTimeoutMessage(envelopeErrorText)) {
    return buildUpstreamIpcReadTimeoutMessage();
  }
  const fallback = envelopeErrorText ?? (options.stderr.trim() || buildFailureFallback(options));
  return maybeAppendStaleRefHint(fallback, options.staleRefArgs ?? options.effectiveArgs);
}

export function getAgentBrowserErrorText(
  options: AgentBrowserErrorTextOptions,
): string | undefined {
  const { envelope } = options;
  if (options.plainTextInspection) return undefined;
  if (options.timedOut) return buildWatchdogTimeoutMessage(options);
  if (options.aborted) return "agent-browser was aborted.";
  if (options.spawnError) return options.spawnError.message;
  if (options.parseError) return options.parseError;
  if (envelope?.success === false) return getEnvelopeFailureText(options, envelope);
  if (options.exitCode !== 0) {
    return options.stderr.trim() || buildExitCodeFallback(options);
  }
  return undefined;
}
