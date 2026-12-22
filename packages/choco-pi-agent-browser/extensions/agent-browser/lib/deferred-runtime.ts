import type {
  AgentToolResult,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionContext,
  SessionEntry,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import { looksLikeDirectAgentBrowserBash } from "./bash-guard.ts";
import { hasRuntimeType } from "./parsing.ts";
import { getLatestUserPrompt, shouldAppendBrowserSystemPrompt } from "./prompt-policy.ts";

type Awaitable<Value> = Value | Promise<Value>;

type DeferredToolResultEventResult = {
  content?: AgentToolResult<unknown>["content"];
  details?: unknown;
  isError?: boolean;
  usage?: ToolResultEvent["usage"];
};

export interface RuntimeHandlers {
  before_agent_start: (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => Awaitable<BeforeAgentStartEventResult | void>;
  session_shutdown: (event: SessionShutdownEvent, ctx: ExtensionContext) => Awaitable<void>;
  session_start: (event: SessionStartEvent, ctx: ExtensionContext) => Awaitable<void>;
  session_tree: (event: SessionTreeEvent, ctx: ExtensionContext) => Awaitable<void>;
  tool_call: (event: ToolCallEvent, ctx: ExtensionContext) => Awaitable<ToolCallEventResult | void>;
  tool_result: (
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ) => Awaitable<DeferredToolResultEventResult | void>;
}

export interface CapturedRuntime {
  handlers: RuntimeHandlers;
  tool: ToolDefinition;
}

export interface DeferredRuntime {
  handlers: RuntimeHandlers;
  ready: (ctx: ExtensionContext) => Promise<CapturedRuntime>;
}

const BROWSER_ENTRY_TYPE_PREFIX = "agent-browser-";

function isBrowserEntry(entry: SessionEntry): boolean {
  if (entry.type === "custom") return entry.customType.startsWith(BROWSER_ENTRY_TYPE_PREFIX);
  if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
  return entry.message.toolName === "agent_browser";
}

function branchUsesBrowser(ctx: ExtensionContext): boolean {
  return ctx.sessionManager.getBranch().some((entry) => isBrowserEntry(entry));
}

function mentionsBrowser(event: BeforeAgentStartEvent, ctx: ExtensionContext): boolean {
  const prompt =
    event.messageType === "user"
      ? event.prompt
      : getLatestUserPrompt(ctx.sessionManager.getBranch());
  return shouldAppendBrowserSystemPrompt(prompt);
}

function runsBrowserInShell(event: ToolCallEvent): boolean {
  if (event.toolName !== "bash") return false;
  const { command } = event.input;
  return hasRuntimeType(command, "string") && looksLikeDirectAgentBrowserBash(command);
}

export function createDeferredRuntime(capture: () => Promise<CapturedRuntime>): DeferredRuntime {
  let runtime: Promise<CapturedRuntime> | undefined;
  let skippedStart: SessionStartEvent | undefined;
  let replayedStart: Promise<void> | undefined;

  const load = (): Promise<CapturedRuntime> => {
    runtime ??= capture();
    return runtime;
  };
  const replayStart = async (event: SessionStartEvent, ctx: ExtensionContext): Promise<void> => {
    try {
      const { handlers } = await load();
      await handlers.session_start(event, ctx);
    } catch (error) {
      skippedStart ??= event;
      throw error;
    }
  };
  const ready = async (ctx: ExtensionContext): Promise<CapturedRuntime> => {
    if (skippedStart) {
      const event = skippedStart;
      skippedStart = undefined;
      replayedStart = replayStart(event, ctx);
    }
    await replayedStart;
    return load();
  };

  const handlers: RuntimeHandlers = {
    async session_start(event, ctx) {
      replayedStart = undefined;
      skippedStart = undefined;
      if (!runtime && !branchUsesBrowser(ctx)) {
        skippedStart = event;
        return;
      }
      await (await load()).handlers.session_start(event, ctx);
    },
    async session_tree(event, ctx) {
      if (runtime) await (await ready(ctx)).handlers.session_tree(event, ctx);
      else if (branchUsesBrowser(ctx)) await ready(ctx);
    },
    async session_shutdown(event, ctx) {
      skippedStart = undefined;
      if (runtime) await (await runtime).handlers.session_shutdown(event, ctx);
    },
    async before_agent_start(event, ctx) {
      if (!runtime && !mentionsBrowser(event, ctx)) return undefined;
      return (await ready(ctx)).handlers.before_agent_start(event, ctx);
    },
    async tool_call(event, ctx) {
      if (!runtime && !runsBrowserInShell(event)) return undefined;
      return (await ready(ctx)).handlers.tool_call(event, ctx);
    },
    async tool_result(event, ctx) {
      if (event.toolName !== "agent_browser") return undefined;
      return (await ready(ctx)).handlers.tool_result(event, ctx);
    },
  };
  return { handlers, ready };
}
