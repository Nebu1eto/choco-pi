import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  DefaultResourceLoader,
  type EventBus,
  type ExtensionContext,
  type ExtensionFactory,
  type Extension,
  type RegisteredTool,
} from "@earendil-works/pi-coding-agent";
import { compile, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { finiteNum } from "@choco-pi/shared/value-guards";

import { runInChildSessionContext } from "../../choco-pi-subagents/src/child-context.ts";
import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  BACKGROUND_WORK_REGISTRY_KEY,
  readBackgroundWork,
} from "@choco-pi/shared/background-work";
import { isString, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { STOP_CONTROL_PROTOCOL, STOP_CONTROL_REGISTRY_KEY } from "@choco-pi/shared/stop-control";
import { createShellsExtension } from "../src/index.ts";
import { ShellManager } from "../src/shell-manager.ts";
import {
  DEFAULT_SHELL_REMINDER_INTERVAL_MS,
  nextReminderAt,
  SHELL_REMINDER_TYPE,
  shellReminderIntervalMs,
} from "../src/shell-reminder.ts";
import { createHostFixtures } from "./helpers/host-fixtures.ts";

const managerKey = Symbol.for("choco-pi-shells:manager");
const packageCwd = resolve(import.meta.dirname, "..");
const host = createHostFixtures(packageCwd);
const INTERVAL_MS = 1_000;

const ReminderStreamSchema = obj({ tail: str(), next_offset: finiteNum() }, { open: true });
const isReminderView = compile(
  obj(
    {
      shell_id: str(),
      elapsed_ms: finiteNum(),
      elapsed: str(),
      command: str(),
      stdout: ReminderStreamSchema,
      stderr: ReminderStreamSchema,
    },
    { open: true },
  ),
).check;

const ReminderOffsetsSchema = obj(
  { nextOffset: finiteNum(), endOffset: finiteNum() },
  { open: true },
);
const ReminderDetailsSchema = obj(
  { elapsedMs: finiteNum(), stdout: ReminderOffsetsSchema, stderr: ReminderOffsetsSchema },
  { open: true },
);
const isReminderDetails = compile(ReminderDetailsSchema).check;
const isToolDetails = compile(
  obj({ details: obj({ shellId: opt(str()), error: opt(str()) }, { open: true }) }, { open: true }),
).check;

type ReminderDetailsView = Static<typeof ReminderDetailsSchema>;
type HostHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];

interface SentMessage {
  message: {
    customType: string;
    content: string;
    display: boolean | undefined;
    details: RuntimeValue;
  };
  options?: { deliverAs?: string; triggerTurn?: boolean };
}

interface Activation {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, HostHandler>;
  events: Array<{ channel: string; payload: RuntimeValue }>;
  messages: SentMessage[];
}

interface PendingTimer {
  at: number;
  callback: () => void;
  cancelled: boolean;
}

class ManualClock {
  current = Date.now();
  readonly timers: PendingTimer[] = [];

  now = (): number => this.current;

  schedule = (callback: () => void, delayMs: number): (() => void) => {
    const timer: PendingTimer = { at: this.current + delayMs, callback, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  pending(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }

  advanceTo(target: number): void {
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((left, right) => left.at - right.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      this.current = Math.max(this.current, due.at);
      due.callback();
    }
    this.current = Math.max(this.current, target);
  }
}

function context(sessionId: string): ExtensionContext {
  return host.makeContext({
    cwd: packageCwd,
    hasUI: false,
    mode: "print",
    sessionManager: host.makeSessionManager({
      getSessionId: () => sessionId,
      getEntries: () => [],
    }),
  });
}

async function loadShells(factory: ExtensionFactory, bus: EventBus) {
  const loader = new DefaultResourceLoader({
    cwd: packageCwd,
    agentDir: packageCwd,
    eventBus: bus,
    extensionFactories: [{ name: "shells-reminder-test", factory }],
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
  const extension = loaded.extensions.find(
    (entry) => entry.path === "<inline:shells-reminder-test>",
  );
  assert.ok(extension);
  return { extension, runtime: loaded.runtime };
}

async function activate(child: boolean, clock?: ManualClock): Promise<Activation> {
  const activation: Activation = {
    tools: new Map(),
    handlers: new Map(),
    events: [],
    messages: [],
  };
  const bus: EventBus = {
    emit(channel, payload) {
      activation.events.push({ channel, payload });
    },
    on() {
      return () => {};
    },
  };
  const factory = createShellsExtension(
    clock === undefined
      ? {}
      : { reminderIntervalMs: INTERVAL_MS, now: clock.now, scheduleTimer: clock.schedule },
  );
  const { extension, runtime } = await (child
    ? runInChildSessionContext(() => loadShells(factory, bus))
    : loadShells(factory, bus));
  runtime.appendEntry = () => {};
  runtime.sendMessage = (message, options) => {
    const content: unknown = message.content;
    assert.ok(isString(content));
    activation.messages.push({
      message: {
        customType: message.customType,
        content,
        display: message.display,
        details: message.details,
      },
      options,
    });
  };
  for (const [name, registered] of extension.tools) activation.tools.set(name, registered);
  for (const [event, handlers] of extension.handlers) {
    const handler = handlers.at(-1);
    if (handler) activation.handlers.set(event, handler);
  }
  return activation;
}

async function handle(
  activation: Activation,
  event: string,
  sessionId: string,
  payload: { reason?: string } = {},
): Promise<void> {
  const handler = activation.handlers.get(event);
  assert.ok(handler, `missing handler ${event}`);
  await handler(payload, context(sessionId));
}

async function runTool(
  activation: Activation,
  name: string,
  params: Record<string, string>,
  sessionId: string,
): Promise<{ shellId?: string; error?: string }> {
  const registered = activation.tools.get(name);
  assert.ok(registered, `missing tool ${name}`);
  const result: unknown = await registered.definition.execute(
    "call-id",
    params,
    new AbortController().signal,
    () => {},
    host.makeToolContext(context(sessionId)),
  );
  assert.ok(isToolDetails(result));
  return result.details;
}

async function startShell(activation: Activation, command: string, sessionId: string) {
  const started = await runTool(activation, "shell_start", { command }, sessionId);
  assert.equal(started.error, undefined);
  assert.ok(started.shellId);
  return started.shellId;
}

function manager(): ShellManager {
  const value: unknown = Object.getOwnPropertyDescriptor(globalThis, managerKey)?.value;
  assert.ok(value instanceof ShellManager);
  return value;
}

function startedAt(shellId: string, ownerId: string): number {
  return manager().read({ requesterId: ownerId, isAdmin: false, shellId, maxBytes: 1 }).shell
    .startedAt;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

function changedFor(activation: Activation, rootSessionId: string): number {
  return activation.events.filter(
    (event) =>
      event.channel === BACKGROUND_WORK_CHANGED_CHANNEL &&
      JSON.stringify(event.payload) === JSON.stringify({ rootSessionId }),
  ).length;
}

function reminders(activation: Activation): SentMessage[] {
  return activation.messages.filter((sent) => sent.message.customType === SHELL_REMINDER_TYPE);
}

function reminderDetails(sent: SentMessage | undefined): ReminderDetailsView {
  assert.ok(sent);
  const details = sent.message.details;
  assert.ok(isReminderDetails(details));
  return details;
}

const stopStates = new Map<string, { epoch: number; closed: boolean }>();

function installStopRegistry(): void {
  stopStates.clear();
  Object.defineProperty(globalThis, STOP_CONTROL_REGISTRY_KEY, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: {
      protocol: STOP_CONTROL_PROTOCOL,
      state: (id: string) => stopStates.get(id) ?? { epoch: 0, closed: false },
    },
  });
}

async function cleanup(): Promise<void> {
  const value: unknown = Object.getOwnPropertyDescriptor(globalThis, managerKey)?.value;
  if (value instanceof ShellManager) await value.dispose();
  Reflect.deleteProperty(globalThis, managerKey);
  Reflect.deleteProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY);
  Reflect.deleteProperty(globalThis, STOP_CONTROL_REGISTRY_KEY);
}

test("reminder interval env parsing falls back to the default for invalid values", () => {
  assert.equal(shellReminderIntervalMs(undefined), DEFAULT_SHELL_REMINDER_INTERVAL_MS);
  assert.equal(DEFAULT_SHELL_REMINDER_INTERVAL_MS, 1_800_000);
  assert.equal(shellReminderIntervalMs("250"), 250);
  for (const invalid of ["", "0", "-5", "1.5", "abc", "1e3", "99999999999999999999"]) {
    assert.equal(shellReminderIntervalMs(invalid), DEFAULT_SHELL_REMINDER_INTERVAL_MS, invalid);
  }
  assert.equal(nextReminderAt(1_000, 1_000, 500), 1_500);
  assert.equal(nextReminderAt(1_000, 1_750, 500), 2_000);
  assert.equal(nextReminderAt(1_000, 900, 500), 1_500);
});

test("the shells participant reports only the owner's running shells and signals every transition", async () => {
  try {
    const root = await activate(false);
    const child = await activate(true);
    await handle(root, "session_start", "root-a");
    await handle(child, "session_start", "child-a");

    const rootShell = await startShell(root, "sleep 0.4", "root-a");
    assert.ok(changedFor(root, "root-a") >= 1, "start emits changed");
    const childShell = await startShell(child, "while :; do sleep 1; done", "child-a");

    const running = readBackgroundWork("root-a");
    assert.deepEqual(
      running.items.map((item) => [item.kind, item.id, item.label]),
      [["shell", rootShell, "sleep 0.4"]],
    );
    assert.equal(running.oldestStartedAt, startedAt(rootShell, "root-a"));
    assert.deepEqual(
      readBackgroundWork("child-a").items.map((item) => item.id),
      [childShell],
    );
    assert.equal(readBackgroundWork("other-root").total, 0);

    const beforeExit = changedFor(root, "root-a");
    await waitFor(
      () => manager().list({ requesterId: "root-a", isAdmin: false }).shells[0]?.state === "exited",
      "root shell exit",
    );
    assert.ok(changedFor(root, "root-a") > beforeExit, "exit emits changed");
    const exited = readBackgroundWork("root-a");
    assert.deepEqual(
      exited.items.map((item) => item.kind),
      ["notification"],
      "an undelivered completion stays outstanding",
    );

    const beforeDelivery = changedFor(root, "root-a");
    await waitFor(() => root.messages.length === 1, "completion delivery");
    assert.equal(readBackgroundWork("root-a").total, 0);
    assert.ok(changedFor(root, "root-a") > beforeDelivery, "delivery emits changed at zero");
    assert.equal(changedFor(child, "root-a"), 0);

    await handle(child, "session_shutdown", "child-a", { reason: "quit" });
    assert.equal(readBackgroundWork("child-a").counts.shell, 0);
    await handle(root, "session_shutdown", "root-a", { reason: "quit" });
    assert.equal(
      Object.getOwnPropertyDescriptor(globalThis, BACKGROUND_WORK_REGISTRY_KEY),
      undefined,
      "the root quit unregisters the participant",
    );
  } finally {
    await cleanup();
  }
});

test("long-running shells remind their owner at each interval until they end", async () => {
  installStopRegistry();
  try {
    const clock = new ManualClock();
    const root = await activate(false, clock);
    const bystanderClock = new ManualClock();
    const bystander = await activate(false, bystanderClock);
    await handle(root, "session_start", "root-r");
    await handle(bystander, "session_start", "other-root");

    const shellId = await startShell(
      root,
      "printf 'line-1\\nline-2\\n'; printf 'warn\\n' >&2; while :; do sleep 1; done",
      "root-r",
    );
    const origin = startedAt(shellId, "root-r");
    await waitFor(() => {
      const read = manager().read({ requesterId: "root-r", isAdmin: false, shellId });
      return read.stdout.data.includes("line-2") && read.stderr.data.includes("warn");
    }, "shell output");

    clock.advanceTo(origin + INTERVAL_MS - 1);
    assert.equal(reminders(root).length, 0);
    clock.advanceTo(origin + INTERVAL_MS);
    assert.equal(reminders(root).length, 1);
    const first = reminders(root)[0];
    assert.deepEqual(first?.options, { deliverAs: "steer", triggerTurn: true });
    assert.equal(first?.message.display, true);
    const content = first?.message.content ?? "";
    assert.match(content, /^<shell-reminder>.*<\/shell-reminder>\n/s);
    assert.match(content, /shell_stop/);
    assert.match(content, /shell_read/);
    assert.match(content, /long-lived service/);
    const view: unknown = JSON.parse(
      content.slice("<shell-reminder>".length, content.indexOf("</shell-reminder>")),
    );
    assert.ok(isReminderView(view));
    assert.equal(view.shell_id, shellId);
    assert.equal(view.elapsed_ms, INTERVAL_MS);
    assert.equal(view.elapsed, "1s");
    assert.match(view.command, /^printf/);
    assert.equal(view.stdout.tail, "line-1\nline-2\n");
    assert.equal(view.stderr.tail, "warn\n");
    const details = reminderDetails(first);
    assert.equal(details.stdout.nextOffset, details.stdout.endOffset);
    assert.equal(view.stdout.next_offset, details.stdout.endOffset);
    assert.equal(view.stderr.next_offset, details.stderr.endOffset);

    clock.advanceTo(origin + 2 * INTERVAL_MS - 1);
    assert.equal(reminders(root).length, 1);
    clock.advanceTo(origin + 2 * INTERVAL_MS);
    assert.equal(reminders(root).length, 2);
    assert.equal(reminderDetails(reminders(root)[1]).elapsedMs, 2 * INTERVAL_MS);

    stopStates.set("root-r", { epoch: 1, closed: false });
    clock.advanceTo(origin + 3 * INTERVAL_MS);
    assert.equal(reminders(root).length, 3);
    assert.deepEqual(reminders(root)[2]?.options, { deliverAs: "steer", triggerTurn: false });
    stopStates.delete("root-r");

    bystanderClock.advanceTo(origin + 10 * INTERVAL_MS);
    assert.equal(reminders(bystander).length, 0, "a non-owning activation never reminds");

    await runTool(root, "shell_stop", { shell_id: shellId }, "root-r");
    assert.equal(clock.pending(), 0, "the stopped shell's reminder is cancelled");
    clock.advanceTo(origin + 10 * INTERVAL_MS);
    assert.equal(reminders(root).length, 3);

    await handle(bystander, "session_shutdown", "other-root", { reason: "new" });
    await handle(root, "session_shutdown", "root-r", { reason: "quit" });
  } finally {
    await cleanup();
  }
});

test("a child owner receives its own reminders and an adopting root re-arms from the start time", async () => {
  try {
    const rootClock = new ManualClock();
    const root = await activate(false, rootClock);
    const childClock = new ManualClock();
    const child = await activate(true, childClock);
    await handle(root, "session_start", "root-c");
    await handle(child, "session_start", "child-c");

    const childShell = await startShell(child, "while :; do sleep 1; done", "child-c");
    const childOrigin = startedAt(childShell, "child-c");
    rootClock.advanceTo(childOrigin + 3 * INTERVAL_MS);
    assert.equal(reminders(root).length, 0);
    childClock.advanceTo(childOrigin + INTERVAL_MS);
    assert.equal(reminders(child).length, 1);
    assert.equal(reminders(child)[0]?.options?.triggerTurn, true);
    await handle(child, "session_shutdown", "child-c", { reason: "quit" });
    assert.equal(childClock.pending(), 0);

    const rootShell = await startShell(root, "while :; do sleep 1; done", "root-c");
    const origin = startedAt(rootShell, "root-c");
    await handle(root, "session_shutdown", "root-c", { reason: "reload" });
    assert.equal(rootClock.pending(), 0, "shutdown clears reminder timers");

    const adoptingClock = new ManualClock();
    adoptingClock.current = origin + INTERVAL_MS + INTERVAL_MS / 2;
    const adopting = await activate(false, adoptingClock);
    await handle(adopting, "session_start", "root-c");
    adoptingClock.advanceTo(origin + 2 * INTERVAL_MS - 1);
    assert.equal(reminders(adopting).length, 0, "a missed multiple is not replayed");
    adoptingClock.advanceTo(origin + 2 * INTERVAL_MS);
    assert.equal(reminders(adopting).length, 1);
    assert.equal(reminderDetails(reminders(adopting)[0]).elapsedMs, 2 * INTERVAL_MS);
    rootClock.advanceTo(origin + 5 * INTERVAL_MS);
    assert.equal(reminders(root).length, 0, "the reloaded activation stays silent");

    await handle(adopting, "session_shutdown", "root-c", { reason: "quit" });
  } finally {
    await cleanup();
  }
});
