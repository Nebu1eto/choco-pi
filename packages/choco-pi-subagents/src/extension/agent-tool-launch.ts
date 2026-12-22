import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "@earendil-works/pi-schema";
import { getAgentConfig, resolveSpawnType, resolveType } from "../agent-types.ts";
import { normalizeMaxTurns, getDefaultMaxTurns } from "../runner/turn-limit.ts";
import {
  buildModelProvenance,
  describeModelResolution,
  explicitModelRefusal,
  formatModelLine,
  resolveAgentInvocationConfig,
  tierRefusal,
  withOverrideReason,
} from "../invocation-config.ts";
import { resolveModel } from "../model-resolver.ts";
import { checkModelScope, isWithinModelScope } from "../model-scope.ts";
import {
  chooseVariant,
  loadFlagshipModels,
  loadPreferredVariants,
  variantNote,
} from "../model-tiers.ts";
import { nonEmptyText } from "../non-empty-text.ts";
import type { SpawnOptions } from "../manager/contracts.ts";
import {
  createOutputFilePath,
  getOutputTranscriptDefault,
  writeInitialEntry,
} from "../output-file.ts";
import type { ReviewTicket } from "../review-rounds.ts";
import type { RunBudgetLimits } from "../run-budgets.ts";
import type {
  AgentConfig,
  AgentInvocation,
  AgentRecord,
  ModelProvenance,
  SubagentType,
} from "../types.ts";
import { buildInvocationTags, getDisplayName, type AgentDetails } from "../ui/agent-widget.ts";
import { isWorktreeIsolationEnabled } from "../worktree.ts";
import type { agentToolSchema } from "./agent-tool.ts";
import type { SubagentsRuntime } from "./runtime.ts";

export type AgentToolParams = Static<ReturnType<typeof agentToolSchema>>;

export type AgentToolOutcome = AgentToolResult<AgentDetails | undefined>;

type ResolvedInvocation = ReturnType<typeof resolveAgentInvocationConfig>;

export interface AgentToolCall {
  pi: ExtensionAPI;
  rt: SubagentsRuntime;
  toolCallId: string;
  params: AgentToolParams;
  signal: AbortSignal | undefined;
  onUpdate: AgentToolUpdateCallback<AgentDetails | undefined> | undefined;
  ctx: ExtensionToolContext;
  hookWorktreePath: string | undefined;
}

export interface LaunchDetailBase {
  displayName: string;
  description: string;
  subagentType: SubagentType;
  modelName: string | undefined;
  tags: string[] | undefined;
}

export interface AgentLaunch {
  call: AgentToolCall;
  subagentType: SubagentType;
  requestedType: SubagentType;
  displayName: string;
  customConfig: AgentConfig | undefined;
  resolved: ResolvedInvocation;
  model: Model<Api> | undefined;
  fallbackNote: string;
  modelProvenance: ModelProvenance;
  modelLine: string;
  outputTranscript: boolean;
  modelName: string | undefined;
  effectiveMaxTurns: number | undefined;
  budgets: RunBudgetLimits;
  agentInvocation: AgentInvocation;
  detailBase: LaunchDetailBase;
}

export interface ReviewGrant {
  ticket: ReviewTicket | undefined;
  notice: string;
}

interface RequestedType {
  subagentType: SubagentType;
  requestedType: SubagentType;
  typeNote: string;
}

type Refusal = { refused: string };

interface ModelChoice {
  model: Model<Api> | undefined;
  modelUnavailable: boolean;
  preferredNote: string;
}

export function isRefusal(
  value: AgentLaunch | ModelChoice | RequestedType | Refusal,
): value is Refusal {
  return "refused" in value;
}

function resolveRequestedType(params: AgentToolParams): RequestedType | Refusal {
  const rawType: SubagentType = params.subagent_type;
  const dispatch = resolveSpawnType(rawType);
  if (!dispatch.ok) {
    if (!params.resume) return { refused: dispatch.message };
    return { subagentType: rawType, requestedType: rawType, typeNote: "" };
  }
  const subagentType = dispatch.type;
  const requestedType = nonEmptyText(dispatch.fellBackFrom) ?? subagentType;
  if (dispatch.fellBackFrom === undefined) return { subagentType, requestedType, typeNote: "" };
  const target = resolveType(subagentType) ? subagentType : "the fallback agent config";
  return {
    subagentType,
    requestedType,
    typeNote: `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${target}.\n\n`,
  };
}

async function freshSpawnRefusal(
  params: AgentToolParams,
  typed: RequestedType,
  customConfig: AgentConfig | undefined,
): Promise<string | undefined> {
  if (params.resume || params.schedule) return undefined;
  const refusal = explicitModelRefusal(typed.subagentType, customConfig, params);
  if (refusal !== undefined) return typed.typeNote + refusal;
  const tier = tierRefusal(typed.subagentType, customConfig, params, await loadFlagshipModels());
  if (tier !== undefined) return typed.typeNote + tier;
  return undefined;
}

async function chooseRunModel(
  ctx: ExtensionToolContext,
  resolved: ResolvedInvocation,
): Promise<ModelChoice | Refusal> {
  const inherited: ModelChoice = { model: ctx.model, modelUnavailable: false, preferredNote: "" };
  if (!resolved.modelInput) return inherited;
  const resolution = resolveModel(resolved.modelInput, ctx.modelRegistry);
  if (resolution.tag === "error") {
    if (resolved.modelFromParams) return { refused: resolution.message };
    return { ...inherited, modelUnavailable: true };
  }
  const choice = chooseVariant(
    resolution.model,
    await loadPreferredVariants(),
    ctx.modelRegistry,
    (candidate) => isWithinModelScope(candidate, ctx.cwd, ctx.modelRegistry),
  );
  return { model: choice.model, modelUnavailable: false, preferredNote: variantNote(choice) };
}

export async function planAgentLaunch(call: AgentToolCall): Promise<AgentLaunch | Refusal> {
  const { params, ctx } = call;
  const typed = resolveRequestedType(params);
  if (isRefusal(typed)) return typed;
  const displayName = getDisplayName(typed.subagentType);
  const customConfig = getAgentConfig(typed.subagentType);
  const refusal = await freshSpawnRefusal(params, typed, customConfig);
  if (refusal !== undefined) return { refused: refusal };
  const resolved = resolveAgentInvocationConfig(customConfig, params, {
    worktreeAllowed: isWorktreeIsolationEnabled(),
    defaultRunInBackground: true,
  });
  const choice = await chooseRunModel(ctx, resolved);
  if (isRefusal(choice)) return choice;
  const agentLabel = customConfig?.displayName ?? typed.subagentType;
  const modelNote = describeModelResolution({
    agentLabel,
    resolved,
    modelUnavailable: choice.modelUnavailable,
    parentModel: ctx.model,
  });
  if (choice.modelUnavailable) ctx.ui.notify(modelNote.trim(), "warning");
  const scopeVerdict = checkModelScope({
    model: choice.model,
    cwd: ctx.cwd,
    modelRegistry: ctx.modelRegistry,
    callerSupplied: resolved.callerOverridesRoleModel,
    agentLabel,
    modelInput: resolved.modelInput,
  });
  if (scopeVerdict.kind === "error") return { refused: scopeVerdict.message };
  if (scopeVerdict.kind === "warn") ctx.ui.notify(scopeVerdict.message, "warning");
  return describeLaunch(call, {
    typed,
    displayName,
    customConfig,
    resolved,
    choice,
    fallbackNote: typed.typeNote + modelNote + choice.preferredNote,
  });
}

interface LaunchFacts {
  typed: RequestedType;
  displayName: string;
  customConfig: AgentConfig | undefined;
  resolved: ResolvedInvocation;
  choice: ModelChoice;
  fallbackNote: string;
}

function describeLaunch(call: AgentToolCall, facts: LaunchFacts): AgentLaunch {
  const { typed, customConfig, resolved, choice } = facts;
  const model = choice.model;
  const modelProvenance = buildModelProvenance({
    model,
    source: resolved.modelSource,
    modelUnavailable: choice.modelUnavailable,
    thinking: resolved.thinking,
    config: customConfig,
  });
  const modelLine = `${withOverrideReason(formatModelLine(modelProvenance), call.params.model_override_reason)}\n`;
  const outputTranscript = customConfig?.outputTranscript ?? getOutputTranscriptDefault();
  const modelName = displayModelName(model, call.ctx.model?.id);
  const effectiveMaxTurns = normalizeMaxTurns(resolved.maxTurns ?? getDefaultMaxTurns());
  const agentInvocation = invocationOf(resolved, modelName);
  const { tags } = buildInvocationTags(agentInvocation);
  return {
    call,
    subagentType: typed.subagentType,
    requestedType: typed.requestedType,
    displayName: facts.displayName,
    customConfig,
    resolved,
    model,
    fallbackNote: facts.fallbackNote,
    modelProvenance,
    modelLine,
    outputTranscript,
    modelName,
    effectiveMaxTurns,
    budgets: {
      timeoutMs: resolved.timeoutMs,
      maxToolCalls: resolved.maxToolCalls,
      maxTokens: resolved.maxTokens,
      idleTimeoutMs: resolved.idleTimeoutMs,
    },
    agentInvocation,
    detailBase: {
      displayName: facts.displayName,
      description: call.params.description,
      subagentType: typed.subagentType,
      modelName,
      tags: tags.length > 0 ? tags : undefined,
    },
  };
}

function displayModelName(
  model: Model<Api> | undefined,
  parentModelId: string | undefined,
): string | undefined {
  const effectiveModelId = model?.id;
  if (!effectiveModelId || effectiveModelId === parentModelId) return undefined;
  return (model.name ?? effectiveModelId).replace(/^Claude\s+/i, "").toLowerCase();
}

function invocationOf(
  resolved: ResolvedInvocation,
  modelName: string | undefined,
): AgentInvocation {
  return {
    modelName,
    thinking: resolved.thinking,
    maxTurns: normalizeMaxTurns(resolved.maxTurns),
    timeoutMs: resolved.timeoutMs,
    maxToolCalls: resolved.maxToolCalls,
    maxTokens: resolved.maxTokens,
    idleTimeoutMs: resolved.idleTimeoutMs,
    isolated: resolved.isolated,
    inheritContext: resolved.inheritContext,
    runInBackground: resolved.runInBackground,
    isolation: resolved.isolation,
    fastMode: resolved.fastMode,
    daybreak: resolved.daybreak,
  };
}

export function recordStartFailure(
  launch: AgentLaunch,
  info: { id: string; alias?: string; reason: string },
): void {
  launch.call.pi.appendEntry("subagents:record", {
    id: info.id,
    ...(info.alias && { alias: info.alias }),
    type: launch.subagentType,
    description: launch.call.params.description,
    status: "error",
    error: info.reason,
    startFailed: true,
    modelProvenance: launch.modelProvenance,
    modelLine: formatModelLine(launch.modelProvenance),
  });
}

export function attachTranscript(
  launch: AgentLaunch,
  rec: AgentRecord | undefined,
  agentId: string,
): void {
  if (!rec || !launch.outputTranscript) return;
  const { ctx, params } = launch.call;
  rec.outputFile = createOutputFilePath(ctx.cwd, agentId, ctx.sessionManager.getSessionId());
  writeInitialEntry(rec.outputFile, agentId, params.prompt, ctx.cwd);
}

export function resumeModelRef(launch: AgentLaunch): string | undefined {
  const model = launch.model;
  return launch.resolved.modelFromParams && model ? `${model.provider}/${model.id}` : undefined;
}

export function buildSpawnOptions(
  launch: AgentLaunch,
  reviewTicket: ReviewTicket | undefined,
): SpawnOptions {
  const { resolved, call } = launch;
  return {
    reviewTicket,
    description: call.params.description,
    name: call.params.name,
    model: launch.model,
    maxTurns: launch.effectiveMaxTurns,
    budgets: launch.budgets,
    isolated: resolved.isolated,
    inheritContext: resolved.inheritContext,
    thinkingLevel: resolved.thinking,
    fastModeRequested: resolved.fastMode,
    daybreakRequested: resolved.daybreak,
    isolation: resolved.isolation,
    hookWorktreePath: call.hookWorktreePath,
    invocation: launch.agentInvocation,
    modelProvenance: launch.modelProvenance,
    rootSessionId: call.ctx.sessionManager.getSessionId(),
    onStartFailed: (info: { id: string; alias?: string; reason: string }): void => {
      recordStartFailure(launch, info);
    },
  };
}
