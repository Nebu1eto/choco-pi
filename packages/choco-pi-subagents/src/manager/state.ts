import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isString } from "../value-guards.ts";
import { displayString } from "../display-string.ts";
import {
  admissionRequiredMessage,
  consumeReviewTicket,
  roundClassOf,
  type ReviewTicket,
} from "../review-rounds.ts";
import { resumeAgent, runAgent, type ToolActivity } from "../agent-runner.ts";
import { scratchDirForSession } from "@choco-pi/shared/scratch-path";
import { OPENAI_SIGN_IN_USAGE_LIMIT_CODE } from "../openai-sign-in.ts";
import { normalizeMaxConcurrent } from "../limits.ts";
import type { BlockingUsageLimitClosure } from "../provider-health.ts";
import { markResultGenerationConsumed, publishTerminalResult } from "../result-read.ts";
import {
  RunBudgetController,
  estimateBootstrapTokens,
  type RunBudgetLimits,
} from "../run-budgets.ts";
import type { JournalRunOptions } from "../revival-journal.ts";
import { claimSessionFile, releaseSessionFile } from "../session-file-ownership.ts";
import type { AgentRecord, SubagentUsageLimit, SubagentType } from "../types.ts";
import {
  describeUsageLimit,
  latestCodexUsageLimitEntry,
  scopeKey,
  type Corroboration,
  type UsageLimitClassification,
} from "../usage-limit-seam.ts";
import type { WorktreeInfo } from "../worktree.ts";
import type { NestedAgentManager } from "../nested-tools.ts";
import { scheduleJournal } from "./revival-journal.ts";
import { settleReplyWaitsForAgent } from "./reply-wait.ts";
import type { ModelRef } from "../model-tiers.ts";
import type {
  OnAgentComplete,
  OnAgentStart,
  OnAgentCompact,
  AgentManagerRunner,
  SpawnArgs,
  RunBudgetState,
  CancellationCause,
  SpawnOptions,
  TerminalWaiter,
  RunSlot,
  ManagerState,
} from "./contracts.ts";

export const DEFAULT_AGENT_MANAGER_RUNNER: AgentManagerRunner = { runAgent, resumeAgent };

export function isUnsettledStatus(status: AgentRecord["status"]): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "waiting_for_reply" ||
    status === "waiting_for_reset" ||
    status === "interrupted"
  );
}

export function sessionHasAssistantMessage(session: AgentSession | undefined): boolean {
  if (session === undefined) return false;
  try {
    return session.messages.some((message) => message.role === "assistant");
  } catch {
    return false;
  }
}

export function modelRefOf(model: ModelRef | undefined): ModelRef | undefined {
  return model === undefined ? undefined : { provider: model.provider, id: model.id };
}

export function scopedModelKeys(ctx: ExtensionContext): string[] {
  try {
    const scoped: ExtensionContext["scopedModels"] | undefined = ctx.scopedModels;
    if (scoped === undefined) return [];
    return scoped.map((entry) => `${entry.model.provider}/${entry.model.id}`);
  } catch {
    return [];
  }
}

export function withUsageLimitNote(failure: string, usageLimit: SubagentUsageLimit): string {
  return `${failure}\n\nUsage limit: ${describeUsageLimit(usageLimit)}.`;
}

export function canParkForReset(record: AgentRecord): boolean {
  return record.workflowId === undefined && !record.sideConversation;
}

export type UsageLimitVerdict = "confirmed" | "unconfirmed" | "transient";

export function corroborationVerdict(
  initial: UsageLimitClassification,
  corroboration: Corroboration | undefined,
): UsageLimitVerdict {
  if (initial.kind === "billing") return "unconfirmed";
  const classification = corroboration?.classification ?? initial;
  if (classification.kind === "billing") return "unconfirmed";
  if (classification.kind === "transient") return "transient";
  const evidence = corroboration?.evidence;
  if (evidence === "confirmed") return "confirmed";
  if (evidence === "capacity") return "transient";
  if (evidence === undefined && corroboration?.ready === true) return "transient";
  if (classification.confidence === "inferred") return "transient";
  if (evidence === undefined && corroboration !== undefined) return "confirmed";
  return "unconfirmed";
}

export function accountKey(owner: string, providerKey: string): string {
  return `${owner}\u0000${providerKey}`;
}

export function withCodexUsageEntry(
  classification: UsageLimitClassification,
  model: ModelRef,
  session: AgentSession | undefined,
  failedAt: number,
  failure: string,
): UsageLimitClassification {
  if (session === undefined) return classification;
  const provider = model.provider.toLowerCase();
  const eligible =
    provider === "openai-codex" ||
    (provider === "openai" && failure.includes(OPENAI_SIGN_IN_USAGE_LIMIT_CODE));
  if (!eligible) return classification;
  let entry: ReturnType<typeof latestCodexUsageLimitEntry>;
  try {
    entry = latestCodexUsageLimitEntry(session.sessionManager.getBranch(), failedAt);
  } catch {
    return classification;
  }
  if (entry === undefined) return classification;
  const upgraded: UsageLimitClassification = { ...classification, confidence: "structured" };
  if (entry.resetAt !== undefined) upgraded.resetAt = entry.resetAt;
  if (entry.accountId !== undefined) upgraded.accountId = entry.accountId;
  return upgraded;
}

export function sessionRootOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

export function lastSuccessfulRequestStart(session: AgentSession | undefined): number | undefined {
  const messages = session?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
    return message.timestamp;
  }
  return undefined;
}

export function childSessionId(record: AgentRecord, session: AgentSession | undefined): string {
  let sessionId: string | undefined;
  try {
    sessionId = session?.sessionManager?.getSessionId?.();
  } catch {
    sessionId = undefined;
  }
  return sessionId !== undefined && sessionId !== "" ? sessionId : `subagent:${record.id}`;
}

export function withSessionId(
  classification: UsageLimitClassification,
  sessionId: string | undefined,
): UsageLimitClassification {
  return sessionId === undefined ? classification : { ...classification, sessionId };
}

export function retainedWorktreeNotice(
  worktree: WorktreeInfo,
  cause: CancellationCause | undefined,
): string {
  return `\n\n---\nWork retained in worktree \`${worktree.path}\` (branch base \`${worktree.baseSha}\`) because the run was cancelled (${cause ?? "cancelled"}). Nothing was committed; inspect it before merging or run \`git worktree remove --force ${worktree.path}\` to discard.`;
}

export async function removeHookWorktree(pi: ExtensionAPI, path: string): Promise<void> {
  let claimed = false;
  let finish: () => void = () => undefined;
  const completion = new Promise<void>((resolve) => {
    finish = resolve;
  });
  pi.events.emit("subagents:worktree-remove", {
    path,
    claim: () => {
      claimed = true;
    },
    done: finish,
  });
  await Promise.resolve();
  if (claimed) await completion;
}

export type SpawnCwdInput =
  | string
  | number
  | boolean
  | null
  | SpawnCwdInput[]
  | { [key: string]: SpawnCwdInput }
  | undefined;

export function assertAbsoluteSpawnCwd(
  cwd: SpawnCwdInput,
): asserts cwd is string | undefined | null {
  if (cwd == null) return;
  if (!isString(cwd) || !isAbsolute(cwd)) {
    throw new Error(`SpawnOptions.cwd must be an absolute path: "${displayString(cwd)}"`);
  }
}

export async function assertSpawnCwdDirectory(cwd: string): Promise<void> {
  let isDirectory = false;
  try {
    isDirectory = (await stat(cwd)).isDirectory();
  } catch {
    throw new Error(`SpawnOptions.cwd does not exist: "${cwd}"`);
  }
  if (!isDirectory) {
    throw new Error(`SpawnOptions.cwd is not a directory: "${cwd}"`);
  }
}

export async function validateSpawnCwd(cwd: SpawnCwdInput): Promise<void> {
  assertAbsoluteSpawnCwd(cwd);
  if (cwd != null) await assertSpawnCwdDirectory(cwd);
}

export function occupiesPoolSlot(
  record: Pick<AgentRecord, "isBackground" | "parentAgentId">,
): boolean {
  return !!record.isBackground && record.parentAgentId === undefined;
}

export function isBudgetedToolActivity(activity: ToolActivity): boolean {
  return activity.type === "start" || !activity.toolName.includes("-error:");
}

export function bootstrapEstimateOf(session: AgentSession): number {
  const view: Partial<Pick<AgentSession, "getAllTools" | "getActiveToolNames" | "systemPrompt">> =
    session;
  const all = view.getAllTools?.() ?? [];
  const activeNames = view.getActiveToolNames?.();
  const active = activeNames === undefined ? undefined : new Set(activeNames);
  return estimateBootstrapTokens({
    systemPrompt: view.systemPrompt,
    tools: active === undefined ? all : all.filter((tool) => active.has(tool.name)),
  });
}

export function ownsUnsettledGeneration(record: AgentRecord): boolean {
  return (
    record.status === "running" ||
    record.status === "waiting_for_reply" ||
    record.status === "queued" ||
    (record.resultGeneration !== undefined &&
      record.terminalResultGeneration !== record.resultGeneration)
  );
}

export function providerKeyFor(options: SpawnOptions, ctx: ExtensionContext): string {
  return (options.model?.provider ?? ctx.model?.provider ?? "unknown").toLowerCase();
}

export function modelIdFor(options: SpawnOptions, ctx: ExtensionContext): string | undefined {
  return options.model !== undefined ? options.model.id : ctx.model?.id;
}

export function closuresRewritten(
  before: readonly BlockingUsageLimitClosure[],
  after: readonly BlockingUsageLimitClosure[],
): boolean {
  const changed = after.some(({ key, closure }) => {
    const previous = before.find((entry) => scopeKey(entry.key.scope) === scopeKey(key.scope));
    return closure.closedAt !== previous?.closure.closedAt;
  });
  return (
    changed ||
    before.some(
      ({ key }) => !after.some((entry) => scopeKey(entry.key.scope) === scopeKey(key.scope)),
    )
  );
}

export function cancellationForGeneration(
  record: AgentRecord,
  generation: number,
): AgentRecord["cancellation"] {
  const cancellation: AgentRecord["cancellation"] = record.cancellation;
  return cancellation?.generation === generation ? cancellation : undefined;
}

export function requireReviewAdmission(
  type: string,
  ticket: ReviewTicket | undefined,
): AgentRecord["verdictTask"] {
  const roundClass = roundClassOf(type);
  if (roundClass === undefined) return undefined;
  if (ticket?.roundClass !== undefined && ticket.roundClass !== roundClass) {
    throw new Error(admissionRequiredMessage(type));
  }
  if (!consumeReviewTicket(ticket)) throw new Error(admissionRequiredMessage(type));
  if (ticket === undefined || ticket.exemptReason !== undefined || ticket.workTask === "") {
    return undefined;
  }
  return { workTask: ticket.workTask, rootSessionId: ticket.rootSessionId };
}

export function terminalStatusFor(run: {
  aborted?: boolean;
  failure?: string;
  steered?: boolean;
}): AgentRecord["status"] {
  if (run.aborted) return "aborted";
  if (run.failure) return "error";
  if (run.steered) return "steered";
  return "completed";
}

export function journalRunOptionsOf(
  options: SpawnOptions,
  scopedModels: string[],
): JournalRunOptions {
  const budgets = options.budgets;
  return {
    maxTurns: options.maxTurns,
    budgets:
      budgets === undefined
        ? undefined
        : {
            timeoutMs: budgets.timeoutMs,
            maxToolCalls: budgets.maxToolCalls,
            maxTokens: budgets.maxTokens,
            idleTimeoutMs: budgets.idleTimeoutMs,
          },
    thinkingLevel: options.thinkingLevel,
    isolated: options.isolated,
    inheritContext: options.inheritContext,
    isolation: options.isolation,
    cwd: options.cwd ?? undefined,
    configCwd: options.configCwd,
    isBackground: options.isBackground,
    readOnly: options.readOnly,
    sideConversation: options.sideConversation,
    workflowId: options.workflowId,
    workflowStepId: options.workflowStepId,
    maxSubagentDepth: options.maxSubagentDepth,
    fastModeRequested: options.fastModeRequested,
    daybreakRequested: options.daybreakRequested,
    scopedModels: scopedModels.length > 0 ? [...scopedModels] : undefined,
    invocation: options.invocation === undefined ? undefined : { ...options.invocation },
  };
}

export const USER_STOP_SETTLE_TIMEOUT_MS = 30_000;

export function createManagerState(
  manager: NestedAgentManager,
  onComplete: OnAgentComplete | undefined,
  maxConcurrent: number,
  onStart: OnAgentStart | undefined,
  onCompact: OnAgentCompact | undefined,
  getRunner: () => AgentManagerRunner,
  getRunningBackground: () => number,
  setRunningBackground: (value: number) => void,
  invokeSpawn: (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
  ) => string,
  invokeStartAgent: (id: string, record: AgentRecord, args: SpawnArgs) => void,
  invokeApplyResumeModel: (
    record: AgentRecord,
    session: AgentSession,
    input: string,
  ) => Promise<void>,
  onCleanupTick: () => void,
): ManagerState {
  const cleanupInterval = setInterval(onCleanupTick, 60_000);
  cleanupInterval.unref();
  return {
    manager,
    agents: new Map(),
    cleanupInterval,
    onComplete,
    onStart,
    onCompact,
    maxConcurrent: normalizeMaxConcurrent(maxConcurrent),
    get runner() {
      return getRunner();
    },
    invokeSpawn,
    invokeStartAgent,
    invokeApplyResumeModel,
    disposed: false,
    activeRunBudgets: new Set(),
    worktreeRepos: new Set(),
    tombstones: new Map(),
    queue: [],
    get runningBackground() {
      return getRunningBackground();
    },
    set runningBackground(value: number) {
      setRunningBackground(value);
    },
    usageScopes: new Map(),
    usageWaits: new Map(),
    wakeRuns: new Map(),
    classifiedAccounts: new Map(),
    resumeReservations: new Set(),
    deferredWorktrees: new Map(),
    verdictScratchDir: (rootSessionId) => scratchDirForSession(rootSessionId),
    dormant: new Map(),
    unjournaled: new Set(),
    sessionFileConfirmed: new Set(),
    pendingJournal: new Map(),
    journalFlushQueued: false,
    lastJournaled: new Map(),
    journalFailureReported: new Set(),
    journalFailures: 0,
    instanceToken: randomUUID(),
    sessionClaims: new Map(),
    revivalArgs: new Map(),
    revivalReservations: new Set(),
    terminalWaiters: new Map(),
    revivalEpoch: 0,
    closureRechecks: new Map(),
    runSlots: new Map(),
    runBudgets: new Map(),
    pendingReplies: new Map(),
    activeWaitByRequester: new Map(),
    replyResumeQueue: [],
  };
}

export function acquireRunSlot(
  mgr: ManagerState,
  id: string,
  generation: number,
  occupies: boolean,
): RunSlot {
  const slot: RunSlot = { generation, held: occupies, retired: false };
  if (occupies) mgr.runningBackground++;
  mgr.runSlots.set(id, slot);
  return slot;
}

export function releaseRunSlot(mgr: ManagerState, id: string, slot: RunSlot): void {
  slot.retired = true;
  if (mgr.runSlots.get(id) === slot) mgr.runSlots.delete(id);
  if (!slot.held) return;
  slot.held = false;
  mgr.runningBackground--;
}

export function transition(
  mgr: ManagerState,
  record: AgentRecord,
  status: AgentRecord["status"],
): void {
  record.status = status;
  scheduleJournal(mgr, record);
  noteActivity(mgr, record);
}

export function publishTerminal(mgr: ManagerState, record: AgentRecord): void {
  publishTerminalResult(record);
  scheduleJournal(mgr, record);
  releaseTerminalWaiters(mgr, record);
  settleReplyWaitsForAgent(mgr, record.id, record.status);
  noteActivity(mgr, record);
}

export function noteActivity(mgr: ManagerState, record: AgentRecord): void {
  mgr.onActivity?.(record);
}

export function markTerminalConsumed(mgr: ManagerState, record: AgentRecord): void {
  markResultGenerationConsumed(record);
  scheduleJournal(mgr, record);
  releaseTerminalWaiters(mgr, record);
}

export function releaseTerminalWaiters(
  mgr: ManagerState,
  record: AgentRecord,
  force = false,
): void {
  const waiters = mgr.terminalWaiters.get(record.id);
  if (waiters === undefined) return;
  const published = record.terminalResultGeneration;
  const remaining: TerminalWaiter[] = [];
  for (const waiter of waiters) {
    if (force || (published !== undefined && published >= waiter.generation)) waiter.release();
    else remaining.push(waiter);
  }
  if (remaining.length === 0) mgr.terminalWaiters.delete(record.id);
  else mgr.terminalWaiters.set(record.id, remaining);
}

export function awaitTerminal(mgr: ManagerState, record: AgentRecord): Promise<void> {
  const generation = record.resultGeneration ?? 1;
  if (
    (record.terminalResultGeneration !== undefined &&
      record.terminalResultGeneration >= generation) ||
    mgr.disposed ||
    mgr.agents.get(record.id) !== record
  ) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      waiter.release();
    }, USER_STOP_SETTLE_TIMEOUT_MS);
    timer.unref();
    const waiter: TerminalWaiter = {
      generation,
      release: () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      },
    };
    mgr.terminalWaiters.set(record.id, [...(mgr.terminalWaiters.get(record.id) ?? []), waiter]);
  });
}

export function recordRoot(mgr: ManagerState, record: AgentRecord): string | undefined {
  return (
    record.admissionRoot ?? mgr.usageScopes.get(record.id)?.owner ?? mgr.journalSink?.rootSessionId
  );
}

export function requestCancellation(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
  cause: CancellationCause,
  reason: string,
  abortController = record.abortController,
): boolean {
  if ((record.resultGeneration ?? 1) !== generation) return false;
  if (record.cancellation?.generation !== generation) {
    record.cancellation = { generation, cause, reason, requestedAt: Date.now() };
  }
  record.pendingSteers = undefined;
  abortController?.abort();
  return true;
}

export function armRunBudgets(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
  limits: RunBudgetLimits | undefined,
  abortController: AbortController,
): RunBudgetState {
  const state: RunBudgetState = {};
  if (
    limits === undefined ||
    (limits.timeoutMs === undefined &&
      limits.maxToolCalls === undefined &&
      limits.maxTokens === undefined &&
      limits.idleTimeoutMs === undefined)
  ) {
    return state;
  }

  const controller = new RunBudgetController(limits, {
    isActive: () =>
      !mgr.disposed &&
      record.resultGeneration === generation &&
      (record.status === "running" || record.status === "waiting_for_reply"),
    steerConclusion: (
      message = "The idle watchdog detected no tool activity. Conclude now with your current findings in the required output format.",
    ) => {
      const session = record.session;
      if (session) {
        void session.steer(message).catch(() => undefined);
      } else {
        (record.pendingSteers ??= []).push(message);
      }
    },
    stop: (status, reason) => {
      if (state.forcedStatus !== undefined) return;
      state.forcedStatus = status;
      state.forcedReason = reason;
      requestCancellation(
        mgr,
        record,
        generation,
        status === "watchdog_stopped" ? "watchdog" : "budget",
        reason,
        abortController,
      );
    },
    onDispose: (disposedController) => {
      mgr.activeRunBudgets.delete(disposedController);
      if (mgr.runBudgets.get(record.id) === disposedController) mgr.runBudgets.delete(record.id);
    },
  });
  state.controller = controller;
  mgr.activeRunBudgets.add(controller);
  mgr.runBudgets.set(record.id, controller);
  return state;
}

export function ownerToken(mgr: ManagerState, id: string, generation: number): string {
  return `${mgr.instanceToken}:${id}:${generation}`;
}

export function claimRecordSessionFile(
  mgr: ManagerState,
  record: AgentRecord,
  file: string,
  generation: number,
): boolean {
  const existing = mgr.sessionClaims.get(record.id);
  if (existing?.file === file) return true;
  const token = ownerToken(mgr, record.id, generation);
  if (!claimSessionFile(file, token)) return false;
  if (existing !== undefined) releaseSessionFile(existing.file, existing.token);
  mgr.sessionClaims.set(record.id, { file, token });
  return true;
}

export function isSuspendedGeneration(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
): boolean {
  return (
    record.resultGeneration === generation &&
    cancellationForGeneration(record, generation)?.cause === "suspend"
  );
}

export function ownsPreparedRun(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
): boolean {
  return (
    !mgr.disposed &&
    (record.resultGeneration ?? 1) === generation &&
    !isSuspendedGeneration(mgr, record, generation) &&
    record.abortController?.signal.aborted !== true
  );
}
