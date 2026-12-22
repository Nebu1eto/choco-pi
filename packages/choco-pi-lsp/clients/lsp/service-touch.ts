import { logLatency, type LatencyEntry } from "../latency-logger.ts";
import { incrementDegradationCount } from "../degradation-ledger.ts";
import { shouldPreferPullOnlyDiagnostics } from "../lsp-budget.ts";
import { withDeadline } from "../deadline-utils.ts";
import { normalizeFilePath } from "../path-utils.ts";
import {
  auxiliaryCoverageGap,
  bindingStateLabel,
  resolveTouchVerdict,
  type DiagnosticBinding,
  type StoredDiagnosticBinding,
  type TouchFileResult,
} from "./diagnostic-binding.ts";
import { getServersForFileWithConfig } from "./config.ts";
import { getLanguageId } from "./language.ts";
import {
  classifyCascadeWaitTier,
  classifyServerWaitTier,
  getStrategy,
  type LSPCapabilitySnapshot,
} from "./wait-policy/index.ts";
import { attemptTsserverSyncDiagnostics } from "./tsserver-sync.ts";
import { checkDestroyed } from "./service-client-capacity.ts";
import {
  acquireClientLeases,
  brokenSkippedAuxiliaryServerIds,
  demonstratedReadyKeyFor,
  markDemonstratedReadyKey,
  releaseClientLease,
} from "./service-clients.ts";
import { hashContent, mergeBinding, mergeLspDiagnostics } from "./service-diagnostics.ts";
import { markTouched, shouldSkipNotify, shouldSkipTouch } from "./service-documents.ts";
import type { LSPServiceInternals } from "./service-internals.ts";
import type { LSPDiagnostic } from "./client.ts";
import {
  claimAuxNotifySlot,
  noteAuxNotifyIssued,
  paceAuxNotify,
  recordNotifyWriteBackpressure,
  retractNotifyWriteBackpressure,
} from "./service-notify-pacing.ts";
import {
  notifyWedgedMs,
  notifyWriteBudgetMs,
  readEnvAuxGraceMs,
  readEnvDiagnosticsWaitMs,
  readTsserverSyncGraceMs,
} from "./service-tunables.ts";
import type { LSPTouchClientScope, LSPTouchFileOptions, SpawnedServer } from "./service-types.ts";

type TouchClient = SpawnedServer["client"];
type DiagnosticsMode = "none" | "document" | "full";
type TouchMetadata = NonNullable<LatencyEntry["metadata"]>;

interface TouchRequest {
  core: LSPServiceInternals;
  filePath: string;
  content: string;
  options: LSPTouchFileOptions;
  normalizedPath: string;
  startedAt: number;
  diagnosticsMode: DiagnosticsMode;
  source: string;
  clientScope: LSPTouchClientScope;
}

interface TouchState {
  spawned: SpawnedServer[];
  spawnedServerIds: string[];
  languageId: string;
  notifySkippedServerIds: Set<string>;
  notifySkipped: boolean;
  diagnosticBaselines: Map<TouchClient, number | undefined>;
  touchContentHash: string;
  carriedAuxiliary: Array<{ diags: LSPDiagnostic[]; binding: StoredDiagnosticBinding | undefined }>;
  auxPublishedThisContent: Set<string>;
  spawnedByServerId: Map<string, SpawnedServer>;
  notifyWriteTimedOutServerIds: string[];
  notifyDeferredServerIds: string[];
  primaryEntries: SpawnedServer[];
  primaryServerIds: Set<string>;
  diagnosticsTimedOut: boolean;
  diagnosticsUnansweredServerIds: string[];
  diagnosticsUnansweredPrimaryServerIds: string[];
  auxCutOffServerIds: string[] | undefined;
  auxUnconfirmedServerIds: string[] | undefined;
  tsserverSyncEligible: boolean;
  tsserverSyncConfirmed: LSPDiagnostic[] | undefined;
}

type AuxWaitOutcome = {
  serverId: string;
  outcome: "deferred" | "cut_off" | "answered" | "silent";
  publishedThisContent: boolean;
  budgetMs: number;
  elapsedMs: number;
  elapsedSinceNotifyMs: number;
};

function touchDiagnosticsMode(options: LSPTouchFileOptions): DiagnosticsMode {
  return options.collectDiagnostics
    ? (options.diagnostics ?? "document")
    : (options.diagnostics ?? "none");
}

function touchClientScope(
  options: LSPTouchFileOptions,
  diagnosticsMode: DiagnosticsMode,
): LSPTouchClientScope {
  return options.clientScope ?? (diagnosticsMode === "full" ? "all" : "primary");
}

function logTouchPhase(
  normalizedPath: string,
  phase: string,
  durationMs: number,
  metadata: TouchMetadata,
): void {
  logLatency({ type: "phase", phase, filePath: normalizedPath, durationMs, metadata });
}

function logDestroyedTouch(filePath: string, options: LSPTouchFileOptions): void {
  const diagnosticsMode = touchDiagnosticsMode(options);
  logTouchPhase(normalizeFilePath(filePath), "lsp_touch_file", 0, {
    serverCountAttempted: 0,
    serverCountReady: 0,
    clientScope: touchClientScope(options, diagnosticsMode),
    diagnosticsMode,
    source: options.source ?? "unknown",
    failureKind: "destroyed",
  });
}

function createTouchRequest(
  core: LSPServiceInternals,
  filePath: string,
  content: string,
  options: LSPTouchFileOptions,
): TouchRequest {
  const diagnosticsMode = touchDiagnosticsMode(options);
  return {
    core,
    filePath,
    content,
    options,
    normalizedPath: normalizeFilePath(filePath),
    startedAt: Date.now(),
    diagnosticsMode,
    source: options.source ?? "unknown",
    clientScope: touchClientScope(options, diagnosticsMode),
  };
}

async function resolveTouchClients(
  request: TouchRequest,
): Promise<{ spawned: SpawnedServer[]; serverCountAttempted: number }> {
  const { core, filePath, options, clientScope } = request;
  if (clientScope === "all") {
    const result = await core.service.getClientsForFile(filePath, options.excludeServerIds);
    return { spawned: result.clients, serverCountAttempted: result.serverCountAttempted };
  }
  if (clientScope === "with-auxiliary") {
    const [entry, aux] = await Promise.all([
      core.service.getClientForFile(filePath, options.maxClientWaitMs),
      core.service.getAuxiliaryClientsForFile(filePath, new Set(options.auxiliaryServerIds ?? [])),
    ]);
    const spawned = entry ? [entry, ...aux] : aux;
    return { spawned, serverCountAttempted: spawned.length };
  }
  const entry = await core.service.getClientForFile(filePath, options.maxClientWaitMs);
  if (entry) return { spawned: [entry], serverCountAttempted: 1 };
  return {
    spawned: [],
    serverCountAttempted: getServersForFileWithConfig(filePath).length > 0 ? 1 : 0,
  };
}

function logNoClients(request: TouchRequest, serverCountAttempted: number): void {
  logTouchPhase(request.normalizedPath, "lsp_touch_file", Date.now() - request.startedAt, {
    serverCountAttempted,
    serverCountReady: 0,
    clientScope: request.clientScope,
    diagnosticsMode: request.diagnosticsMode,
    source: request.source,
    maxClientWaitMs: request.options.maxClientWaitMs,
    failureKind: "no_clients",
  });
}

function readPathVersion(request: TouchRequest, client: TouchClient): number | undefined {
  return client.getDiagnosticsVersionForPath?.(request.filePath);
}

function bindingMatchesContent(
  state: Pick<TouchState, "touchContentHash">,
  binding: StoredDiagnosticBinding | undefined,
): boolean {
  return binding?.contentHash === state.touchContentHash;
}

function carriedAuxiliaryDiagnostics(
  request: TouchRequest,
  spawned: SpawnedServer[],
  touchContentHash: string,
): TouchState["carriedAuxiliary"] {
  if (!request.options.collectDiagnostics) return [];
  return spawned.flatMap((entry) => {
    if (entry.info.role !== "auxiliary") return [];
    const binding = entry.client.getDiagnosticBinding?.(request.filePath);
    if (!bindingMatchesContent({ touchContentHash }, binding)) return [];
    const diags = entry.client.getDiagnostics(request.filePath);
    return diags.length > 0 ? [{ diags, binding }] : [];
  });
}

function createTouchState(
  request: TouchRequest,
  spawned: SpawnedServer[],
  spawnedServerIds: string[],
): TouchState {
  const { core, filePath, content, clientScope } = request;
  const notifySkippedServerIds = new Set(
    spawnedServerIds.filter((serverId) =>
      shouldSkipNotify(core, filePath, content, clientScope, serverId),
    ),
  );
  const touchContentHash = hashContent(content);
  const primaryEntries = spawned.filter((entry) => entry.info.role !== "auxiliary");
  return {
    spawned,
    spawnedServerIds,
    languageId: getLanguageId(filePath) ?? "plaintext",
    notifySkippedServerIds,
    notifySkipped: spawned.length > 0 && notifySkippedServerIds.size === spawned.length,
    diagnosticBaselines: new Map(
      spawned.map((entry) => [entry.client, readPathVersion(request, entry.client)]),
    ),
    touchContentHash,
    carriedAuxiliary: carriedAuxiliaryDiagnostics(request, spawned, touchContentHash),
    auxPublishedThisContent: new Set(
      spawned.flatMap((entry) =>
        entry.info.role === "auxiliary" &&
        bindingMatchesContent({ touchContentHash }, entry.client.getDiagnosticBinding?.(filePath))
          ? [entry.info.id]
          : [],
      ),
    ),
    spawnedByServerId: new Map(spawned.map((entry) => [entry.info.id, entry])),
    notifyWriteTimedOutServerIds: [],
    notifyDeferredServerIds: [],
    primaryEntries,
    primaryServerIds: new Set(primaryEntries.map((e) => e.info.id)),
    diagnosticsTimedOut: false,
    diagnosticsUnansweredServerIds: [],
    diagnosticsUnansweredPrimaryServerIds: [],
    auxCutOffServerIds: undefined,
    auxUnconfirmedServerIds: undefined,
    tsserverSyncEligible: false,
    tsserverSyncConfirmed: undefined,
  };
}

function auxCoversThisContent(request: TouchRequest, state: TouchState, serverId: string): boolean {
  const entry = state.spawnedByServerId.get(serverId);
  if (entry?.info.role !== "auxiliary") return false;
  return (
    state.auxPublishedThisContent.has(serverId) ||
    bindingMatchesContent(state, entry.client.getDiagnosticBinding?.(request.filePath))
  );
}

function retractPrimaryTimeoutAttribution(state: TouchState): void {
  state.diagnosticsUnansweredPrimaryServerIds = [];
  state.diagnosticsUnansweredServerIds = state.diagnosticsUnansweredServerIds.filter(
    (id) => !state.primaryServerIds.has(id),
  );
}

function hasPublishedSince(baseline: number | undefined, current: number | undefined): boolean {
  return (
    baseline !== undefined &&
    Number.isFinite(baseline) &&
    current !== undefined &&
    current > baseline
  );
}

async function claimGatedNotifySlot(
  request: TouchRequest,
  state: TouchState,
  entry: SpawnedServer,
  clientKey: string,
  queueWaitMs: number,
): Promise<{ release: () => void } | undefined> {
  const { core, filePath, source, clientScope } = request;
  const barrierStartedAt = Date.now();
  await paceAuxNotify(core, clientKey, entry, filePath, queueWaitMs, { source, clientScope });
  const slotWaitMs = Math.max(0, queueWaitMs - (Date.now() - barrierStartedAt));
  const claim = await claimAuxNotifySlot(core, clientKey, entry, filePath, slotWaitMs);
  if (!("outstandingMs" in claim)) return claim;
  state.notifyDeferredServerIds.push(entry.info.id);
  logTouchPhase(request.normalizedPath, "lsp_notify_resync_deferred", claim.outstandingMs, {
    serverId: entry.info.id,
    source,
    clientScope,
    reason: "outstanding_write",
    outstandingMs: claim.outstandingMs,
    queueWaitMs,
  });
  return undefined;
}

function releaseSlotWhenWritten(
  request: TouchRequest,
  entry: SpawnedServer,
  clientKey: string,
  slot: { release: () => void },
  writePromise: Promise<true>,
  writeStartedAt: number,
  budget: number,
): void {
  const client = entry.client;
  const release = slot.release;
  void writePromise.then(() => {
    release();
    const outstandingMs = Date.now() - writeStartedAt;
    if (outstandingMs > budget && outstandingMs <= notifyWedgedMs()) {
      retractNotifyWriteBackpressure(
        request.core,
        clientKey,
        entry.info.id,
        request.filePath,
        outstandingMs,
        client,
      );
    }
  }, release);
}

async function writeOpenNotification(
  request: TouchRequest,
  state: TouchState,
  entry: SpawnedServer,
  gate: {
    clientKey: string | undefined;
    gated: boolean;
    slot: { release: () => void } | undefined;
  },
  budget: number,
): Promise<{ wrote: true | undefined; rejected: boolean }> {
  const { clientKey, gated, slot } = gate;
  try {
    const writeStartedAt = Date.now();
    const writePromise = entry.client.notify
      .open(
        request.filePath,
        request.content,
        state.languageId,
        undefined,
        request.options.silent ?? false,
      )
      .then(() => true as const);
    if (gated && clientKey) noteAuxNotifyIssued(request.core, clientKey, entry.client);
    if (slot && clientKey) {
      releaseSlotWhenWritten(request, entry, clientKey, slot, writePromise, writeStartedAt, budget);
    }
    const wrote = await withDeadline(writePromise, {
      ms: budget,
      onTimeout: "undefined",
      onReject: "propagate",
    });
    return { wrote, rejected: false };
  } catch {
    slot?.release();
    return { wrote: undefined, rejected: true };
  }
}

async function notifyClient(
  request: TouchRequest,
  state: TouchState,
  entry: SpawnedServer,
  budget: number,
  queueWaitMs: number,
): Promise<void> {
  const { core, filePath, content, clientScope } = request;
  if (state.notifySkippedServerIds.has(entry.info.id)) return;
  const clientKey = await demonstratedReadyKeyFor(core, entry.info, filePath);
  const gated = entry.info.role === "auxiliary" && clientKey !== undefined;
  let slot: { release: () => void } | undefined;
  if (gated && clientKey) {
    slot = await claimGatedNotifySlot(request, state, entry, clientKey, queueWaitMs);
    if (!slot) return;
  }
  const { wrote, rejected } = await writeOpenNotification(
    request,
    state,
    entry,
    { clientKey, gated, slot },
    budget,
  );
  if (wrote === true) {
    if (clientKey) core.notifyWriteBackpressureStreak.delete(clientKey);
    markTouched(core, filePath, content, clientScope, entry.info.id);
    return;
  }
  state.notifyWriteTimedOutServerIds.push(entry.info.id);
  if (!rejected) recordNotifyWriteBackpressure(core, clientKey, entry, filePath);
}

async function notifyTouchClients(request: TouchRequest, state: TouchState): Promise<void> {
  if (state.notifySkipped) return;
  const budget = notifyWriteBudgetMs();
  const { maxClientWaitMs } = request.options;
  const queueWaitMs =
    maxClientWaitMs !== undefined
      ? Math.min(budget, Math.max(0, maxClientWaitMs - (Date.now() - request.startedAt)))
      : budget;
  await Promise.all(
    state.spawned.map((entry) => notifyClient(request, state, entry, budget, queueWaitMs)),
  );
  if (state.notifyWriteTimedOutServerIds.length === 0) return;
  logTouchPhase(request.normalizedPath, "lsp_notify_timeout", Date.now() - request.startedAt, {
    source: request.source,
    clientScope: request.clientScope,
    serverCount: state.spawned.length,
    timedOutServerIds: state.notifyWriteTimedOutServerIds,
  });
}

function sweepFirstTouches(request: TouchRequest, state: TouchState): Map<string, boolean> {
  const sweepFirstTouch = new Map<string, boolean>();
  const gate = request.options.sweepIndexGate;
  if (!gate) return sweepFirstTouch;
  for (const entry of state.spawned) {
    const strategy = getStrategy(entry.client.serverId, entry.client.getLaunchVariant?.());
    if (strategy.workspaceIndexing) {
      sweepFirstTouch.set(entry.client.serverId, gate.consumeFirstTouch(entry.client.serverId));
    }
  }
  return sweepFirstTouch;
}

function clientCapabilitySnapshot(client: TouchClient): LSPCapabilitySnapshot {
  return {
    serverId: client.serverId,
    root: client.root,
    operationSupport: client.getOperationSupport(),
    workspaceDiagnosticsSupport: client.getWorkspaceDiagnosticsSupport(),
    advertisedCommands: client.getAdvertisedCommands(),
    rawCapabilityKeys: client.getRawCapabilityKeys?.() ?? [],
    launchVariant: client.getLaunchVariant?.(),
  };
}

function silentCleanWarmupServerIds(request: TouchRequest, state: TouchState): Set<string> {
  const silentCleanWarmupServers = new Set<string>();
  const { options } = request;
  if (!options.warmupOverride || (options.warmupAttempt ?? 1) > 1) return silentCleanWarmupServers;
  for (const entry of state.spawned) {
    const strategy = getStrategy(entry.client.serverId, entry.client.getLaunchVariant?.());
    if (strategy.workspaceIndexing !== true) continue;
    try {
      const snapshot = clientCapabilitySnapshot(entry.client);
      if (classifyServerWaitTier(entry.client.serverId, snapshot) === "tier3-silent") {
        silentCleanWarmupServers.add(entry.client.serverId);
      }
    } catch {}
  }
  return silentCleanWarmupServers;
}

interface TimeoutPolicy {
  callerCap: number | undefined;
  modeFloor: number;
  sweepFirstTouch: Map<string, boolean>;
  silentCleanWarmupServers: Set<string>;
}

function strategyWaitMs(state: TouchState, policy: TimeoutPolicy, serverId: string): number {
  const launchVariant = state.spawned
    .find((entry) => entry.client.serverId === serverId)
    ?.client.getLaunchVariant?.();
  const strategy = getStrategy(serverId, launchVariant);
  if (policy.sweepFirstTouch.get(serverId) === false && strategy.workspaceIndexing) {
    return strategy.workspaceIndexingWarmWaitMs ?? Math.min(300, strategy.aggregateWaitMs);
  }
  return strategy.aggregateWaitMs;
}

function cappedServerTimeout(
  request: TouchRequest,
  policy: TimeoutPolicy,
  serverId: string,
  strategyWait: number,
  callerCap: number,
): number {
  const { options } = request;
  const cappedByCaller = Math.min(callerCap, strategyWait > 0 ? strategyWait : callerCap);
  if (!options.warmupOverride) return cappedByCaller;
  if (policy.silentCleanWarmupServers.has(serverId)) return cappedByCaller;
  if ((options.warmupAttempt ?? 1) > 1) return cappedByCaller;
  return Math.max(callerCap, strategyWait > 0 ? strategyWait : 0);
}

function perServerTimeout(
  request: TouchRequest,
  state: TouchState,
  policy: TimeoutPolicy,
  serverId: string,
): number {
  const strategyWait = strategyWaitMs(state, policy, serverId);
  if (policy.callerCap !== undefined) {
    return cappedServerTimeout(request, policy, serverId, strategyWait, policy.callerCap);
  }
  return strategyWait > 0 ? strategyWait : policy.modeFloor;
}

function createTimeoutResolver(
  request: TouchRequest,
  state: TouchState,
): (serverId: string) => number {
  const envWait = readEnvDiagnosticsWaitMs();
  const { options, clientScope } = request;
  const policy: TimeoutPolicy = {
    callerCap: options.maxDiagnosticsWaitMs ?? options.maxClientWaitMs,
    modeFloor: request.diagnosticsMode === "full" ? 3000 : 1200,
    sweepFirstTouch: sweepFirstTouches(request, state),
    silentCleanWarmupServers: silentCleanWarmupServerIds(request, state),
  };
  if (envWait !== undefined) return () => envWait;
  const usesPerServerTimeout =
    (clientScope !== "all" && state.spawned.length === 1) ||
    clientScope === "with-auxiliary" ||
    clientScope === "all";
  if (usesPerServerTimeout) {
    return (serverId) => perServerTimeout(request, state, policy, serverId);
  }
  return () => policy.callerCap ?? policy.modeFloor;
}

function isSoleSilentOnCleanPrimary(request: TouchRequest, state: TouchState): boolean {
  const [first] = state.spawned;
  return (
    request.clientScope === "primary" &&
    state.spawned.length === 1 &&
    getStrategy(first.client.serverId, first.client.getLaunchVariant?.()).silentOnClean === true
  );
}

async function detectTsserverSyncEligibility(
  request: TouchRequest,
  state: TouchState,
): Promise<void> {
  if (state.notifyWriteTimedOutServerIds.length > 0) return;
  if (request.options.collectDiagnostics !== true) return;
  if (!isSoleSilentOnCleanPrimary(request, state)) return;
  if (state.spawned[0].client.serverId !== "typescript") return;
  try {
    const snapshots = await request.core.service.getCapabilitySnapshots(request.filePath);
    state.tsserverSyncEligible =
      classifyCascadeWaitTier(request.core.service, request.filePath, snapshots) === "tier3-silent";
  } catch {}
}

async function pullPressureSnapshots(request: TouchRequest): Promise<LSPCapabilitySnapshot[]> {
  if (!shouldPreferPullOnlyDiagnostics()) return [];
  try {
    return await request.core.service.getCapabilitySnapshots(request.filePath);
  } catch {
    return [];
  }
}

function startServerWait(
  request: TouchRequest,
  state: TouchState,
  entry: SpawnedServer,
  serverTimeout: number,
  pressureSnapshots: LSPCapabilitySnapshot[],
): Promise<void | undefined> {
  const { client } = entry;
  const baseline = state.diagnosticBaselines.get(client);
  const pullOnly =
    classifyServerWaitTier(
      client.serverId,
      pressureSnapshots.find((snapshot) => snapshot.serverId === client.serverId),
    ) === "pull-capable";
  const isWarmupTouch = request.source === "lsp_sweep_warmup";
  const settleSource = isWarmupTouch ? { pullSettleSource: "pull-warmup" as const } : {};
  const awaitsNewVersion =
    !state.notifySkippedServerIds.has(entry.info.id) && Number.isFinite(baseline);
  if (awaitsNewVersion) {
    return client.waitForDiagnostics(request.filePath, serverTimeout, {
      minVersion: baseline,
      ...(pullOnly && { pullOnly: true }),
      ...settleSource,
    });
  }
  if (pullOnly) {
    return client.waitForDiagnostics(request.filePath, serverTimeout, {
      pullOnly: true,
      ...settleSource,
    });
  }
  if (isWarmupTouch) {
    return client.waitForDiagnostics(request.filePath, serverTimeout, settleSource);
  }
  return client.waitForDiagnostics(request.filePath, serverTimeout);
}

function auxOutcomeKind(
  deferred: boolean,
  raced: boolean,
  publishedEvidence: boolean,
): AuxWaitOutcome["outcome"] {
  if (deferred) return "deferred";
  if (!raced) return "cut_off";
  return publishedEvidence ? "answered" : "silent";
}

async function raceAuxiliaryWait(
  request: TouchRequest,
  state: TouchState,
  aux: { promise: Promise<void | undefined>; serverId: string; client: TouchClient },
  budgetMs: number,
  timing: { auxWaitStartedAt: number; waitStartedAt: number },
): Promise<AuxWaitOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, budgetMs);
    timer.unref();
  });
  const raced = await Promise.race([aux.promise.then(() => true as const), timeout]);
  if (timer) clearTimeout(timer);
  const publishedEvidence =
    raced &&
    hasPublishedSince(
      state.diagnosticBaselines.get(aux.client),
      readPathVersion(request, aux.client),
    );
  return {
    serverId: aux.serverId,
    outcome: auxOutcomeKind(
      state.notifyDeferredServerIds.includes(aux.serverId),
      raced,
      publishedEvidence,
    ),
    publishedThisContent: auxCoversThisContent(request, state, aux.serverId),
    budgetMs,
    elapsedMs: Date.now() - timing.auxWaitStartedAt,
    elapsedSinceNotifyMs: Date.now() - timing.waitStartedAt,
  };
}

async function waitWithAuxiliaryGrace(
  request: TouchRequest,
  state: TouchState,
  perServerWaits: Array<Promise<void | undefined>>,
  timeoutFor: (serverId: string) => number,
  waitStartedAt: number,
): Promise<void> {
  const { spawned } = state;
  const primaryWaits = perServerWaits.filter((_, i) => spawned[i].info.role !== "auxiliary");
  const auxWaits = perServerWaits.flatMap((promise, i) =>
    spawned[i].info.role === "auxiliary"
      ? [{ promise, serverId: spawned[i].info.id, client: spawned[i].client }]
      : [],
  );
  const auxCeilingMs = readEnvAuxGraceMs() ?? 2000;
  await Promise.all(primaryWaits);
  if (auxWaits.length === 0) return;
  const auxWaitStartedAt = Date.now();
  const outcomes = await Promise.all(
    auxWaits.map((aux) =>
      raceAuxiliaryWait(request, state, aux, Math.min(timeoutFor(aux.serverId), auxCeilingMs), {
        auxWaitStartedAt,
        waitStartedAt,
      }),
    ),
  );
  const unfinished = outcomes
    .filter((outcome) => outcome.outcome === "cut_off")
    .map((outcome) => outcome.serverId);
  if (unfinished.length > 0) state.auxCutOffServerIds = unfinished;
  const uncovered = auxiliaryCoverageGap(outcomes);
  if (uncovered.length > 0) state.auxUnconfirmedServerIds = uncovered;
  logTouchPhase(request.normalizedPath, "lsp_aux_wait_outcome", Date.now() - auxWaitStartedAt, {
    clientScope: request.clientScope,
    ["wait" + "Shape"]: "aux_grace",
    outcomes,
  });
}

function neverSettles<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function raceTsserverSync(
  request: TouchRequest,
  state: TouchState,
  pushWait: Promise<void>,
): Promise<void> {
  let pushWaitSettled = false;
  void pushWait.then(() => {
    pushWaitSettled = true;
  });
  const graceMs = readTsserverSyncGraceMs();
  const primaryClient = state.spawned[0].client;
  const syncRacer = (async (): Promise<LSPDiagnostic[]> => {
    await delay(graceMs);
    if (pushWaitSettled || primaryClient.getDiagnostics(request.filePath).length > 0) {
      return neverSettles<LSPDiagnostic[]>();
    }
    try {
      const result = await attemptTsserverSyncDiagnostics(request.filePath, request.core.service);
      if (result === undefined || pushWaitSettled) return await neverSettles<LSPDiagnostic[]>();
      return result;
    } catch {
      return neverSettles<LSPDiagnostic[]>();
    }
  })();
  const raceOutcome = await Promise.race([pushWait.then((): undefined => undefined), syncRacer]);
  if (raceOutcome !== undefined) state.tsserverSyncConfirmed = raceOutcome;
}

function logAggregateAuxOutcomes(
  request: TouchRequest,
  state: TouchState,
  timeoutFor: (serverId: string) => number,
  waitedMs: number,
): void {
  const auxEntries = state.spawned.filter((entry) => entry.info.role === "auxiliary");
  if (auxEntries.length === 0) return;
  const outcomes = auxEntries.map((entry): AuxWaitOutcome => ({
    serverId: entry.info.id,
    outcome: auxOutcomeKind(
      state.notifyDeferredServerIds.includes(entry.info.id),
      true,
      hasPublishedSince(
        state.diagnosticBaselines.get(entry.client),
        readPathVersion(request, entry.client),
      ),
    ),
    publishedThisContent: auxCoversThisContent(request, state, entry.info.id),
    budgetMs: timeoutFor(entry.client.serverId),
    elapsedMs: waitedMs,
    elapsedSinceNotifyMs: waitedMs,
  }));
  const uncovered = auxiliaryCoverageGap(outcomes);
  if (uncovered.length > 0) state.auxUnconfirmedServerIds = uncovered;
  logTouchPhase(request.normalizedPath, "lsp_aux_wait_outcome", waitedMs, {
    clientScope: request.clientScope,
    ["wait" + "Shape"]: "aggregate",
    outcomes,
  });
}

function logTsserverRaceConfirm(
  request: TouchRequest,
  state: TouchState,
  waitedMs: number,
  timeoutMs: number,
  confirmed: LSPDiagnostic[],
): void {
  logTouchPhase(request.normalizedPath, "lsp_tsserver_sync_confirm", waitedMs, {
    source: request.source,
    serverId: state.spawned[0]?.client.serverId,
    clientScope: request.clientScope,
    diagnosticsMode: request.diagnosticsMode,
    mode: "race",
    confirmedDiagnosticCount: confirmed.length,
    budgetMs: timeoutMs,
    savedVsBudgetMs: Math.max(0, timeoutMs - waitedMs),
  });
}

function answeredForThisTouch(
  request: TouchRequest,
  state: TouchState,
  entry: SpawnedServer,
): boolean {
  if (
    hasPublishedSince(
      state.diagnosticBaselines.get(entry.client),
      readPathVersion(request, entry.client),
    )
  ) {
    return true;
  }
  try {
    return entry.client.getAllDiagnostics?.().has(request.normalizedPath);
  } catch {
    return false;
  }
}

function attributeDiagnosticsTimeout(
  request: TouchRequest,
  state: TouchState,
  waitedMs: number,
  timeoutMs: number,
): void {
  const deferred = new Set(state.notifyDeferredServerIds);
  const waited = state.spawned.filter((entry) => !deferred.has(entry.info.id));
  const unanswered = waited.filter((entry) => !answeredForThisTouch(request, state, entry));
  state.diagnosticsUnansweredServerIds = unanswered.map((e) => e.info.id);
  state.diagnosticsUnansweredPrimaryServerIds = unanswered
    .filter((entry) => entry.info.role !== "auxiliary")
    .map((e) => e.info.id);
  const hasWaitedPrimary = waited.some((entry) => entry.info.role !== "auxiliary");
  state.diagnosticsTimedOut =
    !hasWaitedPrimary || state.diagnosticsUnansweredPrimaryServerIds.length > 0;
  for (const entry of unanswered) {
    incrementDegradationCount({
      kind: "lsp-diagnostics-timeout",
      subject: entry.info.id,
      reason: "diagnostics wait timed out",
    });
  }
  logTouchPhase(request.normalizedPath, "lsp_diagnostics_timeout", waitedMs, {
    source: request.source,
    serverIds: state.spawned.map((e) => e.info.id),
    clientScope: request.clientScope,
    diagnosticsMode: request.diagnosticsMode,
    timeoutMs,
    unansweredServerIds: state.diagnosticsUnansweredServerIds,
    attributedToPrimary: state.diagnosticsTimedOut,
  });
}

function isLive(client: TouchClient): Promise<boolean> {
  return (client.pingLiveness?.() ?? Promise.resolve(true)).catch(() => false);
}

function logSilentCleanConfirm(request: TouchRequest, extra: TouchMetadata): void {
  logTouchPhase(
    request.normalizedPath,
    "lsp_silent_clean_confirm",
    Date.now() - request.startedAt,
    {
      source: request.source,
      clientScope: request.clientScope,
      diagnosticsMode: request.diagnosticsMode,
      ...extra,
    },
  );
}

async function confirmAggregateSilentClean(
  request: TouchRequest,
  state: TouchState,
): Promise<void> {
  const primaryNotifyWriteTimedOut = state.notifyWriteTimedOutServerIds.some((id) =>
    state.primaryServerIds.has(id),
  );
  if (!state.diagnosticsTimedOut || primaryNotifyWriteTimedOut || request.clientScope !== "all") {
    return;
  }
  try {
    const outstanding = state.primaryEntries.filter(
      (entry) =>
        !state.notifyWriteTimedOutServerIds.includes(entry.info.id) &&
        !entry.client.getAllDiagnostics().has(request.normalizedPath),
    );
    if (outstanding.length === 0) return;
    const snapshots = await request.core.service.getCapabilitySnapshots(request.filePath);
    const allSilent = outstanding.every(
      (entry) =>
        classifyServerWaitTier(
          entry.client.serverId,
          snapshots.find((s) => s.serverId === entry.client.serverId),
        ) === "tier3-silent",
    );
    if (!allSilent) return;
    const liveness = await Promise.all(outstanding.map((entry) => isLive(entry.client)));
    if (!liveness.every(Boolean)) return;
    state.diagnosticsTimedOut = false;
    retractPrimaryTimeoutAttribution(state);
    logSilentCleanConfirm(request, {
      aggregate: true,
      serverIds: outstanding.map((entry) => entry.client.serverId),
    });
  } catch {}
}

async function awaitTouchDiagnostics(request: TouchRequest, state: TouchState): Promise<void> {
  const timeoutFor = createTimeoutResolver(request, state);
  const deferred = new Set(state.notifyDeferredServerIds);
  const timeoutMs = Math.max(
    0,
    ...state.spawned
      .filter((e) => !deferred.has(e.info.id))
      .map((e) => timeoutFor(e.client.serverId)),
  );

  await detectTsserverSyncEligibility(request, state);

  const waitStartedAt = Date.now();
  const hasTouchAuxiliaries =
    request.clientScope === "with-auxiliary" &&
    request.options.collectDiagnostics === true &&
    state.spawned.some((e) => e.info.role === "auxiliary");

  const pressureSnapshots = await pullPressureSnapshots(request);
  const perServerWaits = state.spawned.map((entry) => {
    if (deferred.has(entry.info.id)) return Promise.resolve(undefined);
    const serverTimeout = timeoutFor(entry.client.serverId);
    return startServerWait(request, state, entry, serverTimeout, pressureSnapshots).catch(
      () => undefined,
    );
  });

  const pushWait: Promise<void> = hasTouchAuxiliaries
    ? waitWithAuxiliaryGrace(request, state, perServerWaits, timeoutFor, waitStartedAt)
    : Promise.all(perServerWaits).then(() => {});

  if (state.tsserverSyncEligible) {
    await raceTsserverSync(request, state, pushWait);
  } else {
    await pushWait;
  }
  const waitedMs = Date.now() - waitStartedAt;
  if (!hasTouchAuxiliaries && request.options.collectDiagnostics === true) {
    logAggregateAuxOutcomes(request, state, timeoutFor, waitedMs);
  }
  if (state.tsserverSyncConfirmed !== undefined) {
    logTsserverRaceConfirm(request, state, waitedMs, timeoutMs, state.tsserverSyncConfirmed);
  } else if (waitedMs + 20 >= timeoutMs) {
    attributeDiagnosticsTimeout(request, state, waitedMs, timeoutMs);
  }

  await confirmAggregateSilentClean(request, state);
}

interface MergeCoverage {
  auxCoveredAtMerge: Set<string>;
  uncoveredDeferredServerIds: string[];
  droppedAuxiliaryServerIds: Set<string>;
}

function mergeCoverage(request: TouchRequest, state: TouchState): MergeCoverage {
  const auxCoveredAtMerge = new Set(
    state.spawned
      .filter((entry) => auxCoversThisContent(request, state, entry.info.id))
      .map((entry) => entry.info.id),
  );
  const uncoveredDeferredServerIds = state.notifyDeferredServerIds.filter(
    (serverId) => !auxCoveredAtMerge.has(serverId),
  );
  const staleWriteAuxiliaryServerIds = state.spawned
    .filter(
      (entry) =>
        entry.info.role === "auxiliary" &&
        state.notifyWriteTimedOutServerIds.includes(entry.info.id) &&
        !auxCoveredAtMerge.has(entry.info.id),
    )
    .map((entry) => entry.info.id);
  return {
    auxCoveredAtMerge,
    uncoveredDeferredServerIds,
    droppedAuxiliaryServerIds: new Set([
      ...uncoveredDeferredServerIds,
      ...staleWriteAuxiliaryServerIds,
    ]),
  };
}

function collectTouchDiagnostics(
  request: TouchRequest,
  state: TouchState,
  coverage: MergeCoverage,
): LSPDiagnostic[] | undefined {
  if (!request.options.collectDiagnostics) return undefined;
  if (state.tsserverSyncConfirmed !== undefined) {
    return mergeLspDiagnostics(state.tsserverSyncConfirmed);
  }
  return mergeLspDiagnostics([
    ...state.spawned.flatMap((entry) =>
      coverage.droppedAuxiliaryServerIds.has(entry.info.id)
        ? []
        : entry.client.getDiagnostics(request.filePath),
    ),
    ...state.carriedAuxiliary.flatMap((entry) => entry.diags),
  ]);
}

interface CollectedDiagnostics {
  collected: LSPDiagnostic[] | undefined;
  syncConfirmed: boolean;
}

async function confirmWithEndOfWaitSync(
  request: TouchRequest,
  state: TouchState,
  diagnostics: CollectedDiagnostics,
): Promise<void> {
  if (!state.diagnosticsTimedOut || !state.tsserverSyncEligible) return;
  if (diagnostics.collected?.length !== 0) return;
  try {
    const syncResult = await attemptTsserverSyncDiagnostics(request.filePath, request.core.service);
    if (syncResult === undefined) return;
    state.diagnosticsTimedOut = false;
    retractPrimaryTimeoutAttribution(state);
    diagnostics.syncConfirmed = true;
    diagnostics.collected = syncResult.length > 0 ? mergeLspDiagnostics(syncResult) : [];
    logTouchPhase(
      request.normalizedPath,
      "lsp_tsserver_sync_confirm",
      Date.now() - request.startedAt,
      {
        source: request.source,
        clientScope: request.clientScope,
        diagnosticsMode: request.diagnosticsMode,
        mode: "end-of-wait",
        confirmedDiagnosticCount: diagnostics.collected.length,
      },
    );
  } catch {}
}

async function confirmPrimarySilentClean(
  request: TouchRequest,
  state: TouchState,
  diagnostics: CollectedDiagnostics,
): Promise<void> {
  const primaryNotifyWriteTimedOut = state.notifyWriteTimedOutServerIds.some((id) =>
    state.primaryServerIds.has(id),
  );
  if (!state.diagnosticsTimedOut || primaryNotifyWriteTimedOut || state.tsserverSyncEligible) {
    return;
  }
  if (!isSoleSilentOnCleanPrimary(request, state)) return;
  try {
    const snapshots = await request.core.service.getCapabilitySnapshots(request.filePath);
    if (
      classifyCascadeWaitTier(request.core.service, request.filePath, snapshots) !== "tier3-silent"
    ) {
      return;
    }
    if (!(await isLive(state.spawned[0].client))) return;
    state.diagnosticsTimedOut = false;
    retractPrimaryTimeoutAttribution(state);
    if (diagnostics.collected !== undefined) diagnostics.collected = mergeLspDiagnostics([]);
    logSilentCleanConfirm(request, { serverId: state.spawned[0].client.serverId });
  } catch {}
}

interface CoverageVerdict {
  missingPrimaryServerIds: string[];
  brokenSkippedServerIds: string[];
  auxNoAnswerServerIds: string[];
  unconfirmedServerIds: string[];
}

async function assessCoverage(
  request: TouchRequest,
  state: TouchState,
  coverage: MergeCoverage,
  collected: LSPDiagnostic[] | undefined,
): Promise<CoverageVerdict> {
  const brokenSkippedServerIds =
    collected !== undefined
      ? await brokenSkippedAuxiliaryServerIds(
          request.core,
          request.filePath,
          request.clientScope,
          request.options,
          state.spawned,
        )
      : [];
  const missingPrimaryServerIds =
    request.clientScope === "with-auxiliary" && state.primaryEntries.length === 0
      ? getServersForFileWithConfig(request.filePath)
          .filter((server) => server.role !== "auxiliary")
          .map((server) => server.id)
      : [];
  const auxNoAnswerServerIds = state.spawned
    .filter(
      (entry) =>
        entry.info.role === "auxiliary" &&
        (state.diagnosticsUnansweredServerIds.includes(entry.info.id) ||
          state.notifyWriteTimedOutServerIds.includes(entry.info.id)) &&
        !coverage.auxCoveredAtMerge.has(entry.info.id),
    )
    .map((entry) => entry.info.id);
  const unconfirmedServerIds = [
    ...new Set([
      ...(state.auxUnconfirmedServerIds ?? []),
      ...auxNoAnswerServerIds,
      ...coverage.uncoveredDeferredServerIds,
      ...brokenSkippedServerIds,
      ...missingPrimaryServerIds,
    ]),
  ].filter((serverId) => !coverage.auxCoveredAtMerge.has(serverId));
  return {
    missingPrimaryServerIds,
    brokenSkippedServerIds,
    auxNoAnswerServerIds,
    unconfirmedServerIds,
  };
}

function coverageGapMetadata(verdict: CoverageVerdict, coverage: MergeCoverage): TouchMetadata {
  const { missingPrimaryServerIds, brokenSkippedServerIds, auxNoAnswerServerIds } = verdict;
  const { uncoveredDeferredServerIds } = coverage;
  return {
    ...(missingPrimaryServerIds.length > 0 && { missingPrimaryServerIds }),
    ...(brokenSkippedServerIds.length > 0 && { brokenSkippedServerIds }),
    ...(uncoveredDeferredServerIds.length > 0 && {
      deferredResyncServerIds: uncoveredDeferredServerIds,
    }),
    ...(auxNoAnswerServerIds.length > 0 && { auxNoAnswerServerIds }),
  };
}

function logCoverageGap(
  request: TouchRequest,
  verdict: CoverageVerdict,
  coverage: MergeCoverage,
): void {
  if (
    verdict.missingPrimaryServerIds.length === 0 &&
    verdict.brokenSkippedServerIds.length === 0 &&
    coverage.uncoveredDeferredServerIds.length === 0 &&
    verdict.auxNoAnswerServerIds.length === 0
  ) {
    return;
  }
  logTouchPhase(
    request.normalizedPath,
    "lsp_scanner_coverage_gap",
    Date.now() - request.startedAt,
    {
      source: request.source,
      clientScope: request.clientScope,
      ...coverageGapMetadata(verdict, coverage),
    },
  );
}

async function markServersDemonstratedReady(
  request: TouchRequest,
  state: TouchState,
  unconfirmedServerIds: string[],
): Promise<void> {
  if (request.diagnosticsMode === "none" || state.diagnosticsTimedOut) return;
  const notifyTimedOut = new Set(state.notifyWriteTimedOutServerIds);
  const uncovered = new Set(unconfirmedServerIds);
  for (const entry of state.spawned) {
    if (notifyTimedOut.has(entry.info.id) || uncovered.has(entry.info.id)) continue;
    const key = await demonstratedReadyKeyFor(request.core, entry.info, request.filePath);
    if (key) markDemonstratedReadyKey(request.core, key);
  }
}

function rememberLastKnownDiagnostics(request: TouchRequest, collected: LSPDiagnostic[]): void {
  const { core, filePath, content } = request;
  const normalizedKey = normalizeFilePath(filePath);
  if (collected.length > 0) {
    core.lastKnownDiagnostics.set(normalizedKey, collected);
    core.lastKnownContentHash.set(normalizedKey, hashContent(content));
    return;
  }
  core.lastKnownDiagnostics.delete(normalizedKey);
  core.lastKnownContentHash.delete(normalizedKey);
}

function applyConfirmation(
  result: TouchFileResult,
  verdict: ReturnType<typeof resolveTouchVerdict>,
  unconfirmedServerIds: string[],
): void {
  if (verdict.inconclusive) {
    result.inconclusive = true;
    if (verdict.inconclusiveServerIds) {
      result.inconclusiveServerIds = verdict.inconclusiveServerIds;
    }
    result.inconclusiveReason = verdict.inconclusiveReason;
    return;
  }
  if (unconfirmedServerIds.length > 0) {
    result.confirmation = "partial";
    result.unconfirmedServerIds = [...unconfirmedServerIds];
    return;
  }
  result.confirmation = "confirmed";
}

async function touchBinding(
  request: TouchRequest,
  state: TouchState,
  coverage: MergeCoverage,
  syncConfirmed: boolean,
): Promise<DiagnosticBinding> {
  if (syncConfirmed) return { boundToCurrentDisk: "unknown" };
  return mergeBinding(request.core, request.filePath, [
    ...state.spawned
      .filter((entry) => !coverage.droppedAuxiliaryServerIds.has(entry.info.id))
      .map((entry) => entry.client.getDiagnosticBinding?.(request.filePath)),
    ...state.carriedAuxiliary.map((entry) => entry.binding),
  ]);
}

function optionalTouchMetadata(
  state: TouchState,
  verdict: ReturnType<typeof resolveTouchVerdict>,
  result: TouchFileResult,
  coverageVerdict: CoverageVerdict,
  coverage: MergeCoverage,
): TouchMetadata {
  const { auxCutOffServerIds, auxUnconfirmedServerIds } = state;
  return {
    ...(verdict.inconclusiveServerIds && {
      inconclusiveServerIds: verdict.inconclusiveServerIds,
    }),
    ...(verdict.inconclusiveReason && { inconclusiveReason: verdict.inconclusiveReason }),
    ...(result.confirmation !== undefined && { confirmation: result.confirmation }),
    ...(auxCutOffServerIds !== undefined && { auxCutOffServerIds }),
    ...(auxUnconfirmedServerIds !== undefined && { auxUnconfirmedServerIds }),
    ...coverageGapMetadata(coverageVerdict, coverage),
  };
}

function logTouchSuccess(
  request: TouchRequest,
  state: TouchState,
  verdict: ReturnType<typeof resolveTouchVerdict>,
  result: TouchFileResult,
  coverage: MergeCoverage,
  coverageVerdict: CoverageVerdict,
  collected: LSPDiagnostic[] | undefined,
): void {
  const { notifyWriteTimedOutServerIds } = state;
  const binding = result.binding;
  logTouchPhase(request.normalizedPath, "lsp_touch_file", Date.now() - request.startedAt, {
    serverCountReady: state.spawned.length,
    clientScope: request.clientScope,
    diagnosticsMode: request.diagnosticsMode,
    source: request.source,
    failureKind: "success",
    collectedDiagnostics: collected?.length,
    ...(binding !== undefined && {
      bindingState: bindingStateLabel(binding.boundToCurrentDisk),
    }),
    notifySkipped: state.notifySkipped,
    notifyWriteTimedOut: notifyWriteTimedOutServerIds.length > 0,
    ...(notifyWriteTimedOutServerIds.length > 0 && { notifyWriteTimedOutServerIds }),
    diagnosticsTimedOut: state.diagnosticsTimedOut,
    inconclusive: verdict.inconclusive,
    ...optionalTouchMetadata(state, verdict, result, coverageVerdict, coverage),
  });
}

function logDebouncedTouch(request: TouchRequest, serverCountReady: number): void {
  logTouchPhase(request.normalizedPath, "lsp_touch_file", Date.now() - request.startedAt, {
    serverCountReady,
    clientScope: request.clientScope,
    diagnosticsMode: request.diagnosticsMode,
    source: request.source,
    failureKind: "success",
    skipped: true,
    reason: "debounced_unchanged_content",
  });
}

async function finalizeTouch(request: TouchRequest, state: TouchState): Promise<TouchFileResult> {
  const coverage = mergeCoverage(request, state);
  const diagnostics: CollectedDiagnostics = {
    collected: collectTouchDiagnostics(request, state, coverage),
    syncConfirmed: state.tsserverSyncConfirmed !== undefined,
  };
  await confirmWithEndOfWaitSync(request, state, diagnostics);
  await confirmPrimarySilentClean(request, state, diagnostics);
  const { collected } = diagnostics;

  const verdict = resolveTouchVerdict({
    primaryNotifyWriteTimedOutServerIds: state.notifyWriteTimedOutServerIds.filter((id) =>
      state.primaryServerIds.has(id),
    ),
    diagnosticsTimedOut: state.diagnosticsTimedOut,
    diagnosticsUnansweredServerIds: state.diagnosticsUnansweredPrimaryServerIds,
  });
  const coverageVerdict = await assessCoverage(request, state, coverage, collected);
  logCoverageGap(request, coverageVerdict, coverage);
  await markServersDemonstratedReady(request, state, coverageVerdict.unconfirmedServerIds);

  const coverageGap = coverageVerdict.unconfirmedServerIds.length > 0;
  if (collected !== undefined && !verdict.inconclusive && !coverageGap) {
    rememberLastKnownDiagnostics(request, collected);
  }

  const result: TouchFileResult = { diags: collected ?? [] };
  if (collected !== undefined) {
    applyConfirmation(result, verdict, coverageVerdict.unconfirmedServerIds);
    if (coverageVerdict.missingPrimaryServerIds.length > 0) result.primaryUnavailable = true;
    result.binding = await touchBinding(request, state, coverage, diagnostics.syncConfirmed);
  }
  logTouchSuccess(request, state, verdict, result, coverage, coverageVerdict, collected);
  return result;
}

async function runLeasedTouch(
  request: TouchRequest,
  spawned: SpawnedServer[],
): Promise<TouchFileResult> {
  const { core, filePath, content, clientScope, diagnosticsMode } = request;
  const spawnedServerIds = spawned.map((entry) => entry.info.id);
  if (
    shouldSkipTouch(
      core,
      filePath,
      content,
      clientScope,
      diagnosticsMode !== "none",
      spawnedServerIds,
    )
  ) {
    logDebouncedTouch(request, spawned.length);
    return { diags: [] };
  }

  const state = createTouchState(request, spawned, spawnedServerIds);

  await notifyTouchClients(request, state);
  if (diagnosticsMode !== "none") await awaitTouchDiagnostics(request, state);
  return finalizeTouch(request, state);
}

export async function touchFile(
  core: LSPServiceInternals,
  filePath: string,
  content: string,
  options: LSPTouchFileOptions = {},
): Promise<TouchFileResult | undefined> {
  if (checkDestroyed(core)) {
    logDestroyedTouch(filePath, options);
    return undefined;
  }
  const request = createTouchRequest(core, filePath, content, options);
  const { spawned, serverCountAttempted } = await resolveTouchClients(request);
  if (spawned.length === 0) {
    logNoClients(request, serverCountAttempted);
    return undefined;
  }
  const leaseKeys = await acquireClientLeases(core, spawned, filePath);
  if (!leaseKeys) return core.service.touchFile(filePath, content, options);
  try {
    return await runLeasedTouch(request, spawned);
  } finally {
    for (const key of leaseKeys) releaseClientLease(core, key);
  }
}
