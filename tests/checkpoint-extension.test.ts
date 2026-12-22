import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  InteractiveMode,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionUIContext,
  type KeybindingsManager,
  type MessageStartEvent,
  type RegisteredCommand,
  type SessionEntry,
  type Theme,
  type TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import { compile, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { Component, TUI } from "@earendil-works/pi-tui";
import fileCheckpoints from "../profile/extensions/file-checkpoints.ts";
import { isString, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  makeReplacedSessionContext,
  makeTui,
  plainTheme,
  testKeybindings,
  type LoadedHandler,
} from "./helpers/host-fixtures.ts";
import { assertValid } from "./helpers/schema-assert.ts";

const execFileAsync = promisify(execFile);

const SESSION_ID = "01a02000-0000-7000-8000-000000000000";

type Notice = { message: string; level: string };

type Harness = {
  messageStart: LoadedHandler;
  sessionStart: LoadedHandler;
  turnStart: LoadedHandler;
  entries: Array<{ customType: string; data: RuntimeValue }>;
  branch: SessionEntry[];
  commands: Map<string, RegisteredCommand>;
  notices: Notice[];
  ctx: ExtensionContext;
};

const checkpointSchema = obj(
  {
    version: num(),
    timestamp: str(),
    turnIndex: num(),
    label: str(),
    worktreeTree: str(),
    indexTree: opt(str()),
    indexBlob: opt(str()),
    head: opt(str()),
    commit: opt(str()),
    ref: opt(str()),
  },
  { open: true },
);

const checkpointValidator = compile(checkpointSchema);

const restoreRecordValidator = compile(obj({ safetyCommit: opt(str()) }, { open: true }));

function checkpointData(
  entry: { data: RuntimeValue } | undefined,
): Static<typeof checkpointSchema> {
  return assertValid(checkpointValidator, entry?.data, "checkpoint entry data");
}

function noticeUi(notices: Notice[]): ExtensionUIContext {
  return makeExtensionUIContext({
    notify: (message, level = "info") => {
      notices.push({ message, level });
    },
  });
}

function harnessSessionManager(
  branch: SessionEntry[],
  overrides: Partial<ExtensionContext["sessionManager"]> = {},
): ExtensionContext["sessionManager"] {
  return makeReadonlySessionManager({
    getSessionId: () => SESSION_ID,
    getBranch: () => branch,
    getEntries: () => branch,
    ...overrides,
  });
}

async function createHarness(
  cwd: string,
  initialBranch: readonly SessionEntry[] = [],
): Promise<Harness> {
  const entries: Array<{ customType: string; data: RuntimeValue }> = [];
  const branch = [...initialBranch];
  const notices: Notice[] = [];
  const fixture = await loadFixtureExtension(fileCheckpoints, {
    appendEntry: (customType, data) => {
      entries.push({ customType, data });
      branch.push({
        type: "custom",
        id: `custom-${branch.length}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      });
    },
  });
  const ctx = makeExtensionContext({
    cwd,
    hasUI: true,
    mode: "tui",
    ui: noticeUi(notices),
    sessionManager: harnessSessionManager(branch),
  });
  return {
    messageStart: fixture.handler("message_start"),
    sessionStart: fixture.handler("session_start"),
    turnStart: fixture.handler("turn_start"),
    entries,
    branch,
    commands: fixture.extension.commands,
    notices,
    ctx,
  };
}

async function beginUserTurn(
  harness: Harness,
  prompt: string,
  timestamp = Date.now(),
): Promise<void> {
  await harness.turnStart({ type: "turn_start", turnIndex: 0, timestamp }, harness.ctx);
  await startUserMessage(harness, prompt, timestamp);
}

async function startUserMessage(
  harness: Harness,
  prompt: string,
  timestamp = Date.now(),
): Promise<void> {
  const event: MessageStartEvent = {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: prompt }], timestamp },
  };
  await harness.messageStart(event, harness.ctx);
}

function persistUserEntry(harness: Harness, prompt: string): void {
  harness.branch.push({
    type: "message",
    id: `user-${harness.branch.length}`,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
  });
}

function commandContext(
  harness: Harness,
  select: (title: string, choices: string[]) => Promise<string | undefined>,
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd: harness.ctx.cwd,
    hasUI: true,
    mode: "print",
    isIdle: () => true,
    waitForIdle: () => Promise.resolve(),
    navigateTree: () => Promise.resolve({ cancelled: false }),
    sessionManager: harnessSessionManager(harness.branch),
    ui: makeExtensionUIContext({
      select,
      confirm: () => Promise.resolve(true),
      notify: (message, level = "info") => {
        harness.notices.push({ message, level });
      },
    }),
  });
}

function restoreForkSelector(): void {
  Reflect.set(InteractiveMode.prototype, "__chocoPiCheckpointPickerApplied", undefined);
}

function firstUserText(event: MessageStartEvent): string | undefined {
  const { message } = event;
  if (message.role !== "user" || isString(message.content)) return undefined;
  const [part] = message.content;
  return part?.type === "text" ? part.text : undefined;
}

test("Pi exposes each new user entry after the owning turn_start event", () => {
  const userMessage = (text: string): MessageStartEvent => ({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  });
  const events: Array<MessageStartEvent | TurnStartEvent> = [
    { type: "turn_start", turnIndex: 0, timestamp: 1 },
    userMessage("one"),
    { type: "turn_start", turnIndex: 1, timestamp: 2 },
    { type: "turn_start", turnIndex: 2, timestamp: 3 },
    userMessage("steering"),
  ];

  assert.deepEqual(
    events.map((event) =>
      event.type === "message_start" ? `user:${firstUserText(event)}` : `turn:${event.turnIndex}`,
    ),
    ["turn:0", "user:one", "turn:1", "turn:2", "user:steering"],
  );
});

test("a turn in a Git working tree records a checkpoint without warning", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "hello\n");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "save my files");

  assert.deepEqual(harness.notices, []);
  assert.equal(harness.entries.length, 1);
  assert.equal(harness.entries[0]?.customType, "choco-pi:file-checkpoint");
  const checkpoint = checkpointData(harness.entries[0]);
  assert.equal(checkpoint.version, 2);
  assert.ok(checkpoint.commit);
  assert.ok(checkpoint.indexBlob);
  assert.equal(
    (
      await execFileAsync("git", ["cat-file", "blob", `${checkpoint.worktreeTree}:note.txt`], {
        cwd: root,
        encoding: "utf8",
      })
    ).stdout,
    "hello\n",
  );
});

test("one checkpoint is recorded per user prompt across multi-turn agent loops", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-cadence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "before one\n");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "first request", 1);
  persistUserEntry(harness, "first request");
  await writeFile(path.join(root, "note.txt"), "changed by a tool\n");
  await harness.turnStart({ type: "turn_start", turnIndex: 1, timestamp: 2 }, harness.ctx);
  await startUserMessage(harness, "steering request", 2);
  persistUserEntry(harness, "steering request");
  await harness.turnStart({ type: "turn_start", turnIndex: 2, timestamp: 3 }, harness.ctx);
  await writeFile(path.join(root, "note.txt"), "changed after steering\n");
  await beginUserTurn(harness, "second request", 4);

  const checkpoints = harness.entries.filter(
    (entry) => entry.customType === "choco-pi:file-checkpoint",
  );
  assert.equal(checkpoints.length, 3);
  assert.deepEqual(
    checkpoints.map((entry) => checkpointData(entry).label),
    ["first request", "steering request", "second request"],
  );
  assert.deepEqual(
    checkpoints.map((entry) => checkpointData(entry).turnIndex),
    [0, 1, 0],
  );
});

test("an unchanged snapshot is reused without appending another checkpoint entry", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-dedup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "unchanged\n");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "first request", 1);
  persistUserEntry(harness, "first request");
  const first = checkpointData(harness.entries[0]);
  const firstCommit = first.commit;
  const firstRef = first.ref;
  assert.ok(firstCommit);
  assert.ok(firstRef);
  await beginUserTurn(harness, "second request", 2);

  assert.equal(harness.entries.length, 1, "reusing Git state does not duplicate the JSONL entry");
  assert.equal(
    (
      await execFileAsync("git", ["rev-parse", firstRef], { cwd: root, encoding: "utf8" })
    ).stdout.trim(),
    firstCommit,
    "deduplication leaves the existing checkpoint chain intact",
  );
});

test("reload adopts the last persisted checkpoint as the deduplication baseline", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-reload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "unchanged across reload\n");

  const firstHost = await createHarness(root);
  await beginUserTurn(firstHost, "before reload", 1);
  persistUserEntry(firstHost, "before reload");

  const reloaded = await createHarness(root, firstHost.branch);
  await reloaded.sessionStart({ type: "session_start" }, reloaded.ctx);
  await beginUserTurn(reloaded, "after reload", 2);

  assert.equal(reloaded.entries.length, 0, "reload does not append unchanged Git state again");
});

test("opening the picker still captures live files without a pending user prompt", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-picker-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "picker state\n");

  const harness = await createHarness(root);
  persistUserEntry(harness, "pick a turn");
  const rewind = harness.commands.get("rewind");
  assert.ok(rewind);
  await rewind.handler(
    "",
    commandContext(harness, () => Promise.resolve(undefined)),
  );

  const ref = "refs/choco-pi/checkpoints/01a02000-0000-7000-8000-000000000000";
  const commit = (
    await execFileAsync("git", ["rev-parse", "--verify", ref], { cwd: root, encoding: "utf8" })
  ).stdout.trim();
  assert.equal(
    (
      await execFileAsync("git", ["cat-file", "blob", `${commit}:note.txt`], {
        cwd: root,
        encoding: "utf8",
      })
    ).stdout,
    "picker state\n",
  );
  assert.equal(harness.entries.length, 0, "picker capture keeps its existing non-JSONL behavior");
});

test("rollback still records and uses a safety snapshot when Git state is reused", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-rollback-safety-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "rollback target\n");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "rollback target", 1);
  persistUserEntry(harness, "rollback target");
  await writeFile(path.join(root, "note.txt"), "live safety state\n");

  const checkpoint = harness.commands.get("checkpoint");
  assert.ok(checkpoint);
  await checkpoint.handler(
    "",
    commandContext(harness, (title, choices) =>
      Promise.resolve(
        title === "Checkpoints"
          ? choices.find((choice) => choice.startsWith("Turn 1"))
          : "Rollback",
      ),
    ),
  );

  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "rollback target\n");
  const restore = harness.entries.find(
    (entry) => entry.customType === "choco-pi:file-checkpoint-restored",
  );
  assert.ok(restore, "rollback appends its restore record even when the safety capture is reused");
  assert.ok(
    assertValid(restoreRecordValidator, restore.data, "restore record").safetyCommit,
    "the restore record keeps the reusable safety snapshot reachable",
  );
});

test("fork reports through the replacement context because the old one is stale", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-fork-notice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "fork target\n");

  const harness = await createHarness(root);
  persistUserEntry(harness, "fork target");
  const freshNotices: Notice[] = [];
  let stale = false;
  const staleNotices: Notice[] = [];
  const ui = makeExtensionUIContext({
    select: (title, choices) =>
      Promise.resolve(
        title === "Checkpoints" ? choices.find((choice) => choice.startsWith("Turn 1")) : "Fork",
      ),
    confirm: () => Promise.resolve(true),
    notify: (message, level = "info") => {
      staleNotices.push({ message, level });
    },
  });
  const ctx = makeExtensionCommandContext({
    cwd: root,
    hasUI: true,
    mode: "rpc",
    isIdle: () => true,
    waitForIdle: () => Promise.resolve(),
    sessionManager: harnessSessionManager(harness.branch),
    fork: async (_entryId, options) => {
      stale = true;
      await options?.withSession?.(makeReplacedSessionContext({ ui: noticeUi(freshNotices) }));
      return { cancelled: false };
    },
  });
  Object.defineProperty(ctx, "ui", {
    get: () => {
      if (stale) throw new Error("This extension ctx is stale after session replacement");
      return ui;
    },
  });

  const checkpoint = harness.commands.get("checkpoint");
  assert.ok(checkpoint);
  await checkpoint.handler("", ctx);

  assert.deepEqual(staleNotices, []);
  assert.deepEqual(freshNotices, [{ message: "Forked a new session at turn 1.", level: "info" }]);
});

type ForkCall = { entryId: string; position: string | undefined };

type Recorder = { forks: ForkCall[]; navigations: string[]; freshNotices: Notice[] };

function recorder(): Recorder {
  return { forks: [], navigations: [], freshNotices: [] };
}

function forkContext(
  harness: Harness,
  mode: "tui" | "rpc",
  ui: Partial<ExtensionUIContext>,
  record: Recorder,
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd: harness.ctx.cwd,
    hasUI: true,
    mode,
    isIdle: () => true,
    waitForIdle: () => Promise.resolve(),
    ui: { ...noticeUi(harness.notices), ...ui },
    sessionManager: harnessSessionManager(harness.branch, { getLeafId: () => "leaf-entry" }),
    navigateTree: (targetId) => {
      record.navigations.push(targetId);
      return Promise.resolve({ cancelled: false });
    },
    fork: async (entryId, options) => {
      record.forks.push({ entryId, position: options?.position });
      await options?.withSession?.(
        makeReplacedSessionContext({ ui: noticeUi(record.freshNotices) }),
      );
      return { cancelled: false };
    },
  });
}

async function gitHarness(t: TestContext, prefix: string): Promise<Harness> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  await execFileAsync("git", ["init", "-q", "-b", "main", "."], { cwd: root });
  await writeFile(path.join(root, "note.txt"), "state\n");
  const harness = await createHarness(root);
  persistUserEntry(harness, "earlier prompt");
  return harness;
}

async function startSession(harness: Harness, mode: "tui" | "rpc"): Promise<void> {
  await harness.sessionStart(
    { type: "session_start", reason: "startup" },
    { ...harness.ctx, mode },
  );
}

async function runCommand(
  harness: Harness,
  name: string,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const command = harness.commands.get(name);
  assert.ok(command, "the extension registers /" + name);
  await command.handler(args, ctx);
}

test("/checkpoint offers the fork-only current state without an action dialog", async (t) => {
  const harness = await gitHarness(t, "choco-pi-checkpoint-current-");
  const titles: string[] = [];
  const record = recorder();
  const ctx = forkContext(
    harness,
    "rpc",
    {
      select: (title: string, choices: string[]) => {
        titles.push(title);
        assert.deepEqual(choices, [
          "Current state · fork only",
          "Turn 1 · earlier prompt (no checkpoint)",
        ]);
        return Promise.resolve(choices[0]);
      },
    },
    record,
  );

  await runCommand(harness, "checkpoint", "", ctx);

  assert.deepEqual(titles, ["Checkpoints"], "no rewind/rollback/fork action dialog follows");
  assert.deepEqual(record.forks, [{ entryId: "leaf-entry", position: "at" }]);
  assert.deepEqual(record.freshNotices, [
    { message: "Forked a new session from the current state.", level: "info" },
  ]);
});

test("/fork is an extension command outside the TUI, where Pi's built-in owns it", async (t) => {
  const interactive = await gitHarness(t, "choco-pi-fork-tui-only-");
  await startSession(interactive, "tui");
  assert.deepEqual([...interactive.commands.keys()], ["checkpoint", "rewind"]);

  const rpc = await gitHarness(t, "choco-pi-fork-rpc-");
  await startSession(rpc, "rpc");
  await startSession(rpc, "rpc");
  assert.deepEqual([...rpc.commands.keys()], ["checkpoint", "rewind", "fork"]);
});

test("RPC /fork forks before the chosen turn without an action dialog", async (t) => {
  const harness = await gitHarness(t, "choco-pi-fork-rpc-turn-");
  await startSession(harness, "rpc");
  const titles: string[] = [];
  const record = recorder();
  const ctx = forkContext(
    harness,
    "rpc",
    {
      select: (title: string, choices: string[]) => {
        titles.push(title);
        assert.deepEqual(choices, ["Current state", "Turn 1 · earlier prompt"]);
        return Promise.resolve(choices[1]);
      },
    },
    record,
  );

  await runCommand(harness, "fork", "", ctx);

  assert.deepEqual(titles, ["Fork"]);
  assert.deepEqual(record.forks, [{ entryId: "user-0", position: "before" }]);
  assert.deepEqual(record.navigations, []);
});

test("RPC /rewind hides the current state and rewinds without an action dialog", async (t) => {
  const harness = await gitHarness(t, "choco-pi-rewind-rpc-");
  const titles: string[] = [];
  const record = recorder();
  const ctx = forkContext(
    harness,
    "rpc",
    {
      select: (title: string, choices: string[]) => {
        titles.push(title);
        assert.deepEqual(choices, ["Turn 1 · earlier prompt"]);
        return Promise.resolve(choices[0]);
      },
    },
    record,
  );

  await runCommand(harness, "rewind", "", ctx);

  assert.deepEqual(titles, ["Rewind"]);
  assert.deepEqual(record.navigations, ["user-0"]);
  assert.deepEqual(record.forks, []);
});

type CustomFactory<Result> = (
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  done: (result: Result) => void,
) => Component | Promise<Component>;

async function drivePicker<Result>(
  factory: CustomFactory<Result>,
  keys: readonly string[],
  screens: string[],
): Promise<Result> {
  let settled: { result: Result } | undefined;
  const component = await factory(makeTui(), plainTheme(), testKeybindings(), (result) => {
    settled = { result };
  });
  for (const key of keys) {
    screens.push(component.render(100).join("\n"));
    component.handleInput?.(key);
  }
  screens.push(component.render(100).join("\n"));
  if (!settled) throw new Error("the picker closed without a result");
  return settled.result;
}

async function driveTuiPicker(
  harness: Harness,
  name: string,
  args: string,
  keys: readonly string[],
): Promise<Recorder & { screens: string[]; selects: string[] }> {
  const record = recorder();
  const screens: string[] = [];
  const selects: string[] = [];
  const ctx = forkContext(
    harness,
    "tui",
    {
      select: (title) => {
        selects.push(title);
        return Promise.resolve(undefined);
      },
      custom: (factory) => drivePicker(factory, keys, screens),
    },
    record,
  );
  await runCommand(harness, name, args, ctx);
  return { ...record, screens, selects };
}

const UP = "\u001b[A";
const DOWN = "\u001b[B";

test("the TUI fork picker focuses the current state and forks only", async (t) => {
  const harness = await gitHarness(t, "choco-pi-fork-tui-");

  const current = await driveTuiPicker(harness, "checkpoint", "fork", ["\r"]);
  assert.match(current.screens[0] ?? "", /❯ Current state/);
  assert.match(current.screens[0] ?? "", /Enter fork · Esc cancel/);
  assert.deepEqual(current.forks, [{ entryId: "leaf-entry", position: "at" }]);
  assert.deepEqual(current.selects, []);

  const turn = await driveTuiPicker(harness, "checkpoint", "fork", ["r", UP, "\r"]);
  assert.match(turn.screens[1] ?? "", /\/fork only forks/);
  assert.deepEqual(turn.forks, [{ entryId: "user-0", position: "before" }]);
  assert.deepEqual(turn.navigations, []);
  assert.deepEqual(turn.selects, [], "no action dialog follows");
});

test("the TUI rewind picker hides the current state and rewinds only", async (t) => {
  const harness = await gitHarness(t, "choco-pi-rewind-tui-");

  const rewound = await driveTuiPicker(harness, "rewind", "", ["f", DOWN, "\r"]);
  assert.doesNotMatch(rewound.screens.join("\n"), /Current state/);
  assert.match(rewound.screens[0] ?? "", /❯ earlier prompt/);
  assert.match(rewound.screens[0] ?? "", /Enter rewind · Esc cancel/);
  assert.match(rewound.screens[1] ?? "", /\/rewind only rewinds/);
  assert.deepEqual(rewound.navigations, ["user-0"]);
  assert.deepEqual(rewound.forks, []);
  assert.deepEqual(rewound.selects, [], "no action dialog follows");
});

test("the TUI checkpoint picker keeps every action and asks which one to run", async (t) => {
  const harness = await gitHarness(t, "choco-pi-checkpoint-tui-");

  const picked = await driveTuiPicker(harness, "checkpoint", "", [DOWN, "r", UP, "\r"]);
  assert.match(picked.screens[0] ?? "", /❯ earlier prompt[\s\S]*  Current state/);
  assert.match(picked.screens[0] ?? "", /r rewind · b rollback · f fork/);
  assert.match(picked.screens[2] ?? "", /The current state can only be forked/);
  assert.deepEqual(picked.selects, ["Turn 1 · earlier prompt"], "Enter asks for the action");
  assert.deepEqual(picked.forks, []);
  assert.deepEqual(picked.navigations, []);
});

test("a working tree without Git warns once and then stays quiet", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-nogit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);

  const harness = await createHarness(root);
  const event = { type: "turn_start" as const, turnIndex: 0, timestamp: Date.now() };
  await beginUserTurn(harness, "one", event.timestamp);
  await harness.turnStart({ ...event, turnIndex: 1 }, harness.ctx);
  await harness.turnStart({ ...event, turnIndex: 2 }, harness.ctx);

  assert.equal(harness.entries.length, 0);
  assert.equal(harness.notices.length, 1, "the reason is reported once, not every turn");
  assert.equal(harness.notices[0]?.level, "warning");
  assert.match(harness.notices[0]?.message ?? "", /No Git repository with a working tree/);
  assert.match(
    harness.notices[0]?.message ?? "",
    /Conversation rewind and fork still work/,
    "the warning says what is still possible",
  );
});

test("rollback keeps a nested repository and says it was left in place", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-nested-repository-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  const git = async (cwd: string, ...args: string[]): Promise<string> =>
    (
      await execFileAsync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
        { cwd, encoding: "utf8" },
      )
    ).stdout.trim();
  await git(root, "init", "-q", "-b", "main", ".");
  await writeFile(path.join(root, "note.txt"), "rollback target\n");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "rollback target", 1);
  persistUserEntry(harness, "rollback target");

  const nested = path.join(root, "vendor", "tool");
  await mkdir(nested, { recursive: true });
  await git(nested, "init", "-q", "-b", "main", ".");
  await writeFile(path.join(nested, "work.txt"), "committed\n");
  await git(nested, "add", "-A");
  await git(nested, "-c", "commit.gpgSign=false", "commit", "-qm", "unpushed");
  const unpushed = await git(nested, "rev-parse", "HEAD");
  await writeFile(path.join(nested, "work.txt"), "dirty\n");
  await writeFile(path.join(root, "note.txt"), "live state\n");

  const checkpoint = harness.commands.get("checkpoint");
  assert.ok(checkpoint);
  await checkpoint.handler(
    "",
    commandContext(harness, (title, choices) =>
      Promise.resolve(
        title === "Checkpoints"
          ? choices.find((choice) => choice.startsWith("Turn 1"))
          : "Rollback",
      ),
    ),
  );

  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "rollback target\n");
  assert.equal(await git(nested, "rev-parse", "HEAD"), unpushed);
  assert.equal(await git(nested, "log", "-1", "--format=%s"), "unpushed");
  assert.equal(await readFile(path.join(nested, "work.txt"), "utf8"), "dirty\n");
  const warnings = harness.notices.filter((notice) => notice.level === "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]?.message ?? "", /left in place.*vendor\/tool/);
});

test("rollback refuses to touch a nested repository that Git recorded as plain files", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-nested-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(restoreForkSelector);
  const git = (cwd: string, ...args: string[]) =>
    execFileAsync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
  const lib = path.join(root, "lib");
  await mkdir(lib);
  await git(root, "init", "-q", "-b", "main", ".");
  await writeFile(path.join(lib, "a.txt"), "outer\n");
  await writeFile(path.join(root, "note.txt"), "rollback target\n");
  await git(root, "add", "-A");

  const harness = await createHarness(root);
  await beginUserTurn(harness, "rollback target", 1);
  persistUserEntry(harness, "rollback target");

  await git(lib, "init", "-q", "-b", "main", ".");
  await writeFile(path.join(lib, "work.txt"), "committed\n");
  await git(lib, "add", "-A");
  await git(lib, "commit", "-qm", "unpushed");
  await writeFile(path.join(lib, "dirty.txt"), "uncommitted\n");
  await writeFile(path.join(root, "note.txt"), "live state\n");

  const checkpoint = harness.commands.get("checkpoint");
  assert.ok(checkpoint);
  await checkpoint.handler(
    "",
    commandContext(harness, (title, choices) =>
      Promise.resolve(
        title === "Checkpoints"
          ? choices.find((choice) => choice.startsWith("Turn 1"))
          : "Rollback",
      ),
    ),
  );

  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "live state\n");
  assert.equal(await readFile(path.join(lib, "work.txt"), "utf8"), "committed\n");
  assert.equal(await readFile(path.join(lib, "dirty.txt"), "utf8"), "uncommitted\n");
  assert.ok(harness.notices.some((notice) => /No file was changed.*\(lib\)/.test(notice.message)));
});
