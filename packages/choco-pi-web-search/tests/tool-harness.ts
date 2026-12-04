import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createEventBus,
  createExtensionRuntime,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  Theme,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionActions,
  type ExtensionContextActions,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { loadExtensionFromFactory } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";

export interface ToolHarness {
  tool(name: string): ToolDefinition;
  context(): ReturnType<ExtensionRunner["createToolContext"]>;
  appendedEntries: string[];
  appendedPayloads: string[];
  sessionManager: SessionManager;
  runCommand(name: string, choices: CommandChoice[]): Promise<CommandTranscript>;
}

export type CommandChoice = (options: string[]) => string | undefined;

export interface CleanupScope {
  after(cleanup: () => Promise<void>): void;
}

export interface CommandTranscript {
  prompts: string[];
  notices: string[];
}

function coreActions(
  manager: SessionManager,
  appendedEntries: string[],
  appendedPayloads: string[],
): ExtensionActions {
  return {
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
    appendEntry: (customType, data) => {
      appendedEntries.push(customType);
      appendedPayloads.push(JSON.stringify({ customType, data }));
    },
    appendUsage: ({ kind, provider, model, usage, note }) => {
      manager.appendUsage(kind, provider, model, usage, note);
    },
    setSessionName: () => undefined,
    getSessionName: () => undefined,
    setLabel: () => undefined,
    getActiveTools: () => [],
    getAllTools: () => [],
    getSettings: () => ({}),
    setActiveTools: () => undefined,
    refreshTools: () => undefined,
    getCommands: () => [],
    setModel: () => Promise.resolve(true),
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => undefined,
  };
}

const CONTEXT_ACTIONS: ExtensionContextActions = {
  getModel: () => undefined,
  getScopedModels: () => [],
  isIdle: () => true,
  isProjectTrusted: () => true,
  getSignal: () => undefined,
  abort: () => undefined,
  hasPendingMessages: () => false,
  shutdown: () => undefined,
  getContextUsage: () => undefined,
  compact: () => undefined,
  getSystemPrompt: () => "tool harness",
};

export async function loadToolHarness(
  scope: CleanupScope,
  register: (pi: ExtensionAPI) => void,
): Promise<ToolHarness> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-tool-harness-"));
  scope.after(() => rm(root, { recursive: true, force: true }));
  const runtime = createExtensionRuntime();
  const extension = await loadExtensionFromFactory(
    register,
    root,
    createEventBus(),
    runtime,
    "<inline:tool-harness>",
  );
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(root, "models.json"),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(root, { id: "tool-harness-session" });
  const runner = new ExtensionRunner(
    [extension],
    runtime,
    root,
    manager,
    new ModelRegistry(modelRuntime),
  );
  const appendedEntries: string[] = [];
  const appendedPayloads: string[] = [];
  runner.bindCore(coreActions(manager, appendedEntries, appendedPayloads), CONTEXT_ACTIONS);
  return {
    appendedEntries,
    appendedPayloads,
    sessionManager: manager,
    tool(name) {
      const registered = extension.tools.get(name);
      assert.ok(registered, `tool ${name} is registered`);
      return registered.definition;
    },
    context: () => runner.createToolContext("tool-harness", undefined),
    async runCommand(name, choices) {
      const transcript: CommandTranscript = { prompts: [], notices: [] };
      const previous = runner.getUIContext();
      runner.setUIContext({
        ...previous,
        select(title, options) {
          transcript.prompts.push([title, ...options].join("\n"));
          return Promise.resolve(choices.shift()?.(options));
        },
        notify(message) {
          transcript.notices.push(message);
        },
      });
      try {
        const command = runner.getCommand(name);
        assert.ok(command, `command ${name} is registered`);
        await command.handler("", runner.createCommandContext());
        return transcript;
      } finally {
        runner.setUIContext(previous);
      }
    },
  };
}

export function taggedTheme(): Theme {
  initTheme("dark", false);
  const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
  const theme: unknown = Object.getOwnPropertyDescriptor(globalThis, themeKey)?.value;
  assert.ok(theme instanceof Theme);
  theme.fg = (color, text) => `<${color}>${text}</${color}>`;
  theme.bold = (text) => `<b>${text}</b>`;
  theme.bg = (color, text) => `[${color}]${text.trimEnd()}`;
  return theme;
}

export function renderedText(component: Component): string {
  return component
    .render(120)
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd();
}

export function toolText(result: AgentToolResult<unknown>): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
    .join("\n");
}

type RenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];
type ToolArgs = Parameters<NonNullable<ToolDefinition["renderCall"]>>[0];

function renderContext(args: ToolArgs, expanded: boolean, isPartial: boolean): RenderContext {
  return {
    args,
    toolCallId: "tool-harness",
    invalidate: () => undefined,
    lastComponent: undefined,
    state: {},
    cwd: "/",
    executionStarted: true,
    argsComplete: true,
    isPartial,
    expanded,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 0,
    keyText: () => "ctrl+o",
    keyHint: (_keybinding, description) => `ctrl+o to ${description}`,
  };
}

export function renderToolResult(
  tool: ToolDefinition,
  theme: Theme,
  result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial?: boolean },
): string {
  assert.ok(tool.renderResult);
  const isPartial = options.isPartial ?? false;
  const context = renderContext({}, options.expanded, isPartial);
  return renderedText(
    tool.renderResult(result, { expanded: options.expanded, isPartial }, theme, context),
  );
}

export function renderToolCall(tool: ToolDefinition, theme: Theme, args: ToolArgs): string {
  assert.ok(tool.renderCall);
  return renderedText(tool.renderCall(args, theme, renderContext(args, false, false)));
}
