import {
  createEventBus,
  createExtensionRuntime,
  DefaultResourceLoader,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  Theme,
  type Extension,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionRuntime,
  type ExtensionToolContext,
  type ExtensionUIContext,
  type KeybindingsManager,
  type RegisteredCommand,
  type ThemeBg,
  type ThemeColor,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { type EditorTheme, type Terminal, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager as AppKeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
type ForkOptions = NonNullable<Parameters<ExtensionCommandContext["fork"]>[1]>;

/** The context Pi passes to a `withSession` callback after a session replacement. */
export type ReplacedSessionContext = Parameters<NonNullable<ForkOptions["withSession"]>>[0];

type ToolCallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

const fixtureModelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsStore: new InMemoryModelsStore(),
  allowModelNetwork: false,
  refreshOnCreate: false,
  modelsPath: null,
});

export function defaultTerminal(): Terminal {
  return {
    start: () => undefined,
    stop: () => undefined,
    drainInput: () => Promise.resolve(),
    write: () => undefined,
    columns: 100,
    rows: 40,
    kittyProtocolActive: false,
    moveBy: () => undefined,
    hideCursor: () => undefined,
    showCursor: () => undefined,
    clearLine: () => undefined,
    clearFromCursor: () => undefined,
    clearScreen: () => undefined,
    setTitle: () => undefined,
    setProgress: () => undefined,
    setProgramStatus: () => undefined,
  };
}

export function makeTerminal(overrides: Partial<Terminal> = {}): Terminal {
  return { ...defaultTerminal(), ...overrides };
}

export function makeTui(terminal: Terminal = defaultTerminal()): TUI {
  return new TuiMainScreen(terminal);
}

export function testKeybindings(): KeybindingsManager {
  return new AppKeybindingsManager();
}

export function testModelRegistry(): ModelRegistry {
  return new ModelRegistry(fixtureModelRuntime);
}

export function testModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api: "anthropic-messages",
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  };
}

/** A real ModelRegistry whose catalog and available models are read from `catalog` on every lookup. */
export class CatalogModelRegistry extends ModelRegistry {
  readonly #catalog: () => readonly Model<Api>[];

  constructor(catalog: () => readonly Model<Api>[]) {
    super(fixtureModelRuntime);
    this.#catalog = catalog;
  }

  override getAll(): Model<Api>[] {
    return [...this.#catalog()];
  }

  override getAvailable(): Model<Api>[] {
    return [...this.#catalog()];
  }

  override find(provider: string, modelId: string): Model<Api> | undefined {
    return this.#catalog().find((model) => model.provider === provider && model.id === modelId);
  }
}

/** A real ModelRegistry whose catalog and available models are exactly the given models. */
export class FixtureModelRegistry extends CatalogModelRegistry {
  constructor(models: readonly Model<Api>[]) {
    super(() => models);
  }
}

export function modelRegistryWith(models: readonly Model<Api>[]): ModelRegistry {
  return new FixtureModelRegistry(models);
}

export function modelRegistryOf(catalog: () => readonly Model<Api>[]): ModelRegistry {
  return new CatalogModelRegistry(catalog);
}

export function testSessionManager(cwd: string = process.cwd()): SessionManager {
  return SessionManager.inMemory(cwd);
}

export function defaultReadonlySessionManager(cwd: string = process.cwd()): ReadonlySessionManager {
  const manager = testSessionManager(cwd);
  return {
    getCwd: manager.getCwd.bind(manager),
    getSessionDir: manager.getSessionDir.bind(manager),
    getSessionId: manager.getSessionId.bind(manager),
    getSessionFile: manager.getSessionFile.bind(manager),
    getLeafId: manager.getLeafId.bind(manager),
    getLeafEntry: manager.getLeafEntry.bind(manager),
    getEntry: manager.getEntry.bind(manager),
    getLabel: manager.getLabel.bind(manager),
    getBranch: manager.getBranch.bind(manager),
    buildContextEntries: manager.buildContextEntries.bind(manager),
    buildSessionProjection: manager.buildSessionProjection.bind(manager),
    getHeader: manager.getHeader.bind(manager),
    getEntries: manager.getEntries.bind(manager),
    getTree: manager.getTree.bind(manager),
    getSessionName: manager.getSessionName.bind(manager),
  };
}

export function makeReadonlySessionManager(
  overrides: Partial<ReadonlySessionManager> = {},
): ReadonlySessionManager {
  return { ...defaultReadonlySessionManager(), ...overrides };
}

function hostRunner(): ExtensionRunner {
  return new ExtensionRunner(
    [],
    createExtensionRuntime(),
    process.cwd(),
    testSessionManager(),
    testModelRegistry(),
  );
}

/** Pi's real dark theme. Initializes Pi's process-wide theme on first use. */
export function testTheme(): Theme {
  initTheme("dark", false);
  return hostRunner().getUIContext().theme;
}

export const PLAIN_FOREGROUND = {
  accent: "",
  border: "",
  borderAccent: "",
  borderMuted: "",
  success: "",
  error: "",
  warning: "",
  muted: "",
  dim: "",
  text: "",
  thinkingText: "",
  scrollbarTrack: "",
  scrollbarThumb: "",
  searchMatchText: "",
  userMessageText: "",
  customMessageText: "",
  customMessageLabel: "",
  toolTitle: "",
  toolOutput: "",
  mdHeading: "",
  mdLink: "",
  mdLinkUrl: "",
  mdCode: "",
  mdCodeBlock: "",
  mdCodeBlockBorder: "",
  mdQuote: "",
  mdQuoteBorder: "",
  mdHr: "",
  mdListBullet: "",
  toolDiffAdded: "",
  toolDiffRemoved: "",
  toolDiffContext: "",
  syntaxComment: "",
  syntaxKeyword: "",
  syntaxFunction: "",
  syntaxVariable: "",
  syntaxString: "",
  syntaxNumber: "",
  syntaxType: "",
  syntaxOperator: "",
  syntaxPunctuation: "",
  thinkingOff: "",
  thinkingMinimal: "",
  thinkingLow: "",
  thinkingMedium: "",
  thinkingHigh: "",
  thinkingXhigh: "",
  thinkingMax: "",
  bashMode: "",
} satisfies Record<ThemeColor, string>;

export const PLAIN_BACKGROUND = {
  selectedBg: "",
  searchMatchBg: "",
  userMessageBg: "",
  customMessageBg: "",
  toolPendingBg: "",
  toolSuccessBg: "",
  toolErrorBg: "",
} satisfies Record<ThemeBg, string>;

/** A real Theme whose styling methods return their text unchanged, for plain-text assertions. */
export class PlainTheme extends Theme {
  constructor() {
    super(PLAIN_FOREGROUND, PLAIN_BACKGROUND, "truecolor", { name: "plain" });
  }

  override fg(_color: ThemeColor, text: string): string {
    return text;
  }

  override bg(_color: ThemeBg, text: string): string {
    return text;
  }

  override bold(text: string): string {
    return text;
  }

  override italic(text: string): string {
    return text;
  }

  override underline(text: string): string {
    return text;
  }

  override inverse(text: string): string {
    return text;
  }

  override strikethrough(text: string): string {
    return text;
  }
}

export function plainTheme(): Theme {
  return new PlainTheme();
}

function unstyled(text: string): string {
  return text;
}

export function plainEditorTheme(): EditorTheme {
  return {
    borderColor: unstyled,
    selectList: {
      selectedPrefix: unstyled,
      selectedText: unstyled,
      description: unstyled,
      scrollInfo: unstyled,
      noMatch: unstyled,
    },
  };
}

/** Pi's no-UI context behavior, with a plain theme instead of Pi's process-wide theme. */
export function defaultExtensionUIContext(): ExtensionUIContext {
  const host = hostRunner().getUIContext();
  return {
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify: () => undefined,
    onTerminalInput: () => () => undefined,
    setStatus: () => undefined,
    setWorkingMessage: () => undefined,
    setWorkingVisible: () => undefined,
    setWorkingIndicator: () => undefined,
    setHiddenThinkingLabel: () => undefined,
    setWidget: () => undefined,
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: () => undefined,
    custom: (factory, options) => host.custom(factory, options),
    pasteToEditor: () => undefined,
    setEditorText: () => undefined,
    getEditorText: () => "",
    editor: () => Promise.resolve(undefined),
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getEditorComponent: () => undefined,
    theme: plainTheme(),
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => undefined,
  };
}

export function makeExtensionUIContext(
  overrides: Partial<ExtensionUIContext> = {},
): ExtensionUIContext {
  return { ...defaultExtensionUIContext(), ...overrides };
}

export function defaultExtensionContext(): ExtensionContext {
  const cwd = process.cwd();
  return {
    ui: defaultExtensionUIContext(),
    mode: "print",
    hasUI: false,
    cwd,
    sessionManager: defaultReadonlySessionManager(cwd),
    modelRegistry: testModelRegistry(),
    model: undefined,
    scopedModels: [],
    thinkingLevel: "off",
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => "",
  };
}

export function makeExtensionContext(overrides: Partial<ExtensionContext> = {}): ExtensionContext {
  return { ...defaultExtensionContext(), ...overrides };
}

function notCancelled(): Promise<{ cancelled: boolean }> {
  return Promise.resolve({ cancelled: false });
}

export function defaultExtensionCommandContext(): ExtensionCommandContext {
  const context = defaultExtensionContext();
  return {
    ...context,
    getSystemPromptOptions: () => ({ cwd: context.cwd }),
    waitForIdle: () => Promise.resolve(),
    newSession: notCancelled,
    fork: notCancelled,
    navigateTree: notCancelled,
    switchSession: notCancelled,
    reload: () => Promise.resolve(),
  };
}

export function makeExtensionCommandContext(
  overrides: Partial<ExtensionCommandContext> = {},
): ExtensionCommandContext {
  return { ...defaultExtensionCommandContext(), ...overrides };
}

export function defaultReplacedSessionContext(): ReplacedSessionContext {
  return {
    ...defaultExtensionCommandContext(),
    sendMessage: () => Promise.resolve(),
    sendUserMessage: () => Promise.resolve(),
  };
}

export function makeReplacedSessionContext(
  overrides: Partial<ReplacedSessionContext> = {},
): ReplacedSessionContext {
  return { ...defaultReplacedSessionContext(), ...overrides };
}

function unavailableToolCall(name: string): Promise<ToolCallOutcome> {
  return Promise.resolve({
    toolCall: { type: "toolCall", id: "fixture-call", name, arguments: {} },
    result: {
      content: [{ type: "text", text: "Nested tool calls are not available in this context" }],
      details: {},
    },
    isError: true,
  });
}

export function defaultExtensionToolContext(): ExtensionToolContext {
  return { ...defaultExtensionContext(), tools: [], executeTool: unavailableToolCall };
}

export function makeExtensionToolContext(
  overrides: Partial<ExtensionToolContext> = {},
): ExtensionToolContext {
  return { ...defaultExtensionToolContext(), ...overrides };
}

export function defaultExtensionAPI(): ExtensionAPI {
  const settings = SettingsManager.inMemory({}).getSettings();
  return {
    on: () => () => undefined,
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    registerFlag: () => undefined,
    getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    registerMarkdownTransformer: () => undefined,
    registerEntryRenderer: () => undefined,
    registerToolRenderer: () => undefined,
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
    appendEntry: () => undefined,
    appendUsage: () => undefined,
    setSessionName: () => undefined,
    getSessionName: () => undefined,
    setLabel: () => undefined,
    exec: () =>
      Promise.resolve({ stdout: "", stderr: "", code: 0, killed: false, truncated: false }),
    getActiveTools: () => [],
    getAllTools: () => [],
    registerPendingNamespace: () => undefined,
    getPendingNamespaces: () => [],
    getSettings: () => settings,
    setActiveTools: () => undefined,
    getCommands: () => [],
    setModel: () => Promise.resolve(false),
    getThinkingLevel: () => "off",
    setThinkingLevel: () => undefined,
    registerProvider: () => undefined,
    unregisterProvider: () => undefined,
    registerMcpServer: () => undefined,
    unregisterMcpServer: () => undefined,
    getMcpServers: () => [],
    registerVirtualModel: () => undefined,
    unregisterVirtualModel: () => undefined,
    events: createEventBus(),
  };
}

export function makeExtensionAPI(overrides: Partial<ExtensionAPI> = {}): ExtensionAPI {
  return { ...defaultExtensionAPI(), ...overrides };
}

export type LoadedHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];

/** A factory loaded through Pi's own extension loader, with its registrations exposed for tests. */
export interface LoadedFixtureExtension {
  pi: ExtensionAPI;
  extension: Extension;
  runtime: ExtensionRuntime;
  handlers: (event: string) => LoadedHandler[];
  handler: (event: string) => LoadedHandler;
  emit: (event: string, payload: RuntimeValue, ctx: ExtensionContext) => Promise<RuntimeValue[]>;
  command: (name: string) => RegisteredCommand;
  tool: (name: string) => ToolDefinition;
}

export async function loadFixtureExtension(
  factory: ExtensionFactory,
  overrides: Partial<ExtensionAPI> = {},
  cwd: string = process.cwd(),
): Promise<LoadedFixtureExtension> {
  let activated: ExtensionAPI | undefined;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (api) => {
        const wrapped: ExtensionAPI = { ...api, ...overrides };
        activated = wrapped;
        return factory(wrapped);
      },
    ],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  const [failure] = loaded.errors;
  if (failure) throw new Error(`extension load failed: ${failure.error}`);
  const [extension] = loaded.extensions;
  if (!activated || !extension) throw new Error("the loader did not activate the extension");
  return fixtureExtensionView(activated, extension, loaded.runtime);
}

function fixtureExtensionView(
  pi: ExtensionAPI,
  extension: Extension,
  runtime: ExtensionRuntime,
): LoadedFixtureExtension {
  const handlers = (event: string): LoadedHandler[] => extension.handlers.get(event) ?? [];
  return {
    pi,
    extension,
    runtime,
    handlers,
    handler: (event) => {
      const [registered] = handlers(event);
      if (!registered) throw new Error(`no ${event} handler is registered`);
      return registered;
    },
    emit: async (event, payload, ctx) => {
      const results: RuntimeValue[] = [];
      for (const handler of handlers(event)) results.push(await handler(payload, ctx));
      return results;
    },
    command: (name) => {
      const registered = extension.commands.get(name);
      if (!registered) throw new Error(`command ${name} is not registered`);
      return registered;
    },
    tool: (name) => {
      const registered = extension.tools.get(name);
      if (!registered) throw new Error(`tool ${name} is not registered`);
      return registered.definition;
    },
  };
}
