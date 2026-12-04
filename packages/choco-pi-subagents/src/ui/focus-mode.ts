import { isCanonicalCodexSubscriptionModel } from "@choco-pi/shared/codex-model";
import type { AgentSession, MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { getKeybindings, Key, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { bool, compile, num, obj, oneOf, opt } from "@earendil-works/pi-schema";
import { isRuntimeArray } from "@choco-pi/shared/runtime-values";
import type { AgentRecord } from "../types.ts";
import { isRunningStatus } from "../types.ts";
import { decideSessionFastMode, snapshotFastMode } from "../fast-mode-bridge.ts";
import { getSessionDaybreak, snapshotDaybreak } from "../daybreak-bridge.ts";
import type { AgentActivity, Theme } from "./agent-widget.ts";
import { ConversationViewer } from "./conversation-viewer.ts";
import {
  focusedAgentRuntime,
  publishFocusedAgentRuntime,
  type FocusedAgentRuntime,
} from "./focused-runtime.ts";
import {
  callPredecessor,
  installMethodPatch,
  type PatchInvocation,
} from "./method-patch-registry.ts";
import { isFiniteNumber, isString } from "../value-guards.ts";

const FOCUS_WIDGET_KEY = "subagent-focus";

const isTuiMouseEvent = compile(
  obj(
    {
      type: oneOf(["press", "release", "move", "drag", "click", "wheel"]),
      button: oneOf(["left", "middle", "right", "none"]),
      x: num(),
      y: num(),
      screenX: num(),
      screenY: num(),
      width: num(),
      height: num(),
      shift: bool(),
      alt: bool(),
      ctrl: bool(),
      wheelDelta: opt(num()),
      clickCount: opt(num()),
    },
    { open: true },
  ),
).check;
type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

type EditorLike = {
  handleInput(data: string): void;
  getText(): string;
  setText(text: string): void;
  onSubmit?: (text: string) => void;
  addToHistory?(text: string): void;
};

type RenderTarget = {
  render(width: number): readonly string[];
  handleMouse?: TUI["handleMouse"];
};

export type FocusUICtx = {
  setWidget(
    key: string,
    content:
      | undefined
      | string[]
      | ((tui: TUI, theme: Theme) => { render(width: number): string[]; invalidate(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
};

export type FocusManager = {
  steer(id: string, message: string): boolean;
  abort(id: string): boolean;
  resume(
    id: string,
    message: string,
    signal?: AbortSignal,
    opts?: { isBackground?: boolean },
  ): Promise<AgentRecord | undefined>;
  setFastMode(id: string, requested: boolean): AgentRecord | undefined;
  setDaybreak?(id: string, requested: boolean): AgentRecord | undefined;
};

export type FocusState = { kind: "orchestrator" } | { kind: "agent"; agentId: string };

export type FocusControllerOptions = {
  getActivity?: (id: string) => AgentActivity | undefined;
  getHideThinkingBlock?: () => boolean;
  onSteered?: (id: string, message: string) => void;
  hasSwitcher?: () => boolean;
  resolveModel?: (query: string) => AgentSession["model"] | undefined;
};

export async function continueRunningAgentNavigation(
  focusRequested: boolean,
  reopenList: () => Promise<boolean>,
): Promise<boolean> {
  return focusRequested ? true : reopenList();
}

type FocusedKeyDisposition = "consumed" | "passthrough" | "editor";

type ActiveFocus = {
  record: AgentRecord;
  tui: TUI;
  viewer: ConversationViewer;
  document: RenderTarget;
  pendingMessages: RenderTarget | undefined;
};

type ToggleAction = "" | "on" | "off" | "status";

function parseToggleAction(actionInput: string, usage: string): ToggleAction {
  const action = actionInput.trim().toLowerCase();
  if (action === "" || action === "on" || action === "off" || action === "status") return action;
  throw new Error(usage);
}

function requestToggle(
  action: ToggleAction,
  currentlyRequested: boolean | "auto",
  apply: (requested: boolean) => AgentRecord | undefined,
  unavailable: string,
): void {
  if (action === "status") return;
  const requested = action === "on" || (action === "" && !currentlyRequested);
  if (apply(requested) === undefined) throw new Error(unavailable);
}

export function executeFocusedDaybreak(
  manager: FocusManager,
  record: AgentRecord,
  actionInput: string,
): string {
  const session = record.session;
  if (!session) throw new Error("Focused Daybreak controls are unavailable.");
  if (!isCanonicalCodexSubscriptionModel(session.model))
    return "Daybreak applies only to OpenAI Codex ChatGPT-account models.";
  const sessionId = session.sessionManager?.getSessionId?.();
  const action = parseToggleAction(actionInput, "Usage: /daybreak [on|off|status]");
  const current = snapshotDaybreak(sessionId);
  requestToggle(
    action,
    current.requested,
    (requested) => manager.setDaybreak?.(record.id, requested),
    "Focused Daybreak target is unavailable.",
  );
  const state = getSessionDaybreak(sessionId);
  const requested = state?.requested ?? record.daybreakRequested ?? false;
  const outcome = focusedAgentRuntime(record)?.daybreakOutcome;
  if (!requested) return "Daybreak: off";
  return `Daybreak: on (${outcome ?? "pending"})`;
}

export function executeFocusedFastMode(
  manager: FocusManager,
  record: AgentRecord,
  actionInput: string,
): string {
  const session = record.session;
  if (!session) throw new Error("Focused Fast mode controls are unavailable.");
  const sessionId = session.sessionManager?.getSessionId?.();
  const action = parseToggleAction(actionInput, "Usage: /fast [on|off|status]");
  const current = snapshotFastMode(sessionId);
  requestToggle(
    action,
    current.requested,
    (requested) => manager.setFastMode(record.id, requested),
    "Focused Fast mode target is unavailable.",
  );
  const decision = decideSessionFastMode(sessionId, session.model);
  const requested = decision?.requested ?? record.fastModeRequested ?? false;
  const supported = decision?.supported ?? false;
  return `Fast mode: ${requested ? "on" : "off"}${supported ? "" : " (saved; inactive for this model)"}`;
}

type HostBoundaryValue = {} | null | undefined;

interface HostProbe {
  handleInput?: HostBoundaryValue;
  getText?: HostBoundaryValue;
  setText?: HostBoundaryValue;
  render?: HostBoundaryValue;
  children?: HostBoundaryValue;
  markdownTransformers?: HostBoundaryValue;
}

type TUIWithFocusedComponent = TUI & { getFocusedComponent?: () => HostBoundaryValue };

function hostObject(value: HostBoundaryValue): HostProbe | undefined {
  if (
    value === null ||
    Object(value) !== value ||
    Array.isArray(value) ||
    value instanceof Function
  ) {
    return undefined;
  }
  // SAFETY: The guard above admits only a non-array, non-callable host object,
  return value;
}

function isEditorLike(value: HostBoundaryValue): value is EditorLike {
  const host = hostObject(value);
  return (
    host !== undefined &&
    host.handleInput instanceof Function &&
    host.getText instanceof Function &&
    host.setText instanceof Function
  );
}

function isRenderTarget(value: HostBoundaryValue): value is RenderTarget {
  return hostObject(value)?.render instanceof Function;
}

function childrenOf(value: HostBoundaryValue): HostBoundaryValue[] {
  const children = hostObject(value)?.children;
  return isRuntimeArray(children) ? children : [];
}

function hostNumber(value: HostBoundaryValue): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}

function hostString(value: HostBoundaryValue): string | undefined {
  return isString(value) ? value : undefined;
}

function findDocument(tui: TUI): RenderTarget | undefined {
  const candidate = tui.children[0];
  return isRenderTarget(candidate) ? candidate : undefined;
}

function findPendingMessages(tui: TUI, document: RenderTarget): RenderTarget | undefined {
  const documentIndex = tui.children.findIndex((child) => child === document);
  const candidate = documentIndex < 0 ? undefined : tui.children[documentIndex + 1];
  if (!isRenderTarget(candidate)) return undefined;
  if (isEditorLike(candidate) || childrenOf(candidate).some(isEditorLike)) return undefined;
  return candidate;
}

function findEditor(tui: TUI): EditorLike | undefined {
  // SAFETY: Pi's TUI may expose this optional private accessor; its result is parsed by isEditorLike.
  const getFocused = (tui as TUIWithFocusedComponent).getFocusedComponent;
  const focused = getFocused instanceof Function ? getFocused.call(tui) : undefined;
  if (isEditorLike(focused)) return focused;

  for (const root of tui.children) {
    if (isEditorLike(root)) return root;
    for (const child of childrenOf(root)) {
      if (isEditorLike(child)) return child;
    }
  }
  return undefined;
}

function isMarkdownTransformerList(
  value: HostBoundaryValue,
): value is readonly MarkdownTransformer[] {
  return isRuntimeArray(value) && value.every((item) => item instanceof Function);
}

function findHostMarkdownTransformers(root: HostBoundaryValue): readonly MarkdownTransformer[] {
  const seen = new Set<object>();
  const visit = (value: HostBoundaryValue): readonly MarkdownTransformer[] | undefined => {
    const object = hostObject(value);
    if (!object || seen.has(object)) return undefined;
    seen.add(object);
    const transformers = object.markdownTransformers;
    if (isMarkdownTransformerList(transformers)) return transformers.slice(0, 1);
    for (const child of childrenOf(object)) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  return visit(root) ?? [];
}

function focusLabel(record: AgentRecord): string {
  return `@${record.alias ?? record.handle ?? record.type}`;
}

function withoutFocusedUsage(runtime: FocusedAgentRuntime): FocusedAgentRuntime {
  const retained = { ...runtime, costTotal: null, contextPercent: null, contextWindow: null };
  delete retained.daybreakRequested;
  delete retained.daybreakOutcome;
  delete retained.daybreakRevision;
  return retained;
}

function isExitCommand(text: string): boolean {
  const command = text.trim().toLowerCase();
  return command === "/exit" || command === "/quit";
}

function isRootStopCommand(text: string): boolean {
  return /^\/(?:stop(?:\s.*)?|resume-work)\s*$/isu.test(text.trim());
}

export class FocusedAgentController {
  private ui: FocusUICtx | undefined;
  private active: ActiveFocus | undefined;
  private restoreDocument: (() => void) | undefined;
  private restoreDocumentMouse: (() => void) | undefined;
  private restorePendingMessages: (() => void) | undefined;
  private restoreEditor: (() => void) | undefined;
  private clearFocusedRuntime: (() => void) | undefined;
  private patchedEditor: EditorLike | undefined;
  private orchestratorEditorText: string | undefined;
  private readonly toolOutputExpandedByAgent = new Map<string, boolean>();
  private readonly manager: FocusManager;
  private readonly options: FocusControllerOptions;

  constructor(manager: FocusManager, options: FocusControllerOptions = {}) {
    this.manager = manager;
    this.options = options;
  }

  setUICtx(ui: FocusUICtx): void {
    this.ui = ui;
  }

  getState(): FocusState {
    return this.active
      ? { kind: "agent", agentId: this.active.record.id }
      : { kind: "orchestrator" };
  }

  isFocused(): boolean {
    return this.active !== undefined;
  }

  getFocusedAgentId(): string | undefined {
    return this.active?.record.id;
  }

  focus(record: AgentRecord, tui: TUI, theme: Theme): boolean {
    const session = record.session;
    const initialRuntime = focusedAgentRuntime(record);
    if (!session || !initialRuntime) {
      this.ui?.notify(`Agent is ${record.status} — no session available.`, "info");
      return false;
    }
    const document = findDocument(tui);
    if (!document) {
      this.ui?.notify("Could not locate Pi's conversation area for agent focus.", "warning");
      return false;
    }
    const pendingMessages = findPendingMessages(tui, document);
    const hostMarkdownTransformers = findHostMarkdownTransformers(document);

    this.restoreOrchestrator("silent");
    const viewer = new ConversationViewer(
      tui,
      session,
      record,
      this.options.getActivity?.(record.id),
      theme,
      () => {
        this.unfocus();
      },
      undefined,
      undefined,
      undefined,
      {
        profile: "focus",
        hideThinkingBlock: this.options.getHideThinkingBlock?.() ?? false,
        toolOutputExpanded: this.toolOutputExpandedByAgent.get(record.id) ?? false,
        hostMarkdownTransformers,
      },
    );
    const active: ActiveFocus = { record, tui, viewer, document, pendingMessages };
    this.active = active;
    this.patchFocusedRendering(active);
    this.ensureEditorPatch();
    this.installIndicator(record);
    this.publishRuntime(record, initialRuntime);
    tui.requestRender(true);
    return true;
  }

  private patchFocusedRendering({ tui, viewer, document, pendingMessages }: ActiveFocus): void {
    this.restoreDocument = installMethodPatch(
      document,
      "render",
      "focused-conversation-render",
      ({ args }) => {
        this.ensureEditorPatch();
        const width = hostNumber(args[0]) ?? tui.terminal.columns;
        return viewer.render(width);
      },
    );
    if (document.handleMouse instanceof Function) {
      this.restoreDocumentMouse = installMethodPatch(
        document,
        "handleMouse",
        "focused-conversation-mouse",
        ({ predecessor, receiver, args }) => {
          const event = args[0];
          return isTuiMouseEvent(event)
            ? viewer.handleMouse(event)
            : callPredecessor(predecessor, receiver, args);
        },
      );
    }
    if (pendingMessages) {
      this.restorePendingMessages = installMethodPatch(
        pendingMessages,
        "render",
        "focused-conversation-render",
        ({ args }) => {
          const width = hostNumber(args[0]) ?? tui.terminal.columns;
          return viewer.renderPendingMessages(width);
        },
      );
    }
  }

  private publishRuntime(record: AgentRecord, initialRuntime: FocusedAgentRuntime): void {
    let unavailableRuntime = withoutFocusedUsage(initialRuntime);
    this.clearFocusedRuntime = publishFocusedAgentRuntime(() => {
      const currentRuntime = focusedAgentRuntime(record);
      if (!currentRuntime) return unavailableRuntime;
      unavailableRuntime = withoutFocusedUsage(currentRuntime);
      return currentRuntime;
    });
  }

  unfocus(): void {
    this.restoreOrchestrator("render");
  }

  private restoreOrchestrator(repaint: "render" | "silent"): void {
    const previous = this.active;
    this.active = undefined;
    this.clearFocusedRuntime?.();
    this.clearFocusedRuntime = undefined;
    if (!previous) return;

    const editor = this.patchedEditor;
    this.restoreEditor?.();
    this.restoreEditor = undefined;
    this.patchedEditor = undefined;
    if (editor && this.orchestratorEditorText !== undefined) {
      editor.setText(this.orchestratorEditorText);
    }
    this.orchestratorEditorText = undefined;
    this.toolOutputExpandedByAgent.set(previous.record.id, previous.viewer.getToolOutputExpanded());
    this.restorePendingMessages?.();
    this.restorePendingMessages = undefined;
    this.restoreDocumentMouse?.();
    this.restoreDocumentMouse = undefined;
    this.restoreDocument?.();
    this.restoreDocument = undefined;
    previous.viewer.dispose();
    this.ui?.setWidget(FOCUS_WIDGET_KEY, undefined);
    if (repaint === "render") previous.tui.requestRender(true);
  }

  dispose(): void {
    this.restoreOrchestrator("silent");
    this.toolOutputExpandedByAgent.clear();
    this.ui = undefined;
  }

  private ensureEditorPatch(): void {
    const active = this.active;
    if (!active) return;
    const editor = findEditor(active.tui);
    if (!editor || editor === this.patchedEditor) return;

    this.restoreEditor?.();
    this.restoreEditor = undefined;
    this.patchedEditor = editor;
    if (this.orchestratorEditorText === undefined) {
      this.orchestratorEditorText = editor.getText();
      editor.setText("");
    }
    this.restoreEditor = installMethodPatch(
      editor,
      "handleInput",
      "focused-editor-input",
      (invocation) => this.interceptFocusedEditorInput(invocation),
    );
  }

  private interceptFocusedEditorInput({
    predecessor,
    receiver,
    args,
  }: PatchInvocation): HostBoundaryValue {
    const active = this.active;
    if (!active || !isEditorLike(receiver)) return callPredecessor(predecessor, receiver, args);
    const data = hostString(args[0]) ?? "";
    const disposition = this.focusedEditorKeyDisposition(active, data, receiver);
    if (disposition === "consumed") return undefined;
    if (disposition === "passthrough") return callPredecessor(predecessor, receiver, args);
    const originalSubmit = receiver.onSubmit;
    const focusedSubmit = (text: string): void => {
      this.submitFocused(text, receiver);
    };
    receiver.onSubmit = focusedSubmit;
    try {
      return callPredecessor(predecessor, receiver, args);
    } finally {
      if (receiver.onSubmit === focusedSubmit) receiver.onSubmit = originalSubmit;
    }
  }

  private focusedEditorKeyDisposition(
    active: ActiveFocus,
    data: string,
    editor: EditorLike,
  ): FocusedKeyDisposition {
    const keybindings = getKeybindings();
    if (active.pendingMessages !== undefined && keybindings.matches(data, "app.message.dequeue")) {
      return "consumed";
    }
    if (keybindings.matches(data, "app.tools.expand")) {
      active.viewer.toggleToolOutputExpanded();
      return "consumed";
    }
    if (keybindings.matches(data, "app.thinking.toggle")) {
      active.viewer.toggleThinkingVisibility();
      return "consumed";
    }
    if (matchesKey(data, Key.enter)) return this.focusedEnterDisposition(editor);
    if (matchesKey(data, "escape")) {
      if (this.options.hasSwitcher?.() !== true) this.unfocus();
      return "consumed";
    }
    return "editor";
  }

  private focusedEnterDisposition(editor: EditorLike): FocusedKeyDisposition {
    if (isExitCommand(editor.getText())) {
      this.stopFocused(editor);
      return "consumed";
    }
    if (this.submitFocusedCommand(editor)) return "consumed";
    if (isRootStopCommand(editor.getText())) return "passthrough";
    return "editor";
  }

  private submitFocusedCommand(editor: EditorLike): boolean {
    const active = this.active;
    if (!active) return false;
    const text = editor.getText().trim();
    const match = /^\/(model|effort|fast|daybreak)(?:\s+(.*))?$/i.exec(text);
    if (!match) return false;

    editor.addToHistory?.(text);
    editor.setText("");
    const command = match[1].toLowerCase();
    const argument = match[2]?.trim() ?? "";
    const session = active.record.session;
    if (!session) return true;
    const generation = active.record.resultGeneration;

    const run = async (): Promise<void> => {
      await this.applyFocusedCommand(active, session, command, argument);
      if (
        this.active !== active ||
        active.record.session !== session ||
        active.record.resultGeneration !== generation
      )
        return;
      active.viewer.invalidate();
      active.tui.requestRender(true);
    };
    void run().catch((cause: unknown) => {
      this.ui?.notify(cause instanceof Error ? cause.message : String(cause), "warning");
    });
    return true;
  }

  private async applyFocusedCommand(
    active: ActiveFocus,
    session: AgentSession,
    command: string,
    argument: string,
  ): Promise<void> {
    if (command === "model") {
      await this.switchFocusedModel(session, argument);
      return;
    }
    if (command === "effort") {
      if (!isThinkingLevel(argument)) {
        throw new Error(`Unsupported reasoning effort: ${argument || "(empty)"}`);
      }
      session.setThinkingLevel(argument, { persist: false });
      return;
    }
    const status =
      command === "daybreak"
        ? executeFocusedDaybreak(this.manager, active.record, argument)
        : executeFocusedFastMode(this.manager, active.record, argument);
    if (argument.toLowerCase() === "status" || status.includes("inactive"))
      this.ui?.notify(status, "info");
  }

  private async switchFocusedModel(session: AgentSession, argument: string): Promise<void> {
    if (!argument) {
      await session.cycleModel("forward", { persist: false });
      return;
    }
    const model = this.options.resolveModel?.(argument);
    if (!model) throw new Error(`Model not found: ${argument}`);
    await session.setModel(model, { persist: false });
  }

  private stopFocused(editor: EditorLike): void {
    const active = this.active;
    if (!active) return;
    const { record } = active;
    const label = focusLabel(record);
    editor.setText("");
    const running = isRunningStatus(record.status) || record.status === "queued";
    const stopped = running ? this.manager.abort(record.id) : false;
    this.unfocus();
    if (stopped) {
      this.ui?.notify(`Stopped ${label}. Its partial transcript is still readable.`, "info");
      return;
    }
    this.ui?.notify(`Agent ${label} is already ${record.status}; left it as is.`, "info");
  }

  private submitFocused(text: string, editor: EditorLike): void {
    const active = this.active;
    const message = text.trim();
    if (!active || !message) return;

    const { record } = active;
    if (!isRunningStatus(record.status) && record.status !== "queued") {
      if (record.session) {
        record.resultConsumed = false;
        editor.addToHistory?.(text);
        editor.setText("");
        this.options.onSteered?.(record.id, message);
        const label = focusLabel(record);
        this.ui?.notify(`Resuming ${label}…`, "info");
        active.tui.requestRender();
        void this.manager
          .resume(record.id, message, undefined, { isBackground: true })
          .then((resumed) => {
            if (resumed === undefined)
              this.ui?.notify(`Agent ${label} (${record.status}) cannot be resumed.`, "warning");
          })
          .catch((cause: unknown) => {
            this.ui?.notify(
              `Could not resume ${label}: ${cause instanceof Error ? cause.message : String(cause)}`,
              "warning",
            );
          });
        return;
      }
      editor.setText(text);
      this.ui?.notify(
        `Agent ${focusLabel(record)} is ${record.status} and cannot be steered.`,
        "info",
      );
      return;
    }
    if (!this.manager.steer(record.id, message)) {
      editor.setText(text);
      this.ui?.notify(
        `Agent ${focusLabel(record)} is ${record.status} and cannot be steered.`,
        "info",
      );
      return;
    }

    record.resultConsumed = false;
    editor.addToHistory?.(text);
    editor.setText("");
    this.options.onSteered?.(record.id, message);
    this.ui?.notify(`Sent to ${focusLabel(record)}`, "info");
    active.tui.requestRender();
  }

  private installIndicator(record: AgentRecord): void {
    this.ui?.setWidget(
      FOCUS_WIDGET_KEY,
      (_tui, theme) => ({
        render: (width) => {
          if (this.options.hasSwitcher?.() === true) return [];
          return [
            truncateToWidth(
              theme.fg(
                "dim",
                `Focused ${focusLabel(record)} · prompt targets this agent · Esc returns to main`,
              ),
              width,
            ),
          ];
        },
        invalidate: () => {},
      }),
      { placement: "aboveEditor" },
    );
  }
}
