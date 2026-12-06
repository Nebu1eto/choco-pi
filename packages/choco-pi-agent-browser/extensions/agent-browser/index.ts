import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  AgentToolResult,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  getSearchScope,
  hasCanonicalSearch,
  type SearchAdapterContext,
} from "../../../choco-pi-web-search/index.ts";

import {
  canRegisterWebSearchTool,
  loadAgentBrowserConfig,
  type AgentBrowserConfigState,
} from "./lib/config.ts";
import { AGENT_BROWSER_HOST_PARAMS } from "./lib/input-modes/params.ts";
import {
  AgentBrowserResultComponent,
  formatAgentBrowserRenderCall,
  formatAgentBrowserRenderResult,
} from "./lib/pi-tool-rendering.ts";
import { buildToolPromptGuidelines } from "./lib/playbook.ts";
import { ToolCallAdmissionGate } from "./lib/tool-call-admission.ts";
import { registerAgentBrowserSearchAdapters } from "./lib/web-search-backend-registration.ts";
import { createDeferredAgentBrowserWebSearchTool } from "./lib/web-search-registration.ts";

type AgentBrowserTool = ToolDefinition<typeof AGENT_BROWSER_HOST_PARAMS>;
type Awaitable<Value> = Value | Promise<Value>;

const sessionStartByExtension = new WeakMap<
  ExtensionAPI,
  (event: SessionStartEvent, ctx: ExtensionContext) => Promise<void>
>();
const beforeAgentStartByExtension = new WeakMap<
  ExtensionAPI,
  (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => Promise<BeforeAgentStartEventResult | void>
>();

type DeferredToolResultEventResult = {
  content?: AgentToolResult<unknown>["content"];
  details?: unknown;
  isError?: boolean;
  usage?: ToolResultEvent["usage"];
};

interface RuntimeHandlers {
  before_agent_start?: (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => Awaitable<BeforeAgentStartEventResult | void>;
  session_shutdown?: (event: SessionShutdownEvent, ctx: ExtensionContext) => Awaitable<void>;
  session_start?: (event: SessionStartEvent, ctx: ExtensionContext) => Awaitable<void>;
  session_tree?: (event: SessionTreeEvent, ctx: ExtensionContext) => Awaitable<void>;
  tool_call?: (
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ) => Awaitable<ToolCallEventResult | void>;
  tool_result?: (
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ) => Awaitable<DeferredToolResultEventResult | void>;
}

type RuntimeEventName = keyof RuntimeHandlers;

const RUNTIME_EVENT_NAMES = [
  "session_start",
  "session_tree",
  "session_shutdown",
  "before_agent_start",
  "tool_call",
  "tool_result",
] as const satisfies readonly RuntimeEventName[];

interface CapturedRuntime {
  handlers: RuntimeHandlers;
  tool: ToolDefinition;
}

interface RuntimeRegistrationCollector {
  on: <Name extends RuntimeEventName>(
    eventName: Name,
    handler: NonNullable<RuntimeHandlers[Name]>,
  ) => void;
  registerTool: (candidate: ToolDefinition) => void;
}

interface InstalledDocsPaths {
  readmePath: string;
}

function getInstalledDocsPaths(): InstalledDocsPaths {
  const packageRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  return { readmePath: join(packageRoot, "README.md") };
}

function hasArgvFlag(argv: readonly string[], longFlag: string, shortFlag: string): boolean {
  return argv.includes(longFlag) || argv.includes(shortFlag);
}

function shouldIncludeProjectConfig(
  ctx: { isProjectTrusted?: () => boolean } | undefined,
  argv: readonly string[] = process.argv,
): boolean {
  if (hasArgvFlag(argv, "--no-approve", "-na")) return false;
  return ctx?.isProjectTrusted?.() ?? true;
}

function isExtensionApiMember(
  api: ExtensionAPI,
  property: string | symbol,
): property is keyof ExtensionAPI {
  return property in api;
}

function createRuntimeRegistrationProxy(
  pi: ExtensionAPI,
  collector: RuntimeRegistrationCollector,
): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property) {
      if (property === "on") return collector.on;
      if (property === "registerTool") return collector.registerTool;
      return isExtensionApiMember(target, property) ? target[property] : undefined;
    },
  });
}

async function captureRuntime(pi: ExtensionAPI): Promise<CapturedRuntime> {
  const handlers: RuntimeHandlers = {};
  let tool: ToolDefinition | undefined;
  const runtimePi = createRuntimeRegistrationProxy(pi, {
    on: (eventName, handler) => {
      handlers[eventName] = handler;
    },
    registerTool: (candidate) => {
      if (candidate.name === "agent_browser") tool = candidate;
    },
  });
  const runtimeExtension = await import("./lib/runtime-extension.ts");
  await runtimeExtension.default(runtimePi);
  if (!tool) throw new Error("agent_browser runtime did not register its tool implementation.");
  for (const eventName of RUNTIME_EVENT_NAMES) {
    if (!handlers[eventName])
      throw new Error(`agent_browser runtime did not register its ${eventName} handler.`);
  }
  return { handlers, tool };
}

async function requireRuntimeHandler<Name extends RuntimeEventName>(
  runtimePromise: Promise<CapturedRuntime>,
  eventName: Name,
): Promise<NonNullable<RuntimeHandlers[Name]>> {
  const runtime = await runtimePromise;
  const handler = runtime.handlers[eventName];
  if (!handler) throw new Error(`agent_browser runtime handler ${eventName} is unavailable.`);
  return handler;
}

function registerRuntimeEventProxies(
  pi: ExtensionAPI,
  getRuntime: () => Promise<CapturedRuntime>,
): void {
  rememberAgentBrowserReplays(pi, getRuntime);
  pi.on("session_start", async (event, ctx) => {
    await (
      await requireRuntimeHandler(getRuntime(), "session_start")
    )(event, ctx);
  });
  pi.on("session_tree", async (event, ctx) => {
    await (
      await requireRuntimeHandler(getRuntime(), "session_tree")
    )(event, ctx);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    await (
      await requireRuntimeHandler(getRuntime(), "session_shutdown")
    )(event, ctx);
  });
  pi.on("before_agent_start", async (event, ctx) =>
    (await requireRuntimeHandler(getRuntime(), "before_agent_start"))(event, ctx),
  );
  pi.on("tool_call", async (event, ctx) =>
    (await requireRuntimeHandler(getRuntime(), "tool_call"))(event, ctx),
  );
  pi.on("tool_result", async (event, ctx) =>
    (await requireRuntimeHandler(getRuntime(), "tool_result"))(event, ctx),
  );
}

function rememberAgentBrowserReplays(
  pi: ExtensionAPI,
  getRuntime: () => Promise<CapturedRuntime>,
): void {
  sessionStartByExtension.set(pi, async (event, ctx) => {
    const runtime = await getRuntime();
    await runtime.handlers.session_start?.(event, ctx);
  });
  beforeAgentStartByExtension.set(pi, async (event, ctx) => {
    const runtime = await getRuntime();
    return runtime.handlers.before_agent_start?.(event, ctx);
  });
}

export interface AgentBrowserExtensionOptions {
  initialConfigState: AgentBrowserConfigState;
  loadSearchConfigState?: (context: SearchAdapterContext) => Promise<AgentBrowserConfigState>;
}

function registerResolvedAgentBrowserExtension(
  pi: ExtensionAPI,
  options: AgentBrowserExtensionOptions,
  searchScope = getSearchScope(pi.events),
): void {
  const integratedWebSearch = hasCanonicalSearch(searchScope);
  registerAgentBrowserSearchAdapters(searchScope, {
    async loadConfigState(context) {
      if (options.loadSearchConfigState) return options.loadSearchConfigState(context);
      const cwd = context.context?.cwd ?? process.cwd();
      const includeProjectConfig = shouldIncludeProjectConfig(context.context);
      return loadAgentBrowserConfig({ cwd, includeProjectConfig });
    },
  });
  const agentBrowserConfig = options.initialConfigState;
  const webSearchToolAvailable = canRegisterWebSearchTool(agentBrowserConfig);
  const toolPromptGuidelines = buildToolPromptGuidelines({
    browserDefaultProfile: agentBrowserConfig.trustedBrowserDefaultProfile,
    browserExecutablePath: agentBrowserConfig.trustedBrowserExecutablePath,
    integratedWebSearch,
    includeWebSearch: webSearchToolAvailable,
    docs: getInstalledDocsPaths(),
  });
  let runtimePromise: Promise<CapturedRuntime> | undefined;
  const getRuntime = (): Promise<CapturedRuntime> => {
    runtimePromise ??= captureRuntime(pi);
    return runtimePromise;
  };
  const toolCallAdmissions = new ToolCallAdmissionGate();

  registerRuntimeEventProxies(pi, getRuntime);

  const agentBrowserTool = {
    name: "agent_browser",
    label: "Agent Browser",
    description:
      "Automate browser navigation, interaction, extraction, screenshots, QA, and supported Electron apps.",
    promptSnippet: "Automate browser navigation, interaction, extraction, and screenshots.",
    promptGuidelines: toolPromptGuidelines,
    parameters: AGENT_BROWSER_HOST_PARAMS,
    renderCall(args, theme, context) {
      const text =
        context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      text.setText(formatAgentBrowserRenderCall(args, theme, context.expanded));
      return text;
    },
    renderResult(result, options, theme, context) {
      const component =
        context.lastComponent instanceof AgentBrowserResultComponent
          ? context.lastComponent
          : new AgentBrowserResultComponent();
      component.setState(
        formatAgentBrowserRenderResult(result, options, theme, context.isError),
        options.expanded,
        theme,
      );
      return component;
    },
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return toolCallAdmissions.run(async () => {
        const runtime = await getRuntime();
        return runtime.tool.execute(toolCallId, params, signal, onUpdate, ctx);
      });
    },
  } satisfies AgentBrowserTool;
  pi.registerTool(agentBrowserTool);

  if (webSearchToolAvailable && !integratedWebSearch) {
    pi.registerTool(
      createDeferredAgentBrowserWebSearchTool(agentBrowserConfig, {
        loadConfigState(ctx) {
          const cwd = ctx.cwd;
          const includeProjectConfig = shouldIncludeProjectConfig(ctx);
          return loadAgentBrowserConfig({
            cwd,
            includeProjectConfig,
          });
        },
      }),
    );
  }
}

export function registerAgentBrowserExtension(
  pi: ExtensionAPI,
  options: AgentBrowserExtensionOptions,
): void {
  registerResolvedAgentBrowserExtension(pi, options);
}

export default async function agentBrowserExtension(pi: ExtensionAPI): Promise<void> {
  const eventBusOwner = pi.events;
  const searchScopeOwner = getSearchScope(eventBusOwner);
  const cwd = process.cwd();
  const initialConfigState = await loadAgentBrowserConfig({
    cwd,
    includeProjectConfig: false,
  });
  if (pi.events !== eventBusOwner || getSearchScope(eventBusOwner) !== searchScopeOwner) {
    throw new Error("agent_browser extension scope changed while loading configuration.");
  }
  registerResolvedAgentBrowserExtension(pi, { initialConfigState }, searchScopeOwner);
}

export async function replayAgentBrowserSessionStart(
  pi: ExtensionAPI,
  event: SessionStartEvent,
  ctx: ExtensionContext,
): Promise<void> {
  await sessionStartByExtension.get(pi)?.(event, ctx);
}

export async function replayAgentBrowserBeforeAgentStart(
  pi: ExtensionAPI,
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | void> {
  return beforeAgentStartByExtension.get(pi)?.(event, ctx);
}
