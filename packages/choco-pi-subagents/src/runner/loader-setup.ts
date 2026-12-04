import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEventResult,
  ExtensionContext,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { scratchDirForSession, scratchPromptLine } from "@choco-pi/shared/scratch-path";
import {
  getAgentConfig,
  getConfig,
  getMemoryToolNames,
  getReadOnlyMemoryToolNames,
  getToolNamesForType,
} from "../agent-types.ts";
import { createChildCompactionBridge } from "../child-compaction-bridge.ts";
import { runInChildSessionContext } from "../child-context.ts";
import { buildParentContext } from "../context.ts";
import type { DaybreakSnapshot } from "../daybreak-bridge.ts";
import { DEFAULT_AGENTS } from "../default-agents.ts";
import { detectEnv } from "../env.ts";
import type { FastModeSnapshot } from "../fast-mode-bridge.ts";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "../memory.ts";
import type { AssistantUsage } from "./result-collection.ts";
import {
  createNestedSubagentTools,
  getMaxSubagentDepth,
  type NestedAgentManager,
} from "../nested-tools.ts";
import {
  buildAgentPrompt,
  buildReadOnlySideConversationPrompt,
  buildSubagentRuntimeContext,
  type AgentIdentityAnchor,
  type PromptExtras,
  type ToolSurface,
} from "../prompts.ts";
import { preloadSkills } from "../skill-loader.ts";
import type { AgentConfig, SubagentType, ThinkingLevel } from "../types.ts";
import { isString } from "../value-guards.ts";
import {
  ChildExtensionFilter,
  childExtensionFactories,
  emitLoaderWarnings,
  type SubagentStatusSource,
} from "./child-extensions.ts";
import {
  applyChildToolScope,
  bindChildExtensions,
  childSessionOptions,
  createMessagingTools,
  disallowedToolSet,
  inactiveToolNames,
  labelChildSession,
  nestedToolsRequest,
  openChildSessionManager,
  reconcileChildRuntimeToggles,
  reconcileScratchDir,
  refreshObservedToolGuidance,
  registerChildSession,
  resolveChildModel,
  type ChildToolGateNames,
} from "./child-session-setup.ts";
import { parseExtSelectors } from "./extension-selection.ts";
import {
  type ChildToolScopeSlot,
  computeChildToolGate,
  guardSessionReadOnlyToolCalls,
  lacksFileMutationTools,
  predictChildToolSurface,
  READ_ONLY_TOOL_NAMES,
} from "./tool-scoping.ts";

export const SUBAGENT_SESSION_MARKER = "choco-pi:subagent";
export const SUBAGENT_SCRATCH_ENTRY = "choco-pi:scratch";

export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface MainSessionFork {
  sessionManager: SessionManager;
  systemPrompt: string;
  model: Model<Api> | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  capturedAt: number;
}

export interface RunOptions {
  onFinishAttempt?: () => { steer?: string; failure?: string } | undefined;
  pi: ExtensionAPI;
  createResourceLoader?: (
    loaderOptions: ConstructorParameters<typeof DefaultResourceLoader>[0],
  ) => DefaultResourceLoader;
  agentId?: string;
  rootSessionId?: string;
  model?: Model<Api>;
  maxTurns?: number;
  signal?: AbortSignal;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  mainSessionFork?: MainSessionFork;
  readOnly?: boolean;
  resumeSessionFile?: string;
  nested?: boolean;
  cwd?: string;
  worktreeBase?: string;
  configCwd?: string;
  onToolActivity?: (activity: ToolActivity) => void;
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  onTurnEnd?: (turnCount: number) => void;
  onAssistantUsage?: (usage: AssistantUsage) => void;
  onCompaction?: (info: {
    reason: "manual" | "threshold" | "overflow";
    tokensBefore: number;
  }) => void;
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
  fastMode?: FastModeSnapshot;
  fastModeGeneration?: number;
  daybreak?: DaybreakSnapshot;
  daybreakGeneration?: number;
  identity?: AgentIdentityAnchor;
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  aborted: boolean;
  steered: boolean;
  failure?: string;
}

function fallbackAgentConfig(type: string): AgentConfig {
  const fallback = DEFAULT_AGENTS.get("general-purpose");
  if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
  return { ...fallback, name: type };
}

function parentActiveToolNames(pi: Pick<ExtensionAPI, "getActiveTools">): string[] {
  try {
    return pi.getActiveTools();
  } catch {
    return [];
  }
}

export function resolveDefaultModel(
  parentModel: Model<Api> | undefined,
  registry: {
    find(provider: string, modelId: string): Model<Api> | undefined;
    getAvailable?(): Model<Api>[];
  },
  configModel?: string,
): Model<Api> | undefined {
  if (configModel) {
    const slashIdx = configModel.indexOf("/");
    if (slashIdx !== -1) {
      const provider = configModel.slice(0, slashIdx);
      const modelId = configModel.slice(slashIdx + 1);

      const available = registry.getAvailable?.();
      const availableKeys = available
        ? new Set(available.map((m) => `${m.provider}/${m.id}`))
        : undefined;
      const isAvailable = (p: string, id: string) =>
        !availableKeys || availableKeys.has(`${p}/${id}`);

      const found = registry.find(provider, modelId);
      if (found && isAvailable(provider, modelId)) return found;
    }
  }

  return parentModel;
}

export function captureMainSessionFork(ctx: ExtensionContext): MainSessionFork {
  const parent = ctx.sessionManager;
  const fork = SessionManager.inMemory(
    ctx.cwd,
    { parentSession: parent.getSessionFile?.() },
    parent.getBranch(),
  );

  return {
    sessionManager: fork,
    systemPrompt: ctx.getSystemPrompt(),
    model: ctx.model,
    thinkingLevel: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
    capturedAt: Date.now(),
  };
}

export function buildEffectivePrompt(
  ctx: ExtensionContext,
  prompt: string,
  options: Pick<RunOptions, "inheritContext" | "mainSessionFork">,
): string {
  if (options.mainSessionFork) return prompt;
  if (!options.inheritContext) return prompt;
  const parentContext = buildParentContext(ctx);
  return parentContext ? parentContext + prompt : prompt;
}

export type LoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];

export interface PreparedChildSession {
  session: AgentSession;
  childCompaction: ReturnType<typeof createChildCompactionBridge>;
  scratchNotice: string | undefined;
  runtimeContext?: string;
}

export interface LoadedChildContext {
  agentConfig: AgentConfig | undefined;
  effectiveCwd: string;
  configCwd: string;
  effectiveMaxDepth: number;
  toolNames: string[];
  fileReadOnly: boolean;
  parentSessionId: string | undefined;
  scratchDir: string | undefined;
  agentDir: string;
  noExtensions: boolean;
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
  childToolScope: ChildToolScopeSlot;
  childCompaction: ReturnType<typeof createChildCompactionBridge>;
  loader: DefaultResourceLoader;
  toolSurface: ToolSurface;
  composePrompt: (surface: ToolSurface) => string;
  getSystemPrompt: () => string;
  setSystemPrompt: (value: string) => void;
  runtimeContext: string | undefined;
}

type ResourceSelection = Pick<
  ReturnType<typeof getConfig>,
  "extensions" | "excludeExtensions" | "skills"
>;

function childResourceSelection(type: SubagentType, options: RunOptions): ResourceSelection {
  const config = getConfig(type);
  const extensionsBlocked = options.isolated === true || options.readOnly === true;
  return {
    extensions: extensionsBlocked ? false : config.extensions,
    excludeExtensions: extensionsBlocked ? undefined : config.excludeExtensions,
    skills: options.isolated ? false : config.skills,
  };
}

function subagentStatusSourceFor(
  statusRuntime: RunOptions["nestedRuntime"],
  effectiveMaxDepth: number,
): SubagentStatusSource | undefined {
  if (!statusRuntime) return undefined;
  return {
    getActiveCount: () => statusRuntime.manager.getActiveCount(),
    getScheduledActiveCount: () => statusRuntime.manager.getScheduledActiveCount(),
    getMaxConcurrent: () => statusRuntime.manager.getMaxConcurrent(),
    getMaxSubagentDepth: () => effectiveMaxDepth,
    depth: statusRuntime.depth,
  };
}

function withExtraToolNames(toolNames: string[], extraNames: string[]): string[] {
  return extraNames.length > 0 ? [...toolNames, ...extraNames] : toolNames;
}

interface ChildToolNames {
  toolNames: string[];
  memoryBlock: Promise<string> | undefined;
}

function resolveChildToolNames(
  type: SubagentType,
  agentConfig: AgentConfig | undefined,
  options: RunOptions,
  configCwd: string,
): ChildToolNames {
  const typeToolNames = getToolNamesForType(type);
  const toolNames = options.readOnly
    ? typeToolNames.filter((name) => READ_ONLY_TOOL_NAMES.has(name))
    : typeToolNames;
  if (!agentConfig?.memory) return { toolNames, memoryBlock: undefined };
  const existingNames = new Set(toolNames);
  const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
  const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
  if (effectivelyHas("write") || effectivelyHas("edit")) {
    return {
      toolNames: withExtraToolNames(toolNames, getMemoryToolNames(existingNames)),
      memoryBlock: buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd),
    };
  }
  return {
    toolNames: withExtraToolNames(toolNames, getReadOnlyMemoryToolNames(existingNames)),
    memoryBlock: buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd),
  };
}

interface ChildLoadPlan extends ChildToolNames {
  type: SubagentType;
  options: RunOptions;
  selection: ResourceSelection;
  agentConfig: AgentConfig | undefined;
  effectiveCwd: string;
  configCwd: string;
  effectiveMaxDepth: number;
  subagentStatusSource: SubagentStatusSource | undefined;
  fileReadOnly: boolean;
}

function planChildLoad(
  ctx: ExtensionContext,
  type: SubagentType,
  options: RunOptions,
): ChildLoadPlan {
  const selection = childResourceSelection(type, options);
  const agentConfig = getAgentConfig(type);
  const effectiveCwd = options.cwd ?? ctx.cwd;
  const configCwd = options.configCwd ?? effectiveCwd;
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  const subagentStatusSource = subagentStatusSourceFor(options.nestedRuntime, effectiveMaxDepth);
  const { toolNames, memoryBlock } = resolveChildToolNames(type, agentConfig, options, configCwd);
  const fileReadOnly = lacksFileMutationTools(
    toolNames,
    agentConfig?.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined,
  );
  return {
    type,
    options,
    selection,
    agentConfig,
    effectiveCwd,
    configCwd,
    effectiveMaxDepth,
    subagentStatusSource,
    toolNames,
    memoryBlock,
    fileReadOnly,
  };
}

interface PreloadedChildInputs {
  env: Awaited<ReturnType<typeof detectEnv>>;
  loadedSkills: Awaited<ReturnType<typeof preloadSkills>> | undefined;
  loadedMemoryBlock: string | undefined;
}

async function preloadChildInputs(plan: ChildLoadPlan): Promise<PreloadedChildInputs> {
  const skills = plan.selection.skills;
  const [env, loadedSkills, loadedMemoryBlock] = await Promise.all([
    detectEnv(plan.options.pi, plan.effectiveCwd),
    Array.isArray(skills) ? preloadSkills(skills, plan.configCwd) : undefined,
    plan.memoryBlock,
  ]);
  return { env, loadedSkills, loadedMemoryBlock };
}

function buildPromptExtras(
  plan: ChildLoadPlan,
  preloaded: PreloadedChildInputs,
  scratchLine: string | undefined,
): PromptExtras {
  const { options } = plan;
  const { loadedSkills, loadedMemoryBlock } = preloaded;
  const extras: PromptExtras = {};
  if (scratchLine) extras.scratchLine = scratchLine;
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.readOnly) extras.readOnly = true;
  if (options.identity !== undefined) {
    extras.identity = { ...options.identity, maxDepth: plan.effectiveMaxDepth };
  }
  if (loadedSkills !== undefined && loadedSkills.length > 0) extras.skillBlocks = loadedSkills;
  if (loadedMemoryBlock !== undefined) extras.memoryBlock = loadedMemoryBlock;
  return extras;
}

interface ChildPromptPlan {
  parentSessionId: string | undefined;
  scratchDir: string | undefined;
  runtimeContext: string | undefined;
  composePrompt: (surface: ToolSurface) => string;
  toolSurface: ToolSurface;
}

function planChildPrompt(
  ctx: ExtensionContext,
  plan: ChildLoadPlan,
  preloaded: PreloadedChildInputs,
): ChildPromptPlan {
  const { options } = plan;
  const parentSystemPrompt = ctx.getSystemPrompt();
  const parentSessionId = ctx.sessionManager?.getSessionId?.();
  const scratchDir = parentSessionId ? scratchDirForSession(parentSessionId) : undefined;
  const scratchLine = parentSessionId ? scratchPromptLine(parentSessionId) : undefined;
  const extras = buildPromptExtras(plan, preloaded, scratchLine);

  const mainSessionFork = options.mainSessionFork;
  if (mainSessionFork && !options.readOnly)
    throw new Error("Main-session forks are restricted to read-only side conversations.");
  const runtimeContext = mainSessionFork
    ? undefined
    : buildSubagentRuntimeContext({
        cwd: plan.effectiveCwd,
        env: preloaded.env,
        scratchLine,
        worktreeBase: options.worktreeBase,
        identity: extras.identity,
      });
  const composePrompt = childPromptComposer(plan, preloaded.env, parentSystemPrompt, extras);
  const toolSurface = predictChildToolSurface({
    parentActiveTools: parentActiveToolNames(options.pi),
    extensionsEnabled: plan.selection.extensions !== false,
    toolNames: plan.toolNames,
    disallowedTools: plan.agentConfig?.disallowedTools,
  });
  return { parentSessionId, scratchDir, runtimeContext, composePrompt, toolSurface };
}

function childPromptComposer(
  plan: ChildLoadPlan,
  env: PreloadedChildInputs["env"],
  parentSystemPrompt: string,
  extras: PromptExtras,
): (surface: ToolSurface) => string {
  const { options } = plan;
  if (options.mainSessionFork) {
    return () => buildReadOnlySideConversationPrompt(options.mainSessionFork?.systemPrompt ?? "");
  }
  const promptConfig = plan.agentConfig ?? fallbackAgentConfig(plan.type);
  return (surface) =>
    buildAgentPrompt(promptConfig, plan.effectiveCwd, env, parentSystemPrompt, {
      ...extras,
      toolSurface: surface,
    });
}

interface ChildLoaderParts {
  agentDir: string;
  noExtensions: boolean;
  filter: ChildExtensionFilter;
  childToolScope: ChildToolScopeSlot;
  childCompaction: ReturnType<typeof createChildCompactionBridge>;
  runtimeContext: string | undefined;
  getSystemPrompt: () => string;
}

function createChildLoader(plan: ChildLoadPlan, parts: ChildLoaderParts): DefaultResourceLoader {
  const { options } = plan;
  const skills = plan.selection.skills;
  const noSkills =
    options.mainSessionFork !== undefined || skills === false || Array.isArray(skills);
  const loaderOptions: LoaderOptions = {
    cwd: plan.configCwd,
    agentDir: parts.agentDir,
    noExtensions: parts.noExtensions,
    additionalExtensionPaths: parts.filter.additionalExtensionPaths,
    extensionsOverride: parts.filter.override,
    extensionFactories: childExtensionFactories({
      options,
      subagentStatusSource: plan.subagentStatusSource,
      noExtensions: parts.noExtensions,
      childToolScope: parts.childToolScope,
      fileReadOnly: plan.fileReadOnly,
      childCompaction: parts.childCompaction,
      runtimeContext: parts.runtimeContext,
    }),
    noSkills,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: parts.getSystemPrompt,
    appendSystemPromptOverride: () => [],
  };
  return options.createResourceLoader
    ? options.createResourceLoader(loaderOptions)
    : new DefaultResourceLoader(loaderOptions);
}

export async function prepareAgentResourceLoader(
  ctx: ExtensionContext,
  type: SubagentType,
  options: RunOptions,
): Promise<LoadedChildContext> {
  const plan = planChildLoad(ctx, type, options);
  const preloaded = await preloadChildInputs(plan);
  const prompt = planChildPrompt(ctx, plan, preloaded);
  let systemPrompt = prompt.composePrompt(prompt.toolSurface);
  const getSystemPrompt = () => systemPrompt;

  const agentDir = getAgentDir();
  const { extNames, narrowing } = parseExtSelectors(
    options.isolated || options.readOnly ? [] : (plan.agentConfig?.extSelectors ?? []),
  );
  const { extensions, excludeExtensions } = plan.selection;
  const noExtensions = extensions === false;
  const filter = new ChildExtensionFilter(extensions, excludeExtensions, plan.configCwd);
  const childToolScope: ChildToolScopeSlot = { searchLoaded: new Set() };
  const childCompaction = createChildCompactionBridge({
    parentSessionId: ctx.sessionManager?.getSessionId?.(),
    mainSessionFork: options.mainSessionFork !== undefined,
    readOnly: options.readOnly === true,
    isolated: options.isolated === true,
    onError: (message) =>
      options.onToolActivity?.({ type: "end", toolName: `extension-error:${message}` }),
  });
  const loader = createChildLoader(plan, {
    agentDir,
    noExtensions,
    filter,
    childToolScope,
    childCompaction,
    runtimeContext: prompt.runtimeContext,
    getSystemPrompt,
  });
  await runInChildSessionContext(() => loader.reload());
  await filter.settleAfterReload(loader);

  const { agentConfig } = plan;
  emitLoaderWarnings({ type, agentConfig, options, loader, noExtensions, filter, extNames });

  return {
    agentConfig,
    effectiveCwd: plan.effectiveCwd,
    configCwd: plan.configCwd,
    effectiveMaxDepth: plan.effectiveMaxDepth,
    toolNames: plan.toolNames,
    fileReadOnly: plan.fileReadOnly,
    parentSessionId: prompt.parentSessionId,
    scratchDir: prompt.scratchDir,
    agentDir,
    noExtensions,
    extNames,
    narrowing,
    childToolScope,
    childCompaction,
    loader,
    toolSurface: prompt.toolSurface,
    composePrompt: prompt.composePrompt,
    getSystemPrompt,
    setSystemPrompt: (value: string) => {
      systemPrompt = value;
    },
    runtimeContext: prompt.runtimeContext,
  };
}

export async function createAndBindChildSession(
  ctx: ExtensionContext,
  type: SubagentType,
  options: RunOptions,
  loaded: LoadedChildContext,
): Promise<PreparedChildSession> {
  const { agentConfig, childCompaction, runtimeContext } = loaded;
  const { model, thinkingLevel } = resolveChildModel(ctx, options, agentConfig);
  const disallowedSet = disallowedToolSet(loaded);
  const messagingTools = createMessagingTools(options);
  const alwaysToolNames = new Set(messagingTools.map((tool) => tool.name));
  const nestedRequest = nestedToolsRequest(options, loaded);
  const nestedTools = nestedRequest ? await createNestedSubagentTools(nestedRequest) : [];
  const nestedToolNames = new Set(nestedTools.map((tool) => tool.name));
  const gate: ChildToolGateNames = { disallowedSet, nestedToolNames, alwaysToolNames };

  const { sessionTools, sessionExcludeTools } = computeChildToolGate({
    noExtensions: loaded.noExtensions,
    toolNames: loaded.toolNames,
    ...gate,
  });
  const settingsManager = SettingsManager.create(loaded.configCwd, loaded.agentDir);
  const sessionOpts = childSessionOptions(ctx, loaded, {
    sessionManager: openChildSessionManager(ctx, options, loaded, settingsManager),
    settingsManager,
    model,
    tools: sessionTools,
    customTools: [...messagingTools, ...nestedTools],
    excludeTools: sessionExcludeTools,
    thinkingLevel,
  });

  const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
  const childSessionId = session.sessionManager.getSessionId();
  registerChildSession(session, childSessionId, loaded);
  labelChildSession(ctx, session, type, options, agentConfig);
  const scratchNotice = reconcileScratchDir(session, childSessionId, loaded.scratchDir);

  const inactiveBeforeBind = inactiveToolNames(session);
  await bindChildExtensions(session, childSessionId, options, loaded);
  reconcileChildRuntimeToggles(session, options);
  applyChildToolScope(session, loaded, gate, inactiveBeforeBind);
  if (loaded.fileReadOnly) guardSessionReadOnlyToolCalls(session.sessionManager);
  refreshObservedToolGuidance(session, options, loaded);

  options.onSessionCreated?.(session);

  return { session, childCompaction, scratchNotice, runtimeContext };
}

const SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE = "subagent-runtime-context";
const SUBAGENT_RUNTIME_CONTEXT_MARKER = "<subagent_runtime_context>";

export interface RuntimeContextReanchorEvent {
  readonly type?: string;
}

export interface RuntimeContextReanchorContext {
  readonly sessionManager: {
    getBranch(): readonly SessionEntry[];
  };
}

export interface RuntimeContextReanchorExtensionRegistrar {
  on(
    event: "before_agent_start",
    handler: (
      event: RuntimeContextReanchorEvent,
      ctx: RuntimeContextReanchorContext,
    ) => BeforeAgentStartEventResult | undefined,
  ): void;
}

type MessageContent = string | readonly (TextContent | ImageContent)[];

function contentContainsMarker(content: MessageContent, marker: string): boolean {
  if (isString(content)) return content.includes(marker);
  for (const part of content) {
    if (part.type === "text" && part.text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function entryHasRuntimeContext(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") {
    return (
      entry.customType === SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE ||
      contentContainsMarker(entry.content, SUBAGENT_RUNTIME_CONTEXT_MARKER)
    );
  }
  if (entry.type === "message" && entry.message.role === "user") {
    return contentContainsMarker(entry.message.content, SUBAGENT_RUNTIME_CONTEXT_MARKER);
  }
  return false;
}

export function registerSubagentRuntimeContextReanchorExtension(
  pi: RuntimeContextReanchorExtensionRegistrar,
  runtimeContext: string,
): void {
  pi.on("before_agent_start", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    let latestCompactionIndex = -1;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry?.type === "compaction" || entry?.type === "branch_summary") {
        latestCompactionIndex = i;
        break;
      }
    }
    if (latestCompactionIndex === -1) return undefined;
    for (let i = latestCompactionIndex + 1; i < branch.length; i += 1) {
      const entry = branch[i];
      if (entry !== undefined && entryHasRuntimeContext(entry)) {
        return undefined;
      }
    }
    return {
      message: {
        customType: SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE,
        content: runtimeContext,
        display: false,
      },
    };
  });
}

export function createSubagentRuntimeContextReanchorExtension(
  runtimeContext: string,
): ExtensionFactory {
  return (pi) => {
    registerSubagentRuntimeContextReanchorExtension(pi, runtimeContext);
  };
}
