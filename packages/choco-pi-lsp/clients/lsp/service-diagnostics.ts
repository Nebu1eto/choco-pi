import * as nodeFs from "node:fs";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { logLatency } from "../latency-logger.ts";
import { normalizeFilePathLexical } from "../path-utils.ts";
import {
  composeBoundToCurrentDisk,
  hashDiagnosticContent,
  type BoundToCurrentDisk,
  type DiagnosticBinding,
  type StoredDiagnosticBinding,
} from "./diagnostic-binding.ts";
import { getServersForFileWithConfig } from "./config.ts";
import { getStrategy } from "./wait-policy/index.ts";
import { raceToCompletion, type PromiseDescriptor } from "./aggregation.ts";
import { checkDestroyed } from "./service-clients.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import {
  CASCADE_DIAGNOSTICS_TTL_MS,
  DIAGNOSTICS_SEMANTIC_SETTLE_THRESHOLD_MS,
  DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS,
  EARLY_UNBLOCK_GRACE_MS,
  readEnvAuxGraceMs,
} from "./service-tunables.ts";
import type { LSPDiagnosticsHealth, LSPDiagnosticsMode, SpawnedServer } from "./service-types.ts";
import type { LSPDiagnostic } from "./client.ts";

export function mergeLspDiagnostics(
  diagnostics: import("./client.ts").LSPDiagnostic[],
): import("./client.ts").LSPDiagnostic[] {
  const merged: import("./client.ts").LSPDiagnostic[] = [];
  const seen = new Set<string>();
  for (const diagnostic of diagnostics) {
    const key = [
      diagnostic.range.start.line,
      diagnostic.range.start.character,
      diagnostic.message,
    ].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(diagnostic);
  }
  return merged;
}

export function getDiagnosticsHealth(
  core: LSPServiceInternals,
  filePath: string,
): LSPDiagnosticsHealth | undefined {
  return core.lastDiagnosticsHealth.get(normalizeFilePathLexical(filePath));
}

export function getLastKnownDiagnostics(
  core: LSPServiceInternals,
  filePath: string,
  expectedContentHash?: string,
): import("./client.ts").LSPDiagnostic[] | undefined {
  const normalizedKey = normalizeFilePathLexical(filePath);
  if (expectedContentHash !== undefined) {
    const knownHash = core.lastKnownContentHash.get(normalizedKey);
    if (knownHash === undefined || knownHash !== expectedContentHash) {
      return undefined;
    }
  }
  return core.lastKnownDiagnostics.get(normalizedKey);
}

type PerServerEntry = {
  serverId: string;
  launchVariant?: "classic" | "native-ts7";
  waitMs: number;
  diagnosticCount: number;
  diagnostics: LSPDiagnostic[];
};

function recordDestroyedHealth(
  core: LSPServiceInternals,
  normalizedPath: string,
  filePath: string,
): void {
  core.lastDiagnosticsHealth.set(normalizedPath, {
    health: "destroyed",
    failureKind: "destroyed",
    serverCountAttempted: 0,
    serverCountReady: 0,
    candidateServerIds: getServersForFileWithConfig(filePath).map((s) => s.id),
    mergedCount: 0,
    dedupDroppedCount: 0,
    checkedAt: new Date().toISOString(),
  });
}

interface AggregateContext {
  core: LSPServiceInternals;
  normalizedPath: string;
  startedAt: number;
  serverCountAttempted: number;
  candidateServerIds: string[];
}

function staleDiagnosticsWithoutClients(ctx: AggregateContext): LSPDiagnostic[] {
  const stale = ctx.core.lastKnownDiagnostics.get(ctx.normalizedPath);
  const failureKind = stale?.length ? "no_clients_stale" : "no_clients";
  const { serverCountAttempted } = ctx;
  ctx.core.lastDiagnosticsHealth.set(ctx.normalizedPath, {
    health: failureKind,
    failureKind,
    serverCountAttempted,
    serverCountReady: 0,
    candidateServerIds: ctx.candidateServerIds,
    mergedCount: stale?.length ?? 0,
    dedupDroppedCount: 0,
    checkedAt: new Date().toISOString(),
  });
  logLatency({
    type: "phase",
    phase: "lsp_diagnostics_aggregate",
    filePath: ctx.normalizedPath,
    durationMs: Date.now() - ctx.startedAt,
    metadata: {
      serverCountAttempted,
      serverCountReady: 0,
      mergedCount: stale?.length ?? 0,
      dedupDroppedCount: 0,
      failureKind,
      health: failureKind,
      servers: [],
    },
  });
  return stale ?? [];
}

async function waitForServerDiagnostics(
  entry: SpawnedServer,
  filePath: string,
): Promise<PerServerEntry> {
  const waitStart = Date.now();
  const launchVariant = entry.client.getLaunchVariant?.();
  const strategy = getStrategy(entry.info.id, launchVariant);
  await entry.client.waitForDiagnostics(filePath, strategy.aggregateWaitMs);
  let diagnostics = entry.client.getDiagnostics(filePath);
  const firstWaitMs = Date.now() - waitStart;
  if (
    strategy.expectSemanticSecondPush &&
    diagnostics.length === 0 &&
    firstWaitMs < DIAGNOSTICS_SEMANTIC_SETTLE_THRESHOLD_MS
  ) {
    await entry.client.waitForDiagnostics(filePath, DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS);
    diagnostics = entry.client.getDiagnostics(filePath);
  }
  return {
    serverId: entry.info.id,
    launchVariant,
    waitMs: Date.now() - waitStart,
    diagnosticCount: diagnostics.length,
    diagnostics,
  };
}

function aggregateWaitMsFor(entry: SpawnedServer): number {
  return getStrategy(entry.info.id, entry.client.getLaunchVariant?.()).aggregateWaitMs;
}

function unansweredServerEntry(entry: SpawnedServer): PerServerEntry {
  return {
    serverId: entry.info.id,
    launchVariant: entry.client.getLaunchVariant?.(),
    waitMs: aggregateWaitMsFor(entry),
    diagnosticCount: 0,
    diagnostics: [],
  };
}

async function collectPerServerDiagnostics(
  spawned: SpawnedServer[],
  filePath: string,
  diagnosticsMode: LSPDiagnosticsMode,
): Promise<{ perServer: PerServerEntry[]; earlyUnblockedCount: number }> {
  const diagDescriptors: PromiseDescriptor[] = spawned.map((entry) =>
    entry.info.role !== "auxiliary"
      ? { role: "primary" }
      : { role: "auxiliary", budgetMs: aggregateWaitMsFor(entry) },
  );
  const answered = await raceToCompletion(
    spawned.map((entry) => waitForServerDiagnostics(entry, filePath)),
    (results) =>
      results.some(
        (r) => r.diagnosticCount > 0 || getStrategy(r.serverId, r.launchVariant).seedFirstPush,
      ),
    {
      timeoutMs: Math.max(...spawned.map(aggregateWaitMsFor)),
      graceMs: diagnosticsMode === "document" ? 0 : EARLY_UNBLOCK_GRACE_MS,
      descriptors: diagDescriptors,
      auxGraceMs: readEnvAuxGraceMs() ?? 2000,
    },
  );
  return {
    perServer: spawned.map(
      (entry) => answered.find((r) => r.serverId === entry.info.id) ?? unansweredServerEntry(entry),
    ),
    earlyUnblockedCount: spawned.length - answered.length,
  };
}

function recordAggregateOutcome(
  ctx: AggregateContext,
  perServer: PerServerEntry[],
  merged: LSPDiagnostic[],
  details: { earlyUnblockedCount: number; diagnosticsMode: LSPDiagnosticsMode },
): void {
  const rawCount = perServer.reduce((sum, entry) => sum + entry.diagnosticCount, 0);
  const failureKind = merged.length === 0 ? "ok_empty" : "success";
  const health = failureKind === "success" ? "ok" : "ok_empty";
  const { serverCountAttempted } = ctx;
  ctx.core.lastDiagnosticsHealth.set(ctx.normalizedPath, {
    health,
    failureKind,
    serverCountAttempted,
    serverCountReady: perServer.length,
    candidateServerIds: ctx.candidateServerIds,
    mergedCount: merged.length,
    dedupDroppedCount: rawCount - merged.length,
    checkedAt: new Date().toISOString(),
  });
  logLatency({
    type: "phase",
    phase: "lsp_diagnostics_aggregate",
    filePath: ctx.normalizedPath,
    durationMs: Date.now() - ctx.startedAt,
    metadata: {
      serverCountAttempted,
      serverCountReady: perServer.length,
      serverCountWithDiagnostics: perServer.filter((entry) => entry.diagnosticCount > 0).length,
      mergedCount: merged.length,
      dedupDroppedCount: rawCount - merged.length,
      earlyUnblockedCount: details.earlyUnblockedCount,
      diagnosticsMode: details.diagnosticsMode,
      failureKind,
      health,
      servers: perServer.map((entry) => ({
        id: entry.serverId,
        waitMs: entry.waitMs,
        diagnosticCount: entry.diagnosticCount,
      })),
    },
  });
}

export async function getDiagnostics(
  core: LSPServiceInternals,
  filePath: string,
  diagnosticsMode: LSPDiagnosticsMode = "full",
): Promise<LSPDiagnostic[]> {
  const normalizedPath = normalizeFilePathLexical(filePath);
  if (checkDestroyed(core)) {
    recordDestroyedHealth(core, normalizedPath, filePath);
    return [];
  }
  const startedAt = Date.now();
  const candidateServerIds = getServersForFileWithConfig(filePath).map((s) => s.id);
  const { clients: spawned, serverCountAttempted } = await core.service.getClientsForFile(filePath);
  const ctx: AggregateContext = {
    core,
    normalizedPath,
    startedAt,
    serverCountAttempted,
    candidateServerIds,
  };
  if (spawned.length === 0) return staleDiagnosticsWithoutClients(ctx);

  const { perServer, earlyUnblockedCount } = await collectPerServerDiagnostics(
    spawned,
    filePath,
    diagnosticsMode,
  );
  const merged = mergeLspDiagnostics(perServer.flatMap((entry) => entry.diagnostics));
  recordAggregateOutcome(ctx, perServer, merged, { earlyUnblockedCount, diagnosticsMode });
  if (merged.length > 0) core.lastKnownDiagnostics.set(normalizedPath, merged);
  else core.lastKnownDiagnostics.delete(normalizedPath);
  core.lastKnownContentHash.delete(normalizedPath);
  return merged;
}

export function hashContent(content: string): string {
  return hashDiagnosticContent(content);
}

export async function mergeBinding(
  core: LSPServiceInternals,
  filePath: string,
  stored: readonly (StoredDiagnosticBinding | undefined)[],
): Promise<DiagnosticBinding> {
  const verdicts: BoundToCurrentDisk[] = [];
  let version: number | undefined;
  let contentHash: string | undefined;
  for (const entry of stored) {
    verdicts.push(await core.diskBindingCache.boundToCurrentDiskAsync(filePath, entry ?? {}));
    if (version === undefined && entry?.version !== undefined) {
      version = entry.version;
    }
    if (contentHash === undefined && entry?.contentHash !== undefined) {
      contentHash = entry.contentHash;
    }
  }
  return {
    version,
    contentHash,
    boundToCurrentDisk: composeBoundToCurrentDisk(verdicts),
  };
}

export async function getAllDiagnostics(core: LSPServiceInternals): Promise<
  Map<
    string,
    {
      diags: import("./client.ts").LSPDiagnostic[];
      ts: number;
      binding?: DiagnosticBinding;
    }
  >
> {
  const all = new Map<
    string,
    {
      diags: import("./client.ts").LSPDiagnostic[];
      ts: number;
      binding?: DiagnosticBinding;
    }
  >();
  const bindingsByPath = new Map<string, (StoredDiagnosticBinding | undefined)[]>();
  const now = Date.now();
  for (const [_key, client] of core.state.clients) {
    const trackedPaths = client.getTrackedDiagnosticPaths();
    const existingPaths = new Set<string>();
    await mapBounded(trackedPaths, FS_FAN_OUT_LIMIT, async (filePath) => {
      try {
        await nodeFs.promises.access(filePath);
        existingPaths.add(filePath);
      } catch {}
      return true;
    });
    client.pruneDiagnostics(
      (filePath, ts) => !existingPaths.has(filePath) || now - ts > CASCADE_DIAGNOSTICS_TTL_MS,
    );
    const clientDiags = client.getAllDiagnostics();
    for (const [filePath, entry] of clientDiags) {
      const existing = all.get(filePath);
      if (existing) {
        existing.diags = mergeLspDiagnostics([...existing.diags, ...entry.diags]);
        existing.ts = Math.max(existing.ts, entry.ts);
      } else {
        all.set(filePath, { diags: [...entry.diags], ts: entry.ts });
      }
      const list = bindingsByPath.get(filePath) ?? [];
      list.push(entry.binding);
      bindingsByPath.set(filePath, list);
    }
  }
  const entries = [...all];
  const bindings = await mapBounded(entries, FS_FAN_OUT_LIMIT, ([filePath]) =>
    mergeBinding(core, filePath, bindingsByPath.get(filePath) ?? []),
  );
  for (const [index, [, entry]] of entries.entries()) {
    Object.defineProperty(entry, "binding", {
      enumerable: false,
      configurable: true,
      value: bindings[index],
    });
  }
  return all;
}
