import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withLiveCtx } from "../extension/live-context.ts";
import type { CacheDiagnosticsMode } from "../adapter/activation/config.ts";
import type {
  CodexDiagnosticsEvent,
  CodexDiagnosticsFailure,
  CodexDiagnosticsLane,
  CodexDiagnosticsTransport,
} from "../providers/openai-codex/types.ts";

const CACHE_STATUS_KEY = "codex-cache";
const CACHE_STATUS_TEXT = "Codex Cache";
export const CACHE_MISS_HOLD_MS = 3_000;

interface DiagnosticsLog {
  path: string;
  record(event: CodexDiagnosticsEvent): void;
  close(): Promise<void>;
}

export interface CodexDiagnosticsRuntime {
  record(event: CodexDiagnosticsEvent): void;
  shutdown(): Promise<void>;
}

function laneLabel(lane: CodexDiagnosticsLane): string | undefined {
  return lane === "response" ? undefined : lane;
}

function requestTransportLabel(event: Extract<CodexDiagnosticsEvent, { type: "request" }>): string {
  if (event.transport === "sse") return "SSE full";
  if (event.continuation === "delta") return "WS delta";
  return event.continuation ? `WS full (${event.continuation.replaceAll("_", " ")})` : "WS full";
}

function failureLabel(failure: CodexDiagnosticsFailure): string {
  return [failure.category.replaceAll("_", " "), failure.code, failure.status]
    .filter((value) => value !== undefined)
    .join(" • ");
}

type RequestEvent = Extract<CodexDiagnosticsEvent, { type: "request" }>;
type UsageEvent = Extract<CodexDiagnosticsEvent, { type: "usage" }>;
type TransportStatusEvent = Extract<
  CodexDiagnosticsEvent,
  { type: "prewarm-ready" | "retry" | "fallback" | "failure" }
>;

interface CodexDiagnosticsRuntimeOptions {
  mode: Exclude<CacheDiagnosticsMode, "off">;
  ctx: ExtensionContext;
  agentDir: string;
  announceLog?: boolean | undefined;
  missHoldMs?: number | undefined;
}

interface CacheStatusState {
  readonly ctx: ExtensionContext;
  readonly missHoldMs: number | undefined;
  logActive: boolean;
  logFailureReported: boolean;
  holdTimer: ReturnType<typeof setTimeout> | undefined;
  holdingMiss: boolean;
  latestAfterMiss: string | undefined;
}

export async function createCodexDiagnosticsRuntime(
  options: CodexDiagnosticsRuntimeOptions,
): Promise<CodexDiagnosticsRuntime> {
  const { ctx } = options;
  const status: CacheStatusState = {
    ctx,
    missHoldMs: options.missHoldMs,
    logActive: false,
    logFailureReported: false,
    holdTimer: undefined,
    holdingMiss: false,
    latestAfterMiss: undefined,
  };
  const latestRequests = new Map<CodexDiagnosticsLane, RequestEvent>();
  const log =
    options.mode === "status-and-log" ? await openDiagnosticsLog(options, status) : undefined;

  showCurrent(status, "waiting");

  return {
    record(event) {
      log?.record(event);
      recordStatus(status, latestRequests, event);
    },
    async shutdown() {
      await shutdownDiagnostics(status, log);
    },
  };
}

async function openDiagnosticsLog(
  options: CodexDiagnosticsRuntimeOptions,
  status: CacheStatusState,
): Promise<DiagnosticsLog | undefined> {
  const { ctx } = options;
  let log: DiagnosticsLog | undefined;
  try {
    const logger = await import("./logger.ts");
    log = await logger.createCodexDiagnosticsLog({
      agentDir: options.agentDir,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionName: ctx.sessionManager.getSessionName(),
      cwd: ctx.cwd,
      modelProvider: ctx.model?.provider,
      modelId: ctx.model?.id,
      onError: (error) => {
        reportLogFailure(status, error);
      },
    });
    status.logActive = true;
    if (options.announceLog) ctx.ui.notify(`Codex cache log: ${log.path}`, "info");
  } catch (error) {
    reportLogFailure(status, error instanceof Error ? error : String(error));
  }
  return log;
}

function reportLogFailure(status: CacheStatusState, error: BoundaryValue): void {
  status.logActive = false;
  if (status.logFailureReported) return;
  status.logFailureReported = true;
  status.ctx.ui.notify(`Codex cache logging stopped: ${errorMessage(error)}`, "warning");
}

function themedStatus(status: CacheStatusState, suffix: string, warning = false): string {
  const theme = status.ctx.ui.theme;
  const title = theme.fg("accent", CACHE_STATUS_TEXT);
  const detail = theme.fg(warning ? "warning" : "dim", ` • ${suffix}`);
  return `${title}${detail}`;
}

function withLogMarker(status: CacheStatusState, suffix: string): string {
  return `${suffix}${status.logActive ? " • log" : ""}`;
}

function show(status: CacheStatusState, text: string): void {
  status.ctx.ui.setStatus(CACHE_STATUS_KEY, text);
}

function showCurrent(status: CacheStatusState, suffix: string): void {
  const text = themedStatus(status, withLogMarker(status, suffix));
  if (status.holdingMiss) status.latestAfterMiss = text;
  else show(status, text);
}

function holdMiss(status: CacheStatusState, suffix: string): void {
  if (status.holdTimer) clearTimeout(status.holdTimer);
  status.holdingMiss = true;
  status.latestAfterMiss = undefined;
  show(status, themedStatus(status, withLogMarker(status, suffix), true));
  status.holdTimer = setTimeout(() => {
    releaseHeldMiss(status);
  }, status.missHoldMs ?? CACHE_MISS_HOLD_MS);
  status.holdTimer.unref();
}

function releaseHeldMiss(status: CacheStatusState): void {
  try {
    const completed = withLiveCtx(() => {
      status.holdingMiss = false;
      status.holdTimer = undefined;
      if (status.latestAfterMiss) show(status, status.latestAfterMiss);
      status.latestAfterMiss = undefined;
      return true;
    });
    if (completed) return;
    abandonHeldMiss(status);
  } catch {
    abandonHeldMiss(status);
  }
}

function abandonHeldMiss(status: CacheStatusState): void {
  if (status.holdTimer) clearTimeout(status.holdTimer);
  status.holdTimer = undefined;
  status.holdingMiss = false;
  status.latestAfterMiss = undefined;
}

function joinStatusParts(parts: ReadonlyArray<string | undefined>): string {
  return parts.filter(Boolean).join(" • ");
}

function transportShortLabel(transport: CodexDiagnosticsTransport): string {
  return transport === "websocket" ? "WS" : "SSE";
}

function lanePrefix(lane: CodexDiagnosticsLane): string {
  const label = laneLabel(lane);
  return label ? `${label} • ` : "";
}

function recordStatus(
  status: CacheStatusState,
  latestRequests: Map<CodexDiagnosticsLane, RequestEvent>,
  event: CodexDiagnosticsEvent,
): void {
  if (event.type === "native-steering") return;
  if (event.type === "request") {
    latestRequests.set(event.lane, event);
    showCurrent(status, joinStatusParts([laneLabel(event.lane), requestTransportLabel(event)]));
    return;
  }
  if (event.type === "usage") {
    recordUsageStatus(status, event, latestRequests.get(event.lane));
    return;
  }
  showCurrent(status, transportEventStatus(event));
}

function recordUsageStatus(
  status: CacheStatusState,
  event: UsageEvent,
  request: RequestEvent | undefined,
): void {
  const totalInput = event.inputTokens + event.cachedInputTokens + event.cacheWriteInputTokens;
  const transport = request ? requestTransportLabel(request) : transportShortLabel(event.transport);
  const prefix = laneLabel(event.lane);
  if (event.cachedInputTokens === 0 && totalInput > 0) {
    holdMiss(status, joinStatusParts([prefix, "MISS", transport]));
    return;
  }
  showCurrent(
    status,
    joinStatusParts([prefix, totalInput > 0 ? "HIT" : "cache unavailable", transport]),
  );
}

function transportEventStatus(event: TransportStatusEvent): string {
  if (event.type === "prewarm-ready")
    return `prewarm ready • WS ${event.socketReused ? "reused" : "new"}`;
  if (event.type === "retry")
    return `${lanePrefix(event.lane)}${transportShortLabel(event.transport)} retry ${event.attempt}`;
  if (event.type === "fallback") return `${lanePrefix(event.lane)}WS → SSE`;
  return `${lanePrefix(event.lane)}${transportShortLabel(event.transport)} failed: ${failureLabel(event.failure)}`;
}

async function shutdownDiagnostics(
  status: CacheStatusState,
  log: DiagnosticsLog | undefined,
): Promise<void> {
  if (status.holdTimer) clearTimeout(status.holdTimer);
  const failures: BoundaryValue[] = [];
  try {
    status.ctx.ui.setStatus(CACHE_STATUS_KEY, undefined);
  } catch (error) {
    failures.push(error instanceof Error ? error : String(error));
  }
  try {
    await log?.close();
  } catch (error) {
    failures.push(error instanceof Error ? error : String(error));
  }
  const onlyFailure: unknown = failures[0];
  if (failures.length === 1) throw onlyFailure;
  if (failures.length > 1)
    throw new AggregateError(failures, "Codex cache diagnostics shutdown failed");
}
