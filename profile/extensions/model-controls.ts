import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "./lib/global-slots.ts";
import {
  isBoolean,
  isFunction,
  isRuntimeRecord,
  isRuntimeMap,
  isString,
  type RuntimeValue,
} from "./lib/runtime-values.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { EFFORT_PICKER_FOCUS } from "./lib/native-settings.ts";
import { runDialogCommand } from "./lib/status-commands/dialog-registry.ts";
import {
  applyFastModeRequest,
  createXaiFastPricing,
  FAST_MODE_ENTRY,
  getFastModeBridge,
  supportsFastMode,
  type FastModeController,
} from "./lib/fast-mode-state.ts";
import {
  DAYBREAK_ENTRY,
  daybreakEntryData,
  describeDaybreakState,
  getDaybreakBridge,
  stripStaleDaybreakAccess,
  type DaybreakController,
  type DaybreakOutcome,
  type DaybreakState,
} from "./lib/daybreak-state.ts";
import { DEFAULT_DAYBREAK, readAgentPreferencesAsync } from "./lib/agent-preferences.ts";
import { isCanonicalCodexSubscriptionModel } from "@choco-pi/shared/codex-model";
import { withLiveCtx } from "../../packages/choco-pi-codex/src/extension/live-context.ts";

const THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const FAST_EDITOR_FACTORY = Symbol.for("choco-pi.model-controls.fast-editor-factory");
const FOCUSED_MODEL_CONTROLS_SYMBOL = Symbol.for("choco-pi.model-controls.focused-sessions");
const FOCUSED_AGENT_RUNTIME_SYMBOL = Symbol.for("choco-pi.subagents.focused-agent-runtime");
const ZENTUI_EDITOR_FACTORY = Symbol.for("pi-zentui.editor-factory");
const ZENTUI_EDITOR_SYMBOLS = [
  ZENTUI_EDITOR_FACTORY,
  Symbol.for("pi-zentui.editor-base-factory"),
  Symbol.for("pi-zentui.editor-owner"),
] as const;

type StatusCommandsModule = typeof import("./status-commands.ts");

let statusCommandsModule: Promise<StatusCommandsModule> | undefined;

function loadStatusCommands(): Promise<StatusCommandsModule> {
  statusCommandsModule ??= import("./status-commands.ts").catch((cause: unknown) => {
    statusCommandsModule = undefined;
    throw cause;
  });
  return statusCommandsModule;
}

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

type FastEditorState = {
  getModel: () => Model<Api> | undefined;
  isEnabled: () => boolean;
  style: (text: string) => string;
  getDaybreak?: () => DaybreakEditorState | undefined;
};

export type DaybreakEditorState = { requested: boolean | "auto"; outcome: DaybreakOutcome };

type FocusedModelControls = {
  setFast(action: string): string;
  setDaybreak?(action: string): string;
};
type FocusedModelControlsRegistry = Map<string, FocusedModelControls>;
type FocusedAgentRuntimeRegistry = {
  [FOCUSED_AGENT_RUNTIME_SYMBOL]?: {
    current():
      | {
          modelId?: RuntimeValue;
          modelName?: RuntimeValue;
          provider?: RuntimeValue;
          api?: RuntimeValue;
          baseUrl?: RuntimeValue;
          fastModeSupported?: RuntimeValue;
          fastModeActive?: RuntimeValue;
          daybreakRequested?: RuntimeValue;
          daybreakOutcome?: RuntimeValue;
        }
      | undefined;
  };
};

export type FocusedFastEditorState = {
  focused: true;
  modelId?: string;
  modelName?: string;
  provider?: string;
  api?: string;
  baseUrl?: string;
  supported: boolean;
  active: boolean;
  daybreak?: DaybreakEditorState;
};

const DAYBREAK_OUTCOMES = new Set<RuntimeValue>([
  "off",
  "pending",
  "blue",
  "red",
  "not-granted",
  "lookup-failed",
  "model-not-supported",
  "auth-not-eligible",
  "security-key-required",
]);

function isDaybreakOutcome(value: RuntimeValue): value is DaybreakOutcome {
  return DAYBREAK_OUTCOMES.has(value);
}

const DAYBREAK_BADGES = {
  off: "daybreak pending",
  pending: "daybreak pending",
  blue: "daybreak",
  red: "daybreak",
  "not-granted": "daybreak not granted",
  "lookup-failed": "daybreak lookup failed",
  "model-not-supported": "daybreak unavailable",
  "auth-not-eligible": "daybreak auth ineligible",
  "security-key-required": "daybreak needs security key",
} satisfies Record<DaybreakOutcome, string>;

export function daybreakEditorBadge(daybreak: DaybreakEditorState | undefined): string | undefined {
  if (!daybreak?.requested) return undefined;
  return DAYBREAK_BADGES[daybreak.outcome];
}

function isFocusedModelControls(value: RuntimeValue): value is FocusedModelControls {
  return (
    isRuntimeRecord(value) &&
    isFunction(value.setFast) &&
    (value.setDaybreak === undefined || isFunction(value.setDaybreak))
  );
}

function isFocusedModelControlsRegistry(
  value: RuntimeValue,
): value is FocusedModelControlsRegistry {
  if (!isRuntimeMap(value)) return false;
  for (const [sessionId, controls] of value) {
    if (!isString(sessionId) || !isFocusedModelControls(controls)) return false;
  }
  return true;
}

function focusedModelControlsRegistry(): FocusedModelControlsRegistry {
  const existing = readGlobalSlot(FOCUSED_MODEL_CONTROLS_SYMBOL);
  if (isFocusedModelControlsRegistry(existing)) return existing;
  const registry: FocusedModelControlsRegistry = new Map();
  writeGlobalSlot(FOCUSED_MODEL_CONTROLS_SYMBOL, registry);
  return registry;
}

type FocusedRuntimeSnapshot = ReturnType<
  NonNullable<FocusedAgentRuntimeRegistry[typeof FOCUSED_AGENT_RUNTIME_SYMBOL]>["current"]
>;

function focusedDaybreak(current: FocusedRuntimeSnapshot): DaybreakEditorState | undefined {
  const requested = current?.daybreakRequested;
  if (!isBoolean(requested) && requested !== "auto") return undefined;
  const fallback: DaybreakOutcome = requested ? "pending" : "off";
  const outcome = current?.daybreakOutcome;
  return { requested, outcome: isDaybreakOutcome(outcome) ? outcome : fallback };
}

function copyFocusedModelFields(
  state: FocusedFastEditorState,
  current: FocusedRuntimeSnapshot,
): void {
  if (isString(current?.modelId)) state.modelId = current.modelId;
  if (isString(current?.modelName)) state.modelName = current.modelName;
  if (isString(current?.provider)) state.provider = current.provider;
  if (isString(current?.api)) state.api = current.api;
  if (isString(current?.baseUrl)) state.baseUrl = current.baseUrl;
}

function focusedFastEditorState(): FocusedFastEditorState | undefined {
  const host: typeof globalThis & FocusedAgentRuntimeRegistry = globalThis;
  const source = host[FOCUSED_AGENT_RUNTIME_SYMBOL];
  if (!source) return undefined;
  const current = source.current();
  const state: FocusedFastEditorState = {
    focused: true,
    supported: isBoolean(current?.fastModeSupported) && current.fastModeSupported,
    active: isBoolean(current?.fastModeActive) && current.fastModeActive,
  };
  const daybreak = focusedDaybreak(current);
  if (daybreak) state.daybreak = daybreak;
  copyFocusedModelFields(state, current);
  return state;
}
type EditorFactoryUi = {
  getEditorComponent(): EditorFactory | undefined;
  setEditorComponent(factory: EditorFactory): void;
};

type EditorInstallOptions = {
  intervalMs?: number;
  maxAttempts?: number;
  schedule?: (callback: () => void, delayMs: number) => void;
};

function supportedThinkingLevels(
  model: Pick<Model<Api>, "reasoning" | "thinkingLevelMap">,
): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];

  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return (level !== "xhigh" && level !== "max") || mapped !== undefined;
  });
}

function ownFactoryValue(factory: EditorFactory, key: symbol): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(factory, key)?.value;
  return value;
}

function isFastEditorState(value: RuntimeValue): value is FastEditorState {
  return (
    isRuntimeRecord(value) &&
    isFunction(value.getModel) &&
    isFunction(value.isEnabled) &&
    isFunction(value.style)
  );
}

export function fastInactiveNote(reason: string | undefined): string {
  return ` (saved; ${reason ?? "inactive for this model"})`;
}

export function isEffectiveFastModeEnabled(sessionEnabled: boolean): boolean {
  return sessionEnabled;
}

export function restoreFastMode(entries: readonly SessionEntry[], fallback = false): boolean {
  let enabled = fallback;
  for (const entry of entries) {
    if (
      entry.type !== "custom" ||
      entry.customType !== FAST_MODE_ENTRY ||
      !isRuntimeRecord(entry.data)
    )
      continue;
    if (isBoolean(entry.data.enabled)) enabled = entry.data.enabled;
  }
  return enabled;
}

export const DAYBREAK_USAGE = "Usage: /daybreak [on|off|status]";

export function applyDaybreakAction(
  controller: DaybreakController | undefined,
  actionInput: string,
  model?: Model<Api>,
): string {
  if (!isCanonicalCodexSubscriptionModel(model))
    return "Daybreak applies only to OpenAI Codex ChatGPT-account models.";
  const action = actionInput.trim().toLowerCase();
  const describe = (state: DaybreakState | undefined): string =>
    describeDaybreakState(projectDaybreakForModel(state, model));
  if (action === "status") return describe(controller?.getState());
  if (action && action !== "on" && action !== "off") throw new Error(DAYBREAK_USAGE);
  if (!controller) throw new Error("Daybreak state is not initialized.");
  const requested = action === "on" || (action === "" && !controller.getState().requested);
  return describe(controller.set(requested));
}

function projectDaybreakForModel<
  T extends { requested: boolean | "auto"; outcome: DaybreakOutcome },
>(state: T | undefined, model: Model<Api> | undefined): T | undefined {
  return isCanonicalCodexSubscriptionModel(model) ? state : undefined;
}

export function appendFastModeToEditorMetadata(
  lines: readonly string[],
  width: number,
  model: Model<Api> | undefined,
  enabled: boolean,
  style: (text: string) => string = (text) => text,
  daybreak?: DaybreakEditorState,
): readonly string[] {
  if (!model) return lines;
  const badges: string[] = [];
  if (supportsFastMode(model) && enabled) badges.push("fast");
  const daybreakBadge = daybreakEditorBadge(projectDaybreakForModel(daybreak, model));
  if (daybreakBadge) badges.push(daybreakBadge);
  return appendFastBadge(lines, width, model.id, badges, style);
}

function appendFastBadge(
  lines: readonly string[],
  width: number,
  modelId: string,
  badges: readonly string[],
  style: (text: string) => string,
): readonly string[] {
  if (badges.length === 0) return lines;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line === undefined) continue;
    const plain = stripTerminalSequences(line).trimEnd();
    if (!plain.includes(modelId)) continue;

    const label = badges.map(style).join("  ");
    const labelWidth = visibleWidth(label);
    const trailingMargin = 2;
    const maxMetadataWidth = Math.max(0, width - labelWidth - trailingMargin - 2);
    const metadata = truncateToWidth(
      sliceByColumn(line, 0, visibleWidth(plain)),
      maxMetadataWidth,
      "",
    );
    const padding = " ".repeat(
      Math.max(2, width - visibleWidth(metadata) - labelWidth - trailingMargin),
    );
    const decorated = truncateToWidth(
      `${metadata}${padding}${label}${" ".repeat(trailingMargin)}`,
      width,
      "",
    );
    return lines.with(index, decorated);
  }

  return lines;
}

export function appendFocusedModelToEditorMetadata(
  lines: readonly string[],
  width: number,
  rootModel: Model<Api> | undefined,
  rootEnabled: boolean,
  focused: FocusedFastEditorState | undefined,
  style: (text: string) => string = (text) => text,
  rootDaybreak?: DaybreakEditorState,
): readonly string[] {
  if (!focused) {
    return appendFastModeToEditorMetadata(
      lines,
      width,
      rootModel,
      rootEnabled,
      style,
      rootDaybreak,
    );
  }
  if (!rootModel || !focused.modelId) return lines;
  const providerPattern = new RegExp(
    rootModel.provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "gi",
  );
  const updated = lines.map((line) =>
    line.includes(rootModel.id)
      ? line
          .replaceAll(rootModel.id, focused.modelId ?? rootModel.id)
          .replaceAll(rootModel.name, focused.modelName ?? focused.modelId ?? rootModel.name)
          .replace(providerPattern, focused.provider ?? rootModel.provider)
      : line,
  );
  const badges: string[] = [];
  if (focused.supported && focused.active) badges.push("fast");
  const daybreakBadge = daybreakEditorBadge(
    isCanonicalCodexSubscriptionModel(focused) ? focused.daybreak : undefined,
  );
  if (daybreakBadge) badges.push(daybreakBadge);
  return appendFastBadge(updated, width, focused.modelId, badges, style);
}

export function wrapFastModeEditorFactory(
  baseFactory: EditorFactory,
  state: FastEditorState,
): EditorFactory {
  const existing = ownFactoryValue(baseFactory, FAST_EDITOR_FACTORY);
  if (isFastEditorState(existing)) {
    Object.assign(existing, state);
    return baseFactory;
  }

  const wrappedFactory: EditorFactory = (...args) => {
    const editor = baseFactory(...args);
    const render = editor.render.bind(editor);
    editor.render = (width: number) =>
      appendFocusedModelToEditorMetadata(
        render(width),
        width,
        state.getModel(),
        state.isEnabled(),
        focusedFastEditorState(),
        state.style,
        state.getDaybreak?.(),
      );
    return editor;
  };

  Object.defineProperty(wrappedFactory, FAST_EDITOR_FACTORY, { value: state });
  for (const symbol of ZENTUI_EDITOR_SYMBOLS) {
    if (!(symbol in baseFactory)) continue;
    Object.defineProperty(wrappedFactory, symbol, {
      value: ownFactoryValue(baseFactory, symbol),
      configurable: true,
    });
  }
  return wrappedFactory;
}

export function installFastModeEditorWhenReady(
  ui: EditorFactoryUi,
  state: FastEditorState,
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
      if (factory && Boolean(ownFactoryValue(factory, ZENTUI_EDITOR_FACTORY))) {
        ui.setEditorComponent(wrapFastModeEditorFactory(factory, state));
        return;
      }
    } catch {}

    attempts++;
    if (attempts < maxAttempts) schedule(tryInstall, intervalMs);
  };

  schedule(tryInstall, intervalMs);
}

function supportedLevel(levels: ThinkingLevel[], value: string): ThinkingLevel | undefined {
  return levels.find((level) => level === value);
}

async function runEffortCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!ctx.model) {
    ctx.ui.notify("No model is currently selected.", "warning");
    return;
  }

  const current = pi.getThinkingLevel();
  const levels = supportedThinkingLevels(ctx.model);
  const requested = args.trim().toLowerCase();
  if (requested) {
    const level = supportedLevel(levels, requested);
    if (level === undefined) {
      ctx.ui.notify(`Unsupported reasoning effort. Available: ${levels.join(", ")}`, "warning");
      return;
    }
    pi.setThinkingLevel(level);
    ctx.ui.notify(`Reasoning effort: ${requested}`, "info");
    return;
  }

  const labels = levels.map((level) => (level === current ? `${level} (current)` : level));
  await runDialogCommand(async (isCurrent) => {
    const { openPreferencesPicker } = await loadStatusCommands();
    if (!isCurrent()) return;
    if (await openPreferencesPicker(ctx, current, EFFORT_PICKER_FOCUS)) return;
    if (!isCurrent()) return;

    const selected = await ctx.ui.select("Reasoning effort", labels);
    if (!selected || !isCurrent()) return;

    const level = supportedLevel(levels, selected.replace(/ \(current\)$/, ""));
    if (level === undefined) return;
    pi.setThinkingLevel(level);
    ctx.ui.notify(`Reasoning effort: ${level}`, "info");
  });
}

type FastDecision = ReturnType<FastModeController["decide"]>;

function fastStatus(decision: FastDecision | undefined): string {
  const note = decision && !decision.supported ? fastInactiveNote(decision.reason) : "";
  return `Fast mode: ${decision?.requested ? "on" : "off"}${note}`;
}

function requestedFastMode(action: string, controller: FastModeController | undefined): boolean {
  return action === "on" || (action === "" && !controller?.getState().requested);
}

function prefixCompletions(values: readonly string[], prefix: string) {
  const normalized = prefix.trim().toLowerCase();
  const matches = values.filter((value) => value.startsWith(normalized));
  return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
}

class ModelControlsRuntime {
  private readonly pi: ExtensionAPI;
  private readonly bridge = getFastModeBridge();
  private readonly daybreakBridge = getDaybreakBridge();
  private fastEnabled = false;
  private fastController: FastModeController | undefined;
  private daybreakController: DaybreakController | undefined;
  private unsubscribeDaybreak: (() => void) | undefined;
  private daybreakSeed: Promise<void> = Promise.resolve();
  private effortCompletions: ThinkingLevel[] = ["off"];
  activeModel: Model<Api> | undefined;
  private editorInstallGeneration = 0;
  private stateGeneration = 0;
  private registeredSessionId: string | undefined;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  updateModel(model: Model<Api> | undefined): void {
    this.activeModel = model;
    this.effortCompletions = model ? supportedThinkingLevels(model) : ["off"];
  }

  private commandFastController(): FastModeController | undefined {
    const sessionId = this.registeredSessionId;
    return sessionId ? (this.bridge.get(sessionId) ?? this.fastController) : this.fastController;
  }

  private activeFastController(): FastModeController | undefined {
    const sessionId = this.registeredSessionId;
    return sessionId ? this.bridge.get(sessionId) : this.fastController;
  }

  setFast(actionInput: string): string {
    const controller = this.commandFastController();
    const action = actionInput.trim().toLowerCase();
    if (action === "status") return fastStatus(controller?.decide(this.activeModel));
    if (action && action !== "on" && action !== "off") {
      throw new Error("Usage: /fast [on|off|status]");
    }
    const requested = requestedFastMode(action, controller);
    if (!controller) throw new Error("Fast mode state is not initialized.");
    const state = controller.set(requested);
    this.fastEnabled = state.requested;
    const decision = controller.decide(this.activeModel);
    return `Fast mode: ${this.fastEnabled ? "on" : "off"}${decision.supported ? "" : fastInactiveNote(decision.reason)}`;
  }

  private registerState(ctx: ExtensionContext): void {
    const { pi } = this;
    this.updateModel(ctx.model);
    const sessionId = ctx.sessionManager.getSessionId();
    this.registeredSessionId = sessionId;
    this.fastController = this.bridge.get(sessionId);
    this.fastController ??= this.bridge.register({
      sessionId,
      owner: pi,
      generation: this.stateGeneration,
      initial: { requested: false, source: "default" },
      entries: ctx.sessionManager.getBranch(),
      modelRegistry: ctx.modelRegistry,
      persist: (state) => {
        pi.appendEntry(FAST_MODE_ENTRY, {
          enabled: state.requested,
          source: state.source,
          revision: state.revision,
        });
      },
    });
    this.fastEnabled = this.fastController.getState().requested;
    this.registerDaybreak(ctx, sessionId);
  }

  private currentDaybreak(): DaybreakController | undefined {
    const sessionId = this.registeredSessionId;
    return (sessionId ? this.daybreakBridge.get(sessionId) : undefined) ?? this.daybreakController;
  }

  private daybreakControllerFor(ctx: ExtensionContext, sessionId: string): DaybreakController {
    const { pi } = this;
    return (
      this.daybreakBridge.get(sessionId) ??
      this.daybreakBridge.register({
        sessionId,
        owner: pi,
        generation: this.stateGeneration,
        initial: { requested: DEFAULT_DAYBREAK, source: "default" },
        entries: ctx.sessionManager.getBranch(),
        persist: (state) => {
          if (state.source !== "default") pi.appendEntry(DAYBREAK_ENTRY, daybreakEntryData(state));
        },
      })
    );
  }

  private seedDaybreak(sessionId: string, controller: DaybreakController): Promise<void> {
    if (controller.getState().source !== "default") return Promise.resolve();
    return readAgentPreferencesAsync().then(
      (preferences) => {
        if (this.daybreakBridge.get(sessionId) !== controller) return;
        const state = controller.getState();
        if (state.source === "default" && state.requested !== preferences.daybreak)
          controller.set(preferences.daybreak, "default");
      },
      () => {},
    );
  }

  private registerDaybreak(ctx: ExtensionContext, sessionId: string): void {
    const controller = this.daybreakControllerFor(ctx, sessionId);
    this.unsubscribeDaybreak?.();
    this.daybreakController = controller;
    this.unsubscribeDaybreak = controller.subscribe(() => {
      if (this.daybreakBridge.get(sessionId) !== controller) return;
      withLiveCtx(() => {
        ctx.ui.setStatus("daybreak-refresh", undefined);
      });
    });
    this.daybreakSeed = this.seedDaybreak(sessionId, controller);
  }

  setDaybreak(action: string): string {
    return applyDaybreakAction(this.currentDaybreak(), action, this.activeModel);
  }

  private disposeDaybreak(): void {
    this.unsubscribeDaybreak?.();
    this.unsubscribeDaybreak = undefined;
    this.daybreakController?.dispose();
    this.daybreakController = undefined;
    this.daybreakSeed = Promise.resolve();
  }

  sessionStart(ctx: ExtensionContext): Promise<void> {
    this.registerState(ctx);
    const daybreakSeeded = this.daybreakSeed;
    const sessionId = this.registeredSessionId;
    if (sessionId) {
      focusedModelControlsRegistry().set(sessionId, {
        setFast: (action) => this.setFast(action),
        setDaybreak: (action) => this.setDaybreak(action),
      });
    }
    const generation = ++this.editorInstallGeneration;
    if (ctx.mode !== "tui") return daybreakSeeded;
    installFastModeEditorWhenReady(
      ctx.ui,
      {
        getModel: () => this.activeModel,
        isEnabled: () => this.activeFastController()?.decide(this.activeModel).active ?? false,
        style: (text) => ctx.ui.theme.fg("muted", text),
        getDaybreak: () => {
          const state = this.currentDaybreak()?.getState();
          return state ? { requested: state.requested, outcome: state.outcome } : undefined;
        },
      },
      () => generation === this.editorInstallGeneration,
    );
    return daybreakSeeded;
  }

  sessionTree(ctx: ExtensionContext): Promise<void> {
    this.fastController?.dispose();
    this.fastController = undefined;
    this.disposeDaybreak();
    this.stateGeneration++;
    this.registerState(ctx);
    return this.daybreakSeed;
  }

  sessionShutdown(): void {
    this.editorInstallGeneration++;
    this.fastController?.dispose();
    this.fastController = undefined;
    this.disposeDaybreak();
    if (this.registeredSessionId) focusedModelControlsRegistry().delete(this.registeredSessionId);
    this.registeredSessionId = undefined;
  }

  effortArgumentCompletions(prefix: string) {
    return prefixCompletions(this.effortCompletions, prefix);
  }

  daybreakArgumentCompletions(prefix: string) {
    if (!isCanonicalCodexSubscriptionModel(this.activeModel)) return null;
    return prefixCompletions(["on", "off", "status"], prefix);
  }

  runFastCommand(args: string, ctx: ExtensionCommandContext): void {
    try {
      this.updateModel(ctx.model);
      const status = this.setFast(args);
      if (
        ctx.mode !== "tui" ||
        args.trim().toLowerCase() === "status" ||
        status.includes("(saved; ")
      )
        ctx.ui.notify(status, "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      return;
    }
    ctx.ui.setStatus("fast-mode-refresh", undefined);
  }

  runDaybreakCommand(args: string, ctx: ExtensionCommandContext): void {
    try {
      this.updateModel(ctx.model);
      ctx.ui.notify(this.setDaybreak(args), "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    }
  }

  rewriteProviderRequest(
    payload: Parameters<typeof stripStaleDaybreakAccess>[0],
    ctx: ExtensionContext,
  ) {
    const stripped = stripStaleDaybreakAccess(payload) ?? payload;
    const decision = this.activeFastController()?.decide(ctx.model, ctx.modelRegistry);
    const rewritten = applyFastModeRequest(stripped, decision, ctx.model);
    if (rewritten !== undefined) return rewritten;
    return stripped === payload ? undefined : stripped;
  }
}

function registerModelCommands(pi: ExtensionAPI, runtime: ModelControlsRuntime): void {
  pi.registerCommand("effort", {
    description: "Set reasoning effort: /effort [off|minimal|low|medium|high|xhigh|max]",
    getArgumentCompletions: (prefix) => runtime.effortArgumentCompletions(prefix),
    handler: (args, ctx) => runEffortCommand(pi, args, ctx),
  });
  pi.registerCommand("fast", {
    description: "Set the session Fast mode preference: /fast [on|off|status]",
    handler: (args, ctx) =>
      new Promise<void>((resolve) => {
        runtime.runFastCommand(args, ctx);
        resolve();
      }),
  });
  pi.registerCommand("daybreak", {
    description: "Set the session Daybreak request: /daybreak [on|off|status]",
    getArgumentCompletions: (prefix) => runtime.daybreakArgumentCompletions(prefix),
    handler: (args, ctx) =>
      new Promise<void>((resolve) => {
        runtime.runDaybreakCommand(args, ctx);
        resolve();
      }),
  });
}

export default function modelControls(pi: ExtensionAPI): void {
  const runtime = new ModelControlsRuntime(pi);
  pi.on("session_start", (_event, ctx) => runtime.sessionStart(ctx));
  pi.on("session_tree", (_event, ctx) => runtime.sessionTree(ctx));
  pi.on("session_shutdown", () => {
    runtime.sessionShutdown();
  });
  pi.on("model_select", (_event, ctx) => {
    runtime.updateModel(ctx.model);
  });
  registerModelCommands(pi, runtime);
  pi.on("before_provider_request", (event, ctx) =>
    runtime.rewriteProviderRequest(event.payload, ctx),
  );

  const xaiFastPricing = createXaiFastPricing();
  pi.on("provider_stream_event", (event) => {
    xaiFastPricing.observe(event.provider, event.data);
  });
  pi.on("message_end", (event) => {
    const message = xaiFastPricing.apply(event.message);
    return message ? { message } : undefined;
  });
}
