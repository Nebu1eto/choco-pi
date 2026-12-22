import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { arr, compile, map, str } from "@earendil-works/pi-schema";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import type { RuntimeValue } from "../../../profile/extensions/lib/runtime-values.ts";
import { readGolden } from "../../../tests/helpers/golden.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

const PROVIDER_SYMBOL: unique symbol = Symbol.for("choco-pi.preferences-provider");
const EDITOR_FACTORY_MARK: unique symbol = Symbol.for("pi-zentui.editor-factory");
const EDITOR_BASE_MARK: unique symbol = Symbol.for("pi-zentui.editor-base-factory");

type Handler = (event: RuntimeValue, ctx: HostContext) => Promise<void> | void;
type ActivationModule = ZentuiModuleRecord & { default: (pi: FakePi) => Promise<void> };
type FooterComponent = { render: (width: number) => string[]; dispose?: () => void };
type FooterData = {
  onBranchChange: () => () => void;
  getExtensionStatuses: () => ReadonlyMap<string, string>;
};
type FooterFactory = (
  tui: { requestRender: () => void },
  theme: HostTheme,
  data: FooterData,
) => FooterComponent;
type EditorFactory = (() => RuntimeValue) & {
  [EDITOR_FACTORY_MARK]?: boolean;
  [EDITOR_BASE_MARK]?: EditorFactory;
};
type PanelHandle = { handleInput: (data: string) => void; dispose: () => void };
type PreferencesProvider = { createPanel: (options: RuntimeValue) => PanelHandle };
type ProviderRegistry = typeof globalThis & { [PROVIDER_SYMBOL]?: PreferencesProvider };
type HostTheme = typeof theme;
type HostContext = ReturnType<typeof createHost>["ctx"];
type Emit = (name: string, event: RuntimeValue, ctx: HostContext) => Promise<void>;
type FakePi = ReturnType<typeof createPi>["pi"];
type Step = { name: string; run: () => Promise<void> | void; notification?: string };

const GOLDEN_URL = new URL("./fixtures/zentui-activation.golden.json", import.meta.url);
const goldenValidator = compile(map(arr(str())));
const RIGHT = "\u001b[C";
const DOWN = "\u001b[B";

initTheme("dark", false);

const theme = {
  fg: (role: string, text: string) => `<${role}>${text}`,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => `*${text}*`,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
};

const foreignEditorFactory: EditorFactory = () => undefined;

function describeEditorFactory(factory: EditorFactory | undefined): string {
  if (factory === undefined) return "none";
  if (factory === foreignEditorFactory) return "foreign";
  if (factory[EDITOR_FACTORY_MARK] !== true) return "other";
  const base = factory[EDITOR_BASE_MARK];
  if (base === undefined) return "zentui";
  return base === foreignEditorFactory ? "zentui wrapping foreign" : "zentui wrapping other";
}

function createHostUi(log: string[], initialEditor: EditorFactory | undefined) {
  let editorFactory = initialEditor;
  let editorText = "draft";
  let footer: FooterComponent | undefined;
  const tui = { requestRender: () => {} };
  const footerData: FooterData = {
    onBranchChange: () => () => {},
    getExtensionStatuses: () => new Map([["lsp", "ready"]]),
  };
  const ui = {
    theme,
    getEditorComponent: () => editorFactory,
    getEditorText: () => editorText,
    setEditorText: (text: string) => {
      log.push(`setEditorText(${JSON.stringify([text])})`);
      editorText = text;
    },
    setEditorComponent: (factory: EditorFactory | undefined) => {
      log.push(`setEditorComponent(${describeEditorFactory(factory)})`);
      editorFactory = factory;
    },
    setFooter: (factory: FooterFactory | undefined) => {
      log.push(`setFooter(${factory === undefined ? "none" : "factory"})`);
      const previous = footer;
      footer = undefined;
      previous?.dispose?.();
      footer = factory?.(tui, theme, footerData);
    },
    notify: (message: string, level: string) => {
      log.push(`notify(${JSON.stringify([message, level])})`);
    },
    setWorkingMessage: () => {
      log.push("setWorkingMessage");
    },
    setWorkingIndicator: () => {
      log.push("setWorkingIndicator");
    },
  };
  return { ui, renderFooter: () => footer?.render(120) ?? [] };
}

function createHost(cwd: string, initialEditor: EditorFactory | undefined) {
  const log: string[] = [];
  const { ui, renderFooter } = createHostUi(log, initialEditor);
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    ui,
    model: { contextWindow: 200_000 },
    getContextUsage: () => ({ percent: 10, contextWindow: 200_000, tokens: 20_000 }),
    sessionManager: {
      getSessionName: () => "Session",
      getEntries: () => [],
      buildContextEntries: () => [],
    },
    isIdle: () => true,
  };
  return {
    ctx,
    log,
    footer: () => renderFooter().map((line) => stripVTControlCharacters(line)),
  };
}

function createPi(log: string[]) {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerEntryRenderer: (type: string) => {
      log.push(`registerEntryRenderer(${type})`);
    },
    getThinkingLevel: () => "high",
    appendEntry: (type: string, data: Record<string, RuntimeValue>) => {
      log.push(`appendEntry(${type}: ${Object.keys(data).sort().join(",")})`);
    },
  };
  const emit: Emit = async (name, event, ctx) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  return { pi, emit, events: () => [...handlers.keys()].sort() };
}

type Host = ReturnType<typeof createHost>;

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const NOTIFICATION_TIMEOUT_MS = 20_000;

async function waitForNotification(log: readonly string[], prefix: string): Promise<void> {
  const entry = `notify(${JSON.stringify([prefix]).slice(0, -2)}`;
  const deadline = performance.now() + NOTIFICATION_TIMEOUT_MS;
  while (!log.some((line) => line.startsWith(entry))) {
    assert.ok(
      performance.now() < deadline,
      `no "${prefix}" notification in ${JSON.stringify(log)}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function assistantMessage(stopReason: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    timestamp: 1,
  };
}

function providerRegistry(): ProviderRegistry {
  return globalThis;
}

function changeSetting(host: Host, name: string, keys: string[], notification: string): Step {
  const run = () => {
    const provider = providerRegistry()[PROVIDER_SYMBOL];
    assert.ok(provider, "the activation registers a preferences provider");
    const panel = provider.createPanel({
      ctx: host.ctx,
      tui: { requestRender: () => {} },
      theme,
      onOutcome: () => {},
    });
    try {
      for (const key of keys) panel.handleInput(key);
    } finally {
      panel.dispose();
    }
  };
  return { name, run, notification };
}

function hostEventSteps(host: Host, emit: Emit): Step[] {
  const fire =
    (name: string, event: RuntimeValue = {}) =>
    () =>
      emit(name, event, host.ctx);
  const tool = { toolCallId: "t1", toolName: "read" };
  return [
    { name: "session_start", run: fire("session_start", { reason: "startup" }) },
    { name: "agent_start", run: fire("agent_start") },
    { name: "turn_start", run: fire("turn_start") },
    { name: "message_update", run: fire("message_update", { message: assistantMessage("stop") }) },
    { name: "tool_execution_start", run: fire("tool_execution_start", tool) },
    { name: "tool_execution_end", run: fire("tool_execution_end", tool) },
    { name: "message_end", run: fire("message_end", { message: assistantMessage("stop") }) },
    { name: "agent_end", run: fire("agent_end") },
    { name: "agent_settled", run: fire("agent_settled") },
    { name: "model_select", run: fire("model_select") },
    { name: "session_compact", run: fire("session_compact") },
    { name: "session_tree", run: fire("session_tree") },
  ];
}

function settingSteps(host: Host, emit: Emit): Step[] {
  const fire = (name: string) => () => emit(name, {}, host.ctx);
  const footerStyle = (name: string) =>
    changeSetting(host, name, [RIGHT, RIGHT, RIGHT, RIGHT, " "], "Footer style:");
  return [
    changeSetting(host, "selector-borders-off", [" "], "Selector borders:"),
    changeSetting(host, "editor-off", [RIGHT, " "], "Editor:"),
    changeSetting(host, "editor-on", [RIGHT, " "], "Editor:"),
    changeSetting(host, "editor-minimalist", [RIGHT, DOWN, " ", " "], "Editor style: Minimalist"),
    { name: "agent_start-minimalist", run: fire("agent_start") },
    { name: "agent_end-minimalist", run: fire("agent_end") },
    changeSetting(host, "editor-opencode", [RIGHT, DOWN, " "], "Editor style:"),
    changeSetting(host, "user-messages-toggle", [RIGHT, RIGHT, " "], "User messages:"),
    changeSetting(host, "working-line-on", [RIGHT, RIGHT, RIGHT, " "], "Working line:"),
    { name: "agent_start-working", run: fire("agent_start") },
    { name: "agent_settled-working", run: fire("agent_settled") },
    footerStyle("footer-style-next"),
    footerStyle("footer-style-next-2"),
    footerStyle("footer-style-next-3"),
    { name: "session_shutdown", run: fire("session_shutdown") },
  ];
}

async function recordSession(
  label: string,
  host: Host,
  emit: Emit,
): Promise<Record<string, string[]>> {
  const transcript: Record<string, string[]> = {};
  for (const step of [...hostEventSteps(host, emit), ...settingSteps(host, emit)]) {
    await step.run();
    if (step.notification !== undefined) await waitForNotification(host.log, step.notification);
    await settle();
    transcript[`${label}/${step.name}`] = [...host.log.splice(0), "--- footer", ...host.footer()];
  }
  return transcript;
}

function isActivationModule(module: ZentuiModuleRecord): module is ActivationModule {
  return exportsFunctions(module, ["default"]);
}

async function recordActivation(root: string): Promise<Record<string, string[]>> {
  const cwd = path.join(root, "project");
  await mkdir(cwd);
  const activationLog: string[] = [];
  const { pi, emit, events } = createPi(activationLog);
  const module = await loadZentuiModule("index.js");
  assert.ok(isActivationModule(module));
  await module.default(pi);
  const standalone = createHost(cwd, undefined);
  const wrapped = createHost(cwd, foreignEditorFactory);
  standalone.log.push(...activationLog.splice(0), `events: ${events().join(",")}`);
  return {
    ...(await recordSession("standalone", standalone, emit)),
    ...(await recordSession("wrapped", wrapped, emit)),
  };
}

test("the zentui activation replays its recorded host transcript", async (t) => {
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "zentui-activation-"));
  t.mock.method(Math, "random", () => 0.5);
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const [transcript, golden] = await Promise.all([
    recordActivation(root),
    readGolden(GOLDEN_URL, goldenValidator),
  ]);
  assert.deepEqual(transcript, golden);
});
