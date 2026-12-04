import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FuzzyMentionEditor } from "../../packages/choco-pi-ui/extensions/fuzzy-mention/editor.ts";
import { IgnoreAwareFileCache } from "../../packages/choco-pi-ui/extensions/fuzzy-mention/file-cache.ts";
import { rethrowUnlessStaleContext } from "./lib/lifecycle.ts";
import {
  createPromptSuggestionController,
  renderGhostSuggestion,
  type PromptSuggestionController,
  type PromptSuggestionSlot,
} from "./lib/prompt-suggestion.ts";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import {
  isBoolean,
  isFunction,
  isRuntimeRecord,
  isNumber,
  isRuntimeArray,
  isRuntimeMap,
  isString,
  type RuntimeValue,
} from "./lib/runtime-values.ts";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, type EditorComponent } from "@earendil-works/pi-tui";

interface EditorState {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
}

interface EditorInternals extends EditorComponent {
  state: EditorState;
  pastes: Map<number, string>;
  pasteCounter: number;
  undoStack: { clear(): void };
  historyIndex: number;
  historyDraft: EditorState | null;
  scrollOffset: number;
  preferredVisualCol: number | null;
  snappedFromCursorCol: number | null;
  lastAction: unknown;
  isShowingAutocomplete?(): boolean;
}

export interface PromptStash {
  state: EditorState;
  pastes: Map<number, string>;
  pasteCounter: number;
}

export interface PromptStashStore {
  get(): PromptStash | undefined;
  set(value: PromptStash | undefined): void;
}

type StashRestoreTarget = {
  generation: number;
  restore: () => boolean;
};

export interface PromptStashController {
  readonly generation: number;
  advance(): number;
  isCurrent(generation: number): boolean;
  register(target: StashRestoreTarget): void;
  restore(): boolean;
}

export type PromptStashBinding = {
  store: PromptStashStore;
  controller: PromptStashController;
  generation: number;
};

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

type PromptEditorState = {
  onStashChange: (stashed: boolean) => void;
  binding?: PromptStashBinding;
  suggestion?: PromptSuggestionSlot;
};

type EditorFactoryUi = {
  getEditorComponent(): EditorFactory | undefined;
  setEditorComponent(factory: EditorFactory): void;
};

type EditorInstallOptions = {
  intervalMs?: number;
  maxAttempts?: number;
  schedule?: (callback: () => void, delayMs: number) => void;
};

const factoryState = Symbol.for("choco-pi.prompt-editor.factory");
const decoratedEditor = Symbol.for("choco-pi.prompt-editor.instance");
const zentuiEditorFactory = Symbol.for("pi-zentui.editor-factory");
const stashStoreKey = Symbol.for("choco-pi.prompt-editor.stash");
export const FUZZY_FILE_MENTIONS_SETTING = "fuzzyFileMentions";

type DecoratedEditor = EditorInternals & { [decoratedEditor]?: true };

type StashRecord = { stash?: RuntimeValue };

function propertyOf(value: RuntimeValue, key: string): RuntimeValue {
  return isRuntimeRecord(value) ? value[key] : undefined;
}

function ownValue(owner: EditorFactory, key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
  return value;
}

function isPromptEditorState(value: RuntimeValue): value is PromptEditorState {
  return isRuntimeRecord(value) && isFunction(value.onStashChange);
}

function hasEditorInternals(editor: EditorComponent): editor is DecoratedEditor {
  return (
    isRuntimeRecord(editor) &&
    isRuntimeRecord(editor.state) &&
    isRuntimeMap(editor.pastes) &&
    isNumber(editor.pasteCounter) &&
    isRuntimeRecord(editor.undoStack) &&
    isFunction(editor.undoStack.clear)
  );
}

function isIndex(value: RuntimeValue): value is number {
  return isNumber(value) && Number.isInteger(value) && value >= 0;
}

export function readPromptStash(value: RuntimeValue): PromptStash | undefined {
  if (!isRuntimeRecord(value)) return undefined;
  const state = propertyOf(value, "state");
  const rawLines = propertyOf(state, "lines");
  const cursorLine = propertyOf(state, "cursorLine");
  const cursorCol = propertyOf(state, "cursorCol");
  const rawPastes = propertyOf(value, "pastes");
  const pasteCounter = propertyOf(value, "pasteCounter");
  if (!isRuntimeArray(rawLines) || !isIndex(cursorLine) || !isIndex(cursorCol)) return undefined;
  if (!isIndex(pasteCounter) || !isRuntimeMap(rawPastes)) return undefined;

  const lines: string[] = [];
  for (const line of rawLines) {
    if (!isString(line)) return undefined;
    lines.push(line);
  }
  const cursorText = lines[cursorLine];
  if (cursorText === undefined || cursorCol > cursorText.length) return undefined;

  const pastes = new Map<number, string>();
  for (const [id, text] of rawPastes) {
    if (!isIndex(id) || !isString(text)) return undefined;
    pastes.set(id, text);
  }
  return { state: { lines, cursorLine, cursorCol }, pastes, pasteCounter };
}

function globalStashRecord(): StashRecord {
  const existing = readGlobalSlot(stashStoreKey);
  if (isRuntimeRecord(existing)) return existing;
  const record: StashRecord = {};
  Object.defineProperty(globalThis, stashStoreKey, {
    configurable: true,
    writable: true,
    value: record,
  });
  return record;
}

export const globalPromptStashStore: PromptStashStore = {
  get: () => readPromptStash(globalStashRecord().stash),
  set: (value) => {
    globalStashRecord().stash = value;
  },
};

export function createPromptStashController(): PromptStashController {
  let generation = 0;
  let target: StashRestoreTarget | undefined;
  return {
    get generation() {
      return generation;
    },
    advance() {
      generation += 1;
      target = undefined;
      return generation;
    },
    isCurrent(candidate) {
      return candidate === generation;
    },
    register(next) {
      if (next.generation === generation) target = next;
    },
    restore() {
      const current = target;
      if (!current || current.generation !== generation) return false;
      return current.restore();
    },
  };
}

export function decoratePromptEditor(
  editor: EditorComponent,
  onStashChange: (stashed: boolean) => void,
  requestRender: () => void,
  binding?: PromptStashBinding,
  suggestion?: PromptSuggestionSlot,
): EditorComponent {
  if (!hasEditorInternals(editor) || editor[decoratedEditor]) return editor;
  const target = editor;

  const store = binding?.store ?? globalPromptStashStore;
  const handleInput = editor.handleInput.bind(editor);
  const render = editor.render.bind(editor);

  const visibleSuggestion = (): string | undefined => {
    const text = suggestion?.text;
    if (text === undefined || target.getText() !== "") return undefined;
    return target.isShowingAutocomplete?.() ? undefined : text;
  };

  const restoreStash = (): boolean => {
    const restored = store.get();
    if (!restored) return false;

    target.state = restored.state;
    target.pastes = restored.pastes;
    target.pasteCounter = restored.pasteCounter;
    target.historyIndex = -1;
    target.historyDraft = null;
    target.scrollOffset = 0;
    target.preferredVisualCol = null;
    target.snappedFromCursorCol = null;
    target.lastAction = null;
    target.undoStack.clear();
    store.set(undefined);
    onStashChange(false);
    target.onChange?.(target.getText());
    requestRender();
    return true;
  };

  const stashOrRestore = (): void => {
    if (target.getText().length > 0) {
      const { state, pastes, pasteCounter } = target;
      store.set(structuredClone({ state, pastes, pasteCounter }));
      target.setText("");
      target.undoStack.clear();
      onStashChange(true);
      return;
    }

    restoreStash();
  };

  target.handleInput = (data: string): void => {
    if (matchesKey(data, "ctrl+s")) {
      stashOrRestore();
      return;
    }
    const suggested = visibleSuggestion();
    if (suggestion && suggested !== undefined && getKeybindings().matches(data, "tui.input.tab")) {
      suggestion.text = undefined;
      target.setText(suggested);
      requestRender();
      return;
    }
    handleInput(data);
  };

  if (suggestion) {
    suggestion.requestRender = requestRender;
    target.render = (width: number): readonly string[] => {
      const lines = render(width);
      const suggested = visibleSuggestion();
      return suggested === undefined ? lines : renderGhostSuggestion(lines, suggested);
    };
  }

  Object.defineProperty(target, decoratedEditor, { value: true });
  binding?.controller.register({
    generation: binding.generation,
    restore: () => target.getText().length === 0 && restoreStash(),
  });
  onStashChange(store.get() !== undefined);
  return editor;
}

function factoryStateOf(factory: EditorFactory | undefined): PromptEditorState | undefined {
  if (!factory) return undefined;
  const state = ownValue(factory, factoryState);
  return isPromptEditorState(state) ? state : undefined;
}

function isZentuiFactory(factory: EditorFactory | undefined): boolean {
  return factory ? Boolean(ownValue(factory, zentuiEditorFactory)) : false;
}

export function wrapPromptEditorFactory(
  baseFactory: EditorFactory,
  state: PromptEditorState,
): EditorFactory {
  const existing = factoryStateOf(baseFactory);
  if (existing) {
    Object.assign(existing, state);
    return baseFactory;
  }

  const wrappedFactory: EditorFactory = (...args) => {
    const editor = baseFactory(...args);
    return decoratePromptEditor(
      editor,
      state.onStashChange,
      () => {
        args[0].requestRender();
      },
      state.binding,
      state.suggestion,
    );
  };
  Object.defineProperty(wrappedFactory, factoryState, { value: state });

  for (const symbol of Object.getOwnPropertySymbols(baseFactory)) {
    if (symbol === factoryState) continue;
    const descriptor = Object.getOwnPropertyDescriptor(baseFactory, symbol);
    if (descriptor) Object.defineProperty(wrappedFactory, symbol, descriptor);
  }
  return wrappedFactory;
}

export function installPromptEditorWhenReady(
  ui: EditorFactoryUi,
  state: PromptEditorState,
  isCurrent: () => boolean,
  options: EditorInstallOptions = {},
): void {
  const intervalMs = options.intervalMs ?? 50;
  const maxAttempts = options.maxAttempts ?? 100;
  const schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  let attempts = 0;

  const tryInstall = (): void => {
    if (!isCurrent()) return;
    try {
      const factory = ui.getEditorComponent();
      if (factory && isZentuiFactory(factory)) {
        if (factoryStateOf(factory) === state) return;
        ui.setEditorComponent(wrapPromptEditorFactory(factory, state));
        return;
      }
    } catch {}

    attempts++;
    if (attempts < maxAttempts) schedule(tryInstall, intervalMs);
  };

  schedule(tryInstall, intervalMs);
}

async function readFuzzyMentionsFlag(settingsPath: string): Promise<boolean | undefined> {
  try {
    const settings = jsonObjectOf(parseJsonValue(await readFile(settingsPath, "utf8")));
    if (settings === undefined) return undefined;
    const enabled = settings[FUZZY_FILE_MENTIONS_SETTING];
    return isBoolean(enabled) ? enabled : undefined;
  } catch {
    return undefined;
  }
}

export async function fuzzyFileMentionsEnabled(
  agentDir = getAgentDir(),
  projectDir?: string,
): Promise<boolean> {
  const project =
    projectDir === undefined
      ? undefined
      : await readFuzzyMentionsFlag(join(projectDir, ".pi", "settings.json"));
  if (project !== undefined) return project;
  return (await readFuzzyMentionsFlag(join(agentDir, "settings.json"))) === true;
}

export type PromptEditorOptions = {
  store?: PromptStashStore;
  agentDir?: () => string;
  schedule?: EditorInstallOptions["schedule"];
  suggestions?: PromptSuggestionController;
};

type PromptEditorRuntime = {
  store: PromptStashStore;
  agentDir: () => string;
  installOptions: EditorInstallOptions;
  controller: PromptStashController;
  suggestions: PromptSuggestionController;
  activeFileCache: IgnoreAwareFileCache | undefined;
  zentuiInstall: { state: PromptEditorState; isCurrent: () => boolean } | undefined;
};

function stashIndicator(ctx: ExtensionContext, isCurrent: () => boolean) {
  return (stashed: boolean): void => {
    if (!isCurrent()) return;
    try {
      ctx.ui.setWidget(
        "prompt-stash",
        stashed ? ["Prompt stashed - Ctrl+S to restore"] : undefined,
        { placement: "aboveEditor" },
      );
    } catch (error) {
      rethrowUnlessStaleContext(error);
    }
  };
}

function installFuzzyMentionEditor(
  runtime: PromptEditorRuntime,
  ctx: ExtensionContext,
  state: PromptEditorState,
  isCurrent: () => boolean,
): void {
  const cwd = ctx.cwd;
  const cache = new IgnoreAwareFileCache(cwd);
  runtime.activeFileCache = cache;
  const factory: EditorFactory = (tui, theme, keybindings) =>
    decoratePromptEditor(
      new FuzzyMentionEditor(tui, theme, keybindings, { cwd, cache, isCurrent }),
      state.onStashChange,
      () => {
        tui.requestRender();
      },
      state.binding,
      state.suggestion,
    );
  Object.defineProperty(factory, factoryState, { value: state });
  ctx.ui.setEditorComponent(factory);
}

function resetPromptEditorSession(runtime: PromptEditorRuntime): void {
  runtime.activeFileCache?.invalidate();
  runtime.activeFileCache = undefined;
  runtime.zentuiInstall = undefined;
}

async function startPromptEditorSession(
  runtime: PromptEditorRuntime,
  ctx: ExtensionContext,
): Promise<void> {
  const { controller, suggestions, store } = runtime;
  resetPromptEditorSession(runtime);
  const generation = controller.advance();
  suggestions.stop();
  if (ctx.mode !== "tui") return;
  suggestions.start(ctx.sessionManager.getSessionId());
  const isCurrent = (): boolean => controller.isCurrent(generation);
  const showStash = stashIndicator(ctx, isCurrent);
  const state: PromptEditorState = {
    onStashChange: showStash,
    binding: { store, controller, generation },
    suggestion: suggestions.slot,
  };
  showStash(store.get() !== undefined);
  const fuzzyMentions = await fuzzyFileMentionsEnabled(runtime.agentDir(), ctx.cwd);
  if (!isCurrent()) return;
  if (fuzzyMentions) {
    installFuzzyMentionEditor(runtime, ctx, state, isCurrent);
    return;
  }
  runtime.zentuiInstall = { state, isCurrent };
  installPromptEditorWhenReady(ctx.ui, state, isCurrent, runtime.installOptions);
}

function restoreStashOnInput(runtime: PromptEditorRuntime, ctx: ExtensionContext): void {
  const { controller } = runtime;
  const generation = controller.generation;
  let factory: EditorFactory | undefined;
  try {
    factory = ctx.ui.getEditorComponent();
  } catch (error) {
    rethrowUnlessStaleContext(error);
    return;
  }
  if (!controller.isCurrent(generation)) return;
  if (factoryStateOf(factory)?.binding?.controller !== controller) return;
  controller.restore();
}

function reinstallAfterPrompt(runtime: PromptEditorRuntime, ctx: ExtensionContext): void {
  const install = runtime.zentuiInstall;
  if (!install?.isCurrent()) return;
  try {
    const factory = ctx.ui.getEditorComponent();
    if (!isZentuiFactory(factory)) return;
    if (factoryStateOf(factory)?.binding?.controller === runtime.controller) return;
    installPromptEditorWhenReady(ctx.ui, install.state, install.isCurrent, runtime.installOptions);
  } catch (error) {
    rethrowUnlessStaleContext(error);
  }
}

export function createPromptEditor(options: PromptEditorOptions = {}): (pi: ExtensionAPI) => void {
  const store = options.store ?? globalPromptStashStore;
  const agentDir = options.agentDir ?? getAgentDir;
  const installOptions: EditorInstallOptions = options.schedule
    ? { schedule: options.schedule }
    : {};

  return (pi) => {
    const runtime: PromptEditorRuntime = {
      store,
      agentDir,
      installOptions,
      controller: createPromptStashController(),
      suggestions: options.suggestions ?? createPromptSuggestionController(),
      activeFileCache: undefined,
      zentuiInstall: undefined,
    };
    const { controller, suggestions } = runtime;

    pi.on("session_start", (_event, ctx) => startPromptEditorSession(runtime, ctx));
    pi.on("input", (event, ctx) => {
      suggestions.invalidate();
      if (event.source !== "interactive") return undefined;
      restoreStashOnInput(runtime, ctx);
      return undefined;
    });
    pi.on("agent_start", () => {
      suggestions.invalidate();
    });
    pi.on("agent_settled", (_event, ctx) => {
      void suggestions.settled(ctx);
    });
    pi.on("ui_prompt_end", (_event, ctx) => {
      reinstallAfterPrompt(runtime, ctx);
    });
    pi.on("session_shutdown", () => {
      controller.advance();
      suggestions.stop();
      runtime.zentuiInstall = undefined;
      runtime.activeFileCache?.invalidate();
      runtime.activeFileCache = undefined;
    });
  };
}
export default createPromptEditor();
