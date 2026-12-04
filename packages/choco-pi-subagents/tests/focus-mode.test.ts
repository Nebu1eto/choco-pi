import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type {
  Api,
  AssistantMessage,
  Model,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  Container,
  KeybindingsManager,
  setKeybindings,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  ProcessTerminal,
  TuiMainScreen,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { AgentRecord } from "../src/types.ts";
import { continueRunningAgentNavigation, FocusedAgentController } from "../src/ui/focus-mode.ts";
import {
  FOCUSED_AGENT_RUNTIME_SYMBOL,
  type FocusedAgentRuntimeSource,
} from "../src/ui/focused-runtime.ts";
import { installMethodPatch } from "../src/ui/method-patch-registry.ts";
import { isFunction, isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { createSdkFixture, modellessHost } from "./sdk-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { makeAgentRecord } from "./fixtures/agents.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { hostTui } from "./fixtures/tui.ts";
import { makeTerminal, testModel } from "../../../tests/helpers/host-fixtures.ts";

initTheme("dark", false);

test("focused mouse routing isolates orchestrator reasoning and restores inherited predecessors", async (t) => {
  const thinking = (text: string): AssistantMessage => ({
    ...makeAssistantMessage("answer"),
    content: [{ type: "thinking", thinking: text }],
  });
  const document = new Container();
  document.addChild(new AssistantMessageComponent(thinking("Orchestrator reasoning")));
  const originalLines = document.render(100).map(stripTerminalSequences);
  const session = await quietSession(t);
  session.messages.push(thinking("Child reasoning"));
  const record = makeAgentRecord({
    id: "mouse-child",
    type: "implementer",
    status: "completed",
    session,
  });
  const tui = hostTui([document]);
  const controller = new FocusedAgentController({
    steer: () => true,
    abort: () => true,
    resume: () => promiseFrom(() => undefined),
    setFastMode: () => undefined,
  });
  try {
    assert.equal(controller.focus(record, tui, theme), true);
    const lines = document.render(100).map(stripTerminalSequences);
    const y = lines.findIndex((line) => line.includes("Child reasoning"));
    assert.ok(y >= 0);
    const click: TuiMouseEvent = {
      type: "click",
      button: "left",
      x: 2,
      y,
      screenX: 2,
      screenY: y,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    };
    assert.equal(document.handleMouse(click)?.handled, true);
    assert.match(document.render(100).map(stripTerminalSequences).join("\n"), /Thinking\.\.\./);
    assert.deepEqual(document.children[0].render(100).map(stripTerminalSequences), originalLines);
    assert.equal(document.handleMouse({ ...click, y: lines.length + 10 }), undefined);
    controller.unfocus();
    assert.ok(document.render === Container.prototype.render);
    assert.ok(document.handleMouse === Container.prototype.handleMouse);
    assert.equal(Object.hasOwn(document, "render"), false);
    assert.equal(Object.hasOwn(document, "handleMouse"), false);
    assert.deepEqual(document.render(100).map(stripTerminalSequences), originalLines);
    assert.equal(document.handleMouse(click)?.handled, true);
    assert.match(document.render(100).map(stripTerminalSequences).join("\n"), /Thinking\.\.\./);
  } finally {
    controller.dispose();
  }
});

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

type TestContextUsage = {
  percent: number | null;
  contextWindow: number;
  tokens: number | null;
};

type SessionThinkingLevel = AgentSession["thinkingLevel"];

async function quietSession(t: TestContext): Promise<AgentSession> {
  const { session } = await modellessHost(t);
  session.subscribe = () => () => {};
  return session;
}

function focusModel(id: string, name: string, provider: string, contextWindow = 0): Model<Api> {
  return { ...testModel(provider, id), name, api: "", baseUrl: "", contextWindow };
}

function presentAs(session: AgentSession, model: Model<Api>, thinkingLevel: SessionThinkingLevel) {
  Object.defineProperty(session, "model", { value: model });
  Object.defineProperty(session, "thinkingLevel", { value: thinkingLevel });
}

function reportStats(
  session: AgentSession,
  stats: () => Pick<
    ReturnType<AgentSession["getSessionStats"]>,
    "sessionId" | "cost" | "contextUsage"
  >,
) {
  const base = session.getSessionStats();
  session.getSessionStats = () => ({ ...base, ...stats() });
}

function isFocusedAgentRuntimeSource(value: RuntimeValue): value is FocusedAgentRuntimeSource {
  return isRuntimeRecord(value) && isFunction(value.current);
}

function currentFocusedRuntime() {
  const source = readGlobalSlot(FOCUSED_AGENT_RUNTIME_SYMBOL);
  return isFocusedAgentRuntimeSource(source) ? source.current() : undefined;
}

function makeUserMessage(content: string): UserMessage {
  return { role: "user", content, timestamp: Date.now() };
}

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeToolMessage(id: string, output: string): [AssistantMessage, ToolResultMessage] {
  return [
    {
      ...makeAssistantMessage(""),
      content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
      stopReason: "toolUse",
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: output }],
      isError: false,
      timestamp: Date.now(),
    },
  ];
}

type KeybindingDefinitions = ConstructorParameters<typeof KeybindingsManager>[0];
type KeybindingOverrides = NonNullable<ConstructorParameters<typeof KeybindingsManager>[1]>;

function useKeybindings(
  t: TestContext,
  extra: KeybindingDefinitions,
  overrides: KeybindingOverrides,
): void {
  const originalKeybindings = getKeybindings();
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, ...extra }, overrides));
  t.after(() => {
    setKeybindings(originalKeybindings);
  });
}

const THINKING_TOGGLE_KEY = "\x05";

function privateReasoningMessage(): AssistantMessage {
  return {
    ...makeAssistantMessage("Public child answer"),
    content: [
      { type: "thinking", thinking: "Private child reasoning" },
      { type: "text", text: "Public child answer" },
    ],
  };
}

function thinkingRecord(session: AgentSession): AgentRecord {
  return {
    id: "thinking-child",
    type: "implementer",
    description: "Thinking visibility regression",
    status: "completed",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session,
  };
}

class HostThinkingScreen {
  hidden: boolean;
  toggles = 0;
  readonly initiallyHidden: boolean;
  readonly main: AssistantMessageComponent;
  readonly document = new Container();
  readonly originalMainLines: readonly string[];
  readonly tui = new TuiMainScreen(new ProcessTerminal());
  readonly editor = {
    text: "",
    getText() {
      return this.text;
    },
    setText(text: string) {
      this.text = text;
    },
    render() {
      return [];
    },
    invalidate() {},
    handleInput: (data: string) => {
      if (getKeybindings().matches(data, "app.thinking.toggle")) {
        this.toggles++;
        this.hidden = !this.hidden;
        this.main.setHideThinkingBlock(this.hidden);
      }
    },
  };

  constructor(message: AssistantMessage, initiallyHidden: boolean) {
    this.hidden = initiallyHidden;
    this.initiallyHidden = initiallyHidden;
    this.main = new AssistantMessageComponent(message, initiallyHidden);
    this.document.addChild(this.main);
    this.originalMainLines = this.document.render(100);
    this.tui.requestRender = () => {};
    this.tui.addChild(this.document);
    this.tui.addChild(this.editor);
    this.tui.setFocus(this.editor);
  }

  render(): string {
    return this.document.render(100).map(stripTerminalSequences).join("\n");
  }

  assertHostUntouched(): void {
    assert.equal(this.hidden, this.initiallyHidden);
    assert.equal(this.toggles, 0);
  }

  assertChildVisibility(hidden: boolean): void {
    assert.equal(this.render().includes("Private child reasoning"), !hidden);
    assert.match(this.render(), /Public child answer/);
    this.assertHostUntouched();
    assert.deepEqual(this.main.render(100), this.originalMainLines);
  }
}

for (const initiallyHidden of [true, false]) {
  test(`focused thinking is local and seeded from the host (${initiallyHidden})`, async (t) => {
    useKeybindings(
      t,
      { "app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Toggle thinking" } },
      { "app.thinking.toggle": "ctrl+e" },
    );
    const { session } = await createSdkFixture();
    t.after(() => {
      session.dispose();
    });
    const message = privateReasoningMessage();
    session.sessionManager.appendMessage(message);
    session.refreshContext();
    const record = thinkingRecord(session);
    const screen = new HostThinkingScreen(message, initiallyHidden);
    const controller = new FocusedAgentController(
      {
        steer: () => true,
        abort: () => true,
        resume: () => promiseFrom(() => undefined),
        setFastMode: () => undefined,
      },
      { getHideThinkingBlock: () => screen.hidden },
    );
    t.after(() => {
      controller.dispose();
    });
    assert.equal(controller.focus(record, screen.tui, theme), true);
    screen.assertChildVisibility(initiallyHidden);
    screen.editor.handleInput(THINKING_TOGGLE_KEY);
    screen.assertChildVisibility(!initiallyHidden);
    screen.editor.handleInput(THINKING_TOGGLE_KEY);
    screen.assertChildVisibility(initiallyHidden);
    screen.editor.handleInput(THINKING_TOGGLE_KEY);
    controller.unfocus();
    screen.assertHostUntouched();
    assert.deepEqual(screen.document.render(100), screen.originalMainLines);
    assert.equal(controller.focus(record, screen.tui, theme), true);
    screen.assertChildVisibility(initiallyHidden);
  });
}

type FocusWidgetContent = NonNullable<
  Parameters<Parameters<FocusedAgentController["setUICtx"]>[0]["setWidget"]>[1]
>;
type CallRecord = { id: string; message: string };

const FAST_MODE_IDLE = {
  fastModeRequested: false,
  fastModeSupported: false,
  fastModeActive: false,
  fastModeRevision: 0,
};

function expectedRuntime(fields: {
  modelId: string;
  modelName: string;
  provider: string;
  thinking: string;
  costTotal: number | null;
  contextPercent: number | null;
  contextWindow: number | null;
  sessionId: string;
}) {
  return { ...fields, ...FAST_MODE_IDLE };
}

function orchestratorEditor(submits: string[], inputs: string[]) {
  return {
    text: "orchestrator draft",
    onSubmit(text: string) {
      submits.push(text);
    },
    getText() {
      return this.text;
    },
    setText(text: string) {
      this.text = text;
    },
    addToHistory(_text: string) {},
    render: (_width: number): string[] => [],
    invalidate() {},
    handleInput(data: string) {
      inputs.push(data);
      if (data === "\r") this.onSubmit?.(this.text);
    },
  };
}

const orchestratorRender = (_width: number) => ["ORCHESTRATOR CONVERSATION"];

class EscFocusScenario {
  readonly renderRequests: boolean[] = [];
  readonly listeners = new Set<AgentSessionEventListener>();
  readonly childEfforts: string[] = [];
  readonly selectedModels: Model<Api>[] = [];
  sessionCost = 2.5;
  sessionContext: TestContextUsage = { percent: 12.5, contextWindow: 200_000, tokens: null };
  readonly orchestratorSubmits: string[] = [];
  readonly orchestratorInputs: string[] = [];
  readonly steerCalls: CallRecord[] = [];
  readonly resumeCalls: CallRecord[] = [];
  readonly abortCalls: string[] = [];
  readonly events: CallRecord[] = [];
  readonly widgets = new Map<string, FocusWidgetContent>();
  readonly notifications: string[] = [];
  switcherUp = true;
  indicator: FocusWidgetContent | undefined;
  readonly editor = orchestratorEditor(this.orchestratorSubmits, this.orchestratorInputs);
  readonly orchestratorInput = ownMethod(this.editor, "handleInput");
  readonly document = {
    render: orchestratorRender,
    invalidate() {},
    children: [
      {
        markdownTransformers: [
          (markdown: string) => markdown.replace("focused agent answer", "MERMAID RENDERED"),
        ],
      },
    ],
  };
  readonly session: AgentSession;
  readonly fableSession: AgentSession;
  readonly opusSession: AgentSession;
  readonly focusedSessionId: string;
  readonly record: AgentRecord;
  readonly tui: TUI;
  readonly controller: FocusedAgentController;

  static async create(t: TestContext): Promise<EscFocusScenario> {
    const { session } = await modellessHost(t);
    const fableSession = (await modellessHost(t)).session;
    const opusSession = (await modellessHost(t)).session;
    const scenario = new EscFocusScenario(session, fableSession, opusSession);
    t.after(() => {
      scenario.controller.dispose();
    });
    return scenario;
  }

  private constructor(
    session: AgentSession,
    fableSession: AgentSession,
    opusSession: AgentSession,
  ) {
    this.session = session;
    this.fableSession = fableSession;
    this.opusSession = opusSession;
    this.instrumentSession();
    this.focusedSessionId = session.sessionManager.getSessionId();
    this.record = makeAgentRecord({
      id: "agent-7",
      type: "implementer",
      handle: "implementer",
      description: "focused work",
      status: "running",
      toolUses: 0,
      startedAt: Date.now(),
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      compactionCount: 0,
      session,
    });
    const editorContainer = new Container();
    editorContainer.addChild(this.editor);
    const tui = hostTui([this.document, editorContainer], this.editor);
    tui.requestRender = (force?: boolean) => {
      this.renderRequests.push(force === true);
    };
    this.tui = tui;
    this.controller = this.createController();
    this.controller.setUICtx({
      setWidget: (key, content) => {
        if (content === undefined) this.widgets.delete(key);
        else this.widgets.set(key, content);
      },
      notify: (message) => {
        this.notifications.push(message);
      },
    });
  }

  private instrumentSession(): void {
    const session = this.session;
    Object.defineProperty(session, "sessionId", { value: "focused-session" });
    presentAs(session, focusModel("gpt-5.6-terra", "GPT-5.6 Terra", "openai-codex"), "medium");
    reportStats(session, () => ({
      sessionId: "focused-session",
      cost: this.sessionCost,
      contextUsage: this.sessionContext,
    }));
    session.messages.push(
      makeUserMessage("inspect the focused task"),
      makeAssistantMessage("focused agent answer"),
    );
    session.subscribe = (listener: AgentSessionEventListener) => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    };
    session.setModel = (model: Model<Api>) =>
      promiseFrom(() => {
        this.selectedModels.push(model);
      });
    session.setThinkingLevel = (level) => {
      this.childEfforts.push(level);
    };
  }

  private createController(): FocusedAgentController {
    const record = this.record;
    return new FocusedAgentController(
      {
        steer: (id, message) => {
          this.steerCalls.push({ id, message });
          return record.status === "running";
        },
        abort: (id) => {
          this.abortCalls.push(id);
          record.status = "aborted";
          return true;
        },
        resume: (id, message) =>
          promiseFrom(() => {
            this.resumeCalls.push({ id, message });
            return record;
          }),
        setFastMode(id, requested) {
          if (id !== record.id) return undefined;
          record.fastModeRequested = requested;
          record.fastModeRevision = (record.fastModeRevision ?? 0) + 1;
          return record;
        },
      },
      {
        onSteered: (id, message) => this.events.push({ id, message }),
        hasSwitcher: () => this.switcherUp,
        resolveModel: () => focusModel("gpt-5.6-luna", "GPT-5.6 Luna", "openai-codex"),
      },
    );
  }

  renderIndicator(): string[] {
    const indicator = this.indicator;
    if (!(indicator instanceof Function)) return [];
    return indicator(this.tui, theme).render(100);
  }

  submit(text: string): void {
    this.editor.setText(text);
    this.editor.handleInput("\r");
  }
}

function assertRuntimeFollowsSession(s: EscFocusScenario): void {
  const terra = { modelId: "gpt-5.6-terra", modelName: "GPT-5.6 Terra", provider: "openai-codex" };
  assert.equal(s.controller.focus(s.record, s.tui, theme), true);
  assert.deepEqual(
    currentFocusedRuntime(),
    expectedRuntime({
      ...terra,
      thinking: "medium",
      costTotal: 2.5,
      contextPercent: 12.5,
      contextWindow: 200_000,
      sessionId: s.focusedSessionId,
    }),
  );
  s.sessionCost = 3.75;
  s.sessionContext = { percent: null, contextWindow: 200_000, tokens: null };
  assert.deepEqual(
    currentFocusedRuntime(),
    expectedRuntime({
      ...terra,
      thinking: "medium",
      costTotal: 3.75,
      contextPercent: null,
      contextWindow: 200_000,
      sessionId: s.focusedSessionId,
    }),
  );
  presentAs(s.fableSession, focusModel("claude-fable-5", "Claude Fable 5", "anthropic"), "high");
  reportStats(s.fableSession, () => ({
    sessionId: "replacement-session",
    cost: 0.75,
    contextUsage: { percent: 1, contextWindow: 300_000, tokens: 3_000 },
  }));
  s.record.session = s.fableSession;
  assert.deepEqual(
    currentFocusedRuntime(),
    expectedRuntime({
      modelId: "claude-fable-5",
      modelName: "Claude Fable 5",
      provider: "anthropic",
      thinking: "high",
      costTotal: 0.75,
      contextPercent: 1,
      contextWindow: 300_000,
      sessionId: s.fableSession.sessionManager.getSessionId(),
    }),
  );
}

function assertRuntimeSurvivesMissingStats(s: EscFocusScenario): void {
  const opus = { modelId: "claude-opus-5", modelName: "Claude Opus 5", provider: "anthropic" };
  presentAs(
    s.opusSession,
    focusModel("claude-opus-5", "Claude Opus 5", "anthropic", 524_288),
    "xhigh",
  );
  s.opusSession.getSessionStats = () => {
    throw new Error("stats unavailable");
  };
  s.record.session = s.opusSession;
  const opusSessionId = s.opusSession.sessionManager.getSessionId();
  assert.deepEqual(
    currentFocusedRuntime(),
    expectedRuntime({
      ...opus,
      thinking: "xhigh",
      costTotal: null,
      contextPercent: null,
      contextWindow: 524_288,
      sessionId: opusSessionId,
    }),
  );
  s.record.session = undefined;
  assert.deepEqual(
    currentFocusedRuntime(),
    expectedRuntime({
      ...opus,
      thinking: "xhigh",
      costTotal: null,
      contextPercent: null,
      contextWindow: null,
      sessionId: opusSessionId,
    }),
    "an evicted focused session keeps child identity but never exposes main usage",
  );
  s.record.session = s.session;
}

function assertFocusedView(s: EscFocusScenario): void {
  assert.deepEqual(s.controller.getState(), { kind: "agent", agentId: "agent-7" });
  const focusedRender = s.document.render(100).join("\n");
  assert.match(focusedRender, /MERMAID RENDERED/);
  assert.doesNotMatch(focusedRender, /ORCHESTRATOR CONVERSATION/);
  assert.equal(s.widgets.has("subagent-focus"), true);
  s.indicator = s.widgets.get("subagent-focus");
  assert.deepEqual(s.renderIndicator(), []);
  assert.equal(s.editor.getText(), "");
}

async function runFocusedCommands(s: EscFocusScenario): Promise<void> {
  for (const command of ["/model openai-codex/gpt-5.6-luna", "/effort high", "/fast on"]) {
    s.submit(command);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.selectedModels[0]?.id, "gpt-5.6-luna");
  assert.deepEqual(s.childEfforts, ["high"]);
  assert.equal(s.record.fastModeRequested, true);
  assert.deepEqual(
    s.orchestratorSubmits,
    [],
    "focused commands never reach the main command router",
  );
  assert.deepEqual(s.steerCalls, [], "focused commands are not sent to the model as steering text");

  s.session.messages.push(makeAssistantMessage("streamed progress"));
  for (const listener of s.listeners) listener({ type: "agent_settled", aborted: false });
  assert.match(s.document.render(100).join("\n"), /streamed progress/);
  assert.equal(s.renderRequests.length > 0, true);
}

async function assertSteerThenResume(s: EscFocusScenario): Promise<void> {
  s.submit("change direction");
  assert.deepEqual(s.steerCalls, [{ id: "agent-7", message: "change direction" }]);
  assert.deepEqual(s.events, [{ id: "agent-7", message: "change direction" }]);
  assert.deepEqual(s.orchestratorSubmits, []);
  assert.equal(s.editor.getText(), "");

  s.record.status = "completed";
  s.submit("follow up");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.orchestratorSubmits, []);
  assert.equal(s.editor.getText(), "");
  assert.deepEqual(s.resumeCalls, [{ id: "agent-7", message: "follow up" }]);
  assert.match(s.notifications.at(-1) ?? "", /Resuming/);

  const realSession = s.record.session;
  s.record.session = undefined;
  s.submit("must not reach main");
  assert.equal(s.editor.getText(), "must not reach main");
  assert.equal(s.resumeCalls.length, 1, "no second resume for a session-less record");
  assert.match(s.notifications.at(-1) ?? "", /cannot be steered/);
  s.record.session = realSession;
}

function assertEscKeepsFocus(s: EscFocusScenario): void {
  s.editor.setText("still focused");
  s.editor.handleInput("\x1b");
  assert.deepEqual(s.controller.getState(), { kind: "agent", agentId: "agent-7" });
  assert.equal(s.controller.getFocusedAgentId(), "agent-7");
  assert.equal(s.editor.getText(), "still focused");
  assert.equal(s.orchestratorInputs.includes("\x1b"), false, "Esc is swallowed while focused");
  s.editor.setText("");
}

function assertEscRestoresPredecessors(s: EscFocusScenario): void {
  s.switcherUp = false;
  assert.match(s.renderIndicator()[0] ?? "", /Esc returns to main/);
  s.editor.handleInput("\x1b");
  assert.deepEqual(s.controller.getState(), { kind: "orchestrator" });
  assert.equal(currentFocusedRuntime(), undefined, "unfocus clears the shared runtime");
  assert.equal(s.controller.getFocusedAgentId(), undefined);
  assert.equal(s.document.render, orchestratorRender);
  assert.ok(s.editor.handleInput === s.orchestratorInput);
  assert.equal(s.editor.getText(), "orchestrator draft");
  assert.deepEqual(s.document.render(100), ["ORCHESTRATOR CONVERSATION"]);
  assert.equal(s.widgets.has("subagent-focus"), false);
  assert.equal(s.listeners.size, 0);

  s.submit("back on main");
  assert.deepEqual(s.orchestratorSubmits, ["back on main"]);
  assert.equal(s.renderRequests.includes(true), true);
}

test("focus survives Esc and restores exact predecessors on exit", async (t) => {
  const s = await EscFocusScenario.create(t);
  assertRuntimeFollowsSession(s);
  assertRuntimeSurvivesMissingStats(s);
  assertFocusedView(s);
  await runFocusedCommands(s);
  await assertSteerThenResume(s);
  assertEscKeepsFocus(s);
  assertEscRestoresPredecessors(s);

  assert.equal(s.controller.focus(s.record, s.tui, theme), true);
  assert.notEqual(currentFocusedRuntime(), undefined);
  s.controller.dispose();
  assert.equal(currentFocusedRuntime(), undefined, "dispose clears the shared runtime");
});

test("/exit at a focused prompt stops the agent instead of quitting pi", async (t) => {
  const record = makeAgentRecord({
    id: "agent-9",
    type: "implementer",
    handle: "implementer",
    description: "focused work",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session: await quietSession(t),
  });
  const orchestratorInputs: string[] = [];
  const editor = {
    text: "",
    onSubmit(_text: string) {},
    getText() {
      return this.text;
    },
    setText(text: string) {
      this.text = text;
    },
    addToHistory(_text: string) {},
    render: (_width: number): string[] => [],
    invalidate() {},
    handleInput(data: string) {
      orchestratorInputs.push(data);
    },
  };
  const document = { render: (_width: number) => ["ORCHESTRATOR"], invalidate() {} };
  const editorContainer = new Container();
  editorContainer.addChild(editor);
  const tui = hostTui([document, editorContainer], editor);
  const aborted: string[] = [];
  const notifications: string[] = [];
  const controller = new FocusedAgentController(
    {
      steer: () => true,
      abort(id) {
        aborted.push(id);
        return true;
      },
      resume() {
        return promiseFrom(() => {
          return undefined;
        });
      },
      setFastMode: () => undefined,
    },
    { hasSwitcher: () => true },
  );
  controller.setUICtx({
    setWidget() {},
    notify(message) {
      notifications.push(message);
    },
  });

  assert.equal(controller.focus(record, tui, theme), true);
  editor.setText("/exit");
  editor.handleInput("\r");

  assert.deepEqual(aborted, ["agent-9"], "/exit stops the focused agent");
  assert.deepEqual(controller.getState(), { kind: "orchestrator" }, "and leaves focus");
  assert.equal(orchestratorInputs.includes("\r"), false, "pi never sees the command");
  assert.match(notifications.at(-1) ?? "", /Stopped @implementer/);
});

const EXPAND_KEY = "\x05";
const DEQUEUE_KEY = "\x04";

function longOutput(prefix: string): string {
  return Array.from(
    { length: 30 },
    (_, index) => `${prefix}-${String(index + 1).padStart(2, "0")}`,
  ).join("\n");
}

interface FocusedSessionProbe {
  session: AgentSession;
  listeners: Set<AgentSessionEventListener>;
  fire(): void;
}

async function focusedSessionProbe(t: TestContext, id: string): Promise<FocusedSessionProbe> {
  const listeners = new Set<AgentSessionEventListener>();
  const steering = [`${id} steering`];
  const followUp = [`${id} follow-up`];
  const { session } = await modellessHost(t);
  Object.defineProperty(session, "thinkingLevel", { value: "medium" });
  session.messages.push(
    makeUserMessage(`${id} task`),
    ...makeToolMessage(`${id}-tool`, longOutput(`${id}-tool`)),
  );
  session.subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  session.getSteeringMessages = () => steering;
  session.getFollowUpMessages = () => followUp;
  session.getToolDefinition = () => undefined;
  session.sessionManager.getCwd = () => "/project";
  return {
    session,
    listeners,
    fire: () => {
      for (const listener of listeners) listener({ type: "agent_settled", aborted: false });
    },
  };
}

function switchRecord(id: string, session: AgentSession): AgentRecord {
  return makeAgentRecord({
    id,
    type: "implementer",
    handle: id.toLowerCase(),
    description: `${id} focused work`,
    status: "running",
    toolUses: 1,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session,
  });
}

class MainScreenState {
  expanded = false;
  expandActions = 0;
  dequeueActions = 0;
  readonly pendingQueue = ["MAIN QUEUED"];
  readonly submits: string[] = [];
}

function mainEditor(state: MainScreenState) {
  return {
    text: "main draft",
    onSubmit(text: string) {
      state.submits.push(text);
    },
    getText() {
      return this.text;
    },
    setText(text: string) {
      this.text = text;
    },
    addToHistory(_text: string) {},
    render: (_width: number): string[] => [],
    invalidate() {},
    handleInput(data: string) {
      if (data === EXPAND_KEY) {
        state.expanded = !state.expanded;
        state.expandActions += 1;
      }
      if (data === DEQUEUE_KEY) {
        state.dequeueActions += 1;
        this.text = state.pendingQueue.shift() ?? this.text;
      }
      if (data === "\r") this.onSubmit?.(this.text);
    },
  };
}

const mainTranscriptRender = (_width: number) => ["MAIN TRANSCRIPT"];
const mainPendingRender = (_width: number) => ["MAIN STEERING"];

function renderLines(component: { render(width: number): string[] }): string {
  return component
    .render(120)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
}

class FocusSwitchScenario {
  readonly mainState = new MainScreenState();
  readonly focusedSteers: CallRecord[] = [];
  readonly document = { render: mainTranscriptRender, invalidate() {} };
  readonly pendingMessages = { render: mainPendingRender, invalidate() {} };
  readonly editor = mainEditor(this.mainState);
  readonly orchestratorInput = ownMethod(this.editor, "handleInput");
  readonly a: FocusedSessionProbe;
  readonly b: FocusedSessionProbe;
  readonly recordA: AgentRecord;
  readonly recordB: AgentRecord;
  readonly tui: TUI;
  readonly controller: FocusedAgentController;

  static async create(t: TestContext): Promise<FocusSwitchScenario> {
    useKeybindings(
      t,
      {
        "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
        "app.message.dequeue": { defaultKeys: "alt+down", description: "Dequeue message" },
      },
      { "app.tools.expand": "ctrl+e", "app.message.dequeue": "ctrl+d" },
    );
    const a = await focusedSessionProbe(t, "A");
    const b = await focusedSessionProbe(t, "B");
    const scenario = new FocusSwitchScenario(a, b);
    t.after(() => {
      scenario.controller.dispose();
    });
    scenario.controller.setUICtx({ setWidget() {}, notify() {} });
    return scenario;
  }

  private constructor(a: FocusedSessionProbe, b: FocusedSessionProbe) {
    this.a = a;
    this.b = b;
    this.recordA = switchRecord("A", a.session);
    this.recordB = switchRecord("B", b.session);
    const records = new Map([
      [this.recordA.id, this.recordA],
      [this.recordB.id, this.recordB],
    ]);
    const editorContainer = new Container();
    editorContainer.addChild(this.editor);
    this.tui = hostTui(
      [this.document, this.pendingMessages, editorContainer],
      this.editor,
      makeTerminal({ columns: 120, rows: 40 }),
    );
    this.controller = new FocusedAgentController(
      {
        steer: (id, message) => {
          this.focusedSteers.push({ id, message });
          return records.get(id)?.status === "running";
        },
        abort: () => true,
        resume() {
          return promiseFrom(() => {
            return undefined;
          });
        },
        setFastMode: () => undefined,
      },
      { hasSwitcher: () => true },
    );
  }

  renderDocument(): string {
    return renderLines(this.document);
  }

  renderPending(): string {
    return renderLines(this.pendingMessages);
  }
}

function assertFocusedAIsolatesMainActions(s: FocusSwitchScenario): void {
  assert.equal(s.controller.focus(s.recordA, s.tui, theme), true);
  assert.equal(s.a.listeners.size, 1);
  assert.equal(s.renderPending().includes("MAIN STEERING"), false);
  assert.match(s.renderPending(), /A steering/);
  assert.match(s.renderPending(), /A follow-up/);
  assert.doesNotMatch(s.renderPending(), /B steering/);
  assert.doesNotMatch(s.renderDocument(), /A-tool-30/);

  s.editor.handleInput(EXPAND_KEY);
  assert.equal(s.mainState.expandActions, 0, "focused expand never invokes the main action");
  assert.equal(s.mainState.expanded, false, "focused expand never mutates main state");
  assert.match(s.renderDocument(), /A-tool-30/);

  s.editor.handleInput(DEQUEUE_KEY);
  assert.equal(s.mainState.dequeueActions, 0, "focused dequeue never invokes the main action");
  assert.deepEqual(s.mainState.pendingQueue, ["MAIN QUEUED"], "hidden main queue stays unchanged");
  assert.equal(s.editor.getText(), "", "hidden main message never enters the focused editor");
}

function assertSwitchToB(s: FocusSwitchScenario): void {
  assert.equal(s.controller.focus(s.recordB, s.tui, theme), true);
  assert.equal(s.a.listeners.size, 0, "A subscription is synchronously disposed");
  assert.equal(s.b.listeners.size, 1);
  assert.match(s.renderDocument(), /B task/);
  assert.doesNotMatch(s.renderDocument(), /A task/);
  assert.doesNotMatch(s.renderDocument(), /B-tool-30/, "B starts independently collapsed");
  assert.match(s.renderPending(), /B steering/);
  assert.doesNotMatch(s.renderPending(), /A steering|MAIN STEERING/);

  s.editor.setText("message after switch");
  s.editor.handleInput("\r");
  assert.deepEqual(s.focusedSteers, [{ id: "B", message: "message after switch" }]);
  assert.deepEqual(s.mainState.submits, []);
}

function assertReturnToA(s: FocusSwitchScenario): void {
  assert.equal(s.controller.focus(s.recordA, s.tui, theme), true);
  assert.equal(s.b.listeners.size, 0, "B subscription is synchronously disposed");
  assert.equal(s.a.listeners.size, 1);
  assert.match(s.renderDocument(), /A-tool-30/, "returning to A restores A expansion");
  const [newToolCall, newToolResult] = makeToolMessage("A-new-tool", longOutput("A-new"));
  s.a.session.messages.push(newToolCall, newToolResult);
  s.a.fire();
  assert.match(s.renderDocument(), /A-new-30/, "new tool output honors A expansion state");
}

function assertMainRestored(s: FocusSwitchScenario): void {
  s.controller.unfocus();
  assert.equal(s.a.listeners.size, 0);
  assert.equal(s.document.render, mainTranscriptRender);
  assert.equal(s.pendingMessages.render, mainPendingRender);
  assert.ok(s.editor.handleInput === s.orchestratorInput);
  assert.deepEqual(s.document.render(120), ["MAIN TRANSCRIPT"]);
  assert.deepEqual(s.pendingMessages.render(120), ["MAIN STEERING"]);
  assert.equal(s.editor.getText(), "main draft");

  s.editor.handleInput(EXPAND_KEY);
  assert.equal(s.mainState.expandActions, 1, "the next expand action belongs to main again");
  assert.equal(s.mainState.expanded, true);
  s.editor.handleInput(DEQUEUE_KEY);
  assert.equal(s.mainState.dequeueActions, 1, "the next dequeue action belongs to main again");
  assert.deepEqual(s.mainState.pendingQueue, []);
  assert.equal(s.editor.getText(), "MAIN QUEUED");
  s.editor.setText("main submit restored");
  s.editor.handleInput("\r");
  assert.deepEqual(s.mainState.submits, ["main submit restored"]);
}

test("focus switch isolates expansion, dequeue, pending UI, subscriptions, and input ownership", async (t) => {
  const s = await FocusSwitchScenario.create(t);
  assertFocusedAIsolatesMainActions(s);
  assertSwitchToB(s);
  assertReturnToA(s);
  assertMainRestored(s);
});

test("focused running-agent navigation does not reopen a key-consuming selector", async () => {
  let reopenCalls = 0;
  const focused = await continueRunningAgentNavigation(true, () =>
    promiseFrom(() => {
      reopenCalls += 1;
      return false;
    }),
  );

  assert.equal(focused, true);
  assert.equal(reopenCalls, 0);

  const propagated = await continueRunningAgentNavigation(false, () =>
    promiseFrom(() => {
      reopenCalls += 1;
      return true;
    }),
  );
  assert.equal(propagated, true, "a nested focus request propagates to the parent menu");
  assert.equal(reopenCalls, 1);
});

test("patch cleanup leaves a newer extension wrapper installed", () => {
  const target = { render: () => ["main"] };
  const cleanup = installMethodPatch(target, "render", "focused-conversation-render", () => [
    "focused",
  ]);
  const focusedWrapper = target.render;
  const newerWrapper = () => ["newer", ...focusedWrapper()];
  target.render = newerWrapper;

  cleanup();

  assert.equal(target.render, newerWrapper);
  assert.deepEqual(target.render(), ["newer", "main"]);
});
