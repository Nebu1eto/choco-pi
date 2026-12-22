import { hasErrorCode, type LspBoundaryValue } from "./runtime-guards.ts";
import { arr, compile, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { RuntimeGuard } from "../tools/runtime-values.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { acquireQuarantinePidFileLock } from "./bounded-pid-file-lock.ts";
import { recordDegradationOnce } from "./degradation-ledger.ts";
import { getGlobalPiLensDir } from "./file-utils.ts";
import {
  provesDifferentProcess,
  readProcessStartIdentity,
  realIsPidAlive,
} from "./instance-reaper.ts";
import { normalizeFilePathAsync } from "./path-utils.ts";
import { getSubagentIdentity, isSubagentSession } from "./subagent-mode.ts";

export interface LspChildEntry {
  pid: number;
  serverId: string;
  command: string;
  marker?: string;
  startIdentity?: string;
  spawnedAt: string;
  rssBytes?: number;
  cpuPercent?: number;
}

export interface InstanceEntry {
  pid: number;
  startIdentity?: string;
  startedAt: string;
  projectRoot: string;
  lspChildren: LspChildEntry[];
  lspChildCount: number;
  rssBytes: number;
  cpuPercent?: number;
  heartbeatAt: string;
  subagent?: {
    marker?: string;
    agentType?: string;
    parentPid?: number;
    runId?: string;
  };
}

interface RegistryFile {
  instances: InstanceEntry[];
}

const RegistryFileSchema = obj({ instances: arr(unknown()) }, { open: true });
const isRegistryFile = compile(RegistryFileSchema).check;

const LspChildEntrySchema = obj(
  {
    pid: num(),
    serverId: str(),
    command: str(),
    marker: opt(str()),
    startIdentity: opt(str()),
    spawnedAt: str(),
    rssBytes: opt(num()),
    cpuPercent: opt(num()),
  },
  { open: true },
);

const isInstanceEntry: RuntimeGuard<InstanceEntry> = compile(
  obj(
    {
      pid: num(),
      startIdentity: opt(str()),
      startedAt: str(),
      projectRoot: str(),
      lspChildren: arr(LspChildEntrySchema),
      lspChildCount: num(),
      rssBytes: num(),
      cpuPercent: opt(num()),
      heartbeatAt: str(),
      subagent: opt(
        obj(
          { marker: opt(str()), agentType: opt(str()), parentPid: opt(num()), runId: opt(str()) },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
).check;

function parseRegistryFile(parsed: LspBoundaryValue): RegistryFile | undefined {
  if (!isRegistryFile(parsed)) return undefined;
  return { ...parsed, instances: parsed.instances.filter(isInstanceEntry) };
}

function registryPath(): string {
  return path.join(getGlobalPiLensDir(), "instances.json");
}

let _enabledCache: boolean | undefined;

export function isInstanceRegistryEnabled(): boolean {
  if (_enabledCache !== undefined) return _enabledCache;
  _enabledCache = process.env.CHOCO_PI_LSP_INSTANCE_REGISTRY !== "0";
  return _enabledCache;
}

export function _resetInstanceRegistryEnabledForTests(): void {
  _enabledCache = undefined;
}

function recordCorruptRegistryRead(reasonCode: string): void {
  recordDegradationOnce({
    kind: "instance-registry-corrupt",
    subject: "instances.json",
    reason: `read failed (${reasonCode}); treating as empty`,
  });
}

function parseRegistryText(text: string): InstanceEntry[] {
  let parsed: LspBoundaryValue;
  try {
    parsed = JSON.parse(text);
  } catch {
    recordCorruptRegistryRead("invalid");
    return [];
  }
  const registry = parseRegistryFile(parsed);
  if (registry) return registry.instances;
  recordCorruptRegistryRead("invalid shape");
  return [];
}

async function loadInstances(): Promise<InstanceEntry[]> {
  let text: string;
  try {
    text = await fs.promises.readFile(registryPath(), "utf-8");
  } catch (err) {
    if (hasErrorCode(err) && err.code === "ENOENT") return [];
    throw err;
  }
  return parseRegistryText(text);
}

export async function readInstanceRegistry(): Promise<InstanceEntry[]> {
  try {
    return await loadInstances();
  } catch (err) {
    recordCorruptRegistryRead(hasErrorCode(err) ? String(err.code) : "unreadable");
    return [];
  }
}

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 10;
const SHUTDOWN_LOCK_WAIT_MS = 1500;

type RegistryMutation = (instances: InstanceEntry[]) => InstanceEntry[] | undefined;

interface MutationBatch {
  prepares: Array<() => Promise<RegistryMutation>>;
  done: Promise<void>;
}

let batchTail: Promise<void> = Promise.resolve();
let openBatch: MutationBatch | undefined;
let shutdownLockDeadline = Number.POSITIVE_INFINITY;

function queueRegistryMutation(prepare: () => Promise<RegistryMutation>): Promise<void> {
  if (!isInstanceRegistryEnabled()) return Promise.resolve();
  openBatch ??= startMutationBatch();
  openBatch.prepares.push(prepare);
  return openBatch.done;
}

function startMutationBatch(): MutationBatch {
  const prepares: MutationBatch["prepares"] = [];
  const done = batchTail.then(async () => {
    openBatch = undefined;
    const mutations: RegistryMutation[] = [];
    for (const prepare of prepares) mutations.push(await prepare());
    await commitRegistryMutation((instances) => applyMutations(mutations, instances));
  });
  batchTail = done.catch(() => {});
  return { prepares, done };
}

function applyMutations(
  mutations: readonly RegistryMutation[],
  instances: InstanceEntry[],
): InstanceEntry[] | undefined {
  let changed: InstanceEntry[] | undefined;
  for (const mutate of mutations) changed = mutate(changed ?? instances) ?? changed;
  return changed;
}

async function acquireRegistryLock(): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const release = await acquireQuarantinePidFileLock(`${registryPath()}.lock`, {
      waitMs: 0,
      retryMs: LOCK_RETRY_MS,
      staleMs: LOCK_STALE_MS,
      timeoutMessage: "",
      onContention: "skip-log",
      logContention: () => {},
    });
    if (release) return release;
    if (Date.now() >= Math.min(deadline, shutdownLockDeadline)) {
      throw new Error("Timed out waiting for the instance registry lock");
    }
    await delay(LOCK_RETRY_MS);
  }
}

async function commitRegistryMutation(mutate: RegistryMutation): Promise<void> {
  if (mutate(await loadInstances()) === undefined) return;
  await fs.promises.mkdir(getGlobalPiLensDir(), { recursive: true });
  const release = await acquireRegistryLock();
  try {
    const instances = mutate(await loadInstances());
    if (instances === undefined) return;
    await writeFileAtomicAsync(registryPath(), JSON.stringify({ instances }), {
      bestEffort: false,
    });
  } finally {
    await release();
  }
}

let ownStartIdentityRead: Promise<string | undefined> | undefined;

function ownStartIdentity(): Promise<string | undefined> {
  ownStartIdentityRead ??= readProcessStartIdentity(process.pid);
  return ownStartIdentityRead;
}

async function ownEntryMatcher(): Promise<(entry: InstanceEntry) => boolean> {
  const startIdentity = await ownStartIdentity();
  return (entry) =>
    entry.pid === process.pid && !provesDifferentProcess(entry.startIdentity, startIdentity);
}

export function registerInstance(projectRoot: string): Promise<void> {
  return queueRegistryMutation(() => registerInstanceNow(projectRoot));
}

async function registerInstanceNow(projectRoot: string): Promise<RegistryMutation> {
  const normalizedRoot = await normalizeFilePathAsync(projectRoot);
  const startIdentity = await ownStartIdentity();
  const isOwn = await ownEntryMatcher();
  const now = new Date().toISOString();
  const identity = isSubagentSession() ? getSubagentIdentity() : undefined;
  const subagent = identity
    ? {
        marker: identity.marker,
        agentType: identity.agentName,
        parentPid: identity.parentPid,
        runId: identity.runId,
      }
    : undefined;
  return (instances) => {
    const existing = instances.find(isOwn);
    const entry: InstanceEntry = {
      pid: process.pid,
      startIdentity,
      startedAt: existing?.startedAt ?? now,
      projectRoot: normalizedRoot,
      lspChildren: existing?.lspChildren ?? [],
      lspChildCount: existing?.lspChildren.length ?? 0,
      rssBytes: process.memoryUsage().rss,
      heartbeatAt: now,
    };
    if (subagent) entry.subagent = subagent;
    return [...instances.filter((instance) => !isOwn(instance)), entry];
  };
}

export interface HeartbeatPatch {
  rssBytes?: number;
  cpuPercent?: number;
  childUsage?: Record<number, { rssBytes?: number; cpuPercent?: number }>;
}

export function updateHeartbeat(patch: HeartbeatPatch = {}): Promise<void> {
  return queueRegistryMutation(() => updateHeartbeatNow(patch));
}

async function updateHeartbeatNow(patch: HeartbeatPatch): Promise<RegistryMutation> {
  const isOwn = await ownEntryMatcher();
  const now = new Date().toISOString();
  return (instances) => {
    if (!instances.some(isOwn)) return undefined;
    return instances.map((instance) =>
      isOwn(instance) ? withHeartbeat(instance, patch, now) : instance,
    );
  };
}

function withHeartbeat(instance: InstanceEntry, patch: HeartbeatPatch, now: string): InstanceEntry {
  const lspChildren = instance.lspChildren.map((child) => {
    const usage = patch.childUsage?.[child.pid];
    if (!usage) return child;
    return {
      ...child,
      rssBytes: usage.rssBytes ?? child.rssBytes,
      cpuPercent: usage.cpuPercent ?? child.cpuPercent,
    };
  });
  return {
    ...instance,
    rssBytes: patch.rssBytes ?? process.memoryUsage().rss,
    cpuPercent: patch.cpuPercent ?? instance.cpuPercent,
    lspChildren,
    lspChildCount: lspChildren.length,
    heartbeatAt: now,
  };
}

export interface RecordLspChildInput {
  pid: number;
  serverId: string;
  command: string;
  marker?: string;
}

export async function recordLspChild(entry: RecordLspChildInput): Promise<void> {
  if (!isInstanceRegistryEnabled()) return;
  const spawnedAt = new Date().toISOString();
  const identityRead = readProcessStartIdentity(entry.pid);
  await queueRegistryMutation(() => recordLspChildNow(entry, spawnedAt));
  const startIdentity = await identityRead;
  if (!startIdentity) return;
  await queueRegistryMutation(() => identifyLspChildNow(entry.pid, spawnedAt, startIdentity));
}

async function recordLspChildNow(
  entry: RecordLspChildInput,
  spawnedAt: string,
): Promise<RegistryMutation> {
  const projectRoot = await normalizeFilePathAsync(process.cwd());
  const startIdentity = await ownStartIdentity();
  const isOwn = await ownEntryMatcher();
  const childEntry: LspChildEntry = {
    pid: entry.pid,
    serverId: entry.serverId,
    command: entry.command,
    marker: entry.marker,
    spawnedAt,
  };
  return (instances) => {
    if (!instances.some(isOwn)) {
      const created: InstanceEntry = {
        pid: process.pid,
        startIdentity,
        startedAt: spawnedAt,
        projectRoot,
        lspChildren: [childEntry],
        lspChildCount: 1,
        rssBytes: process.memoryUsage().rss,
        heartbeatAt: spawnedAt,
      };
      return [...instances, created];
    }
    return instances.map((instance) =>
      isOwn(instance)
        ? withChildren(instance, [
            ...instance.lspChildren.filter((child) => child.pid !== entry.pid),
            childEntry,
          ])
        : instance,
    );
  };
}

function withChildren(instance: InstanceEntry, lspChildren: LspChildEntry[]): InstanceEntry {
  return { ...instance, lspChildren, lspChildCount: lspChildren.length };
}

async function identifyLspChildNow(
  pid: number,
  spawnedAt: string,
  startIdentity: string,
): Promise<RegistryMutation> {
  const isOwn = await ownEntryMatcher();
  const isRecorded = (child: LspChildEntry) => child.pid === pid && child.spawnedAt === spawnedAt;
  return (instances) => {
    if (!instances.some((instance) => isOwn(instance) && instance.lspChildren.some(isRecorded))) {
      return undefined;
    }
    return instances.map((instance) =>
      isOwn(instance)
        ? withChildren(
            instance,
            instance.lspChildren.map((child) =>
              isRecorded(child) ? { ...child, startIdentity } : child,
            ),
          )
        : instance,
    );
  };
}

export function removeLspChild(pid: number, expectedMarker?: string): Promise<void> {
  return queueRegistryMutation(() => removeLspChildNow(pid, expectedMarker));
}

async function removeLspChildNow(pid: number, expectedMarker?: string): Promise<RegistryMutation> {
  const isOwn = await ownEntryMatcher();
  const isRemoved = (child: LspChildEntry) =>
    child.pid === pid && !(expectedMarker && child.marker && child.marker !== expectedMarker);
  return (instances) => {
    if (!instances.some((instance) => isOwn(instance) && instance.lspChildren.some(isRemoved))) {
      return undefined;
    }
    return instances.map((instance) =>
      isOwn(instance)
        ? withChildren(
            instance,
            instance.lspChildren.filter((child) => !isRemoved(child)),
          )
        : instance,
    );
  };
}

async function deregisterInstanceNow(): Promise<RegistryMutation> {
  const isOwn = await ownEntryMatcher();
  return (instances) =>
    instances.some(isOwn) ? instances.filter((instance) => !isOwn(instance)) : undefined;
}

export async function deregisterInstanceAsync(): Promise<void> {
  const lockDeadline = Date.now() + SHUTDOWN_LOCK_WAIT_MS;
  shutdownLockDeadline = lockDeadline;
  try {
    await queueRegistryMutation(deregisterInstanceNow);
  } catch {
  } finally {
    if (shutdownLockDeadline === lockDeadline) shutdownLockDeadline = Number.POSITIVE_INFINITY;
  }
}

export interface InstanceFootprint {
  pid: number;
  projectRoot: string;
  rssBytes: number;
  cpuPercent: number;
  lspChildCount: number;
  lspChildRssBytes: number;
  lspChildCpuPercent: number;
}

export interface ResourceFootprint {
  instanceCount: number;
  totalRssBytes: number;
  totalCpuPercent: number;
  totalLspChildCount: number;
  perInstance: InstanceFootprint[];
}

export function computeResourceFootprint(
  instances: InstanceEntry[],
  isPidAlive?: (pid: number) => boolean,
): ResourceFootprint {
  const liveInstances = isPidAlive
    ? instances.filter((instance) => isPidAlive(instance.pid))
    : instances;
  const perInstance: InstanceFootprint[] = liveInstances.map((instance) => {
    const lspChildRssBytes = instance.lspChildren.reduce(
      (sum, child) => sum + (child.rssBytes ?? 0),
      0,
    );
    const lspChildCpuPercent = instance.lspChildren.reduce(
      (sum, child) => sum + (child.cpuPercent ?? 0),
      0,
    );
    return {
      pid: instance.pid,
      projectRoot: instance.projectRoot,
      rssBytes: instance.rssBytes ?? 0,
      cpuPercent: instance.cpuPercent ?? 0,
      lspChildCount: instance.lspChildren.length,
      lspChildRssBytes,
      lspChildCpuPercent,
    };
  });

  let totalRssBytes = 0;
  let totalCpuPercent = 0;
  let totalLspChildCount = 0;
  for (const inst of perInstance) {
    totalRssBytes += inst.rssBytes + inst.lspChildRssBytes;
    totalCpuPercent += inst.cpuPercent + inst.lspChildCpuPercent;
    totalLspChildCount += inst.lspChildCount;
  }

  return {
    instanceCount: perInstance.length,
    totalRssBytes,
    totalCpuPercent,
    totalLspChildCount,
    perInstance,
  };
}

export async function getResourceFootprint(
  isPidAlive: (pid: number) => boolean = realIsPidAlive,
): Promise<ResourceFootprint> {
  const instances = await readInstanceRegistry();
  const deadWithoutServers = instances.filter(
    (instance) => instance.lspChildren.length === 0 && !isPidAlive(instance.pid),
  );
  void pruneInstances(deadWithoutServers).catch(() => {});
  return computeResourceFootprint(instances, isPidAlive);
}

function snapshotKey(entry: InstanceEntry): string {
  return JSON.stringify([entry.pid, entry.startIdentity, entry.startedAt, entry.heartbeatAt]);
}

export async function pruneInstances(snapshots: readonly InstanceEntry[]): Promise<void> {
  if (snapshots.length === 0) return;
  const pruned = new Set(snapshots.map(snapshotKey));
  const prune: RegistryMutation = (instances) => {
    const remaining = instances.filter((instance) => !pruned.has(snapshotKey(instance)));
    return remaining.length === instances.length ? undefined : remaining;
  };
  await queueRegistryMutation(() => Promise.resolve(prune));
}
