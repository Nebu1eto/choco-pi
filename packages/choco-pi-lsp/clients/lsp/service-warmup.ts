import * as nodeFs from "node:fs";
import { logLatency } from "../latency-logger.ts";
import { withDeadline } from "../deadline-utils.ts";
import { getServersForFileWithConfig } from "./config.ts";
import { checkDestroyed } from "./service-client-capacity.ts";
import { demonstratedReadyKeyFor } from "./service-clients.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import { warmupRetryBackoffMs, warmupTimeoutMs } from "./service-tunables.ts";

interface WarmupResult {
  performedWarmup: boolean;
  failedServerIds: string[];
  skippedFromCache?: boolean;
}

type WarmupServer = ReturnType<typeof getServersForFileWithConfig>[number];

interface WarmupPlan {
  core: LSPServiceInternals;
  representativeFile: string;
  servers: WarmupServer[];
  keys: Array<string | undefined>;
  signal: AbortSignal | undefined;
  timeoutMs: number;
  content: string;
}

function noWarmup(): WarmupResult {
  return { performedWarmup: false, failedServerIds: [] };
}

function cachedColdWarmup(
  core: LSPServiceInternals,
  representativeFile: string,
  servers: WarmupServer[],
  keys: Array<string | undefined>,
): WarmupResult | undefined {
  const cachedColdServerIds: string[] = [];
  let allNonWarmCached = true;
  for (const [i, key] of keys.entries()) {
    if (key === undefined || core.state.demonstratedReady.has(key)) continue;
    if (core.state.demonstratedCold.has(key)) cachedColdServerIds.push(servers[i].id);
    else allNonWarmCached = false;
  }
  if (!allNonWarmCached || cachedColdServerIds.length === 0) return undefined;
  logLatency({
    type: "phase",
    phase: "lsp_sweep_warmup_cached_cold",
    filePath: representativeFile,
    durationMs: 0,
    metadata: { serverIds: cachedColdServerIds },
  });
  return { performedWarmup: false, failedServerIds: cachedColdServerIds, skippedFromCache: true };
}

function stillColdServerIds(plan: WarmupPlan): string[] {
  return plan.servers.flatMap((server, i) => {
    const key = plan.keys[i];
    return key !== undefined && !plan.core.state.demonstratedReady.has(key) ? [server.id] : [];
  });
}

function abortSettled(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

function warmupOutcomePhase(aborted: boolean, coldServerCount: number): string {
  if (aborted) return "lsp_sweep_warmup_aborted";
  return coldServerCount > 0 ? "lsp_sweep_warmup_failed" : "lsp_sweep_warmup_done";
}

async function runWarmupTouch(plan: WarmupPlan, attempt: number): Promise<void> {
  const { signal, timeoutMs, representativeFile } = plan;
  if (signal?.aborted) return;
  const startedAt = Date.now();
  const serverIds = plan.servers.map((s) => s.id);
  logLatency({
    type: "phase",
    phase: "lsp_sweep_warmup_start",
    filePath: representativeFile,
    durationMs: 0,
    metadata: { serverIds, timeoutMs, attempt },
  });
  const warmupAttempt = plan.core.service.touchFile(representativeFile, plan.content, {
    diagnostics: "document",
    collectDiagnostics: false,
    clientScope: "primary",
    source: "lsp_sweep_warmup",
    maxClientWaitMs: timeoutMs,
    maxDiagnosticsWaitMs: timeoutMs,
    warmupOverride: true,
    warmupAttempt: attempt,
  });
  const bounded = withDeadline(warmupAttempt, { ms: timeoutMs, onTimeout: "undefined" });
  await (signal ? Promise.race([bounded, abortSettled(signal)]) : bounded);
  const coldServerIds = stillColdServerIds(plan);
  logLatency({
    type: "phase",
    phase: warmupOutcomePhase(signal?.aborted === true, coldServerIds.length),
    filePath: representativeFile,
    durationMs: Date.now() - startedAt,
    metadata: { serverIds, timeoutMs, attempt, coldServerIds },
  });
}

function waitForRetryBackoff(backoffMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, backoffMs);
    timer.unref?.();
    signal?.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

async function retryColdWarmup(plan: WarmupPlan, failedServerIds: string[]): Promise<string[]> {
  if (failedServerIds.length === 0 || plan.signal?.aborted) return failedServerIds;
  const backoffMs = warmupRetryBackoffMs();
  if (backoffMs > 0) await waitForRetryBackoff(backoffMs, plan.signal);
  if (plan.signal?.aborted) return failedServerIds;
  await runWarmupTouch(plan, 2);
  return stillColdServerIds(plan);
}

function markWarmupFailuresCold(plan: WarmupPlan, failedServerIds: string[]): void {
  for (const [i, key] of plan.keys.entries()) {
    if (key !== undefined && failedServerIds.includes(plan.servers[i].id)) {
      plan.core.state.demonstratedCold.add(key);
    }
  }
}

async function readWarmupContent(representativeFile: string): Promise<string | undefined> {
  try {
    return await nodeFs.promises.readFile(representativeFile, "utf-8");
  } catch {
    return undefined;
  }
}

export async function ensureWarmForSweep(
  core: LSPServiceInternals,
  representativeFile: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WarmupResult> {
  if (checkDestroyed(core) || options.signal?.aborted) return noWarmup();
  const servers = getServersForFileWithConfig(representativeFile).filter(
    (s) => s.role !== "auxiliary",
  );
  if (servers.length === 0) return noWarmup();

  const keys = await Promise.all(
    servers.map((server) => demonstratedReadyKeyFor(core, server, representativeFile)),
  );
  const alreadyWarm = keys.every(
    (key) => key === undefined || core.state.demonstratedReady.has(key),
  );
  if (alreadyWarm) return noWarmup();

  const cachedCold = cachedColdWarmup(core, representativeFile, servers, keys);
  if (cachedCold) return cachedCold;

  const content = await readWarmupContent(representativeFile);
  if (content === undefined || options.signal?.aborted) return noWarmup();

  const plan: WarmupPlan = {
    core,
    representativeFile,
    servers,
    keys,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? warmupTimeoutMs(),
    content,
  };
  await runWarmupTouch(plan, 1);
  const failedServerIds = await retryColdWarmup(plan, stillColdServerIds(plan));
  if (failedServerIds.length > 0) markWarmupFailuresCold(plan, failedServerIds);
  return { performedWarmup: true, failedServerIds };
}
