import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  DefaultResourceLoader,
  type EventBus,
  type Extension,
  type ExtensionContext,
  type ExtensionUIContext,
  type ExtensionWidgetOptions,
  type RegisteredCommand,
  type RegisteredTool,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { arr, bool, compile, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { isString, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { finiteNum } from "@choco-pi/shared/value-guards";

import { toSnakeCaseKeys } from "../../../profile/extensions/lib/tool-output-keys.ts";
import { runInChildSessionContext } from "../../choco-pi-subagents/src/child-context.ts";
import shellsExtension, {
  type ShellNotificationTheme,
  renderShellCompletion,
} from "../src/index.ts";
import { ShellManager } from "../src/shell-manager.ts";
import type {
  ShellSectionProvider,
  ShellSectionRegistration,
} from "../../choco-pi-subagents/src/ui/shell-section-contract.ts";
import { createHostFixtures } from "./helpers/host-fixtures.ts";
import {
  type DeliveryOptionsView,
  isDeliveryOptions,
  isErrorDetails,
  isListDetails,
  isReadDetails,
  isShellCompletionDetails,
  isShellDetails,
  isShellLifecyclePayload,
  isToolResult,
  type ShellCompletionDetailsView,
  type ShellLifecyclePayloadView,
  type ToolResultView,
} from "./helpers/shell-schemas.ts";

const managerKey = Symbol.for("choco-pi-shells:manager");
const subagentsManagerKey = Symbol.for("pi-subagents:manager");
const packageCwd = resolve(import.meta.dirname, "..");
const host = createHostFixtures(packageCwd);
const KNOWN_EVENTS = new Set([
  "session_start",
  "tool_execution_start",
  "agent_start",
  "agent_end",
  "turn_end",
  "agent_before_settle",
  "session_shutdown",
]);

type ToolResult = ToolResultView;

const ToolParametersSchema = obj(
  {
    type: opt(str()),
    properties: opt(
      map(
        obj(
          {
            type: opt(str()),
            description: opt(str()),
            minimum: opt(finiteNum()),
            maximum: opt(finiteNum()),
          },
          { open: true },
        ),
      ),
    ),
    required: opt(arr(str())),
    additionalProperties: opt(bool()),
  },
  { open: true },
);

const isToolParameters = compile(ToolParametersSchema).check;
const isCompletionWire = compile(obj({ shells: arr(map(unknown())) }, { open: true })).check;
const isReadWire = compile(
  obj({ shell: map(unknown()), stdout: map(unknown()) }, { open: true }),
).check;

type HostHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];

interface ShellToolParams {
  command?: string;
  cwd?: string;
  name?: string;
  shell_id?: string;
  stdout_offset?: number;
  stderr_offset?: number;
  max_bytes?: number;
}

interface TestContext {
  cwd: string;
  hasUI: boolean;
  mode: "tui" | "print" | "json" | "rpc";
  sessionManager: { getSessionId(): string };
  ui: TestUI;
}

interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type?: string;
    properties?: Record<
      string,
      { type?: string; description?: string; minimum?: number; maximum?: number }
    >;
    required?: string[];
    additionalProperties?: boolean;
  };
  execute(
    toolCallId: string,
    params: ShellToolParams,
    signal: AbortSignal,
    onUpdate: () => void,
    ctx: TestContext,
  ): Promise<ToolResult>;
}

interface CommandDefinition {
  description: string;
  handler(args: string, ctx: TestContext): Promise<void>;
}

interface ShutdownEventFixture {
  type?: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
}

interface SessionEventFixture {
  type?: "session_start" | "tool_execution_start" | "agent_start" | "agent_end" | "turn_end";
}
type LifecycleHandler = (
  event: SessionEventFixture | ShutdownEventFixture,
  ctx: TestContext,
) => Promise<void>;

interface Notice {
  message: string;
  level: string;
}

interface Activation {
  tools: Map<string, ToolDefinition>;
  events: Array<{ channel: string; payload: ShellLifecyclePayloadView }>;
  otherEvents: Array<{ channel: string; payload: unknown }>;
  emitError?: Error;
  emitAttempts: number;
  messages: Array<{
    message: {
      customType: string;
      content: string;
      display: boolean;
      details: ShellCompletionDetailsView;
    };
    options?: DeliveryOptionsView;
  }>;
  command?: CommandDefinition;
  sessionStart?: LifecycleHandler;
  toolExecutionStart?: LifecycleHandler;
  agentStart?: LifecycleHandler;
  agentEnd?: LifecycleHandler;
  turnEnd?: LifecycleHandler;
  agentBeforeSettle?: LifecycleHandler;
  shutdown?: LifecycleHandler;
}

interface GlobalFixtureRegistry {
  [managerKey]?: ShellManager;
  [subagentsManagerKey]?:
    | { registerShellSection(provider: ShellSectionProvider): ShellSectionRegistration }
    | { isChildSessionId(id: string): boolean };
}

type WidgetFactory = (tui: TUI, theme: Theme) => Component;

interface WidgetCall {
  key: string;
  content: undefined | WidgetFactory;
  placement?: ExtensionWidgetOptions["placement"];
}

type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

type CustomOptions = Parameters<ExtensionUIContext["custom"]>[1];

class TestUI {
  readonly notices: Notice[];
  readonly widgetCalls: WidgetCall[] = [];
  readonly customOptions: CustomOptions[] = [];
  readonly inputHandlers = new Set<TerminalInputHandler>();
  editorText = "";

  constructor(notices: Notice[] = []) {
    this.notices = notices;
  }

  notify(message: string, level = "info"): void {
    this.notices.push({ message, level });
  }

  setWidget(
    key: string,
    content: undefined | WidgetFactory,
    options?: ExtensionWidgetOptions,
  ): void {
    this.widgetCalls.push({ key, content, placement: options?.placement });
  }

  onTerminalInput(handler: TerminalInputHandler): () => void {
    this.inputHandlers.add(handler);
    return () => this.inputHandlers.delete(handler);
  }

  getEditorText(): string {
    return this.editorText;
  }

  send(data: string): { consume?: boolean; data?: string } | undefined {
    assert.equal(this.inputHandlers.size, 1);
    const [handler] = this.inputHandlers;
    return handler?.(data);
  }

  recordCustom(options: CustomOptions): void {
    this.customOptions.push(options);
  }
}

function hostUi(ui: TestUI): ExtensionUIContext {
  const cancelling = host.makeUi();
  return host.makeUi({
    notify: (message, type) => {
      ui.notify(message, type);
    },
    setWidget: (
      key: string,
      content: string[] | WidgetFactory | undefined,
      options?: ExtensionWidgetOptions,
    ) => {
      assert.ok(!Array.isArray(content));
      ui.setWidget(key, content, options);
    },
    onTerminalInput: (handler) => ui.onTerminalInput(handler),
    getEditorText: () => ui.getEditorText(),
    custom: (factory, options) => {
      ui.recordCustom(options);
      return cancelling.custom(factory, options);
    },
  });
}

function contextView(ctx: TestContext): Partial<ExtensionContext> {
  return {
    get cwd() {
      return ctx.cwd;
    },
    get hasUI() {
      return ctx.hasUI;
    },
    get mode() {
      return ctx.mode;
    },
    get sessionManager() {
      const sessionManager = ctx.sessionManager;
      return host.makeSessionManager({
        getSessionId: () => sessionManager.getSessionId(),
        getEntries: () => [],
      });
    },
    get ui() {
      return hostUi(ctx.ui);
    },
  };
}

function adaptTool(registered: RegisteredTool): ToolDefinition {
  const definition = registered.definition;
  const parameters: unknown = definition.parameters;
  assert.ok(isToolParameters(parameters));
  return {
    name: definition.name,
    description: definition.description,
    parameters,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result: unknown = await definition.execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        host.makeToolContext(contextView(ctx)),
      );
      assert.ok(isToolResult(result));
      return result;
    },
  };
}

function adaptCommand(command: RegisteredCommand): CommandDefinition {
  return {
    description: command.description ?? "",
    handler: (args, ctx) => command.handler(args, host.makeCommandContext(contextView(ctx))),
  };
}

function adaptHandler(handler: HostHandler): LifecycleHandler {
  return async (event, ctx) => {
    await handler(event, host.makeContext(contextView(ctx)));
  };
}

async function loadShellsExtension(bus: EventBus) {
  const loader = new DefaultResourceLoader({
    cwd: packageCwd,
    agentDir: packageCwd,
    eventBus: bus,
    extensionFactories: [{ name: "shells-test", factory: shellsExtension }],
    noExtensions: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find((entry) => entry.path === "<inline:shells-test>");
  assert.ok(extension);
  return { extension, runtime: loaded.runtime };
}

async function activate(child: boolean): Promise<Activation> {
  const activation: Activation = {
    tools: new Map(),
    events: [],
    otherEvents: [],
    emitAttempts: 0,
    messages: [],
  };
  const bus: EventBus = {
    emit(channel, payload) {
      activation.emitAttempts += 1;
      if (activation.emitError) throw activation.emitError;
      if (channel.startsWith("shells:")) {
        assert.ok(isShellLifecyclePayload(payload));
        activation.events.push({ channel, payload });
      } else {
        activation.otherEvents.push({ channel, payload });
      }
    },
    on() {
      return () => {};
    },
  };
  const { extension, runtime } = await (child
    ? runInChildSessionContext(() => loadShellsExtension(bus))
    : loadShellsExtension(bus));
  runtime.appendEntry = () => {};
  runtime.sendMessage = (message, options) => {
    const details: unknown = message.details;
    const content: unknown = message.content;
    assert.ok(isShellCompletionDetails(details));
    assert.ok(isString(content));
    assert.ok(options === undefined || isDeliveryOptions(options));
    activation.messages.push({
      message: { customType: message.customType, content, display: message.display, details },
      options,
    });
  };
  for (const [name, registered] of extension.tools)
    activation.tools.set(name, adaptTool(registered));
  for (const [name, command] of extension.commands) {
    assert.equal(name, "shells");
    activation.command = adaptCommand(command);
  }
  for (const [event, handlers] of extension.handlers) {
    assert.ok(KNOWN_EVENTS.has(event), `unexpected event ${event}`);
    const handler = handlers.at(-1);
    if (!handler) continue;
    const adapted = adaptHandler(handler);
    if (event === "session_start") activation.sessionStart = adapted;
    else if (event === "tool_execution_start") activation.toolExecutionStart = adapted;
    else if (event === "agent_start") activation.agentStart = adapted;
    else if (event === "agent_end") activation.agentEnd = adapted;
    else if (event === "turn_end") activation.turnEnd = adapted;
    else if (event === "agent_before_settle") activation.agentBeforeSettle = adapted;
    else activation.shutdown = adapted;
  }
  return activation;
}

function context(
  sessionId: string,
  notices: Notice[] = [],
  cwd = packageCwd,
  ui = new TestUI(notices),
  mode: TestContext["mode"] = "tui",
  hasUI = true,
): TestContext {
  return {
    cwd,
    hasUI,
    mode,
    sessionManager: { getSessionId: () => sessionId },
    ui,
  };
}

function staleGuardedContext(target: TestContext, isCurrent: () => boolean): TestContext {
  const current = <Key extends keyof TestContext>(key: Key): TestContext[Key] => {
    if (!isCurrent()) throw new Error("Context is no longer valid after session shutdown");
    return target[key];
  };
  return {
    get cwd() {
      return current("cwd");
    },
    get hasUI() {
      return current("hasUI");
    },
    get mode() {
      return current("mode");
    },
    get sessionManager() {
      return current("sessionManager");
    },
    get ui() {
      return current("ui");
    },
  };
}

function tool(activation: Activation, name: string): ToolDefinition {
  const definition = activation.tools.get(name);
  assert.ok(definition, `missing tool ${name}`);
  return definition;
}

async function execute(
  activation: Activation,
  name: string,
  params: ShellToolParams,
  sessionId: string,
  cwd = packageCwd,
): Promise<ToolResult> {
  return tool(activation, name).execute(
    "call-id",
    params,
    new AbortController().signal,
    () => {},
    context(sessionId, [], cwd),
  );
}

function details<Details>(
  result: ToolResult,
  matches: (value: ToolResult["details"]) => value is ToolResult["details"] & Details,
): Details {
  assert.equal(result.content.length, 1);
  const content = result.content[0];
  assert.ok(content);
  assert.equal(content.type, "text");
  assert.deepEqual(JSON.parse(content.text), toSnakeCaseKeys(result.details));
  const value = result.details;
  assert.ok(matches(value));
  return value;
}

function registry(): typeof globalThis & GlobalFixtureRegistry {
  // SAFETY: The production extension owns this Symbol.for slot and stores only a ShellManager there.
  return globalThis;
}

function assertPortableToolSchemas(root: Activation): void {
  assert.deepEqual(
    [...root.tools.keys()],
    ["shell_start", "shell_read", "shell_stop", "shell_list"],
  );
  const expectedSchemas = new Map<string, { properties: string[]; required: string[] }>([
    ["shell_start", { properties: ["command", "cwd", "name"], required: ["command"] }],
    [
      "shell_read",
      {
        properties: ["shell_id", "stdout_offset", "stderr_offset", "max_bytes"],
        required: ["shell_id"],
      },
    ],
    ["shell_stop", { properties: ["shell_id"], required: ["shell_id"] }],
    ["shell_list", { properties: [], required: [] }],
  ]);
  for (const [name, expectedSchema] of expectedSchemas) {
    const schema = tool(root, name).parameters;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(Object.keys(schema.properties ?? {}), expectedSchema.properties);
    assert.deepEqual(schema.required ?? [], expectedSchema.required);
  }
}

function parameterDescription(root: Activation, toolName: string, property: string): string {
  return tool(root, toolName).parameters.properties?.[property]?.description ?? "";
}

function assertToolGuidance(root: Activation): void {
  assert.equal(
    tool(root, "shell_start").description,
    "Start a managed long-running background process. Exit is delivered as a shell-completion notification; do not poll. Keep stdout and stderr on the process (no `> file` redirection); the manager captures both and the Shells viewer shows them live.",
  );
  assert.match(parameterDescription(root, "shell_start", "command"), /long-running/i);
  assert.match(parameterDescription(root, "shell_start", "command"), /unredirected/);
  assert.match(parameterDescription(root, "shell_start", "cwd"), /calling session cwd/);
  assert.match(parameterDescription(root, "shell_read", "stdout_offset"), /next_offset/);
  assert.match(parameterDescription(root, "shell_read", "stderr_offset"), /next_offset/);
  assert.equal(tool(root, "shell_read").parameters.properties?.max_bytes?.maximum, 262_144);
  assert.equal(root.command?.description, "List, read, or stop managed shells");
}

async function assertCommandUsageNotices(root: Activation): Promise<void> {
  const notices: Notice[] = [];
  const commandContext = context("root", notices);
  assert.ok(root.command);
  await root.command.handler("read", commandContext);
  await root.command.handler("nonsense", commandContext);
  await root.command.handler("read missing-shell", commandContext);
  assert.deepEqual(notices, [
    { message: "Usage: /shells read <id>", level: "warning" },
    { message: "Usage: /shells [list | read <id> | stop <id>]", level: "warning" },
    { message: "Shell not found: missing-shell", level: "error" },
  ]);
}

test("extension registers documented portable tool schemas and the /shells command", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assertPortableToolSchemas(root);
    assertToolGuidance(root);
    await assertCommandUsageNotices(root);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root"));
    assert.equal(registry()[managerKey], undefined);
  }
});

test("root UI registers one shell section per session with admin controls", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  const registrations: Array<{
    provider: ShellSectionProvider;
    unregistered: boolean;
  }> = [];
  registry()[subagentsManagerKey] = {
    registerShellSection(provider) {
      const registration = { provider, unregistered: false };
      registrations.push(registration);
      return { unregister: () => (registration.unregistered = true) };
    },
  };
  const root = await activate(false);
  const child = await activate(true);
  const rootUI = new TestUI();
  try {
    assert.ok(root.sessionStart);
    assert.ok(root.toolExecutionStart);
    assert.ok(child.sessionStart);
    assert.equal(child.toolExecutionStart, undefined);

    const childUI = new TestUI();
    assert.ok(child.command);
    await child.command.handler("list", context("nested-session", [], packageCwd, childUI));
    assert.equal(childUI.customOptions.length, 0);
    assert.equal(childUI.notices.length, 1);
    assert.equal(childUI.inputHandlers.size, 0);

    const manager = registry()[managerKey];
    assert.ok(manager);
    const stopInputs: Array<{ requesterId: string; isAdmin: boolean; shellId: string }> = [];
    const originalStop = manager.stop.bind(manager);
    manager.stop = (input) => {
      stopInputs.push(input);
      return originalStop(input);
    };

    await root.sessionStart({}, context("root-session", [], packageCwd, rootUI));
    assert.equal(rootUI.widgetCalls.length, 0);
    assert.equal(rootUI.inputHandlers.size, 0);
    assert.equal(registrations.length, 1);
    const started = details(
      await execute(
        child,
        "shell_start",
        { command: "while :; do sleep 1; done", name: "nested shell" },
        "nested-session",
      ),
      isShellDetails,
    );

    assert.equal(started.ownerId, "nested-session");
    const row = registrations[0]?.provider.rows(Date.now())[0];
    assert.equal(row?.label, "nested shell");
    assert.equal(row?.ownerTag, "[owner:nested-session]");
    await registrations[0]?.provider.stop(started.shellId);
    assert.deepEqual(stopInputs, [
      { requesterId: "root-session", isAdmin: true, shellId: started.shellId },
    ]);

    const refreshedUI = new TestUI();
    await root.toolExecutionStart({}, context("root-session", [], packageCwd, refreshedUI));
    assert.equal(registrations.length, 1);

    await root.toolExecutionStart({}, context("successor-session", [], packageCwd, refreshedUI));
    assert.equal(registrations.length, 2);
    assert.equal(registrations[0]?.unregistered, true);
    assert.equal(registrations[1]?.unregistered, false);
  } finally {
    assert.ok(child.shutdown);
    await child.shutdown({ reason: "quit" }, context("nested-session"));
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("successor-session", [], packageCwd, rootUI));
    assert.equal(registrations.at(-1)?.unregistered, true);
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
    else delete registry()[subagentsManagerKey];
  }
});

test("root UI degrades to the shells overlay when no section host exists", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  delete registry()[subagentsManagerKey];
  const root = await activate(false);
  const ui = new TestUI();
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart({}, context("root-session", [], packageCwd, ui));
    assert.equal(ui.widgetCalls.length, 0);
    assert.equal(ui.inputHandlers.size, 0);

    assert.ok(root.command);
    await root.command.handler("list", context("root-session", [], packageCwd, ui));
    assert.equal(ui.customOptions.length, 1);
    assert.equal(ui.customOptions[0]?.overlay, true);
    assert.equal(ui.widgetCalls.length, 0);
    assert.equal(ui.inputHandlers.size, 0);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session", [], packageCwd, ui));
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
  }
});

test("root UI retries section registration after a late host appears", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  delete registry()[subagentsManagerKey];
  const root = await activate(false);
  const registrations: ShellSectionProvider[] = [];
  try {
    assert.ok(root.sessionStart);
    assert.ok(root.toolExecutionStart);
    await root.sessionStart({}, context("root-session"));

    registry()[subagentsManagerKey] = {
      registerShellSection(provider) {
        registrations.push(provider);
        return { unregister() {} };
      },
    };
    await root.toolExecutionStart({}, context("root-session"));
    await root.toolExecutionStart({}, context("root-session"));
    assert.equal(registrations.length, 1);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
    else delete registry()[subagentsManagerKey];
  }
});

test("terminal shells steer a compact grouped completion callback to their owner", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    await Promise.all([
      execute(
        root,
        "shell_start",
        { command: "printf 'stdout-tail'; printf 'stderr-tail' >&2" },
        "root-session",
      ),
      execute(root, "shell_start", { command: "exit 7" }, "root-session"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.equal(root.messages.length, 1);
    const completion = root.messages[0];
    assert.deepEqual(completion?.options, { deliverAs: "steer", triggerTurn: true });
    assert.equal(completion?.message.customType, "shell-completion-notification");
    assert.equal(completion?.message.display, true);
    assert.ok(completion);
    const notification = completion.message.details;
    assert.equal(notification.shells.length, 2);
    assert.ok(notification.shells.some((shell) => shell.exitCode === 7));
    assert.ok(
      notification.shells.reduce(
        (length, shell) => length + Array.from(shell.stdout.tail + shell.stderr.tail).length,
        0,
      ) < 500,
    );
    assertCompletionTails(notification);
    assertCompletionWire(completion.message.content);
    assertRendersCompletion(notification);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

function assertCompletionTails(notification: ShellCompletionDetailsView): void {
  const tailed = notification.shells.find((shell) => shell.stdout.tail.length > 0);
  assert.match(tailed?.stdout.tail ?? "", /stdout-tail/);
  assert.match(tailed?.stderr.tail ?? "", /stderr-tail/);
  assert.equal(tailed?.stdout.nextOffset, tailed?.stdout.endOffset);
  assert.equal(tailed?.stderr.nextOffset, tailed?.stderr.endOffset);
}

function assertCompletionWire(content: string): void {
  assert.match(content, /Use shell_read/);
  assert.match(content, /stdout\.next_offset as stdout_offset/);
  const wrapped = /<shell-completion>(.*)<\/shell-completion>/.exec(content);
  const wire: unknown = JSON.parse(wrapped?.[1] ?? "null");
  assert.ok(isCompletionWire(wire));
  assert.ok(wire.shells.every((shell) => "shell_id" in shell && !("shellId" in shell)));
  assert.ok(wire.shells.some((shell) => shell.exit_code === 7));
  assert.ok(wire.shells.every((shell) => !("exitCode" in shell)));
  assert.equal(wrapped?.[1]?.includes("nextOffset"), false);
  assert.equal(wrapped?.[1]?.includes("next_offset"), true);
}

function assertRendersCompletion(notification: ShellCompletionDetailsView): void {
  const notificationTheme: ShellNotificationTheme = {
    fg: (_color, text) => text,
    bold: (text) => text,
    getBgAnsi: () => "",
  };
  const rendered = renderShellCompletion(notification, notificationTheme);
  assert.match(rendered, /Shell: Completed/);
  assert.match(rendered, /stdout-tail/);
}

test("five streaming completions produce one grouped steer at turn_end", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    assert.ok(root.agentStart);
    assert.ok(root.agentEnd);
    assert.ok(root.turnEnd);
    const rootContext = context("root-session", [], packageCwd, new TestUI(), "print", false);
    await root.sessionStart({}, rootContext);
    await root.agentStart({}, rootContext);
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        execute(root, "shell_start", { command: `exit ${index}` }, "root-session"),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(root.messages.length, 0);

    await root.agentEnd({}, rootContext);
    await root.turnEnd({}, rootContext);
    assert.equal(root.messages.length, 1);
    assert.equal(root.messages[0]?.message.details.shells.length, 5);
    assert.deepEqual(root.messages[0]?.options, { deliverAs: "steer", triggerTurn: true });
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("tool execution without UI does not create a shell section provider", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  let registrations = 0;
  registry()[subagentsManagerKey] = {
    registerShellSection() {
      registrations += 1;
      return { unregister() {} };
    },
  };
  const root = await activate(false);
  const noUI = new TestUI();
  try {
    assert.ok(root.toolExecutionStart);
    await root.toolExecutionStart(
      {},
      context("root-session", [], packageCwd, noUI, "print", false),
    );
    await execute(
      root,
      "shell_start",
      { command: "while :; do sleep 1; done", name: "headless shell" },
      "root-session",
    );
    assert.equal(noUI.widgetCalls.length, 0);
    assert.equal(registrations, 0);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
    else delete registry()[subagentsManagerKey];
  }
});

test("root /shells opens an overlay only in TUI mode and notifies in print and rpc modes", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.command);

    const tuiUI = new TestUI();
    await root.command.handler("", context("root", [], packageCwd, tuiUI, "tui"));
    assert.equal(tuiUI.customOptions.length, 1);
    assert.equal(tuiUI.notices.length, 0);

    for (const mode of ["print", "rpc"] as const) {
      const ui = new TestUI();
      await root.command.handler("list", context("root", [], packageCwd, ui, mode));
      assert.equal(ui.customOptions.length, 0);
      assert.equal(ui.notices.length, 1);
      assert.deepEqual(JSON.parse(ui.notices[0]?.message ?? ""), { shells: [] });
      assert.equal(ui.notices[0]?.level, "info");
    }
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root"));
  }
});

test("/shells stop notifies only while its activation remains current", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  const manager = registry()[managerKey];
  assert.ok(manager);
  assert.ok(root.command);

  let rejectStop: ((error: Error) => void) | undefined;
  manager.stop = () =>
    new Promise<never>((_resolve, rejectStopPromise) => {
      rejectStop = rejectStopPromise;
    });

  const currentNotices: Notice[] = [];
  const currentStop = root.command.handler("stop deferred-shell", context("root", currentNotices));
  assert.ok(rejectStop);
  rejectStop(new Error("manager stop failed"));
  await currentStop;
  assert.deepEqual(currentNotices, [{ message: "manager stop failed", level: "error" }]);

  let contextIsCurrent = true;
  const staleContext = staleGuardedContext(context("root"), () => contextIsCurrent);
  const staleStop = root.command.handler("stop deferred-shell", staleContext);
  assert.ok(rejectStop);

  assert.ok(root.shutdown);
  await root.shutdown({ reason: "quit" }, context("root"));
  contextIsCurrent = false;
  rejectStop(new Error("manager stop failed after shutdown"));
  await assert.doesNotReject(staleStop);
  assert.equal(registry()[managerKey], undefined);
});

test("child shell_start resolves relative cwd from its tool context", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  const child = await activate(true);
  try {
    const childContextCwd = resolve(packageCwd, "tests");
    assert.notEqual(childContextCwd, process.cwd());
    const started = details(
      await execute(
        child,
        "shell_start",
        { command: "while :; do sleep 1; done", cwd: ".." },
        "child-relative-cwd",
        childContextCwd,
      ),
      isShellDetails,
    );
    assert.equal(started.cwd, resolve(childContextCwd, ".."));
    assert.equal(started.state, "running");
  } finally {
    assert.ok(child.shutdown);
    await child.shutdown({ reason: "quit" }, context("child-relative-cwd"));
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root"));
  }
});

test("shell_start reports an invalid cwd as an error without retaining a running shell", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    const result = details(
      await execute(
        root,
        "shell_start",
        { command: "while :; do sleep 1; done", cwd: "missing-directory" },
        "root-session",
      ),
      isErrorDetails,
    );
    assert.match(result.error, /cwd is not an existing directory/);
    assert.deepEqual(
      details(await execute(root, "shell_list", {}, "root-session"), isListDetails).shells,
      [],
    );
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

interface OwnedShellIds {
  rootShellId: string;
  childShellId: string;
}

async function startShellPerOwner(root: Activation, child: Activation): Promise<OwnedShellIds> {
  const rootStarted = details(
    await execute(
      root,
      "shell_start",
      { command: "while :; do sleep 1; done", name: "root-shell" },
      "root-session",
    ),
    isShellDetails,
  );
  const childStarted = details(
    await execute(
      child,
      "shell_start",
      { command: "while :; do sleep 1; done", name: "child-shell" },
      "child-session",
    ),
    isShellDetails,
  );
  assert.equal(rootStarted.ownerId, "root-session");
  assert.equal(childStarted.ownerId, "child-session");
  return { rootShellId: rootStarted.shellId, childShellId: childStarted.shellId };
}

async function assertChildSeesOnlyItsShells(child: Activation, ids: OwnedShellIds): Promise<void> {
  const childList = details(await execute(child, "shell_list", {}, "child-session"), isListDetails);
  assert.deepEqual(
    childList.shells.map((shell) => shell.shellId),
    [ids.childShellId],
  );

  const denied = details(
    await execute(child, "shell_read", { shell_id: ids.rootShellId }, "child-session"),
    isErrorDetails,
  );
  assert.match(denied.error, /Access denied/);
  const missing = details(
    await execute(child, "shell_stop", { shell_id: "missing" }, "child-session"),
    isErrorDetails,
  );
  assert.equal(missing.error, "Shell not found: missing");
}

async function assertRootReadsChildShellInSnakeCase(
  root: Activation,
  childShellId: string,
): Promise<void> {
  const rootRead = details(
    await execute(root, "shell_read", { shell_id: childShellId }, "root-session"),
    isReadDetails,
  );
  assert.equal(rootRead.shell.ownerId, "child-session");
  const readWire: unknown = JSON.parse(
    (await execute(root, "shell_read", { shell_id: childShellId }, "root-session")).content[0]
      ?.text ?? "null",
  );
  assert.ok(isReadWire(readWire));
  assert.deepEqual(Object.keys(readWire.stdout).sort(), [
    "data",
    "dropped",
    "end_offset",
    "next_offset",
    "start_offset",
  ]);
  assert.equal(readWire.shell.owner_id, "child-session");
  assert.equal(readWire.shell.ownerId, undefined);
}

async function shellStateAfterChildShutdown(
  root: Activation,
  shellId: string,
): Promise<string | undefined> {
  const listed = details(await execute(root, "shell_list", {}, "root-session"), isListDetails);
  return listed.shells.find((shell) => shell.shellId === shellId)?.state;
}

test("tool and command handlers preserve ownership and defensively handle direct child shutdown", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  let child: Activation | undefined;
  try {
    child = await activate(true);
    const ids = await startShellPerOwner(root, child);
    await assertChildSeesOnlyItsShells(child, ids);
    await assertRootReadsChildShellInSnakeCase(root, ids.childShellId);

    const commandNotices: Notice[] = [];
    const commandUI = new TestUI(commandNotices);
    const commandContext = context("root-session", commandNotices, packageCwd, commandUI);
    assert.ok(root.command);
    await root.command.handler("", commandContext);
    await root.command.handler("list", commandContext);
    await root.command.handler(`read ${ids.childShellId}`, commandContext);
    assert.equal(commandUI.customOptions.length, 2);
    assert.ok(commandUI.customOptions.every((options) => options?.overlay === true));
    assert.equal(commandNotices.length, 1);
    assert.equal(commandNotices[0]?.level, "info");
    assert.match(commandNotices[0]?.message ?? "", new RegExp(ids.childShellId));

    assert.ok(child.shutdown);
    await child.shutdown({ reason: "quit" }, context("child-session"));
    assert.equal(await shellStateAfterChildShutdown(root, ids.childShellId), "stopped");
    assert.equal(await shellStateAfterChildShutdown(root, ids.rootShellId), "running");

    await root.command.handler(`stop ${ids.rootShellId}`, commandContext);
    assert.equal(commandNotices[1]?.level, "info");
    assert.match(commandNotices[1]?.message ?? "", /"state": "stopped"/);
  } finally {
    if (child?.shutdown) await child.shutdown({ reason: "quit" }, context("child-session"));
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
    assert.equal(registry()[managerKey], undefined);
  }
});

test("root session replacement preserves the process manager and quit removes an adopted manager", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  const registrations: Array<{
    provider: ShellSectionProvider;
    unregistered: boolean;
  }> = [];
  registry()[subagentsManagerKey] = {
    registerShellSection(provider) {
      const registration = { provider, unregistered: false };
      registrations.push(registration);
      return { unregister: () => (registration.unregistered = true) };
    },
  };
  let current = await activate(false);
  let currentUI = new TestUI();
  assert.ok(current.sessionStart);
  await current.sessionStart({}, context("root-session", [], packageCwd, currentUI));
  const originalManager = registry()[managerKey];
  assert.ok(originalManager);
  const started = details(
    await execute(
      current,
      "shell_start",
      { command: "while :; do sleep 1; done", name: "surviving shell" },
      "root-session",
    ),
    isShellDetails,
  );
  assert.equal(registrations[0]?.provider.rows(Date.now())[0]?.label, "surviving shell");

  try {
    for (const reason of ["reload", "new", "resume", "fork"] as const) {
      assert.ok(current.shutdown);
      await current.shutdown({ reason }, context("root-session"));
      assert.strictEqual(registry()[managerKey], originalManager);
      assert.equal(registrations.at(-1)?.unregistered, true);

      const successor = await activate(false);
      const successorUI = new TestUI();
      assert.ok(successor.sessionStart);
      await successor.sessionStart({}, context("successor-session", [], packageCwd, successorUI));
      assert.equal(registrations.at(-1)?.provider.rows(Date.now())[0]?.label, "surviving shell");
      const listed = details(
        await execute(successor, "shell_list", {}, "successor-session"),
        isListDetails,
      );
      assert.equal(
        listed.shells.find((shell) => shell.shellId === started.shellId)?.state,
        "running",
      );
      current = successor;
      currentUI = successorUI;
    }

    assert.ok(current.shutdown);
    await current.shutdown({ reason: "quit" }, context("successor-session"));
    assert.equal(registrations.at(-1)?.unregistered, true);
    assert.equal(registry()[managerKey], undefined);
  } finally {
    if (registry()[managerKey]) {
      assert.ok(current.shutdown);
      await current.shutdown({ reason: "quit" }, context("successor-session"));
    }
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
    else delete registry()[subagentsManagerKey];
  }
});

const payloadKeys = [
  "id",
  "name",
  "command",
  "cwd",
  "pid",
  "exitCode",
  "startedAt",
  "finishedAt",
  "toolCallId",
  "tailPath",
];

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function eventsFor(activation: Activation, id: string): string[] {
  return activation.events.filter((event) => event.payload.id === id).map((event) => event.channel);
}

async function startShell(
  activation: Activation,
  toolCallId: string,
  params: ShellToolParams,
  sessionId: string,
): Promise<{ shellId: string; startedAt: number; pid?: number }> {
  return details(
    await tool(activation, "shell_start").execute(
      toolCallId,
      params,
      new AbortController().signal,
      () => {},
      context(sessionId),
    ),
    isShellDetails,
  );
}

test("lifecycle events publish flat started/exited payloads with the tool call id", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    const started = await startShell(
      root,
      "tool-call-7",
      { command: "exit 7", name: "seven" },
      "root-session",
    );
    assert.equal(eventsFor(root, started.shellId)[0], "shells:started");
    await waitFor(() => eventsFor(root, started.shellId).length === 2, "exit event");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(eventsFor(root, started.shellId), ["shells:started", "shells:exited"]);

    const [start, exit] = root.events.filter((event) => event.payload.id === started.shellId);
    assert.ok(start && exit);
    assert.deepEqual(Object.keys(start.payload), payloadKeys);
    assert.deepEqual(Object.keys(exit.payload), payloadKeys);
    assert.deepEqual(start.payload, {
      id: started.shellId,
      name: "seven",
      command: "exit 7",
      cwd: packageCwd,
      pid: started.pid ?? null,
      exitCode: null,
      startedAt: started.startedAt,
      finishedAt: null,
      toolCallId: "tool-call-7",
      tailPath: null,
    });
    assert.equal(exit.payload.exitCode, 7);
    assert.equal(exit.payload.toolCallId, "tool-call-7");
    assert.equal(exit.payload.tailPath, null);
    assert.ok((exit.payload.finishedAt ?? 0) >= started.startedAt);
    assert.equal(registry()[managerKey]?.toolCallIdOf(started.shellId), "tool-call-7");

    const unnamed = await startShell(root, "tool-call-0", { command: "exit 0" }, "root-session");
    await waitFor(() => eventsFor(root, unnamed.shellId).length === 2, "unnamed exit");
    const unnamedExit = root.events.find(
      (event) => event.payload.id === unnamed.shellId && event.channel === "shells:exited",
    );
    assert.equal(unnamedExit?.payload.name, null);
    assert.equal(unnamedExit?.payload.exitCode, 0);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("a stopped shell emits stopped exactly once and never a duplicate exited", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    const started = await startShell(
      root,
      "tool-call-stop",
      { command: "while :; do sleep 1; done" },
      "root-session",
    );
    await execute(root, "shell_stop", { shell_id: started.shellId }, "root-session");
    await waitFor(() => eventsFor(root, started.shellId).length >= 2, "stop event");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(eventsFor(root, started.shellId), ["shells:started", "shells:stopped"]);
    const stopped = root.events.filter((event) => event.payload.id === started.shellId).at(-1);
    assert.equal(stopped?.payload.toolCallId, "tool-call-stop");
    assert.ok((stopped?.payload.finishedAt ?? 0) >= started.startedAt);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("a spawn failure emits started then one exited with a null exit code", async () => {
  assert.equal(registry()[managerKey], undefined);
  const manager = new ShellManager({ shell: resolve(packageCwd, "missing-shell-executable") });
  registry()[managerKey] = manager;
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    const started = await startShell(root, "tool-call-fail", { command: "true" }, "root-session");
    await waitFor(() => eventsFor(root, started.shellId).length >= 2, "failure event");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(eventsFor(root, started.shellId), ["shells:started", "shells:exited"]);
    const failed = root.events.filter((event) => event.payload.id === started.shellId).at(-1);
    assert.equal(failed?.payload.exitCode, null);
    assert.equal(failed?.payload.toolCallId, "tool-call-fail");
    const listed = manager.list({ requesterId: "root-session", isAdmin: true }).shells;
    assert.equal(listed.find((shell) => shell.shellId === started.shellId)?.state, "failed");
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
    assert.equal(registry()[managerKey], undefined);
  }
});

test("session replacement emits lost for running shells and reload emits nothing", async () => {
  assert.equal(registry()[managerKey], undefined);
  try {
    const reloaded = await activate(false);
    assert.ok(reloaded.sessionStart && reloaded.shutdown);
    await reloaded.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    const kept = await startShell(
      reloaded,
      "tool-call-kept",
      { command: "while :; do sleep 1; done" },
      "root-session",
    );
    await reloaded.shutdown({ reason: "reload" }, context("root-session"));
    assert.deepEqual(eventsFor(reloaded, kept.shellId), ["shells:started"]);

    const root = await activate(false);
    assert.ok(root.sessionStart && root.shutdown);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    const finished = await startShell(
      root,
      "tool-call-done",
      { command: "exit 0" },
      "root-session",
    );
    await waitFor(() => eventsFor(root, finished.shellId).length === 2, "finished exit");
    await root.shutdown({ reason: "new" }, context("root-session"));

    const lost = root.events.filter((event) => event.channel === "shells:lost");
    assert.deepEqual(
      lost.map((event) => event.payload.id),
      [kept.shellId],
    );
    assert.deepEqual(Object.keys(lost[0]?.payload ?? {}), payloadKeys);
    assert.equal(lost[0]?.payload.finishedAt, null);
    assert.equal(lost[0]?.payload.exitCode, null);
    assert.equal(lost[0]?.payload.toolCallId, "tool-call-kept");

    const manager = registry()[managerKey];
    assert.ok(manager);
    const before = root.events.length;
    await manager.stop({ requesterId: "root-session", isAdmin: true, shellId: kept.shellId });
    assert.equal(root.events.length, before, "detached activations stay silent");
    assert.deepEqual(eventsFor(reloaded, kept.shellId), ["shells:started"]);
  } finally {
    await registry()[managerKey]?.dispose();
    delete registry()[managerKey];
  }
});

test("lifecycle events are scoped to the activation's own session", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  const child = await activate(true);
  try {
    assert.ok(root.sessionStart && child.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    await child.sessionStart({}, context("child-session"));
    const childShell = await startShell(
      child,
      "tool-call-child",
      { command: "while :; do sleep 1; done" },
      "child-session",
    );
    assert.deepEqual(eventsFor(child, childShell.shellId), ["shells:started"]);
    assert.deepEqual(eventsFor(root, childShell.shellId), []);

    assert.ok(child.shutdown);
    await child.shutdown({ reason: "quit" }, context("child-session"));
    assert.deepEqual(eventsFor(child, childShell.shellId), ["shells:started", "shells:stopped"]);
    assert.deepEqual(eventsFor(root, childShell.shellId), []);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("a stale event bus detaches lifecycle emission without reporting errors", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  const originalError = console.error;
  const diagnostics: RuntimeValue[][] = [];
  console.error = (...args: RuntimeValue[]) => {
    diagnostics.push(args);
  };
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    root.emitError = new Error("This extension ctx is stale after session replacement or reload.");
    const first = await startShell(root, "tool-call-stale", { command: "exit 0" }, "root-session");
    assert.equal(root.emitAttempts, 1);
    await waitFor(
      () =>
        registry()
          [managerKey]?.list({ requesterId: "root-session", isAdmin: true })
          .shells.find((shell) => shell.shellId === first.shellId)?.state === "exited",
      "stale shell exit",
    );
    await startShell(root, "tool-call-after", { command: "exit 0" }, "root-session");
    assert.equal(root.emitAttempts, 1, "no emission after the bus went stale");
    assert.deepEqual(diagnostics, []);
  } finally {
    console.error = originalError;
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("an unrelated event bus failure escapes the manager listener boundary", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  const originalQueue = globalThis.queueMicrotask;
  const deferred: Array<() => void> = [];
  globalThis.queueMicrotask = (callback: () => void) => {
    deferred.push(callback);
  };
  const failure = new Error("bus exploded");
  try {
    assert.ok(root.sessionStart);
    await root.sessionStart(
      {},
      context("root-session", [], packageCwd, new TestUI(), "print", false),
    );
    root.emitError = failure;
    const started = await startShell(
      root,
      "tool-call-boom",
      { command: "while :; do sleep 1; done" },
      "root-session",
    );
    globalThis.queueMicrotask = originalQueue;
    assert.equal(deferred.length, 2, "lifecycle and background-work emissions both escape");
    for (const rethrow of deferred) {
      assert.throws(rethrow, (error) => error === failure);
    }
    root.emitError = undefined;
    await execute(root, "shell_stop", { shell_id: started.shellId }, "root-session");
    await waitFor(() => eventsFor(root, started.shellId).includes("shells:stopped"), "stop event");
  } finally {
    globalThis.queueMicrotask = originalQueue;
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});

test("a child identified only by the subagents registry never disposes the root manager", async () => {
  assert.equal(registry()[managerKey], undefined);
  const previousHost = registry()[subagentsManagerKey];
  const liveChildIds = new Set(["registry-child"]);
  registry()[subagentsManagerKey] = {
    isChildSessionId: (id: string) => liveChildIds.has(id),
  };
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart && root.shutdown);
    await root.sessionStart({}, context("root-session"));
    const manager = registry()[managerKey];
    assert.ok(manager);
    const rootShell = await startShell(
      root,
      "tool-call-root",
      { command: "while :; do sleep 1; done" },
      "root-session",
    );

    const child = await activate(false);
    assert.ok(child.sessionStart && child.shutdown);
    assert.ok(child.toolExecutionStart, "marker-less child still registers root-only hooks");
    await child.sessionStart({}, context("registry-child"));
    await child.toolExecutionStart({}, context("registry-child"));
    const childShell = await startShell(
      child,
      "tool-call-child",
      { command: "while :; do sleep 1; done" },
      "registry-child",
    );
    const childVisible = details(
      await execute(child, "shell_list", {}, "registry-child"),
      isListDetails,
    ).shells.map((shell) => shell.shellId);
    assert.deepEqual(childVisible, [childShell.shellId], "child is not admin");

    liveChildIds.delete("registry-child");
    await child.shutdown({ reason: "quit" }, context("registry-child"));

    assert.equal(registry()[managerKey], manager, "root keeps the shared manager");
    assert.deepEqual(eventsFor(child, childShell.shellId), ["shells:started", "shells:stopped"]);
    assert.deepEqual(eventsFor(root, childShell.shellId), []);
    const listed = manager.list({ requesterId: "root-session", isAdmin: true }).shells;
    assert.equal(listed.find((shell) => shell.shellId === childShell.shellId)?.state, "stopped");
    assert.equal(listed.find((shell) => shell.shellId === rootShell.shellId)?.state, "running");

    const after = await startShell(
      root,
      "tool-call-after",
      { command: "printf ok" },
      "root-session",
    );
    await waitFor(() => eventsFor(root, after.shellId).includes("shells:exited"), "root exit");
    const read = details(
      await execute(root, "shell_read", { shell_id: after.shellId }, "root-session"),
      isReadDetails,
    );
    assert.equal(read.stdout.data, "ok");
  } finally {
    await root.shutdown?.({ reason: "quit" }, context("root-session"));
    assert.equal(registry()[managerKey], undefined, "root quit still disposes");
    if (previousHost) registry()[subagentsManagerKey] = previousHost;
    else delete registry()[subagentsManagerKey];
  }
});

test("a root quit whose manager no longer owns the process slot leaves the slot alone", async () => {
  assert.equal(registry()[managerKey], undefined);
  const stale = await activate(false);
  const replacement = new ShellManager();
  try {
    assert.ok(stale.sessionStart && stale.shutdown);
    await stale.sessionStart({}, context("root-session"));
    const staleManager = registry()[managerKey];
    assert.ok(staleManager);
    registry()[managerKey] = replacement;
    await stale.shutdown({ reason: "quit" }, context("root-session"));
    assert.equal(registry()[managerKey], replacement);
    const started = replacement.start({
      ownerId: "root-session",
      command: "exit 0",
      cwd: packageCwd,
    });
    assert.equal(started.state, "running");
    await staleManager.dispose();
  } finally {
    await replacement.dispose();
    delete registry()[managerKey];
  }
});

test("shell_start exports the scratch environment and warns about a /tmp cwd outside scratch", async () => {
  assert.equal(registry()[managerKey], undefined);
  const inheritedRoot = process.env.PI_ROOT_SESSION_ID;
  delete process.env.PI_ROOT_SESSION_ID;
  delete process.env.PI_SCRATCH_DIR;
  const root = await activate(false);
  const stray = await mkdtemp("/tmp/shell-scratch-stray-");
  try {
    const printed = await startShell(
      root,
      "scratch-env",
      { command: 'printf "%s|%s" "$PI_ROOT_SESSION_ID" "$PI_SCRATCH_DIR"' },
      "root-scratch",
    );
    await waitFor(() => eventsFor(root, printed.shellId).includes("shells:exited"), "scratch exit");
    const read = details(
      await execute(root, "shell_read", { shell_id: printed.shellId }, "root-scratch"),
      isReadDetails,
    );
    assert.equal(read.stdout.data, "root-scratch|/tmp/choco-pi/root-scratch/");

    const inside = details(
      await execute(root, "shell_start", { command: "exit 0", cwd: packageCwd }, "root-scratch"),
      isShellDetails,
    );
    assert.equal(inside.warnings, undefined);
    const warned = details(
      await execute(root, "shell_start", { command: "exit 0", cwd: stray }, "root-scratch"),
      isShellDetails,
    );
    assert.deepEqual(warned.warnings, [
      `Scratch path warning: ${stray} is outside this session's scratch directory /tmp/choco-pi/root-scratch/. Use /tmp/choco-pi/root-scratch/ for temporary files unless the user granted this path.`,
    ]);
    const again = details(
      await execute(root, "shell_start", { command: "exit 0", cwd: stray }, "root-scratch"),
      isShellDetails,
    );
    assert.equal(again.warnings, undefined);
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-scratch"));
    await rm(stray, { recursive: true, force: true });
    if (inheritedRoot !== undefined) process.env.PI_ROOT_SESSION_ID = inheritedRoot;
  }
});

test("print mode holds the settle until a running shell delivers its completion", async () => {
  assert.equal(registry()[managerKey], undefined);
  const root = await activate(false);
  try {
    assert.ok(root.sessionStart);
    assert.ok(root.agentBeforeSettle);
    const tui = context("root-session", [], packageCwd, new TestUI(), "tui", true);
    const print = context("root-session", [], packageCwd, new TestUI(), "print", false);
    await root.sessionStart({}, print);
    await execute(root, "shell_start", { command: "sleep 0.4" }, "root-session");

    const tuiStartedAt = Date.now();
    await root.agentBeforeSettle({}, tui);
    assert.ok(Date.now() - tuiStartedAt < 200, "TUI mode never waits");
    assert.equal(root.messages.length, 0);

    await root.agentBeforeSettle({}, print);
    assert.equal(root.messages.length, 1, "the completion was sent before the settle returned");
    assert.deepEqual(root.messages[0]?.options, { deliverAs: "steer", triggerTurn: true });

    const idleStartedAt = Date.now();
    await root.agentBeforeSettle({}, print);
    assert.ok(Date.now() - idleStartedAt < 200, "nothing pending: no wait");
  } finally {
    assert.ok(root.shutdown);
    await root.shutdown({ reason: "quit" }, context("root-session"));
  }
});
