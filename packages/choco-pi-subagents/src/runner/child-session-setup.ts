import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type ExtensionContext,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import {
  registerScratchRoot,
  scratchChangedNotice,
  scratchRootFor,
  setPreviousScratchDir,
  unregisterScratchRoot,
} from "@choco-pi/shared/scratch-path";
import { createAgentMessageTool } from "../agent-message.ts";
import { registerChildSessionId, unregisterChildSessionId } from "../child-context.ts";
import { reconcileChildDaybreak } from "../daybreak-bridge.ts";
import { reconcileChildFastMode } from "../fast-mode-bridge.ts";
import type { createNestedSubagentTools } from "../nested-tools.ts";
import { parentModelRuntime } from "../parent-model-runtime.ts";
import { createScopedSubagentTreeTool } from "../subagent-tree.ts";
import type { AgentConfig, SubagentType, ThinkingLevel } from "../types.ts";
import { isString } from "../value-guards.ts";
import {
  SUBAGENT_SCRATCH_ENTRY,
  SUBAGENT_SESSION_MARKER,
  type LoadedChildContext,
  type RunOptions,
} from "./contracts.ts";
import {
  installExtensionToolScope,
  observedChildToolSurface,
  READ_ONLY_DENIED_TOOL_NAMES,
  restrictSessionToolScope,
  sameToolGuidance,
  withLiveSystemPrompt,
} from "./tool-scoping.ts";
import { getRememberAgents } from "./turn-limit.ts";

export interface ChildModelChoice {
  model: Model<Api> | undefined;
  thinkingLevel: ThinkingLevel | undefined;
}

export interface ChildToolGateNames {
  disallowedSet: Set<string> | undefined;
  nestedToolNames: Set<string>;
  alwaysToolNames: Set<string>;
}

function resolveDefaultModel(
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

export function resolveChildModel(
  ctx: ExtensionContext,
  options: RunOptions,
  agentConfig: AgentConfig | undefined,
): ChildModelChoice {
  const fork = options.mainSessionFork;
  if (fork) return { model: fork.model, thinkingLevel: fork.thinkingLevel };
  const locked = agentConfig?.modelLocked === true;
  const thinkingLevel = locked
    ? agentConfig?.thinking
    : (options.thinkingLevel ?? agentConfig?.thinking);
  if (!locked && options.model) return { model: options.model, thinkingLevel };
  return {
    model: resolveDefaultModel(ctx.model, ctx.modelRegistry, agentConfig?.model),
    thinkingLevel,
  };
}

export function disallowedToolSet(loaded: LoadedChildContext): Set<string> | undefined {
  const disallowedNames = [
    ...(loaded.agentConfig?.disallowedTools ?? []),
    ...(loaded.fileReadOnly ? READ_ONLY_DENIED_TOOL_NAMES : []),
  ];
  return disallowedNames.length > 0 ? new Set(disallowedNames) : undefined;
}

export function createMessagingTools(options: RunOptions) {
  const runtime = options.nestedRuntime;
  if (!runtime) return [];
  return [
    createAgentMessageTool({
      manager: runtime.manager,
      pi: options.pi,
      senderAgentId: runtime.parentAgentId,
    }),
    createScopedSubagentTreeTool({
      manager: runtime.manager,
      agentId: runtime.parentAgentId,
    }),
  ];
}

export function nestedToolsRequest(
  options: RunOptions,
  loaded: LoadedChildContext,
): Parameters<typeof createNestedSubagentTools>[0] | undefined {
  const runtime = options.nestedRuntime;
  if (!runtime || runtime.depth >= loaded.effectiveMaxDepth) return undefined;
  const allowedSubagents = loaded.agentConfig?.allowedSubagents;
  if (!allowedSubagents || options.isolated || options.readOnly) return undefined;
  return {
    manager: runtime.manager,
    pi: options.pi,
    parentAgentId: runtime.parentAgentId,
    depth: runtime.depth,
    maxSubagentDepth: loaded.effectiveMaxDepth,
    allowedSubagents,
    configCwd: loaded.configCwd,
  };
}

function resolveConfiguredSessionDir(
  sessionDir: string | undefined,
  cwd: string,
): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/"))
    return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

export function openChildSessionManager(
  ctx: ExtensionContext,
  options: RunOptions,
  loaded: LoadedChildContext,
  settingsManager: SettingsManager,
): SessionManager {
  const { agentConfig, effectiveCwd } = loaded;
  const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
  const defaultSessionDir =
    process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
  const persistSession = agentConfig?.persistSession ?? getRememberAgents();
  if (options.mainSessionFork) return options.mainSessionFork.sessionManager;
  if (options.resumeSessionFile) {
    return SessionManager.open(
      options.resumeSessionFile,
      configuredSessionDir ?? defaultSessionDir ?? dirname(resolve(options.resumeSessionFile)),
    );
  }
  if (!persistSession) return SessionManager.inMemory(effectiveCwd);
  return SessionManager.create(effectiveCwd, configuredSessionDir ?? defaultSessionDir, {
    parentSession: ctx.sessionManager?.getSessionFile?.(),
  });
}

export function childSessionOptions(
  ctx: ExtensionContext,
  loaded: LoadedChildContext,
  parts: Pick<
    CreateAgentSessionOptions,
    "sessionManager" | "settingsManager" | "model" | "tools" | "customTools" | "excludeTools"
  > & { thinkingLevel: ThinkingLevel | undefined },
): CreateAgentSessionOptions {
  const modelRuntime = parentModelRuntime(ctx.modelRegistry);
  const sessionOpts: CreateAgentSessionOptions = {
    cwd: loaded.effectiveCwd,
    agentDir: loaded.agentDir,
    sessionManager: parts.sessionManager,
    settingsManager: parts.settingsManager,
    ...(modelRuntime !== undefined && { modelRuntime }),
    model: parts.model,
    tools: parts.tools,
    customTools: parts.customTools,
    resourceLoader: withLiveSystemPrompt(loaded.loader, loaded.getSystemPrompt),
  };
  if (parts.excludeTools) sessionOpts.excludeTools = parts.excludeTools;
  if (parts.thinkingLevel) sessionOpts.thinkingLevel = parts.thinkingLevel;
  return sessionOpts;
}

export function registerChildSession(
  session: AgentSession,
  childSessionId: string,
  loaded: LoadedChildContext,
): void {
  registerChildSessionId(childSessionId);
  if (loaded.parentSessionId) {
    registerScratchRoot(childSessionId, scratchRootFor(loaded.parentSessionId));
  }
  loaded.childCompaction?.bindSession(session);
}

export function labelChildSession(
  ctx: ExtensionContext,
  session: AgentSession,
  type: SubagentType,
  options: RunOptions,
  agentConfig: AgentConfig | undefined,
): void {
  const baseSessionName = agentConfig?.name ?? type;
  session.setSessionName(
    options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName,
  );
  if (options.resumeSessionFile) return;
  session.sessionManager.appendCustomEntry(SUBAGENT_SESSION_MARKER, {
    schemaVersion: 1,
    agentId: options.agentId ?? null,
    agentType: type,
    parentSessionId: ctx.sessionManager?.getSessionId?.() ?? null,
    ...(options.rootSessionId !== undefined && { rootSessionId: options.rootSessionId }),
  });
}

function recordedScratchDir(session: AgentSession): string | undefined {
  const recorded = session.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === SUBAGENT_SCRATCH_ENTRY);
  const recordedData = recorded?.type === "custom" ? recorded.data : undefined;
  return isRuntimeRecord(recordedData) && isString(recordedData.scratchDir)
    ? recordedData.scratchDir
    : undefined;
}

export function reconcileScratchDir(
  session: AgentSession,
  childSessionId: string,
  scratchDir: string | undefined,
): string | undefined {
  if (!scratchDir) return undefined;
  const previous = recordedScratchDir(session);
  if (previous === scratchDir) return undefined;
  const notice = previous ? scratchChangedNotice(previous, scratchDir) : undefined;
  if (previous) setPreviousScratchDir(childSessionId, previous);
  session.sessionManager.appendCustomEntry(SUBAGENT_SCRATCH_ENTRY, { scratchDir });
  return notice;
}

const PI_DEFAULT_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write"];

export function activateStartingTools(
  session: AgentSession,
  settingsManager: SettingsManager,
): void {
  const active = session.getActiveToolNames();
  const startingTools = settingsManager.getDefaultTools() ?? PI_DEFAULT_TOOL_NAMES;
  const missing = startingTools.filter((name) => !active.includes(name));
  if (missing.length > 0) session.setActiveToolsByName([...active, ...missing]);
}

export function inactiveToolNames(session: AgentSession): Set<string> {
  const activeBeforeBind = new Set(session.getActiveToolNames());
  return new Set(
    session
      .getAllTools()
      .map((tool) => tool.name)
      .filter((name) => !activeBeforeBind.has(name)),
  );
}

export async function bindChildExtensions(
  session: AgentSession,
  childSessionId: string,
  options: RunOptions,
  loaded: LoadedChildContext,
): Promise<void> {
  try {
    await session.bindExtensions({
      onError: (err) => {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:${err.extensionPath}`,
        });
      },
    });
  } catch (error) {
    unregisterChildSessionId(childSessionId);
    unregisterScratchRoot(childSessionId);
    loaded.childCompaction?.dispose();
    throw error;
  }
}

export function reconcileChildRuntimeToggles(session: AgentSession, options: RunOptions): void {
  if (!options.nestedRuntime || !options.agentId) return;
  reconcileChildFastMode(session.sessionManager.getSessionId(), {
    id: options.agentId,
    manager: options.nestedRuntime.manager,
  });
  reconcileChildDaybreak(session.sessionManager.getSessionId(), {
    id: options.agentId,
    manager: options.nestedRuntime.manager,
  });
}

export function applyChildToolScope(
  session: AgentSession,
  loaded: LoadedChildContext,
  gate: ChildToolGateNames,
  inactiveBeforeBind: Set<string>,
): void {
  if (loaded.noExtensions) return;
  const isReachable = installExtensionToolScope(session, {
    loader: loaded.loader,
    toolNames: loaded.toolNames,
    disallowedSet: gate.disallowedSet,
    extNames: loaded.extNames,
    narrowing: loaded.narrowing,
    nestedToolNames: gate.nestedToolNames,
    alwaysToolNames: gate.alwaysToolNames,
    searchLoaded: loaded.childToolScope.searchLoaded,
    inactiveBeforeBind,
  });
  loaded.childToolScope.isReachable = isReachable;
  restrictSessionToolScope(session.sessionManager, isReachable);
}

export function refreshObservedToolGuidance(
  session: AgentSession,
  options: RunOptions,
  loaded: LoadedChildContext,
): void {
  if (options.mainSessionFork) return;
  const observed = observedChildToolSurface(session, loaded.childToolScope.isReachable);
  if (sameToolGuidance(loaded.toolSurface, observed)) return;
  loaded.setSystemPrompt(loaded.composePrompt(observed));
  session.setActiveToolsByName(session.getActiveToolNames());
}
