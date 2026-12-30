import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import type { ReviewTicket } from "../review-rounds.ts";
import type { resumeAgent, runAgent, MainSessionFork, ToolActivity } from "../agent-runner.ts";
import type { ModelEntry } from "../model-resolver.ts";
import type { RunBudgetController, ForcedTerminalStatus, RunBudgetLimits } from "../run-budgets.ts";
import type { JournalAgentSnapshot, SubagentJournalData } from "../revival-journal.ts";
import type {
  AgentInvocation,
  AgentRecord,
  AgentTombstone,
  IsolationMode,
  ModelProvenance,
  SubagentUsageLimit,
  SubagentType,
  ThinkingLevel,
} from "../types.ts";
import type { UsageLimitClassification } from "../usage-limit-seam.ts";
import type { NestedAgentManager } from "../nested-tools.ts";
import type { ReplyWaitOutcome } from "../messaging.ts";

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

export interface AgentManagerRunner {
  runAgent: typeof runAgent;
  resumeAgent: typeof resumeAgent;
  setSessionModel?: (session: AgentSession, model: Model<Api>) => Promise<void>;
}

export const USAGE_LIMIT_RESET_MARGIN_MS = 30_000;
export const USAGE_LIMIT_MAX_WAIT_MS = 24 * 60 * 60_000;
export const USAGE_LIMIT_POLL_MS = 5 * 60_000;
export const USAGE_LIMIT_MAX_POLL_MS = 6 * 60 * 60_000;
export const USAGE_LIMIT_DEFAULT_CLOSE_MS = 30 * 60_000;
export const REARM_RESET_GRACE_MS = 3_000;
export const REARM_POLICY_RETRY_MS = 30_000;
export const REARM_POLICY_POLL_MS = 2_000;
export const SUSPEND_SETTLE_TIMEOUT_MS = 10_000;
export const SESSION_FILE_RELEASE_TIMEOUT_MS = 15_000;

export const SUSPEND_REASON = "Suspended by the host (quit, reload, or session switch).";

export const USAGE_LIMIT_RESUME_PROMPT =
  "The provider usage window has reset. Continue the previous task from where it stopped; do not repeat tool calls that already completed.";

export interface UsageModelRegistry {
  getAll(): ModelEntry[];
  getAvailable?(): ModelEntry[];
  find(provider: string, modelId: string): Model<Api> | undefined;
  isUsingOAuth?(model: Model<Api>): boolean;
}

export interface UsageLimitScope {
  owner?: string;
  cwd: string;
  modelRegistry?: UsageModelRegistry;
  scoped: string[];
}

export interface UsageLimitDecision {
  usageLimit: SubagentUsageLimit;
  classification: UsageLimitClassification;
  accountIds: string[];
  park: boolean;
}

export interface UsageWait {
  generation: number;
  owner: string;
  providerKey: string;
  accountIds: string[];
  classification: UsageLimitClassification;
  resumeOptions: ResumeOptions;
  continuation: string[];
  pollUntil?: number;
  revived?: boolean;
  policyRetryUntil?: number;
  timer?: ReturnType<typeof setTimeout>;
  parkedPromise: Promise<string>;
  release(value: string | PromiseLike<string>): void;
}

export type UsageLimitListener = (record: AgentRecord) => void;

export interface SubagentJournalSink {
  rootSessionId: string;
  append(data: SubagentJournalData): void;
  reportError?(agentId: string, error: Error): void;
}

export interface SubagentUsageSink {
  rootSessionId: string;
  append(record: UsageRecord): void;
}

export interface RevivalRunCallbacks {
  onToolActivity?: (activity: ToolActivity) => void;
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  onTurnEnd?: (turnCount: number) => void;
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  onCompaction?: (info: CompactionInfo) => void;
}

export type RevivalReportKind = "revived" | "rearmed" | "capped" | "failed" | "skipped";

export interface RevivalReport {
  kind: RevivalReportKind;
  agentId: string;
  handle?: string;
  description: string;
  parentAgentId?: string;
  message: string;
}

export type RevivalTypeResolution = { ok: true; type: string } | { ok: false; message: string };

export interface RevivalContext {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  resolveType?: (type: string) => RevivalTypeResolution | Promise<RevivalTypeResolution>;
  callbacksFor?: (snapshot: JournalAgentSnapshot) => RevivalRunCallbacks;
  onRevived?: (record: AgentRecord) => void;
  onRevivalReport?: (report: RevivalReport) => void;
}

export type RevivalSnapshot = Pick<SubagentJournalData, "suspended" | "agent">;

export interface SuspendSummary {
  suspended: string[];
  unsettled: string[];
  aborted: number;
}

export type SubagentJournalLookup = (id: string) => JournalAgentSnapshot | undefined;

export interface SubagentJournalHealth {
  failures: number;
  lastError?: string;
}

export const MAX_DORMANT = 500;

export type QueuedFinalizer = (notify: boolean) => void;

export interface QueueEntry {
  id: string;
  providerKey: string;
  modelId?: string;
  start: () => void;
  finalize?: QueuedFinalizer;
  repark?: () => void;
  wait?: UsageWait;
}

export interface SuspendPlan {
  record: AgentRecord;
  status: "interrupted" | "waiting_for_reset";
  wait?: UsageWait;
  queueEntry?: QueueEntry;
}

export interface SuspendPlanResult {
  suspended: AgentRecord[];
  running: AgentRecord[];
}

export const DEFAULT_MAX_CONCURRENT = 4;

export const MAX_TOMBSTONES = 100;

export interface SpawnArgs {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
}

export interface RunBudgetState {
  controller?: RunBudgetController;
  forcedStatus?: ForcedTerminalStatus;
  forcedReason?: string;
}

export type CancellationCause = NonNullable<AgentRecord["cancellation"]>["cause"];

export interface SpawnOptions extends RevivalRunCallbacks {
  reviewTicket?: ReviewTicket;
  description: string;
  name?: string;
  resumeSessionFile?: string;
  reclaim?: { handle: string; alias?: string };
  model?: Model<Api>;
  maxTurns?: number;
  budgets?: RunBudgetLimits;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  mainSessionFork?: MainSessionFork;
  isBackground?: boolean;
  sideConversation?: boolean;
  workflowId?: string;
  workflowStepId?: string;
  readOnly?: boolean;
  bypassQueue?: boolean;
  isolation?: IsolationMode;
  hookWorktreePath?: string;
  cwd?: string;
  invocation?: AgentInvocation;
  modelProvenance?: ModelProvenance;
  onStartFailed?: (info: { id: string; alias?: string; reason: string }) => void;
  signal?: AbortSignal;
  depth?: number;
  parentAgentId?: string;
  maxSubagentDepth?: number;
  configCwd?: string;
  fastModeRequested?: boolean;
  daybreakRequested?: boolean | "auto";
  rootSessionId?: string;
  adoptWorktree?: AdoptedWorktree;
}

export interface AdoptedWorktree {
  path: string;
  branch: string;
  baseSha: string;
  repo: string;
  workPath?: string;
  hookManaged?: boolean;
}

export interface RevivalIdentity {
  id: string;
  handle?: string;
  alias?: string;
  revivals: number;
  steers?: string[];
  scoped?: string[];
  outputFile?: string;
  claim?: SessionClaim;
  rearm?: { snapshot: JournalAgentSnapshot; sessionFile: string };
}

export interface SessionClaim {
  file: string;
  token: string;
}

export interface PreparedRevival {
  snapshot: JournalAgentSnapshot;
  mode: "revive" | "rearm" | "resume";
  clean: boolean | undefined;
  revivals: number;
  type: SubagentType;
  model?: Model<Api>;
  adopt?: AdoptedWorktree;
  claim?: SessionClaim;
  freshPrompt?: string;
  steers: string[];
}

export type PrepareOutcome =
  | { kind: "ok"; prepared: PreparedRevival }
  | { kind: "failed"; reason: string; journal: boolean }
  | { kind: "stale" };

export interface ResumeOptions {
  reviewTicket?: ReviewTicket;
  maxTurns?: number;
  name?: string;
  model?: string;
  fastModeRequested?: boolean;
  daybreakRequested?: boolean;
  isBackground?: boolean;
  preserveWorkflow?: boolean;
  budgets?: RunBudgetLimits;
  onToolActivity?: (activity: ToolActivity) => void;
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  onCompaction?: (info: CompactionInfo) => void;
  onStarted?: () => void;
}

export interface TerminalWaiter {
  generation: number;
  release: () => void;
}

export interface RunSlot {
  generation: number;
  held: boolean;
  retired: boolean;
}

export interface PendingReply {
  requestId: string;
  requesterId: string;
  responderId: string;
  responderAddress: string;
  generation: number;
  settle(outcome: ReplyWaitOutcome): boolean;
}

export interface ReplyResumeEntry {
  requesterId: string;
  grant(): void;
  cancel(): void;
}

export interface ManagerState {
  readonly manager: NestedAgentManager;
  agents: Map<string, AgentRecord>;
  cleanupInterval: ReturnType<typeof setInterval>;
  onComplete?: OnAgentComplete;
  onStart?: OnAgentStart;
  onCompact?: OnAgentCompact;
  onActivity?: ManagerActivityListener;
  onSpawned?: (id: string) => void;
  maxConcurrent: number;
  readonly runner: AgentManagerRunner;
  readonly invokeSpawn: (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
  ) => string;
  readonly invokeStartAgent: (id: string, record: AgentRecord, args: SpawnArgs) => void;
  readonly invokeApplyResumeModel: (
    record: AgentRecord,
    session: AgentSession,
    input: string,
  ) => Promise<void>;
  disposed: boolean;
  activeRunBudgets: Set<RunBudgetController>;
  worktreeRepos: Set<string>;
  tombstones: Map<string, AgentTombstone>;
  queue: QueueEntry[];
  runningBackground: number;
  usageScopes: Map<string, UsageLimitScope>;
  usageWaits: Map<string, UsageWait>;
  wakeRuns: Map<string, number>;
  classifiedAccounts: Map<string, string>;
  resumeReservations: Set<string>;
  deferredWorktrees: Map<string, () => Promise<void>>;
  usageLimitListener?: UsageLimitListener;
  verdictScratchDir: (rootSessionId: string) => string;
  journalSink?: SubagentJournalSink;
  usageSink?: SubagentUsageSink;
  journalLookup?: SubagentJournalLookup;
  journalRoot?: string;
  dormant: Map<string, JournalAgentSnapshot>;
  unjournaled: Set<string>;
  sessionFileConfirmed: Set<string>;
  pendingJournal: Map<string, AgentRecord>;
  journalFlushQueued: boolean;
  lastJournaled: Map<string, string>;
  journalFailureReported: Set<string>;
  journalFailures: number;
  lastJournalError?: string;
  readonly instanceToken: string;
  sessionClaims: Map<string, SessionClaim>;
  revivalArgs: Map<string, SpawnArgs>;
  revivalReservations: Set<string>;
  terminalWaiters: Map<string, TerminalWaiter[]>;
  revivalEpoch: number;
  closureRechecks: Map<string, Promise<void>>;
  runSlots: Map<string, RunSlot>;
  runBudgets: Map<string, RunBudgetController>;
  pendingReplies: Map<string, PendingReply>;
  activeWaitByRequester: Map<string, PendingReply>;
  replyResumeQueue: ReplyResumeEntry[];
}

export type ManagerActivityListener = (record: AgentRecord) => void;
