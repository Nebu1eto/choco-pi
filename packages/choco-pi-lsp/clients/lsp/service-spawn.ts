import { recordLsp } from "../widget-state.ts";
import { emitBounded } from "../bounded-telemetry.ts";
import { logLatency } from "../latency-logger.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { recordDegradationOnce } from "../degradation-ledger.ts";
import {
  assertInstallAllowed,
  isProjectExecutionAllowed,
  projectTrustDenialReason,
} from "../project-trust.ts";
import { normalizeFilePath } from "../path-utils.ts";
import { createLSPClient, type LSPClientInfo } from "./client.ts";
import { getServerInitOverride } from "./config.ts";
import type { LSPServerInfo } from "./server.ts";
import { isDirectLspCommandTemporarilyUnavailable } from "./server.ts";
import { isInitializationOptions, mergeInitializationOptions } from "./initialization-options.ts";
import {
  checkDestroyed,
  clearTypeScriptIdleTimer,
  makeCapacityForClient,
  resolveServerRoot,
  scheduleTypeScriptIdleEviction,
  withClientSpawnGate,
} from "./service-client-capacity.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import {
  BROKEN_BASE_COOLDOWN_MS,
  BROKEN_MAX_COOLDOWN_MS,
  BROKEN_PERMANENT_AFTER,
  OPTIONAL_LSP_RETRY_COOLDOWN_MS,
  OPTIONAL_LSP_SERVER_IDS,
  RUNTIME_EXIT_UPTIME_THRESHOLD_MS,
  RUNTIME_EXIT_WINDOW_MS,
  RUNTIME_EXIT_WINDOW_TRIP_COUNT,
  RUNTIME_EXIT_WINDOW_UPTIME_CEILING_MS,
} from "./service-tunables.ts";
import type { SpawnedServer } from "./service-types.ts";

interface SpawnTarget {
  server: LSPServerInfo;
  root: string;
  key: string;
  filePath: string;
  isOptional: boolean;
}

interface ClientExit {
  exitedAt: number | undefined;
  uptimeMs: number | null;
}

type LaunchedServer = NonNullable<Awaited<ReturnType<LSPServerInfo["spawn"]>>>;

export function recordBreaker(key: string, reason: string): void {
  recordDegradationOnce({ kind: "lsp-breaker", subject: key, reason });
}

function backoffCooldownMs(failureCount: number): number {
  return Math.min(BROKEN_BASE_COOLDOWN_MS * 2 ** (failureCount - 1), BROKEN_MAX_COOLDOWN_MS);
}

export async function ensureClientForServer(
  core: LSPServiceInternals,
  filePath: string,
  server: LSPServerInfo,
): Promise<SpawnedServer | undefined> {
  if (!(await settleGenerationHandoff(core))) return undefined;

  const root = await resolveServerRoot(core, server, filePath);
  if (!root || checkDestroyed(core)) return undefined;
  const allowInstall = shouldAllowInstall(server.id);
  const target: SpawnTarget = {
    server,
    root,
    key: `${server.id}:${normalizeFilePath(root)}`,
    filePath,
    isOptional: OPTIONAL_LSP_SERVER_IDS.has(server.id),
  };
  if (isSkippedBeforeSpawn(core, target)) return undefined;

  const existing = core.state.clients.get(target.key);
  if (existing?.isAlive()) return reuseLiveClient(core, target, existing);
  if (existing) await retireExitedClient(core, target, existing);
  if (isInBreakerCooldown(core, target)) return undefined;

  const spawnPromise =
    core.state.inFlight.get(target.key) ?? (await startSpawn(core, target, allowInstall))?.promise;
  if (!spawnPromise) return undefined;
  try {
    return await spawnPromise;
  } finally {
    if (core.state.inFlight.get(target.key) === spawnPromise) {
      core.state.inFlight.delete(target.key);
    }
  }
}

async function settleGenerationHandoff(core: LSPServiceInternals): Promise<boolean> {
  const handoff = core.generationHandoff;
  if (!handoff) return true;
  await handoff;
  if (core.generationHandoff === handoff) {
    core.generationHandoff = undefined;
  }
  return !checkDestroyed(core);
}

function isSkippedBeforeSpawn(core: LSPServiceInternals, target: SpawnTarget): boolean {
  if (isCommandTemporarilyUnavailable(target)) return true;
  if (target.isOptional && core.optionalDisabled.has(target.key)) return true;
  if (!core.permanentlyBroken.has(target.key)) return false;
  emitBounded(
    "lsp_client_skipped_broken",
    `${target.server.id}:${normalizeFilePath(target.filePath)}`,
    {
      filePath: target.filePath,
      durationMs: 0,
      metadata: {
        serverId: target.server.id,
        permanent: true,
      },
    },
    {
      ledgerKind: "lsp-client-skipped-broken",
      risingEdgePer: "identity",
      reason: `${target.server.id} latched permanently broken`,
    },
  );
  return true;
}

function isCommandTemporarilyUnavailable({ server, filePath }: SpawnTarget): boolean {
  const command = server.availabilityKey;
  if (!command || !isDirectLspCommandTemporarilyUnavailable(command)) return false;
  emitBounded(
    "lsp_client_skipped_unavailable_command",
    `${command}:${normalizeFilePath(filePath)}`,
    {
      filePath,
      durationMs: 0,
      metadata: {
        serverId: server.id,
        command,
      },
    },
    {
      ledgerKind: "lsp-client-skipped-unavailable-command",
      risingEdgePer: "identity",
      reason: `command ${command} temporarily unavailable`,
    },
  );
  return true;
}

function reuseLiveClient(
  core: LSPServiceInternals,
  { server, root, key, filePath }: SpawnTarget,
  client: LSPClientInfo,
): SpawnedServer {
  core.unavailableLogged.delete(key);
  core.clientLastUsedAt.set(key, Date.now());
  scheduleTypeScriptIdleEviction(core, key);
  if (!core.warmStartLogged.has(key)) {
    logSessionStart(`lsp warm-start ${server.id}: reused root=${root} file=${filePath}`);
    core.warmStartLogged.add(key);
  }
  return { client, info: server };
}

function clientUptimeMs(
  exitedAt: number | undefined,
  spawnedAt: number | undefined,
): number | null {
  if (spawnedAt === undefined) return null;
  return exitedAt === undefined ? Date.now() - spawnedAt : exitedAt - spawnedAt;
}

async function retireExitedClient(
  core: LSPServiceInternals,
  target: SpawnTarget,
  existing: LSPClientInfo,
): Promise<void> {
  const { key } = target;
  const wasIntentional = existing.wasShutdownIntentional();
  const exitedAt = existing.getExitedAt();
  const exit: ClientExit = {
    exitedAt,
    uptimeMs: clientUptimeMs(exitedAt, core.state.clientSpawnedAt.get(key)),
  };
  logLatency({
    type: "phase",
    phase: "lsp_server_respawn",
    filePath: target.filePath,
    durationMs: 0,
    metadata: {
      serverId: target.server.id,
      root: target.root,
      uptimeMs: exit.uptimeMs,
      intentional: wasIntentional,
    },
  });
  try {
    await existing.shutdown();
  } catch {}
  if (core.state.clients.get(key) === existing) forgetClient(core, key);
  if (wasIntentional) return;

  tripWindowedBreaker(core, target, exit);
  if (exit.uptimeMs !== null && exit.uptimeMs < RUNTIME_EXIT_UPTIME_THRESHOLD_MS) {
    recordEarlyExit(core, target, exit.uptimeMs);
  } else {
    forgetStaleRuntimeExits(core, key, exitedAt);
  }
}

function forgetClient(core: LSPServiceInternals, key: string): void {
  core.state.clients.delete(key);
  core.state.clientSpawnedAt.delete(key);
  core.clientLastUsedAt.delete(key);
  clearTypeScriptIdleTimer(core, key);
  core.state.broken.delete(key);
}

function tripWindowedBreaker(
  core: LSPServiceInternals,
  { server, key, isOptional }: SpawnTarget,
  exit: ClientExit,
): void {
  if (!recordRuntimeExitWindow(core, key, exit.exitedAt, exit.uptimeMs)) return;
  const rate = `${RUNTIME_EXIT_WINDOW_TRIP_COUNT} deaths within ${Math.round(RUNTIME_EXIT_WINDOW_MS / 60_000)}m`;
  const cooldownMs = isOptional ? OPTIONAL_LSP_RETRY_COOLDOWN_MS : BROKEN_MAX_COOLDOWN_MS;
  core.state.broken.set(key, Math.max(core.state.broken.get(key) ?? 0, Date.now() + cooldownMs));
  if (isOptional) {
    core.optionalDisabled.add(key);
    core.runtimeExitWindow.delete(key);
    logSessionStart(
      `lsp respawn ${server.id}: optional server cooled down (windowed-rate trip: ${rate})`,
    );
    return;
  }
  core.permanentlyBroken.add(key);
  recordBreaker(key, `windowed runtime-exit trip: ${rate}`);
  logSessionStart(
    `lsp respawn ${server.id}: permanently disabled (windowed-rate trip: ${rate}, uptimeMs=${exit.uptimeMs})`,
  );
}

function recordEarlyExit(
  core: LSPServiceInternals,
  { server, key, isOptional }: SpawnTarget,
  uptimeMs: number,
): void {
  const exitCount = (core.runtimeExitCounts.get(key) ?? 0) + 1;
  core.runtimeExitCounts.set(key, exitCount);
  const cooldownMs = backoffCooldownMs(exitCount);
  core.state.broken.set(key, Date.now() + cooldownMs);
  if (!isOptional && exitCount >= BROKEN_PERMANENT_AFTER) {
    core.permanentlyBroken.add(key);
    recordBreaker(key, `permanently disabled after ${exitCount} early post-init exits`);
    logSessionStart(
      `lsp respawn ${server.id}: permanently disabled after ${exitCount} early post-init exits (uptimeMs=${uptimeMs})`,
    );
    return;
  }
  logSessionStart(
    `lsp respawn ${server.id}: early post-init exit ${exitCount}/${BROKEN_PERMANENT_AFTER} (uptimeMs=${uptimeMs}), cooldown=${cooldownMs}ms`,
  );
}

function forgetStaleRuntimeExits(
  core: LSPServiceInternals,
  key: string,
  exitedAt: number | undefined,
): void {
  core.runtimeExitCounts.delete(key);
  const windowDeaths = core.runtimeExitWindow.get(key);
  if (!windowDeaths) return;
  const windowStart = (exitedAt ?? Date.now()) - RUNTIME_EXIT_WINDOW_MS;
  if (!windowDeaths.some((diedAt) => diedAt >= windowStart)) {
    core.runtimeExitWindow.delete(key);
  }
}

function isInBreakerCooldown(core: LSPServiceInternals, target: SpawnTarget): boolean {
  const { server, key, filePath } = target;
  const brokenUntil = core.state.broken.get(key);
  if (brokenUntil === undefined) return false;
  if (brokenUntil <= Date.now()) {
    core.state.broken.delete(key);
    if (target.isOptional) core.optionalDisabled.delete(key);
    return false;
  }
  emitBounded(
    "lsp_client_skipped_broken",
    `${server.id}:${normalizeFilePath(filePath)}`,
    {
      filePath,
      durationMs: 0,
      metadata: {
        serverId: server.id,
        retryInMs: Math.max(0, brokenUntil - Date.now()),
      },
    },
    {
      ledgerKind: "lsp-client-skipped-broken",
      risingEdgePer: "identity",
      reason: `${server.id} in breaker cooldown`,
    },
  );
  return true;
}

function startSpawn(
  core: LSPServiceInternals,
  target: SpawnTarget,
  allowInstall: boolean,
): Promise<{ promise: Promise<SpawnedServer | undefined> } | undefined> {
  const { server, root, key, filePath } = target;
  return withClientSpawnGate(core, async () => {
    const raced = core.state.inFlight.get(key);
    if (raced) return { promise: raced };
    const current = core.state.clients.get(key);
    if (current?.isAlive()) {
      return { promise: Promise.resolve(reuseLiveClient(core, target, current)) };
    }
    if (current) await retireExitedClient(core, target, current);
    if (checkDestroyed(core)) return undefined;
    if (isInBreakerCooldown(core, target)) return undefined;
    if (!(await makeCapacityForClient(core, key))) return undefined;
    const promise = spawnClient(core, server, root, key, filePath, allowInstall);
    core.state.inFlight.set(key, promise);
    return { promise };
  });
}

export function shouldAllowInstall(serverId: string): boolean {
  if (!assertInstallAllowed(`lsp install: ${serverId}`)) return false;
  return process.env.CHOCO_PI_LSP_DISABLE_LSP_INSTALL !== "1";
}

export async function spawnClient(
  core: LSPServiceInternals,
  server: LSPServerInfo,
  root: string,
  key: string,
  filePath: string,
  allowInstall: boolean,
): Promise<SpawnedServer | undefined> {
  if (!isProjectExecutionAllowed()) {
    logSessionStart(`lsp spawn ${server.id}: refused — ${projectTrustDenialReason()}`);
    return undefined;
  }
  const target: SpawnTarget = {
    server,
    root,
    key,
    filePath,
    isOptional: OPTIONAL_LSP_SERVER_IDS.has(server.id),
  };
  const startedAt = Date.now();
  logSessionStart(
    `lsp spawn ${server.id}: start root=${root} install=${allowInstall ? "enabled" : "disabled"} file=${filePath}`,
  );
  recordLsp(server.id, root, "spawn_start");
  try {
    const spawned = await server.spawn(root, { allowInstall });
    if (core.isDestroyed) {
      abortLaunchedServer(server, spawned);
      return undefined;
    }
    if (!spawned) {
      recordUnavailableSpawn(core, target, allowInstall, startedAt);
      return undefined;
    }
    const client = await createLSPClient({
      serverId: server.id,
      process: spawned.process,
      root,
      initialization: initializationFor(server.id, filePath, spawned),
      initializeTimeoutMs: server.initializeTimeoutMs,
      launchVariant: spawned.launchVariant,
    });
    if (core.isDestroyed) {
      client.shutdown({ fast: true }).catch(() => {});
      logSessionStart(`lsp spawn ${server.id}: aborted (service shut down mid-initialize)`);
      return undefined;
    }
    registerSpawnedClient(core, target, client, spawned, startedAt);
    return { client, info: server };
  } catch (err) {
    recordSpawnFailure(core, target, err instanceof Error ? err.message : String(err), startedAt);
    return undefined;
  }
}

function abortLaunchedServer(server: LSPServerInfo, spawned: LaunchedServer | undefined): void {
  try {
    spawned?.process?.process?.kill();
  } catch {}
  logSessionStart(`lsp spawn ${server.id}: aborted (service shut down mid-spawn)`);
}

function recordUnavailableSpawn(
  core: LSPServiceInternals,
  { server, root, key }: SpawnTarget,
  allowInstall: boolean,
  startedAt: number,
): void {
  logSessionStart(`lsp spawn ${server.id}: unavailable (${Date.now() - startedAt}ms)`);
  recordLsp(server.id, root, "spawn_failed", Date.now() - startedAt);

  if (!allowInstall) {
    logSessionStart(
      `lsp spawn ${server.id}: unavailable with install disabled; temporary cooldown only`,
    );
    core.state.broken.set(key, Date.now() + BROKEN_BASE_COOLDOWN_MS);
    return;
  }

  const unavailableCount = (core.failureCounts.get(key) ?? 0) + 1;
  core.failureCounts.set(key, unavailableCount);
  core.state.broken.set(key, Date.now() + backoffCooldownMs(unavailableCount));
  if (unavailableCount >= BROKEN_PERMANENT_AFTER) {
    core.permanentlyBroken.add(key);
    recordBreaker(key, `permanently disabled after ${unavailableCount} unavailable spawns`);
    logSessionStart(
      `lsp spawn ${server.id}: permanently disabled after ${unavailableCount} failures`,
    );
  }
}

function initializationFor(
  serverId: string,
  filePath: string,
  spawned: LaunchedServer,
): ReturnType<typeof mergeInitializationOptions> {
  const override = getServerInitOverride(serverId, filePath);
  const builtInInitialization = isInitializationOptions(spawned.initialization)
    ? spawned.initialization
    : undefined;
  const overrideInitialization = isInitializationOptions(override?.initializationOptions)
    ? override.initializationOptions
    : undefined;
  return mergeInitializationOptions(builtInInitialization, overrideInitialization);
}

function workspaceDiagnosticsProbe(
  client: LSPClientInfo,
): Pick<
  ReturnType<LSPClientInfo["getWorkspaceDiagnosticsSupport"]>,
  "advertised" | "mode" | "diagnosticProviderKind"
> {
  if (client.getWorkspaceDiagnosticsSupport !== undefined) {
    return client.getWorkspaceDiagnosticsSupport();
  }
  return {
    advertised: false,
    mode: "push-only" as const,
    diagnosticProviderKind: "unavailable",
  };
}

function registerSpawnedClient(
  core: LSPServiceInternals,
  { server, root, key, isOptional }: SpawnTarget,
  client: LSPClientInfo,
  spawned: LaunchedServer,
  startedAt: number,
): void {
  const wsDiag = workspaceDiagnosticsProbe(client);
  core.state.clients.set(key, client);
  core.unavailableLogged.delete(key);
  core.state.clientSpawnedAt.set(key, Date.now());
  core.clientLastUsedAt.set(key, Date.now());
  scheduleTypeScriptIdleEviction(core, key);
  core.failureCounts.delete(key);
  if (isOptional) {
    core.optionalDisabled.delete(key);
    core.optionalFailureLogged.delete(key);
  }
  logSessionStart(
    `lsp spawn ${server.id}: success source=${spawned.source ?? "unknown"} (${Date.now() - startedAt}ms)`,
  );
  recordLsp(server.id, root, "spawn_success", Date.now() - startedAt);
  if (!core.workspaceProbeLogged.has(key)) {
    logSessionStart(
      `lsp workspace-diag probe ${server.id}: advertised=${wsDiag.advertised} mode=${wsDiag.mode} provider=${wsDiag.diagnosticProviderKind}`,
    );
    core.workspaceProbeLogged.add(key);
  }
}

function recordSpawnFailure(
  core: LSPServiceInternals,
  { server, root, key, isOptional }: SpawnTarget,
  errorMessage: string,
  startedAt: number,
): void {
  recordLsp(server.id, root, "spawn_failed", Date.now() - startedAt);
  if (!isOptional || !core.optionalFailureLogged.has(key)) {
    logSessionStart(
      `lsp spawn ${server.id}: failed (${Date.now() - startedAt}ms) error=${errorMessage}`,
    );
    if (isOptional) {
      core.optionalFailureLogged.add(key);
    }
  }
  const failureCount = (core.failureCounts.get(key) ?? 0) + 1;
  core.failureCounts.set(key, failureCount);
  const cooldownMs = isOptional ? OPTIONAL_LSP_RETRY_COOLDOWN_MS : backoffCooldownMs(failureCount);
  core.state.broken.set(key, Date.now() + cooldownMs);
  if (!isOptional && failureCount >= BROKEN_PERMANENT_AFTER) {
    core.permanentlyBroken.add(key);
    recordBreaker(key, `permanently disabled after ${failureCount} spawn/initialize failures`);
    logSessionStart(`lsp spawn ${server.id}: permanently disabled after ${failureCount} failures`);
  }
  if (isOptional) {
    core.optionalDisabled.add(key);
  }
}

export function recordRuntimeExitWindow(
  core: LSPServiceInternals,
  key: string,
  exitedAt: number | undefined,
  uptimeMs: number | null,
): boolean {
  if (exitedAt == null || uptimeMs == null || uptimeMs > RUNTIME_EXIT_WINDOW_UPTIME_CEILING_MS) {
    return false;
  }
  const deaths = core.runtimeExitWindow.get(key) ?? [];
  deaths.push(exitedAt);
  const windowRef = Math.max(...deaths);
  const windowStart = windowRef - RUNTIME_EXIT_WINDOW_MS;
  let pruned = deaths.filter((t) => t >= windowStart);
  if (pruned.length > RUNTIME_EXIT_WINDOW_TRIP_COUNT) {
    pruned = pruned.slice(pruned.length - RUNTIME_EXIT_WINDOW_TRIP_COUNT);
  }
  core.runtimeExitWindow.set(key, pruned);
  return pruned.length >= RUNTIME_EXIT_WINDOW_TRIP_COUNT;
}
