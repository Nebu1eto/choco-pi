import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { requireAdmissionOpen } from "@choco-pi/shared/stop-control";
import type { DaybreakSnapshot } from "../daybreak-bridge.ts";
import type { FastModeSnapshot } from "../fast-mode-bridge.ts";
import type { AgentIdentityAnchor } from "../prompts.ts";
import type { RunOptions, ToolActivity } from "../runner/contracts.ts";
import type { AssistantUsage } from "../runner/result-collection.ts";
import type { AgentRecord } from "../types.ts";
import { addUsage, getSessionCostBaseline } from "../usage.ts";
import {
  adoptHookWorktree,
  cleanupWorktree,
  createWorktree,
  isWorktreeIsolationEnabled,
  type WorktreeInfo,
} from "../worktree.ts";
import { dependencyCompletionGuard } from "./dependency-guard.ts";
import { isProviderAvailable, unavailableError } from "./provider-recheck.ts";
import { confirmSessionFile } from "./revival-journal.ts";
import type {
  AdoptedWorktree,
  ManagerState,
  ResumeOptions,
  SpawnArgs,
  SpawnOptions,
} from "./contracts.ts";
import type { ModelRef } from "../model-tiers.ts";
import {
  assertAbsoluteSpawnCwd,
  assertSpawnCwdDirectory,
  bootstrapEstimateOf,
  claimRecordSessionFile,
  isBudgetedToolActivity,
  modelIdFor,
  modelRefOf,
  ownsPreparedRun,
  providerKeyFor,
  recordRoot,
  removeHookWorktree,
  transition,
} from "./state.ts";
import { detachRun, releaseRunPoolSlot, type SettleableRun } from "./run-lifecycle.ts";
import { finishSuspendedRun } from "./suspend-revival.ts";
import { beginRunUsage, type RunUsageReport } from "./usage-report.ts";
import { applyAdoptedWorktree } from "./worktree-lifecycle.ts";

export interface RunSetup {
  providerKey: string;
  runModel: ModelRef | undefined;
  runUsage: RunUsageReport;
  wakeResumeOptions: ResumeOptions;
  customCwd: string | undefined;
  baseCwd: string;
  createsWorktree: boolean;
  worktreeCwd: string | undefined;
}

export interface RunToggles {
  fastMode: FastModeSnapshot;
  daybreak: DaybreakSnapshot;
}

export interface SpawnRun extends RunSetup, SettleableRun {
  args: SpawnArgs;
  isWakeRun: boolean;
  toggles: RunToggles;
}

export function openRunSetup(
  mgr: ManagerState,
  id: string,
  record: AgentRecord,
  { ctx, options }: SpawnArgs,
): RunSetup {
  assertAbsoluteSpawnCwd(options.cwd);
  const providerKey = providerKeyFor(options, ctx);
  const owner = mgr.usageScopes.get(id)?.owner;
  const startModelId = modelIdFor(options, ctx);
  if (!isProviderAvailable(mgr, providerKey, owner, startModelId)) {
    throw unavailableError(mgr, providerKey, owner, startModelId);
  }
  const runModel = modelRefOf(options.model ?? ctx.model);
  const runUsage = beginRunUsage(mgr, record);
  const wakeResumeOptions = wakeResumeOptionsFor(options);
  const customCwd = options.cwd ?? undefined;
  const baseCwd = options.adoptWorktree?.repo ?? customCwd ?? ctx.cwd;
  const createsWorktree =
    options.adoptWorktree === undefined &&
    options.isolation === "worktree" &&
    isWorktreeIsolationEnabled();
  const worktreeCwd = adoptedWorktreeCwd(mgr, record, options.adoptWorktree, customCwd);
  return {
    providerKey,
    runModel,
    runUsage,
    wakeResumeOptions,
    customCwd,
    baseCwd,
    createsWorktree,
    worktreeCwd,
  };
}

function wakeResumeOptionsFor(options: SpawnOptions): ResumeOptions {
  if (!options.isBackground) return { budgets: options.budgets };
  return {
    budgets: options.budgets,
    onToolActivity: options.onToolActivity,
    onAssistantUsage: options.onAssistantUsage,
    onCompaction: options.onCompaction,
  };
}

function adoptedWorktreeCwd(
  mgr: ManagerState,
  record: AgentRecord,
  adopt: AdoptedWorktree | undefined,
  customCwd: string | undefined,
): string | undefined {
  if (adopt === undefined) return undefined;
  const workPath = applyAdoptedWorktree(mgr, record, adopt);
  return customCwd === undefined ? adopt.path : workPath;
}

export function enterRunningState(mgr: ManagerState, record: AgentRecord): number {
  transition(mgr, record, "running");
  record.startedAt = Date.now();
  return record.resultGeneration ?? 1;
}

export function snapshotRunToggles(record: AgentRecord): RunToggles {
  const fastMode: FastModeSnapshot = {
    requested: record.fastModeRequested ?? false,
    source: record.fastModeSource ?? "default",
    revision: record.fastModeRevision ?? 0,
  };
  record.fastModeInitialization = fastMode;
  const daybreak: DaybreakSnapshot = {
    requested: record.daybreakRequested ?? false,
    source: record.daybreakSource ?? "default",
    revision: record.daybreakRevision ?? 0,
  };
  record.daybreakInitialization = daybreak;
  return { fastMode, daybreak };
}

export function needsRunPreparation(run: SpawnRun): boolean {
  return run.customCwd !== undefined || run.createsWorktree;
}

export async function prepareRun(run: SpawnRun): Promise<void> {
  const { mgr, record } = run;
  if (run.customCwd !== undefined) await assertSpawnCwdDirectory(run.customCwd);
  requireAdmissionOpen(recordRoot(mgr, record));
  if (run.createsWorktree) await createRunWorktree(run);
  requireRunStillOwned(run);
  requireAdmissionOpen(recordRoot(mgr, record));
}

async function createRunWorktree(run: SpawnRun): Promise<void> {
  const { mgr, id, record, baseCwd } = run;
  const hookWorktreePath = run.args.options.hookWorktreePath;
  const wt = hookWorktreePath
    ? await adoptHookWorktree(baseCwd, hookWorktreePath, id)
    : await createWorktree(baseCwd, id);
  if (!wt) {
    throw new Error(
      'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
        "Initialize git and commit at least once, or omit `isolation`.",
    );
  }
  if (!ownsPreparedRun(mgr, record, run.generation)) {
    await discardUnownedWorktree(run, wt);
    throw runEndedBeforeStart(run);
  }
  record.worktree = wt;
  record.worktreeRepo = baseCwd;
  run.worktreeCwd = run.customCwd === undefined ? wt.path : wt.workPath;
  mgr.worktreeRepos.add(baseCwd);
}

async function discardUnownedWorktree(run: SpawnRun, wt: WorktreeInfo): Promise<void> {
  if (wt.hookManaged === true) {
    await removeHookWorktree(run.args.pi, wt.path).catch(() => undefined);
    return;
  }
  await cleanupWorktree(run.baseCwd, wt, run.args.options.description);
}

function requireRunStillOwned(run: SpawnRun): void {
  if (!ownsPreparedRun(run.mgr, run.record, run.generation)) throw runEndedBeforeStart(run);
}

function runEndedBeforeStart(run: SpawnRun): Error {
  return new Error(run.record.cancellation?.reason ?? "Run ended before it started.");
}

export function identityAnchorFor(mgr: ManagerState, record: AgentRecord): AgentIdentityAnchor {
  const parent =
    record.parentAgentId === undefined ? undefined : mgr.agents.get(record.parentAgentId);
  return {
    agentId: record.id,
    alias: record.alias ?? record.handle ?? record.id,
    type: record.type,
    depth: record.depth ?? 1,
    parentId: record.parentAgentId,
    parentAlias: parent?.alias ?? parent?.handle,
  };
}

export function buildRunOptions(run: SpawnRun): RunOptions {
  const { mgr, id, record, generation, args, toggles } = run;
  const { pi, ctx, options } = args;
  return {
    pi,
    agentId: id,
    rootSessionId: run.runUsage.owner,
    model: options.model,
    maxTurns: options.maxTurns,
    isolated: options.isolated,
    inheritContext: options.inheritContext,
    thinkingLevel: options.thinkingLevel,
    mainSessionFork: options.mainSessionFork,
    readOnly: options.readOnly,
    resumeSessionFile: options.resumeSessionFile,
    nested: options.parentAgentId !== undefined,
    cwd: run.worktreeCwd ?? run.customCwd,
    worktreeBase: run.worktreeCwd ? run.baseCwd : undefined,
    configCwd: options.configCwd ?? (run.customCwd === undefined ? undefined : ctx.cwd),
    signal: record.abortController!.signal,
    onToolActivity: (activity) => {
      noteRunToolActivity(run, activity);
    },
    onTurnEnd: (turnCount) => {
      confirmSessionFile(mgr, record, generation);
      options.onTurnEnd?.(turnCount);
    },
    onFinishAttempt: dependencyCompletionGuard(mgr, record, generation),
    onTextDelta: options.onTextDelta,
    onAssistantUsage: (usage) => {
      noteRunAssistantUsage(run, usage);
    },
    onCompaction: (info) => {
      record.compactionCount++;
      mgr.onCompact?.(record, info);
      options.onCompaction?.(info);
    },
    nestedRuntime: {
      manager: mgr.manager,
      parentAgentId: id,
      depth: record.depth ?? 1,
      maxSubagentDepth: record.maxSubagentDepth,
    },
    identity: identityAnchorFor(mgr, record),
    fastMode: toggles.fastMode,
    fastModeGeneration: generation,
    daybreak: toggles.daybreak,
    daybreakGeneration: generation,
    onSessionCreated: (session) => {
      adoptCreatedSession(run, session);
    },
  };
}

function noteRunToolActivity(run: SpawnRun, activity: ToolActivity): void {
  const { mgr, record, generation } = run;
  confirmSessionFile(mgr, record, generation);
  if (isBudgetedToolActivity(activity)) {
    run.runBudget.controller?.noteToolActivity(activity.type);
  }
  if (activity.type === "end") record.toolUses++;
  run.args.options.onToolActivity?.(activity);
}

function noteRunAssistantUsage(run: SpawnRun, usage: AssistantUsage): void {
  const { mgr, record, generation } = run;
  confirmSessionFile(mgr, record, generation);
  run.runBudget.controller?.noteUsage(usage);
  addUsage(record.lifetimeUsage, usage);
  run.runUsage.note(usage);
  run.args.options.onAssistantUsage?.(usage);
}

function adoptCreatedSession(run: SpawnRun, session: AgentSession): void {
  const { mgr, record, generation } = run;
  const options = run.args.options;
  if (record.resultGeneration !== generation) return;
  record.session = session;
  refreshModelProvenance(record, session);
  if (options.budgets?.maxTokens !== undefined && options.resumeSessionFile === undefined) {
    run.runBudget.controller?.checkBootstrap(bootstrapEstimateOf(session));
  }
  if (options.mainSessionFork) {
    record.sessionCostBaseline = getSessionCostBaseline(session) ?? undefined;
  }
  bindRecordSessionFile(run, session);
  if (options.resumeSessionFile !== undefined) {
    confirmSessionFile(mgr, record, generation);
  }
  if (mgr.disposed) return;
  deliverPendingSteers(run, session);
  options.onSessionCreated?.(session);
}

function refreshModelProvenance(record: AgentRecord, session: AgentSession): void {
  const current = record.modelProvenance;
  if (current === undefined) return;
  const created = session.model;
  const model = created ? `${created.provider}/${created.id}` : undefined;
  const thinking = session.thinkingLevel;
  const modelChanged = model !== undefined && model !== current.model;
  const thinkingChanged = thinking !== undefined && thinking !== current.thinking;
  if (!modelChanged && !thinkingChanged) return;
  record.modelProvenance = {
    ...current,
    model: model ?? current.model,
    thinking: thinking ?? current.thinking,
  };
}

function bindRecordSessionFile(run: SpawnRun, session: AgentSession): void {
  const { record } = run;
  record.sessionFile = session.sessionManager?.getSessionFile?.();
  if (record.sessionFile === undefined) {
    if (run.args.options.mainSessionFork === undefined) record.inMemorySession = true;
    return;
  }
  record.inMemorySession = undefined;
  claimRecordSessionFile(run.mgr, record, record.sessionFile, run.generation);
}

function deliverPendingSteers(run: SpawnRun, session: AgentSession): void {
  const { record } = run;
  if (record.cancellation?.generation === run.generation || !record.pendingSteers?.length) return;
  for (const msg of record.pendingSteers) {
    session.steer(msg).catch(() => {});
  }
  record.pendingSteers = undefined;
}

export function settleSuspendedRun(run: SpawnRun, session: AgentSession | undefined): void {
  run.runBudget.controller?.dispose();
  detachRun(run);
  releaseRunPoolSlot(run);
  run.currentRunSettled = true;
  finishSuspendedRun(run.mgr, run.record, session);
}
