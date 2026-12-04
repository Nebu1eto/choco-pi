import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import type { ReplyResolution, ReplyWaitRequest, ReplyWaitResult } from "./messaging.ts";
import {
  buildAgentRegistry,
  getAgentConfigIn,
  getAvailableTypesIn,
  resolveEnabledTypeIn,
  resolveTypeIn,
} from "./agent-types.ts";
import { loadCustomAgents } from "./custom-agents.ts";
import { buildRecordDetails, delegationRenderers } from "./delegation-render.ts";
import {
  buildModelProvenance,
  describeRoleModel,
  describeModelResolution,
  explicitModelRefusal,
  tierRefusal,
  withOverrideReason,
  formatModelLine,
  isolationParam,
  resolveAgentInvocationConfig,
} from "./invocation-config.ts";
import { SUBAGENT_DEPTH_CEILING } from "./limits.ts";
import { handleBase } from "./mention.ts";
import { resolveModel } from "./model-resolver.ts";
import { nonEmptyText } from "./non-empty-text.ts";
import { promiseFrom } from "./promise-from.ts";
import { ensureEnabledModels } from "./enabled-models.ts";
import { checkModelScope, isWithinModelScope } from "./model-scope.ts";
import { ResumeModelError } from "./resume-model-error.ts";
import {
  createOutputFilePath,
  getOutputTranscriptDefault,
  streamToOutputFile,
  writeInitialEntry,
} from "./output-file.ts";
import { getForegroundOutcomeNote, getStatusNote, partialOutputSuffix } from "./status-note.ts";
import {
  claimSubagentResultRead,
  formatResultReadGenerationChanged,
  formatResultReadRefusal,
  formatDormantResultConsumed,
  formatResultReadTimeout,
  isDormantRunUnfinished,
  releaseActiveResultRead,
  RESULT_WAIT_MECHANICS,
  type ResultReadClaim,
  TERMINAL_RESULT_RETRIEVAL_GUIDANCE,
  waitForSubagentResult,
} from "./result-read.ts";
import type { JournalAgentSnapshot } from "./revival-journal.ts";
import type {
  AgentConfig,
  AgentInvocation,
  AgentRecord,
  IsolationMode,
  ModelProvenance,
  ThinkingLevel,
} from "./types.ts";
import { isRunningStatus } from "./types.ts";
import { addUsage } from "./usage.ts";
import { isWorktreeIsolationEnabled } from "./worktree.ts";
import {
  chooseVariant,
  loadFlagshipModels,
  loadPreferredVariants,
  variantNote,
} from "./model-tiers.ts";
import { thinkingLevelSchema } from "./workflow.ts";
import {
  defaultReviewRoundsDir,
  ReviewRoundStore,
  roundClassOf,
  stateUnavailableMessage,
  WORK_TASK_PATTERN,
  type ReviewEntry,
  type ReviewTicket,
} from "./review-rounds.ts";

let maxSubagentDepth = 2;

export function getMaxSubagentDepth(): number {
  return maxSubagentDepth;
}
export function setMaxSubagentDepth(n: number): void {
  maxSubagentDepth = Math.min(SUBAGENT_DEPTH_CEILING, Math.max(0, Math.floor(n)));
}

const NESTED_TOOL_NAMES = [
  "Agent",
  "get_subagent_result",
  "stop_subagent",
  "set_subagent_fast_mode",
  "set_subagent_daybreak",
] as const;

interface NestedSpawnOptions {
  reviewTicket?: ReviewTicket;
  description: string;
  name?: string;
  model?: Model<any>;
  maxTurns?: number;
  budgets?: {
    timeoutMs?: number;
    maxToolCalls?: number;
    maxTokens?: number;
    idleTimeoutMs?: number;
  };
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  isBackground?: boolean;
  isolation?: IsolationMode;
  fastModeRequested?: boolean;
  daybreakRequested?: boolean;
  hookWorktreePath?: string;
  invocation?: AgentInvocation;
  modelProvenance?: ModelProvenance;
  signal?: AbortSignal;
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  onSessionCreated?: (session: AgentSession) => void;
  depth: number;
  parentAgentId: string;
  maxSubagentDepth: number;
  configCwd?: string;
  rootSessionId?: string;
}

export interface NestedAgentManager {
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: NestedSpawnOptions,
  ): string;
  spawnAndWait(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: Omit<NestedSpawnOptions, "isBackground">,
    onSpawned?: (id: string) => void,
  ): Promise<{ id: string; record: AgentRecord }>;
  getRecord(id: string): AgentRecord | undefined;
  listAgents(): AgentRecord[];
  refreshSpawnProvider?(ctx: ExtensionContext, options: NestedSpawnOptions): Promise<void>;
  getActiveCount(): number;
  getScheduledActiveCount(): number;
  getMaxConcurrent(): number;
  abort(id: string): boolean;
  setFastMode?(id: string, requested: boolean): AgentRecord | undefined;
  setDaybreak?(id: string, requested: boolean): AgentRecord | undefined;
  featureUnavailableReason?(id: string, feature: "fast" | "daybreak"): string | undefined;
  getDormant?(id: string): JournalAgentSnapshot | undefined;
  markDormantResultConsumed?(id: string): boolean;
  journalRecord?(id: string): boolean;
  awaitReply?(
    request: ReplyWaitRequest,
    deliver: (requestId: string) => Promise<string | undefined>,
  ): Promise<ReplyWaitResult>;
  resolvePendingReply?(resolution: ReplyResolution): string | undefined;
  resume(
    id: string,
    prompt: string,
    signal?: AbortSignal,
    options?: {
      reviewTicket?: ReviewTicket;
      maxTurns?: number;
      name?: string;
      model?: string;
      budgets?: NestedSpawnOptions["budgets"];
      fastModeRequested?: boolean;
      daybreakRequested?: boolean;
    },
  ): Promise<AgentRecord | undefined>;
}

export interface NestedToolContext {
  manager: NestedAgentManager;
  pi: ExtensionAPI;
  parentAgentId: string;
  depth: number;
  maxSubagentDepth: number;
  allowedSubagents: "all" | string[];
  configCwd: string;
  reviewRounds?: ReviewRoundStore;
}

function textResult(text: string, isError = false, details = {}) {
  return { content: [{ type: "text" as const, text }], isError, details };
}

function ownsRecord(record: AgentRecord | undefined, parentAgentId: string): record is AgentRecord {
  return record?.parentAgentId === parentAgentId;
}

export function resolveOwnedRecord(
  manager: Pick<NestedAgentManager, "getRecord" | "listAgents">,
  parentAgentId: string,
  ref: string,
): AgentRecord | undefined {
  const byId = manager.getRecord(ref);
  if (byId !== undefined) return ownsRecord(byId, parentAgentId) ? byId : undefined;
  const wanted = ref.replace(/^@/, "").toLowerCase();
  let fallback: AgentRecord | undefined;
  for (const record of manager.listAgents()) {
    if (!ownsRecord(record, parentAgentId)) continue;
    if (record.handle?.toLowerCase() !== wanted && record.alias?.toLowerCase() !== wanted) continue;
    if (isRunningStatus(record.status) || record.status === "queued") return record;
    if (fallback === undefined || record.startedAt > fallback.startedAt) fallback = record;
  }
  return fallback;
}

function unknownChildResult(
  manager: Pick<NestedAgentManager, "listAgents">,
  parentAgentId: string,
  prefix: string,
  ref: string,
) {
  const children = manager
    .listAgents()
    .filter((record) => ownsRecord(record, parentAgentId))
    .map((record) => {
      const address = record.alias ?? record.handle;
      return `${address === undefined ? "" : `@${address} `}(${record.id}, ${record.status})`;
    });
  return textResult(
    `${prefix}: "${ref}" — unknown id or alias. ` +
      (children.length > 0
        ? `This parent's nested agents: ${children.join(", ")}.`
        : "This parent has no nested agents."),
    true,
  );
}

function ownsDescendant(
  manager: NestedAgentManager,
  record: AgentRecord | undefined,
  parentAgentId: string,
): record is AgentRecord {
  for (let current = record; current?.parentAgentId !== undefined;) {
    if (current.parentAgentId === parentAgentId) return true;
    current = manager.getRecord(current.parentAgentId);
  }
  return false;
}

type ResultPosition = "inline" | "fetched";

function formatRecord(record: AgentRecord, position: ResultPosition): string {
  if (record.status === "error") {
    return `Agent failed: ${record.error ?? "unknown error"}${partialOutputSuffix(record)}`;
  }
  if (record.status === "queued" || isRunningStatus(record.status)) {
    return `Agent ${record.id} is ${record.status}.`;
  }
  if (record.status === "waiting_for_reset") {
    const resetAt = record.usageLimit?.resetAt;
    return (
      `Agent ${record.id} paused until ${resetAt === undefined ? "its provider usage window resets (time unknown)" : new Date(resetAt).toISOString()}; ` +
      "result will arrive as a notification."
    );
  }
  const text =
    nonEmptyText(record.result?.trim()) ?? nonEmptyText(record.error?.trim()) ?? "No output.";
  const note =
    position === "inline" ? getForegroundOutcomeNote(record.status) : getStatusNote(record.status);
  return note ? `Nested agent${note}.\n\n${text}` : text;
}

function readDormantNested(context: NestedToolContext, dormant: JournalAgentSnapshot) {
  if (isDormantRunUnfinished(dormant.status)) {
    return textResult(
      `Nested agent ${dormant.id} is not running (saved status: ${dormant.status}); it was not revived ` +
        "with this run and will not report a result. Start a new nested agent for any work it left unfinished.",
    );
  }
  if (dormant.resultConsumed) return textResult(formatDormantResultConsumed(dormant), true);
  context.manager.markDormantResultConsumed?.(dormant.id);
  if (dormant.status === "error") {
    return textResult(`Agent failed: ${dormant.error ?? "unknown error"}`, true);
  }
  const text =
    nonEmptyText(dormant.result?.trim()) ?? nonEmptyText(dormant.error?.trim()) ?? "No output.";
  const note = getStatusNote(dormant.status);
  return textResult(note ? `Nested agent${note}.\n\n${text}` : text);
}

interface NestedAgentParams {
  prompt: string;
  description: string;
  name?: string;
  subagent_type: string;
  model?: string;
  model_override_reason?: string;
  work_task?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  timeout_ms?: number;
  max_tool_calls?: number;
  max_tokens?: number;
  idle_timeout_ms?: number;
  run_in_background?: boolean;
  resume?: string;
  isolated?: boolean;
  inherit_context?: boolean;
  fast_mode?: boolean;
  daybreak?: boolean;
}

type NestedToolResult = ReturnType<typeof textResult>;
type AgentRegistry = Map<string, AgentConfig>;
type ReviewAdmission =
  | { ok: true; ticket: ReviewTicket | undefined; notice: string }
  | { ok: false; message: string };
type ResolvedInvocation = ReturnType<typeof resolveAgentInvocationConfig>;
type NestedModelChoice =
  | { ok: false; result: NestedToolResult }
  | {
      ok: true;
      model: Model<Api> | undefined;
      modelUnavailable: boolean;
      preferredNote: string;
    };
type RefusedClaim = Extract<
  ResultReadClaim,
  { kind: "active-refused" | "terminal-refused" | "terminal-pending" }
>;

const NOT_OWNED = "Nested agent not found or not owned by this parent";

class NestedToolScope {
  readonly context: NestedToolContext;
  private readonly reviewStore: ReviewRoundStore;

  constructor(context: NestedToolContext) {
    this.context = context;
    this.reviewStore = context.reviewRounds ?? new ReviewRoundStore(defaultReviewRoundsDir());
  }

  get manager(): NestedAgentManager {
    return this.context.manager;
  }

  async loadRegistry(configCwd: string): Promise<AgentRegistry> {
    return buildAgentRegistry(await loadCustomAgents(configCwd));
  }

  allowedTypesIn(registry: AgentRegistry): Set<string> | undefined {
    const allowedSubagents = this.context.allowedSubagents;
    return allowedSubagents === "all"
      ? undefined
      : new Set(allowedSubagents.map((name) => resolveTypeIn(registry, name) ?? name));
  }

  availableIn(registry: AgentRegistry): string[] {
    const allowed = this.allowedTypesIn(registry);
    return getAvailableTypesIn(registry).filter(
      (name) => allowed === undefined || allowed.has(name),
    );
  }

  describeAllowedRoles(registry: AgentRegistry): string {
    const lines = this.availableIn(registry).map(
      (name) => `- ${describeRoleModel(name, getAgentConfigIn(registry, name))}`,
    );
    return lines.length > 0 ? lines.join("\n") : "- none";
  }

  async admitReview(
    type: string,
    workTask: string | undefined,
    entry: ReviewEntry,
    signal: AbortSignal | undefined,
  ): Promise<ReviewAdmission> {
    const roundClass = roundClassOf(type);
    if (roundClass === undefined) return { ok: true, ticket: undefined, notice: "" };
    const parentAgentId = this.context.parentAgentId;
    const rootSessionId = this.manager.getRecord(parentAgentId)?.rootSessionId;
    if (rootSessionId === undefined) {
      return { ok: false, message: stateUnavailableMessage("root session unknown", roundClass) };
    }
    const result = await this.reviewStore.admit({
      rootSessionId,
      workTask: workTask ?? "",
      agentType: type,
      entry,
    });
    if (!result.ok) return { ok: false, message: result.message };
    const parent = this.manager.getRecord(parentAgentId);
    if (parent === undefined || parent.rootSessionId !== rootSessionId || signal?.aborted) {
      await this.reviewStore.release(result.ticket);
      return {
        ok: false,
        message: "Session changed while the review round was being admitted; nothing was started.",
      };
    }
    return { ok: true, ticket: result.ticket, notice: `${result.notice}\n` };
  }

  async releaseTicket(ticket: ReviewTicket | undefined): Promise<void> {
    if (ticket !== undefined) await this.reviewStore.release(ticket);
  }

  unknownChild(ref: string): NestedToolResult {
    return unknownChildResult(this.manager, this.context.parentAgentId, NOT_OWNED, ref);
  }
}

function workflowStepAliasOf(context: NestedToolContext): string | undefined {
  let currentId: string | undefined = context.parentAgentId;
  const seen = new Set<string>();
  while (currentId !== undefined && !seen.has(currentId)) {
    seen.add(currentId);
    const ancestor = context.manager.getRecord(currentId);
    if (!ancestor) return undefined;
    if (ancestor.workflowStepId !== undefined) {
      return ancestor.alias ?? ancestor.workflowStepId;
    }
    currentId = ancestor.parentAgentId;
  }
  return undefined;
}

function nestedNameDescription(context: NestedToolContext): string {
  const workflowStepAlias = workflowStepAliasOf(context);
  if (workflowStepAlias === undefined) {
    return "Callers SHOULD name every spawn with a distinct short kebab-case goal label: `role-goal`, one to three dash-joined words (e.g. `implementer-limits-core` or `reviewer-e2e-validation`). It becomes the alias, agent_message address, and fleet label. With `resume`, supplying `name` explicitly renames that existing alias; omitting `name` preserves it. Collisions are globally auto-numbered, and allowed characters are letters, digits, `_`, and `-`.";
  }
  const stepBase = handleBase(workflowStepAlias);
  return `Short English kebab-case label (e.g. \`api-docs\` or \`${stepBase}-api-docs\`). Inside workflow step \`${stepBase}\`, aliases are automatically scoped as \`@${stepBase}-<words>\` when named or \`@${stepBase}-<1-based-index>\` when omitted. With \`resume\`, supplying \`name\` explicitly renames that existing alias; omitting \`name\` preserves it. Collisions are globally auto-numbered, and allowed characters are letters, digits, \`_\`, and \`-\`.`;
}

function isUnsettled(record: AgentRecord): boolean {
  return (
    isRunningStatus(record.status) ||
    record.status === "queued" ||
    record.status === "waiting_for_reset"
  );
}

type ResumeModel =
  | { ok: true; model: string | undefined }
  | { ok: false; result: NestedToolResult };

function resolveResumeModel(model: string | undefined, ctx: ExtensionContext): ResumeModel {
  if (!model) return { ok: true, model: undefined };
  const resolution = resolveModel(model, ctx.modelRegistry);
  if (resolution.tag === "error")
    return { ok: false, result: textResult(resolution.message, true) };
  return { ok: true, model: `${resolution.model.provider}/${resolution.model.id}` };
}

async function runNestedResume(
  scope: NestedToolScope,
  existing: AgentRecord,
  params: NestedAgentParams,
  signal: AbortSignal | undefined,
  resume: { ticket: ReviewTicket | undefined; model: string | undefined },
): Promise<AgentRecord | undefined> {
  try {
    return await scope.manager.resume(existing.id, params.prompt, signal, {
      reviewTicket: resume.ticket,
      maxTurns: params.max_turns,
      name: params.name,
      model: resume.model,
      fastModeRequested: params.fast_mode,
      daybreakRequested: params.daybreak,
      budgets: {
        timeoutMs: params.timeout_ms,
        maxToolCalls: params.max_tool_calls,
        maxTokens: params.max_tokens,
        idleTimeoutMs: params.idle_timeout_ms,
      },
    });
  } catch (error) {
    await scope.releaseTicket(resume.ticket);
    throw error;
  }
}

async function resumeNestedAgent(
  scope: NestedToolScope,
  params: NestedAgentParams,
  ref: string,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<NestedToolResult> {
  const existing = resolveOwnedRecord(scope.manager, scope.context.parentAgentId, ref);
  if (existing === undefined) return scope.unknownChild(ref);
  if (isUnsettled(existing)) {
    return textResult(
      `Nested agent "${ref}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
        `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it a message mid-run.`,
      true,
    );
  }
  const resumeModel = resolveResumeModel(params.model, ctx);
  if (!resumeModel.ok) return resumeModel.result;
  const admission = await scope.admitReview(
    existing.type,
    params.work_task,
    "nested-resume",
    signal,
  );
  if (!admission.ok) return textResult(admission.message, true);
  let resumed: AgentRecord | undefined;
  try {
    resumed = await runNestedResume(scope, existing, params, signal, {
      ticket: admission.ticket,
      model: resumeModel.model,
    });
  } catch (error) {
    if (error instanceof ResumeModelError) {
      return textResult(`Failed to resume nested agent "${ref}": ${error.message}`, true);
    }
    throw error;
  }
  if (!resumed) {
    await scope.releaseTicket(admission.ticket);
    return textResult(`Failed to resume nested agent "${ref}".`, true);
  }
  const address = resumed.alias ?? resumed.handle ?? resumed.id;
  return textResult(
    `${admission.notice}Agent alias: @${address}\n\n${formatRecord(resumed, "inline")}`,
    resumed.status === "error",
    buildRecordDetails(resumed, false, true),
  );
}

type NestedTypeCheck = { ok: true; type: string } | { ok: false; result: NestedToolResult };

function resolveNestedType(
  scope: NestedToolScope,
  registry: AgentRegistry,
  rawType: string,
): NestedTypeCheck {
  const resolvedType = resolveEnabledTypeIn(registry, rawType);
  if (resolvedType === undefined) {
    return {
      ok: false,
      result: textResult(
        `Unknown or disabled nested agent type: "${rawType}". Allowed: ${scope.availableIn(registry).join(", ") || "none"}.`,
        true,
      ),
    };
  }
  const allowed = scope.allowedTypesIn(registry);
  if (allowed !== undefined && !allowed.has(resolvedType)) {
    return {
      ok: false,
      result: textResult(
        `Nested agent type "${resolvedType}" is not allowed for this parent. Allowed: ${[...allowed].join(", ")}.`,
        true,
      ),
    };
  }
  return { ok: true, type: resolvedType };
}

async function chooseNestedModel(
  invocation: ResolvedInvocation,
  ctx: ExtensionContext,
): Promise<NestedModelChoice> {
  const unresolved: Extract<NestedModelChoice, { ok: true }> = {
    ok: true,
    model: ctx.model,
    modelUnavailable: false,
    preferredNote: "",
  };
  if (!invocation.modelInput) return unresolved;
  const resolution = resolveModel(invocation.modelInput, ctx.modelRegistry);
  if (resolution.tag === "error") {
    if (invocation.modelFromParams) {
      return { ok: false, result: textResult(resolution.message, true) };
    }
    return { ...unresolved, modelUnavailable: true };
  }
  const choice = chooseVariant(
    resolution.model,
    await loadPreferredVariants(),
    ctx.modelRegistry,
    (candidate) => isWithinModelScope(candidate, ctx.cwd, ctx.modelRegistry),
  );
  return { ...unresolved, model: choice.model, preferredNote: variantNote(choice) };
}

type AssistantUsage = Parameters<NonNullable<NestedSpawnOptions["onAssistantUsage"]>>[0];

function addUsageToAncestors(context: NestedToolContext, usage: AssistantUsage): void {
  for (let id: string | undefined = context.parentAgentId; id !== undefined;) {
    const ancestor = context.manager.getRecord(id);
    if (!ancestor) break;
    addUsage(ancestor.lifetimeUsage, usage);
    id = ancestor.parentAgentId;
  }
}

interface NestedModelPlan {
  model: ExtensionContext["model"];
  modelProvenance: ModelProvenance;
  hookWorktreePath: string | undefined;
}

function nestedSpawnOptions(
  context: NestedToolContext,
  params: NestedAgentParams,
  invocation: ResolvedInvocation,
  plan: NestedModelPlan,
): NestedSpawnOptions {
  return {
    description: params.description,
    name: params.name,
    model: plan.model,
    maxTurns: invocation.maxTurns,
    budgets: {
      timeoutMs: invocation.timeoutMs,
      maxToolCalls: invocation.maxToolCalls,
      maxTokens: invocation.maxTokens,
      idleTimeoutMs: invocation.idleTimeoutMs,
    },
    isolated: invocation.isolated,
    inheritContext: invocation.inheritContext,
    thinkingLevel: invocation.thinking,
    isolation: invocation.isolation,
    fastModeRequested: invocation.fastMode,
    daybreakRequested: invocation.daybreak,
    hookWorktreePath: plan.hookWorktreePath,
    modelProvenance: plan.modelProvenance,
    invocation: {
      thinking: invocation.thinking,
      maxTurns: invocation.maxTurns,
      timeoutMs: invocation.timeoutMs,
      maxToolCalls: invocation.maxToolCalls,
      maxTokens: invocation.maxTokens,
      idleTimeoutMs: invocation.idleTimeoutMs,
      isolated: invocation.isolated,
      inheritContext: invocation.inheritContext,
      runInBackground: invocation.runInBackground,
      isolation: invocation.isolation,
      fastMode: invocation.fastMode,
      daybreak: invocation.daybreak,
    },
    onAssistantUsage: (usage) => {
      addUsageToAncestors(context, usage);
    },
    depth: context.depth + 1,
    parentAgentId: context.parentAgentId,
    maxSubagentDepth: context.maxSubagentDepth,
    configCwd: context.configCwd,
    rootSessionId: context.manager.getRecord(context.parentAgentId)?.rootSessionId,
  };
}

interface NestedLaunch {
  signal: AbortSignal | undefined;
  ctx: ExtensionContext;
  hookWorktreePath: string | undefined;
}

interface NestedModelNotes {
  modelNote: string;
  modelLine: string;
}

class NestedSpawn {
  private readonly scope: NestedToolScope;
  private readonly params: NestedAgentParams;
  private readonly launch: NestedLaunch;
  private readonly resolvedType: string;
  private readonly options: NestedSpawnOptions;
  private readonly notes: NestedModelNotes;
  private readonly transcriptSessionId: string | undefined;
  private childId: string | undefined;

  constructor(
    scope: NestedToolScope,
    params: NestedAgentParams,
    launch: NestedLaunch,
    plan: { resolvedType: string; options: NestedSpawnOptions; config: AgentConfig | undefined },
    notes: NestedModelNotes,
  ) {
    this.scope = scope;
    this.params = params;
    this.launch = launch;
    this.resolvedType = plan.resolvedType;
    this.options = plan.options;
    this.notes = notes;
    const rootSessionId = plan.options.rootSessionId;
    this.transcriptSessionId =
      rootSessionId !== undefined && (plan.config?.outputTranscript ?? getOutputTranscriptDefault())
        ? rootSessionId
        : undefined;
    this.options.onSessionCreated = (session) => {
      this.streamTranscript(session);
    };
  }

  private attachTranscript(id: string): void {
    this.childId = id;
    if (this.transcriptSessionId === undefined) return;
    const rec = this.scope.manager.getRecord(id);
    if (!rec) return;
    rec.outputFile = createOutputFilePath(
      this.scope.context.configCwd,
      id,
      this.transcriptSessionId,
    );
    writeInitialEntry(rec.outputFile, id, this.params.prompt, this.launch.ctx.cwd);
  }

  private streamTranscript(session: AgentSession): void {
    const childId = this.childId;
    const rec = childId === undefined ? undefined : this.scope.manager.getRecord(childId);
    if (rec?.outputFile && childId !== undefined) {
      rec.outputCleanup = streamToOutputFile(session, rec.outputFile, childId, this.launch.ctx.cwd);
    }
  }

  async run(runInBackground: boolean): Promise<NestedToolResult> {
    const { ctx, signal } = this.launch;
    await this.scope.manager.refreshSpawnProvider?.(ctx, this.options);
    const admission = await this.scope.admitReview(
      this.resolvedType,
      this.params.work_task,
      "nested",
      signal,
    );
    if (!admission.ok) return textResult(admission.message, true);
    this.options.reviewTicket = admission.ticket;
    try {
      if (runInBackground) return this.startInBackground(admission.notice);
      return await this.runInForeground(admission.notice);
    } catch (err) {
      if (this.childId === undefined) await this.scope.releaseTicket(admission.ticket);
      return textResult(err instanceof Error ? err.message : String(err), true);
    }
  }

  private startInBackground(notice: string): NestedToolResult {
    const manager = this.scope.manager;
    const id = manager.spawn(
      this.scope.context.pi,
      this.launch.ctx,
      this.resolvedType,
      this.params.prompt,
      {
        ...this.options,
        isBackground: true,
      },
    );
    this.attachTranscript(id);
    const record = manager.getRecord(id);
    const alias = record?.alias ?? record?.handle;
    return textResult(
      `${notice}${this.notes.modelNote}Nested agent started in background. Agent ID: ${id}\n` +
        (alias === undefined ? "" : `Agent alias: @${alias}\n`) +
        this.notes.modelLine +
        `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} Use agent_message to send it a message mid-run.`,
      false,
      record ? buildRecordDetails(record, true) : {},
    );
  }

  private async runInForeground(notice: string): Promise<NestedToolResult> {
    const { record } = await this.scope.manager.spawnAndWait(
      this.scope.context.pi,
      this.launch.ctx,
      this.resolvedType,
      this.params.prompt,
      { ...this.options, signal: this.launch.signal },
      (id) => {
        this.attachTranscript(id);
      },
    );
    return textResult(
      `${notice}${this.notes.modelNote}${this.notes.modelLine}${formatRecord(record, "inline")}`,
      record.status === "error",
      buildRecordDetails(record),
    );
  }
}

async function spawnNestedAgent(
  scope: NestedToolScope,
  params: NestedAgentParams,
  launch: NestedLaunch,
): Promise<NestedToolResult> {
  const context = scope.context;
  if (context.depth >= context.maxSubagentDepth) {
    return textResult(
      `Nested subagent call blocked (depth=${context.depth}, max=${context.maxSubagentDepth}). Complete the task directly.`,
      true,
    );
  }
  const configCwd = context.configCwd;
  const [registry] = await Promise.all([
    scope.loadRegistry(configCwd),
    ensureEnabledModels(configCwd),
  ]);
  if (launch.signal?.aborted) return textResult("Nested agent spawn cancelled.", true);
  const typeCheck = resolveNestedType(scope, registry, params.subagent_type);
  if (!typeCheck.ok) return typeCheck.result;
  const resolvedType = typeCheck.type;

  const config = getAgentConfigIn(registry, resolvedType);
  const refusal = explicitModelRefusal(resolvedType, config, params);
  if (refusal !== undefined) return textResult(refusal);
  const tier = tierRefusal(resolvedType, config, params, await loadFlagshipModels());
  if (tier !== undefined) return textResult(tier);
  const invocation = resolveAgentInvocationConfig(config, params, {
    worktreeAllowed: isWorktreeIsolationEnabled(),
  });
  const choice = await chooseNestedModel(invocation, launch.ctx);
  if (!choice.ok) return choice.result;
  return planNestedSpawn(scope, params, launch, { resolvedType, config, invocation, choice });
}

interface NestedSpawnInputs {
  resolvedType: string;
  config: AgentConfig | undefined;
  invocation: ResolvedInvocation;
  choice: Extract<NestedModelChoice, { ok: true }>;
}

async function planNestedSpawn(
  scope: NestedToolScope,
  params: NestedAgentParams,
  launch: NestedLaunch,
  { resolvedType, config, invocation, choice }: NestedSpawnInputs,
): Promise<NestedToolResult> {
  const { ctx } = launch;
  const agentLabel = config?.displayName ?? resolvedType;
  const modelNote =
    describeModelResolution({
      agentLabel,
      resolved: invocation,
      modelUnavailable: choice.modelUnavailable,
      parentModel: ctx.model,
    }) + choice.preferredNote;
  const scopeVerdict = checkModelScope({
    model: choice.model,
    cwd: scope.context.configCwd,
    modelRegistry: ctx.modelRegistry,
    callerSupplied: invocation.callerOverridesRoleModel,
    agentLabel,
    modelInput: invocation.modelInput,
  });
  if (scopeVerdict.kind === "error") return textResult(scopeVerdict.message, true);
  const modelProvenance = buildModelProvenance({
    model: choice.model,
    source: invocation.modelSource,
    modelUnavailable: choice.modelUnavailable,
    thinking: invocation.thinking,
    config,
  });
  const modelLine = `${withOverrideReason(formatModelLine(modelProvenance), params.model_override_reason)}\n`;
  const options = nestedSpawnOptions(scope.context, params, invocation, {
    model: choice.model,
    modelProvenance,
    hookWorktreePath: launch.hookWorktreePath,
  });
  const spawn = new NestedSpawn(
    scope,
    params,
    launch,
    { resolvedType, options, config },
    { modelNote, modelLine },
  );
  return spawn.run(invocation.runInBackground);
}

function nestedBudgetFields() {
  return {
    max_turns: opt(
      num({
        minimum: 1,
        maximum: Number.MAX_VALUE,
        description: "Applies unless the agent definition pins it.",
      }),
    ),
    timeout_ms: opt(
      int({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description: "Per-run wall-clock budget in milliseconds.",
      }),
    ),
    max_tool_calls: opt(
      int({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description: "Per-run completed tool-call cap.",
      }),
    ),
    max_tokens: opt(
      int({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description:
          "Omit unless the user sets a budget; the first request alone costs roughly 15–25k tokens.",
      }),
    ),
    idle_timeout_ms: opt(
      int({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description:
          "Tool-inactivity interval before one conclusion steering request, then watchdog stop.",
      }),
    ),
  };
}

function nestedRunModeFields() {
  return {
    run_in_background: opt(bool({ description: "Applies unless the agent definition pins it." })),
    resume: opt(
      str({
        description:
          "Resume a nested agent owned by this parent. Supplying `name` explicitly renames its alias; omitting `name` preserves it.",
      }),
    ),
    isolated: opt(bool({ description: "Applies unless the agent definition pins it." })),
    inherit_context: opt(bool({ description: "Applies unless the agent definition pins it." })),
    fast_mode: opt(bool({ description: "Request fast mode for this run." })),
    daybreak: opt(bool({ description: "Request Daybreak for this run." })),
  };
}

function nestedAgentParameters(
  scope: NestedToolScope,
  initialRegistry: AgentRegistry,
  nameDescription: string,
) {
  return hostParams(
    obj(
      {
        prompt: str({ description: "Self-contained task for the nested agent." }),
        description: str({ description: "Short 3-5 word task description." }),
        name: opt(
          str({
            description: nameDescription,
          }),
        ),
        subagent_type: str({
          description: `Allowed nested agent type. Available: ${scope.availableIn(initialRegistry).join(", ") || "none"}.`,
        }),
        model: opt(
          str({
            description:
              "provider/model. Required for a fresh spawn unless requireExplicitModel is off; overrides the agent definition's model unless it sets model_locked. With resume: optional; a different model switches the child first.",
          }),
        ),
        model_override_reason: opt(
          str({
            description:
              "Required when model is a Flagship-tier model and the role's declared model is not Flagship; state the model-guidance reason.",
          }),
        ),
        work_task: opt(
          str({
            pattern: WORK_TASK_PATTERN,
            description:
              "Stable id of the work task this review or verification belongs to (lowercase, digits, hyphens). Required for review roles (reviewer) and verification roles (verifier); reuse it for every round of the same task.",
          }),
        ),
        thinking: opt(
          thinkingLevelSchema(
            "Thinking level. Required for a fresh spawn unless requireExplicitModel is off; overrides the agent definition's thinking unless it sets model_locked.",
          ),
        ),
        ...nestedBudgetFields(),
        ...nestedRunModeFields(),
        ...isolationParam(isWorktreeIsolationEnabled()),
      },
      { open: true },
    ),
  );
}

function nestedAgentTool(scope: NestedToolScope, initialRegistry: AgentRegistry) {
  const nameDescription = nestedNameDescription(scope.context);
  return defineTool({
    name: NESTED_TOOL_NAMES[0],
    label: "Agent",
    renderCall: delegationRenderers.renderCall,
    renderResult: delegationRenderers.renderResult,
    description:
      "Launch a child-safe nested subagent for bounded delegated work. " +
      "Only use agent types allowed by this parent agent; nesting is depth-limited. Allowed types:\n" +
      scope.describeAllowedRoles(initialRegistry),
    parameters: nestedAgentParameters(scope, initialRegistry, nameDescription),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      if (params.resume) return resumeNestedAgent(scope, params, params.resume, signal, ctx);
      // SAFETY: choco-pi-hooks adds this internal member in PreToolUse only after a successful WorktreeCreate hook.
      const hookWorktreePath = (
        params as typeof params & {
          __choco_hook_worktree_path?: string;
        }
      ).__choco_hook_worktree_path;
      return spawnNestedAgent(scope, params, { signal, ctx, hookWorktreePath });
    },
  });
}

function isRefusedClaim(claim: ResultReadClaim): claim is RefusedClaim {
  return (
    claim.kind === "active-refused" ||
    claim.kind === "terminal-refused" ||
    claim.kind === "terminal-pending"
  );
}

type NestedRead =
  | { kind: "early"; result: NestedToolResult }
  | { kind: "claim"; claim: ResultReadClaim };

async function waitForNestedRead(
  record: AgentRecord,
  signal: AbortSignal | undefined,
  generation: number,
): Promise<NestedRead> {
  try {
    const outcome = await waitForSubagentResult(record, signal);
    if (record.resultGeneration !== generation) {
      return {
        kind: "early",
        result: textResult(formatResultReadGenerationChanged(record, generation), true),
      };
    }
    if (
      outcome === "timed-out" &&
      (record.status === "queued" ||
        isRunningStatus(record.status) ||
        record.status === "waiting_for_reset")
    ) {
      return {
        kind: "early",
        result: textResult(formatResultReadTimeout(record.id, record.status)),
      };
    }
    const claim = claimSubagentResultRead(record, signal);
    if (isRefusedClaim(claim)) {
      return { kind: "early", result: textResult(formatResultReadRefusal(record, claim), true) };
    }
    return { kind: "claim", claim };
  } catch (error) {
    releaseActiveResultRead(record, generation);
    if (signal?.aborted) {
      return {
        kind: "early",
        result: textResult(
          "Result wait cancelled. The agent continues and its result remains unconsumed.",
        ),
      };
    }
    throw error;
  }
}

async function readNestedResult(
  scope: NestedToolScope,
  agentId: string,
  wait: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<NestedToolResult> {
  const context = scope.context;
  const record = resolveOwnedRecord(context.manager, context.parentAgentId, agentId);
  if (record === undefined) {
    const dormant = context.manager.getDormant?.(agentId);
    if (dormant !== undefined && dormant.parentAgentId === context.parentAgentId) {
      return readDormantNested(context, dormant);
    }
    return scope.unknownChild(agentId);
  }
  let claim = claimSubagentResultRead(record, signal);
  if (isRefusedClaim(claim)) return textResult(formatResultReadRefusal(record, claim), true);
  if (claim.kind === "active" && wait) {
    const read = await waitForNestedRead(record, signal, claim.generation);
    if (read.kind === "early") return read.result;
    claim = read.claim;
  }
  if (claim.kind === "terminal") context.manager.journalRecord?.(record.id);
  return textResult(
    formatRecord(record, "fetched"),
    record.status === "error",
    buildRecordDetails(record),
  );
}

function nestedResultTool(scope: NestedToolScope) {
  return defineTool({
    name: NESTED_TOOL_NAMES[1],
    label: "Get nested agent result",
    renderCall: delegationRenderers.renderCall,
    renderResult: delegationRenderers.renderResult,
    description:
      "Retrieve an owned background nested-agent result after terminal completion. The first active read returns current status; repeated active reads in that run are refused until completion. " +
      `${TERMINAL_RESULT_RETRIEVAL_GUIDANCE} ${RESULT_WAIT_MECHANICS}`,
    parameters: hostParams(
      obj(
        {
          agent_id: str(),
          wait: opt(
            bool({
              description:
                "For the first active read in a run only, allow up to 5 seconds for terminal status instead of returning current status immediately. Cancellation or timeout leaves the child running and its result unconsumed. Further active reads in that generation are refused. Default: false.",
            }),
          ),
        },
        { open: true },
      ),
    ),
    execute: async (_toolCallId, params, signal) =>
      readNestedResult(scope, params.agent_id, params.wait, signal),
  });
}

function nestedStopTool(context: NestedToolContext) {
  return defineTool({
    name: NESTED_TOOL_NAMES[2],
    label: "Stop nested agent",
    description: "Stop a running or queued nested agent owned by this parent.",
    parameters: hostParams(
      obj(
        {
          agent_id: str(),
        },
        { open: true },
      ),
    ),
    execute: (_toolCallId, params, _signal, _onUpdate, _ctx) =>
      promiseFrom(() => {
        const record = resolveOwnedRecord(context.manager, context.parentAgentId, params.agent_id);
        if (record === undefined) {
          return unknownChildResult(
            context.manager,
            context.parentAgentId,
            "Nested agent not found or not owned by this parent",
            params.agent_id,
          );
        }
        if (
          !isRunningStatus(record.status) &&
          record.status !== "queued" &&
          record.status !== "waiting_for_reset"
        ) {
          return textResult(
            `Nested agent "${params.agent_id}" is already settled (status: ${record.status}). ` +
              "Its transcript is still readable with get_subagent_result.",
          );
        }
        if (!context.manager.abort(record.id)) {
          return textResult(`Failed to stop nested agent ${record.id}.`, true);
        }
        return textResult(
          `Nested agent ${record.id} stopped. ` +
            "Its partial transcript is still readable with get_subagent_result.",
        );
      }),
  });
}

function nestedFastModeTool(context: NestedToolContext) {
  return defineTool({
    name: NESTED_TOOL_NAMES[3],
    label: "Set descendant fast mode",
    description:
      "Enable or disable fast mode for a running or queued descendant owned by this agent.",
    parameters: hostParams(obj({ agent_id: str(), enabled: bool() }, { open: true })),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const record = context.manager.getRecord(params.agent_id);
        if (!ownsDescendant(context.manager, record, context.parentAgentId)) {
          return textResult(
            `Nested agent not found or not owned by this parent: "${params.agent_id}".`,
            true,
          );
        }
        const updated = context.manager.setFastMode?.(record.id, params.enabled);
        if (!updated)
          return textResult(`Nested agent "${params.agent_id}" is no longer retained.`, true);
        const unavailable = params.enabled
          ? context.manager.featureUnavailableReason?.(updated.id, "fast")
          : undefined;
        return textResult(
          (unavailable === undefined
            ? `Fast mode ${params.enabled ? "enabled" : "disabled"} for ${updated.id} `
            : `Fast mode requested for ${updated.id} but not applied: ${unavailable} `) +
            `(generation ${updated.resultGeneration ?? 1}, revision ${updated.fastModeRevision ?? 0}).`,
        );
      }),
  });
}

function nestedDaybreakTool(context: NestedToolContext) {
  return defineTool({
    name: NESTED_TOOL_NAMES[4],
    label: "Set descendant Daybreak",
    description:
      "Enable or disable Daybreak for a running or queued descendant owned by this agent.",
    parameters: hostParams(obj({ agent_id: str(), enabled: bool() }, { open: true })),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const record = context.manager.getRecord(params.agent_id);
        if (!ownsDescendant(context.manager, record, context.parentAgentId)) {
          return textResult(
            `Nested agent not found or not owned by this parent: "${params.agent_id}".`,
            true,
          );
        }
        const updated = context.manager.setDaybreak?.(record.id, params.enabled);
        if (!updated)
          return textResult(`Nested agent "${params.agent_id}" is no longer retained.`, true);
        const unavailable = params.enabled
          ? context.manager.featureUnavailableReason?.(updated.id, "daybreak")
          : undefined;
        return textResult(
          (unavailable === undefined
            ? `Daybreak ${params.enabled ? "enabled" : "disabled"} for ${updated.id} `
            : `Daybreak requested for ${updated.id} but unavailable: ${unavailable} `) +
            `(generation ${updated.resultGeneration ?? 1}, revision ${updated.daybreakRevision ?? 0}).`,
        );
      }),
  });
}

export async function createNestedSubagentTools(
  context: NestedToolContext,
): Promise<ToolDefinition[]> {
  const scope = new NestedToolScope(context);
  const initialRegistry = await scope.loadRegistry(context.configCwd);
  return [
    nestedAgentTool(scope, initialRegistry),
    nestedResultTool(scope),
    nestedStopTool(context),
    nestedFastModeTool(context),
    nestedDaybreakTool(context),
  ];
}
