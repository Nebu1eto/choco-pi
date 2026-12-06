import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  ensureDeferredStartup,
  registerDeferredLoader,
  scheduleDeferredStartup,
} from "../../packages/choco-pi-shared/src/deferred-startup.ts";
import {
  isFunction,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "../../packages/choco-pi-shared/src/runtime-values.ts";

const ENTRY_SPECIFIERS = [
  "./anthropic-entitlement.ts",
  "./anthropic-error-tool-results.ts",
  "./apex-provider.ts",
  "./autocomplete-anywhere.ts",
  "./cache-probe.ts",
  "./cache-retention.ts",
  "./choco-pi-lsp-visibility.ts",
  "./clipboard-osc52.ts",
  "./command-filter.ts",
  "./diagram-policy.ts",
  "./diff/index.ts",
  "./exec-session-guidance.ts",
  "./file-checkpoints.ts",
  "./harness-check.ts",
  "./host-bridge.ts",
  "./mermaid-fallback.ts",
  "./mistral-compat.ts",
  "./model-context-cap.ts",
  "./model-controls.ts",
  "./mouse-escape-guard.ts",
  "./multiplexer-images.ts",
  "./prompt-editor.ts",
  "./provider-usage.ts",
  "./review/index.ts",
  "./runtime-agent-preferences.ts",
  "./runtime-model-prompt.ts",
  "./runtime-writing-prompt.ts",
  "./scratch-env.ts",
  "./session-aliases.ts",
  "./session-auto-name.ts",
  "./session-bridge.ts",
  "./stable-system-prompt.ts",
  "./stats.ts",
  "./status-commands.ts",
  "./stop-control.ts",
  "./task-lineage.ts",
  "./tool-search.ts",
  "./usage-limit-policy.ts",
  "./verdict-block-render.ts",
  "./xai-images.ts",
  "./xai-search.ts",
] as const;

const COMMANDS = [
  ["apex-refresh", "Refresh Apex models"],
  ["checkpoint", "Checkpoint the session files"],
  ["clear", "Start a new session"],
  ["daybreak", "Toggle daybreak"],
  ["delete", "Delete the current session"],
  ["diff", "Show the current diff"],
  ["effort", "Set thinking effort"],
  ["exit", "Exit"],
  ["fast", "Toggle fast mode"],
  ["host-bridge", "Host bridge controls"],
  ["pref", "Show preferences"],
  ["preferences", "Show preferences"],
  ["quota", "Show provider quota"],
  ["resume-work", "Resume stopped work"],
  ["review-assist", "Review the current changes"],
  ["rewind", "Rewind to an earlier turn"],
  ["session-new", "Create a session"],
  ["session-read", "Read a session"],
  ["session-send", "Send to a session"],
  ["session-wait", "Wait for a session"],
  ["sessions", "List sessions"],
  ["stats", "Show session stats"],
  ["status", "Show status"],
  ["stop", "Stop background work"],
  ["usage", "Show provider usage"],
] as const;

type SavedSession = { event: SessionStartEvent; ctx: ExtensionContext };

type AgentStartHandler = (
  event: BeforeAgentStartEvent | SessionStartEvent,
  ctx: ExtensionContext,
) =>
  | Promise<BeforeAgentStartEventResult | undefined>
  | BeforeAgentStartEventResult
  | undefined
  | void;

function registerCommandStub(pi: ExtensionAPI, name: string, description: string): void {
  let forwarding = false;
  pi.registerCommand(name, {
    description,
    handler: async (args: string) => {
      if (forwarding) return;
      await ensureDeferredStartup();
      forwarding = true;
      try {
        const text = args.length > 0 ? "/" + name + " " + args : "/" + name;
        pi.sendUserMessage(text, { expandPromptTemplates: true });
      } finally {
        forwarding = false;
      }
    },
  });
}

function readMember(target: ExtensionAPI, property: PropertyKey): RuntimeValue {
  const own = Object.getOwnPropertyDescriptor(target, property);
  const prototype: unknown = Object.getPrototypeOf(target);
  const inherited = isRuntimeRecord(prototype)
    ? Object.getOwnPropertyDescriptor(prototype, property)
    : undefined;
  const value: unknown = own ? own.value : inherited?.value;
  if (isFunction(value) || isRuntimeRecord(value) || value === null || value === undefined)
    return value;
  return undefined;
}

function hostOn(pi: ExtensionAPI): (event: string, handler: AgentStartHandler) => void {
  const register = readMember(pi, "on");
  if (!isFunction(register)) throw new Error("Deferred profile host has no on()");
  return (event, handler) => {
    register.call(pi, event, handler);
  };
}

function trackEntry(
  pi: ExtensionAPI,
  saved: SavedSession | undefined,
  sessionWaits: Promise<unknown>[],
  agentStartHandlers: AgentStartHandler[],
): ExtensionAPI {
  const register = hostOn(pi);
  return new Proxy(pi, {
    get(target, property) {
      if (property === "on") {
        return (event: string, handler: AgentStartHandler) => {
          register(event, handler);
          if (event === "session_start" && saved) {
            sessionWaits.push(Promise.resolve(handler(saved.event, saved.ctx)));
          }
          if (event === "before_agent_start") agentStartHandlers.push(handler);
        };
      }
      const value = readMember(target, property);
      return isFunction(value) ? value.bind(target) : value;
    },
  });
}

async function loadDeferredProfile(
  pi: ExtensionAPI,
  saved: SavedSession | undefined,
): Promise<AgentStartHandler[]> {
  const sessionWaits: Promise<unknown>[] = [];
  const agentStartHandlers: AgentStartHandler[] = [];
  const tracked = trackEntry(pi, saved, sessionWaits, agentStartHandlers);
  for (const specifier of ENTRY_SPECIFIERS) {
    const loaded: unknown = await import(specifier);
    if (!isRuntimeRecord(loaded) || !isFunction(loaded.default)) continue;
    const started = loaded.default(tracked);
    if (started instanceof Promise) await started;
  }
  await Promise.all(sessionWaits);
  return agentStartHandlers;
}

async function replayAgentStart(
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
  handlers: readonly AgentStartHandler[],
): Promise<BeforeAgentStartEventResult | undefined> {
  let systemPrompt: string | undefined;
  for (const handler of handlers) {
    const nextEvent: BeforeAgentStartEvent = {
      ...event,
      get systemPrompt() {
        return systemPrompt ?? event.systemPrompt;
      },
    };
    const result = await handler(nextEvent, ctx);
    if (!isRuntimeRecord(result) || !("systemPrompt" in result) || !isString(result.systemPrompt)) {
      continue;
    }
    systemPrompt = result.systemPrompt;
  }
  if (systemPrompt === undefined) return undefined;
  return { systemPrompt };
}

export default function deferredProfile(pi: ExtensionAPI): void {
  let saved: SavedSession | undefined;
  let ready = false;
  let replayedEarly = false;
  let agentStartHandlers: AgentStartHandler[] = [];
  registerDeferredLoader(async () => {
    agentStartHandlers = await loadDeferredProfile(pi, saved);
    ready = true;
  });
  for (const [name, description] of COMMANDS) registerCommandStub(pi, name, description);
  pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = { event, ctx };
    scheduleDeferredStartup();
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensureDeferredStartup());
  pi.on("before_agent_start", async (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
    const alreadyReady = ready;
    await ensureDeferredStartup();
    if (alreadyReady || replayedEarly) return undefined;
    replayedEarly = true;
    return replayAgentStart(event, ctx, agentStartHandlers);
  });
  pi.on("session_before_compact", () => ensureDeferredStartup());
}
