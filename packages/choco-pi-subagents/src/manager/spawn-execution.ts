import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readStopState, requireAdmissionOpen } from "@choco-pi/shared/stop-control";
import { snapshotDaybreak } from "../daybreak-bridge.ts";
import { snapshotFastMode } from "../fast-mode-bridge.ts";
import { assignHandle, handleBase, resolveWorkflowChildAlias } from "../mention.ts";
import type { AgentRecord, AgentTombstone, SubagentType } from "../types.ts";
import { getSchedulingMaxConcurrent } from "./admission-queue.ts";
import { captureUsageScope, isProviderAvailable, unavailableError } from "./provider-recheck.ts";
import { flushJournal, forgetJournalState, scheduleJournal } from "./revival-journal.ts";
import { linkParentSignal } from "./run-lifecycle.ts";
import { failRun, finishRun } from "./run-settlement.ts";
import {
  buildRunOptions,
  enterRunningState,
  needsRunPreparation,
  openRunSetup,
  prepareRun,
  snapshotRunToggles,
  type SpawnRun,
} from "./spawn-run.ts";
import type {
  ManagerState,
  RevivalIdentity,
  SpawnArgs,
  SpawnOptions,
  UsageLimitScope,
} from "./contracts.ts";
import {
  acquireRunSlot,
  armRunBudgets,
  assertAbsoluteSpawnCwd,
  journalRunOptionsOf,
  modelIdFor,
  modelRefOf,
  noteActivity,
  occupiesPoolSlot,
  providerKeyFor,
  requireReviewAdmission,
} from "./state.ts";
import { armRevivedWait } from "./suspend-revival.ts";
import { takenHandles, workflowStepAliasRoot } from "./tree-status.ts";
import { applyAdoptedWorktree } from "./worktree-lifecycle.ts";

interface SpawnAdmission {
  providerKey: string;
  modelId: string | undefined;
  usageScope: UsageLimitScope;
  verdictTask: AgentRecord["verdictTask"];
}

interface TombstoneReclaim {
  tombstone: AgentTombstone | undefined;
  previousId: string | undefined;
}

export function spawn(
  mgr: ManagerState,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: SpawnOptions,
): string {
  return spawnWith(mgr, pi, ctx, type, prompt, options, undefined);
}

export function nameTakenByLive(mgr: ManagerState, name: string, id: string): boolean {
  for (const record of mgr.agents.values()) {
    if (record.id === id) continue;
    if (record.handle === name || record.alias === name) return true;
  }
  return false;
}

export function spawnWith(
  mgr: ManagerState,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
): string {
  const admission = admitSpawn(mgr, ctx, type, options, identity);
  const id = identity?.id ?? randomUUID().slice(0, 17);
  const record = buildSpawnRecord(mgr, { pi, ctx, type, prompt, options }, identity, id, admission);
  const reclaimedTombstone = reclaimedTombstoneFor(mgr, options, identity);
  registerSpawnedRecord(mgr, record, admission.usageScope, options, identity);
  const reclaim = transferReclaimedTombstone(reclaimedTombstone, record);
  assignRequestedAlias(mgr, record, options);

  const args: SpawnArgs = { pi, ctx, type, prompt, options };

  if (identity?.rearm !== undefined) {
    armRevivedWait(mgr, record, args, identity.rearm.snapshot, identity.rearm.sessionFile);
    return id;
  }

  if (mustWaitForPoolSlot(mgr, record, options)) {
    mgr.queue.push({
      id,
      providerKey: admission.providerKey,
      modelId: admission.modelId,
      start: () => {
        mgr.invokeStartAgent(id, record, args);
      },
    });
    return id;
  }

  try {
    mgr.invokeStartAgent(id, record, args);
  } catch (err) {
    rollBackFailedStart(
      mgr,
      record,
      reclaim,
      options,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
  return id;
}

function admitSpawn(
  mgr: ManagerState,
  ctx: ExtensionContext,
  type: SubagentType,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
): SpawnAdmission {
  assertAbsoluteSpawnCwd(options.cwd);
  const providerKey = providerKeyFor(options, ctx);
  const usageScope = captureUsageScope(mgr, ctx, options);
  if (identity?.scoped !== undefined) usageScope.scoped = [...identity.scoped];
  const modelId = modelIdFor(options, ctx);
  if (
    identity?.rearm === undefined &&
    !isProviderAvailable(mgr, providerKey, usageScope.owner, modelId)
  ) {
    throw unavailableError(mgr, providerKey, usageScope.owner, modelId);
  }
  if (identity !== undefined && mgr.agents.has(identity.id)) {
    throw new Error(`Agent ${identity.id} is already live.`);
  }
  requireAdmissionOpen(usageScope.owner);
  const verdictTask =
    identity === undefined ? requireReviewAdmission(type, options.reviewTicket) : undefined;
  return { providerKey, modelId, usageScope, verdictTask };
}

function buildSpawnRecord(
  mgr: ManagerState,
  { ctx, type, prompt, options }: SpawnArgs,
  identity: RevivalIdentity | undefined,
  id: string,
  { usageScope, verdictTask }: SpawnAdmission,
): AgentRecord {
  return {
    id,
    type,
    handle: initialHandle(mgr, type, options, identity, id),
    description: options.description,
    alias: initialAlias(mgr, options, identity, id),
    status: options.isBackground ? "queued" : "running",
    toolUses: 0,
    startedAt: Date.now(),
    abortController: new AbortController(),
    resultGeneration: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    isBackground: options.isBackground,
    invocation: options.invocation,
    modelProvenance: options.modelProvenance,
    sideConversation: options.sideConversation,
    transcriptStartAt: options.mainSessionFork?.capturedAt,
    workflowId: options.workflowId,
    workflowStepId: options.workflowStepId,
    depth: options.depth ?? 1,
    parentAgentId: options.parentAgentId,
    maxSubagentDepth: options.maxSubagentDepth,
    rootSessionId: options.rootSessionId,
    admissionRoot: usageScope.owner,
    admissionEpoch: admissionEpochOf(usageScope.owner),
    ...runtimeToggleRequests(ctx, options),
    spawnPrompt: prompt,
    runOptions: journalRunOptionsOf(options, usageScope.scoped),
    spawnModel: modelRefOf(options.model ?? ctx.model),
    spawnCwd: options.cwd ?? ctx.cwd,
    revivals: identity?.revivals,
    pendingSteers: revivedSteers(identity),
    outputFile: identity?.outputFile,
    verdictTask,
  };
}

function initialHandle(
  mgr: ManagerState,
  type: SubagentType,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
  id: string,
): string {
  if (identity?.handle !== undefined && !nameTakenByLive(mgr, identity.handle, id)) {
    return identity.handle;
  }
  if (options.parentAgentId === undefined && options.reclaim?.handle) return options.reclaim.handle;
  return assignHandle(handleBase(type), takenHandles(mgr, options.parentAgentId));
}

function initialAlias(
  mgr: ManagerState,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
  id: string,
): string | undefined {
  if (identity === undefined) {
    return options.parentAgentId === undefined ? options.reclaim?.alias : undefined;
  }
  if (identity.alias === undefined || nameTakenByLive(mgr, identity.alias, id)) return undefined;
  return identity.alias;
}

function admissionEpochOf(owner: string | undefined): number | undefined {
  return owner === undefined ? undefined : readStopState(owner).epoch;
}

function runtimeToggleRequests(
  ctx: ExtensionContext,
  options: SpawnOptions,
): Pick<
  AgentRecord,
  | "fastModeRequested"
  | "fastModeSource"
  | "fastModeRevision"
  | "daybreakRequested"
  | "daybreakSource"
  | "daybreakRevision"
> {
  const inheritedFastMode = snapshotFastMode(ctx.sessionManager?.getSessionId?.());
  const inheritedDaybreak = snapshotDaybreak(ctx.sessionManager?.getSessionId?.());
  return {
    fastModeRequested: options.fastModeRequested ?? inheritedFastMode.requested,
    fastModeSource: options.fastModeRequested === undefined ? "inherited" : "explicit",
    fastModeRevision: 0,
    daybreakRequested: options.daybreakRequested ?? inheritedDaybreak.requested,
    daybreakSource: options.daybreakRequested === undefined ? "inherited" : "explicit",
    daybreakRevision: 0,
  };
}

function revivedSteers(identity: RevivalIdentity | undefined): string[] | undefined {
  if (identity?.steers === undefined || identity.steers.length === 0) return undefined;
  return [...identity.steers];
}

function reclaimedTombstoneFor(
  mgr: ManagerState,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
): AgentTombstone | undefined {
  if (identity !== undefined || options.parentAgentId !== undefined) return undefined;
  if (options.reclaim === undefined) return undefined;
  return mgr.tombstones.get(options.reclaim.handle);
}

function registerSpawnedRecord(
  mgr: ManagerState,
  record: AgentRecord,
  usageScope: UsageLimitScope,
  options: SpawnOptions,
  identity: RevivalIdentity | undefined,
): void {
  mgr.agents.set(record.id, record);
  mgr.usageScopes.set(record.id, usageScope);
  noteActivity(mgr, record);
  if (identity !== undefined) restoreRevivedState(mgr, record, options, identity);
  if (isUnjournaledSpawn(mgr, options)) mgr.unjournaled.add(record.id);
  scheduleJournal(mgr, record);
  if (identity !== undefined && identity.rearm === undefined) {
    flushJournal(mgr);
  }
}

function restoreRevivedState(
  mgr: ManagerState,
  record: AgentRecord,
  options: SpawnOptions,
  identity: RevivalIdentity,
): void {
  mgr.dormant.delete(record.id);
  if (options.adoptWorktree !== undefined) {
    applyAdoptedWorktree(mgr, record, options.adoptWorktree);
  }
  if (identity.claim === undefined) return;
  mgr.sessionClaims.set(record.id, identity.claim);
  record.sessionFile = identity.claim.file;
  mgr.sessionFileConfirmed.add(record.id);
  record.spawnPrompt = undefined;
}

function isUnjournaledSpawn(mgr: ManagerState, options: SpawnOptions): boolean {
  if (options.sideConversation === true || options.mainSessionFork !== undefined) return true;
  return options.parentAgentId !== undefined && mgr.unjournaled.has(options.parentAgentId);
}

function transferReclaimedTombstone(
  tombstone: AgentTombstone | undefined,
  record: AgentRecord,
): TombstoneReclaim {
  if (
    tombstone === undefined ||
    tombstone.handle !== record.handle ||
    tombstone.alias !== record.alias
  ) {
    return { tombstone, previousId: undefined };
  }
  const previousId = tombstone.id;
  tombstone.id = record.id;
  return { tombstone, previousId };
}

function assignRequestedAlias(mgr: ManagerState, record: AgentRecord, options: SpawnOptions): void {
  if (record.handle === undefined || record.alias !== undefined) return;
  const workflowStepRoot = workflowStepAliasRoot(mgr, options.parentAgentId);
  if (workflowStepRoot !== undefined) {
    record.alias = resolveWorkflowChildAlias(
      workflowStepRoot,
      options.name,
      takenHandles(mgr, options.parentAgentId),
    );
  } else if (options.name !== undefined) {
    record.alias = assignHandle(handleBase(options.name), takenHandles(mgr, options.parentAgentId));
  }
}

function mustWaitForPoolSlot(
  mgr: ManagerState,
  record: AgentRecord,
  options: SpawnOptions,
): boolean {
  if (!occupiesPoolSlot(record) || options.bypassQueue) return false;
  return (
    mgr.runningBackground >= getSchedulingMaxConcurrent(mgr) || mgr.replyResumeQueue.length > 0
  );
}

function rollBackFailedStart(
  mgr: ManagerState,
  record: AgentRecord,
  { tombstone, previousId }: TombstoneReclaim,
  options: SpawnOptions,
  reason: string,
): void {
  const { id, alias } = record;
  mgr.agents.delete(id);
  mgr.usageScopes.delete(id);
  noteActivity(mgr, record);
  forgetJournalState(mgr, id);
  mgr.sessionClaims.delete(id);
  if (previousId !== undefined && tombstone?.id === id) {
    tombstone.id = previousId;
  }
  options.onStartFailed?.({
    id,
    alias,
    reason,
  });
}

export function startAgent(mgr: ManagerState, id: string, record: AgentRecord, args: SpawnArgs) {
  const setup = openRunSetup(mgr, id, record, args);
  const generation = enterRunningState(mgr, record);
  const isWakeRun = mgr.wakeRuns.get(id) === generation;
  const runSlot = acquireRunSlot(mgr, id, generation, occupiesPoolSlot(record));
  mgr.onStart?.(record);
  const detachParentSignal = linkParentSignal(mgr, record, generation, args.options.signal);
  const runBudget = armRunBudgets(
    mgr,
    record,
    generation,
    args.options.budgets,
    record.abortController!,
  );
  const run: SpawnRun = {
    ...setup,
    mgr,
    id,
    record,
    args,
    generation,
    isWakeRun,
    runSlot,
    runBudget,
    toggles: snapshotRunToggles(record),
    detachParentSignal,
    staleRunSettled: false,
    currentRunSettled: false,
  };
  record.promise = launchRun(run);
  mgr.onSpawned?.(id);
}

function launchRun(run: SpawnRun): Promise<string> {
  const { ctx, type, prompt } = run.args;
  const startRun = () => run.mgr.runner.runAgent(ctx, type, prompt, buildRunOptions(run));
  const started = needsRunPreparation(run) ? prepareRun(run).then(startRun) : startRun();
  return started
    .then((result) => finishRun(run, result))
    .catch((cause: unknown) => failRun(run, cause));
}

export async function spawnAndWait(
  mgr: ManagerState,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: Omit<SpawnOptions, "isBackground">,
  onSpawned?: (id: string) => void,
): Promise<{ id: string; record: AgentRecord }> {
  const prevOnSpawned = mgr.onSpawned;
  mgr.onSpawned = onSpawned;
  let id: string;
  try {
    id = mgr.invokeSpawn(pi, ctx, type, prompt, { ...options, isBackground: false });
  } finally {
    mgr.onSpawned = prevOnSpawned;
  }
  const record = mgr.agents.get(id)!;
  await record.promise;
  return { id, record };
}
