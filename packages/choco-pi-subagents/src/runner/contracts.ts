import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  DefaultResourceLoader,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { createChildCompactionBridge } from "../child-compaction-bridge.ts";
import type { DaybreakSnapshot } from "../daybreak-bridge.ts";
import type { FastModeSnapshot } from "../fast-mode-bridge.ts";
import type { AssistantUsage } from "./result-collection.ts";
import type { NestedAgentManager } from "../nested-tools.ts";
import type { AgentIdentityAnchor, ToolSurface } from "../prompts.ts";
import type { AgentConfig, ThinkingLevel } from "../types.ts";
import type { ChildToolScopeSlot } from "./tool-scoping.ts";
import type { MainSessionFork } from "./main-session-fork.ts";

export const SUBAGENT_SESSION_MARKER = "choco-pi:subagent";
export const SUBAGENT_SCRATCH_ENTRY = "choco-pi:scratch";

export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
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
