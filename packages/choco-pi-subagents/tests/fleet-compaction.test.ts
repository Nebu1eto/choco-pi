import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";

import type {
  CandidateState,
  CoordinatorApi,
} from "../../choco-pi-compaction/src/background/contract.ts";
import {
  getCoordinator,
  release,
  setCoordinator,
} from "../../choco-pi-compaction/src/background/registry.ts";
import { mainOwnerKey } from "../../choco-pi-compaction/src/ownership.ts";
import { AgentManager } from "../src/agent-manager.ts";
import { resumeAgent } from "../src/agent-runner.ts";
import {
  type ChildCompactionProvider,
  createChildCompactionBridge,
} from "../src/child-compaction-bridge.ts";
import {
  createMainCompactionActivity,
  isSessionCompacting,
  mainCoordinatorOwnerKey,
  trackSessionCompaction,
} from "../src/compaction-activity.ts";
import type { AgentRecord } from "../src/types.ts";
import type { AgentActivity, Theme } from "../src/ui/agent-widget.ts";
import {
  COMPACTION_STATUS_KEY,
  COMPACTION_STATUS_TEXT,
  FleetPanel,
  type FleetPanelUICtx,
} from "../src/ui/fleet-panel.ts";
import { createSdkFixture, modellessHost } from "./sdk-fixture.ts";
import { makeAgentRecord } from "./fixtures/agents.ts";
import { hostTui } from "./fixtures/tui.ts";
import { makeTerminal } from "../../../tests/helpers/host-fixtures.ts";
import { promiseFrom } from "../src/promise-from.ts";

initTheme("dark", false);

const MARKER = "Compacting...";
const styledTheme: Theme = {
  fg: (color, text) => `<${color}>${text}</${color}>`,
  bold: (text) => `<bold>${text}</bold>`,
};

function agent(id: string, session: AgentSession): AgentRecord {
  return makeAgentRecord({
    id,
    type: "implementer",
    handle: id,
    description: `${id} task`,
    status: "running",
    toolUses: 0,
    startedAt: Date.now() - 3_000,
    lifetimeUsage: { input: 1_000, output: 200, cacheWrite: 0 },
    compactionCount: 0,
    session,
  });
}

function mount(records: AgentRecord[], width = 240, isMainCompacting?: () => boolean) {
  const manager = new AgentManager();
  manager.listAgents = () => records.toReversed();
  manager.getScheduledActiveCount = () => records.filter((r) => r.status === "running").length;
  manager.getActiveCount = () => records.filter((r) => r.status === "running").length;
  manager.getMaxConcurrent = () => 8;
  const panel = new FleetPanel(
    manager,
    new Map<string, AgentActivity>(),
    {},
    {
      widgetMode: () => "all",
      isMainCompacting,
    },
  );
  const tui = hostTui([], null, makeTerminal({ columns: width }));
  tui.hasOverlay = () => false;
  let component: { render(width: number): string[] } | undefined;
  const statusWrites: Array<string | undefined> = [];
  const ui: FleetPanelUICtx = {
    setStatus(key, text) {
      if (key === COMPACTION_STATUS_KEY) statusWrites.push(text);
    },
    setWidget(_key, factory) {
      component = factory?.(tui, styledTheme);
    },
    onTerminalInput: () => () => {},
    getEditorText: () => "",
    notify() {},
    custom<T>(): Promise<T> {
      return Promise.reject(new Error("no fleet compaction test opens a custom viewer"));
    },
  };
  panel.setUICtx(ui);
  panel.update();
  return {
    panel,
    statusWrites,
    status: () => {
      panel.update();
      return statusWrites.at(-1);
    },
    lines: (renderWidth = width) => {
      panel.update();
      return component?.render(renderWidth) ?? [];
    },
    mainRow: (renderWidth = width) => {
      panel.update();
      const line = component?.render(renderWidth).find((candidate) => /\bmain\b/.test(candidate));
      assert.ok(line, "main row is rendered");
      return line;
    },
    row: (id: string, renderWidth = width) => {
      panel.update();
      const lines = component?.render(renderWidth) ?? [];
      const line = lines.find((candidate) => candidate.includes(`${id} task`));
      assert.ok(line, `row for ${id} is rendered: ${JSON.stringify(lines)}`);
      return line;
    },
  };
}

async function eventSession(t: TestContext) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const { session } = await modellessHost(t);
  session.subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const emit = (event: AgentSessionEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    session,
    listenerCount: () => listeners.size,
    start: () => {
      emit({ type: "compaction_start", reason: "threshold" });
    },
    end: (aborted: boolean) => {
      emit({
        type: "compaction_end",
        reason: "threshold",
        result: aborted
          ? undefined
          : {
              summary: "s",
              firstKeptEntryId: "e1",
              tokensBefore: 100,
              estimatedTokensAfter: 10,
              details: undefined,
            },
        aborted,
        willRetry: false,
      });
    },
  };
}

test("host compaction window shows the marker at the row's right end and clears on end", async (t) => {
  const child = await eventSession(t);
  trackSessionCompaction(child.session);
  trackSessionCompaction(child.session);
  const record = agent("host", child.session);
  const view = mount([record]);
  try {
    assert.equal(view.row("host").includes(MARKER), false);

    child.start();
    const row = view.row("host");
    assert.match(row, /<warning>Compacting\.\.\.<\/warning> <dim>\d+s · ↓ 1\.2k<\/dim>$/);

    child.end(false);
    assert.equal(view.row("host").includes(MARKER), false);

    child.start();
    assert.ok(view.row("host").includes(MARKER));
    child.end(true);
    assert.equal(view.row("host").includes(MARKER), false, "aborted end clears");
  } finally {
    view.panel.dispose();
  }
});

for (const status of ["completed", "stopped", "error"] as const) {
  test(`terminal status ${status} clears an open compaction window`, async (t) => {
    const child = await eventSession(t);
    trackSessionCompaction(child.session);
    const record = agent(`term-${status}`, child.session);
    const view = mount([record]);
    try {
      child.start();
      assert.ok(view.row(record.id).includes(MARKER));
      record.status = status;
      record.completedAt = Date.now();
      view.panel.markFinished(record.id);
      assert.equal(view.row(record.id).includes(MARKER), false);
    } finally {
      view.panel.dispose();
    }
  });
}

test("narrow rows keep the marker while the description is clipped", async (t) => {
  const child = await eventSession(t);
  trackSessionCompaction(child.session);
  const record = agent("narrow", child.session);
  const view = mount([record], 40);
  try {
    child.start();
    const line = view.lines(40).find((candidate) => candidate.includes(MARKER));
    assert.ok(line, "marker survives a 40-column row");
    assert.equal(line.includes("narrow task"), false, "description is clipped first");
  } finally {
    view.panel.dispose();
  }
});

class FakeCoordinator implements CoordinatorApi {
  state: CandidateState = "idle";
  readonly ownerKey: string;
  readonly ownerGeneration: number;
  constructor(ownerKey: string, ownerGeneration: number) {
    this.ownerKey = ownerKey;
    this.ownerGeneration = ownerGeneration;
  }
  requestPreparation() {
    return promiseFrom(() => {
      return { accepted: false as const, reason: "busy" as const };
    });
  }
  cancel() {}
  status() {
    return { ownerKey: this.ownerKey, ownerGeneration: this.ownerGeneration, state: this.state };
  }
  arbitrateHostCompaction() {
    return promiseFrom(() => {
      return { action: "proceed" as const };
    });
  }
  arbitrateManualCompact() {
    return promiseFrom(() => {
      return { action: "proceed" as const };
    });
  }
  registerConsumer() {
    return () => {};
  }
  registerParticipant() {
    return () => {};
  }
  dispose() {}
}

async function bridgedSession() {
  let coordinator: FakeCoordinator | undefined;
  const provider: ChildCompactionProvider = {
    version: 1,
    isEnabled: () => true,
    createChildCoordinator: (context) => {
      coordinator = new FakeCoordinator(context.ownerKey, context.ownerGeneration);
      return { coordinator };
    },
  };
  const bridge = createChildCompactionBridge(
    { parentSessionId: undefined, mainSessionFork: false, readOnly: false, isolated: false },
    provider,
  );
  assert.ok(bridge);
  const cwd = process.cwd();
  const settings = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [bridge.extension.factory],
  });
  await loader.reload();
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: settings,
    noTools: "all",
  });
  bridge.bindSession(session);
  await session.bindExtensions({});
  const ownerKey = `subagent-child:${session.sessionManager.getSessionId()}`;
  for (let attempt = 0; attempt < 50 && getCoordinator(ownerKey) === undefined; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(coordinator, "bridge attached a coordinator");
  return { session, bridge, coordinator };
}

test("background preparation shows the marker until the candidate leaves preparation", async () => {
  const { session, bridge, coordinator } = await bridgedSession();
  trackSessionCompaction(session);
  const record = agent("background", session);
  const view = mount([record]);
  try {
    assert.equal(view.row("background").includes(MARKER), false);
    for (const state of ["queued", "preparing", "adopting"] as const) {
      coordinator.state = state;
      assert.ok(view.row("background").includes(MARKER), `${state} shows the marker`);
    }
    for (const state of ["ready", "installed", "canceled", "failed", "idle"] as const) {
      coordinator.state = state;
      assert.equal(view.row("background").includes(MARKER), false, `${state} hides the marker`);
    }

    coordinator.state = "preparing";
    assert.ok(view.row("background").includes(MARKER));
    bridge.dispose();
    assert.equal(view.row("background").includes(MARKER), false, "detached bridge clears");
  } finally {
    view.panel.dispose();
    bridge.dispose();
    session.dispose();
  }
});

test("stopping tracking closes an open window and removes the listener", async (t) => {
  const child = await eventSession(t);
  const stop = trackSessionCompaction(child.session);
  const nested = trackSessionCompaction(child.session);
  assert.equal(child.listenerCount(), 1, "a nested run does not subscribe twice");
  child.start();
  assert.equal(isSessionCompacting(child.session), true);
  nested();
  assert.equal(isSessionCompacting(child.session), true, "only the owning run ends the window");
  stop();
  stop();
  assert.equal(isSessionCompacting(child.session), false, "settlement closes the window");
  assert.equal(child.listenerCount(), 0, "no listener outlives the run");
  child.start();
  assert.equal(isSessionCompacting(child.session), false, "events after settlement are ignored");
});

function observeWindow(session: AgentSession): Array<[string, boolean]> {
  const observed: Array<[string, boolean]> = [];
  session.subscribe((event) => {
    if (event.type === "compaction_start" || event.type === "compaction_end") {
      observed.push([event.type, isSessionCompacting(session)]);
    }
  });
  return observed;
}

test("the runner tracks a real session's compaction only during the run", async () => {
  const { session } = await createSdkFixture();
  try {
    let inRun: Array<[string, boolean]> = [];
    session.prompt = async () => {
      inRun = observeWindow(session);
      await assert.rejects(session.compact());
    };
    await resumeAgent(session, "run");
    assert.deepEqual(inRun, [
      ["compaction_start", true],
      ["compaction_end", false],
    ]);

    inRun.length = 0;
    await assert.rejects(session.compact());
    assert.deepEqual(inRun, [
      ["compaction_start", false],
      ["compaction_end", false],
    ]);
  } finally {
    session.dispose();
  }
});

test("a run that throws still releases its compaction tracking", async () => {
  const { session } = await createSdkFixture();
  try {
    const observed = observeWindow(session);
    session.prompt = () =>
      promiseFrom(() => {
        throw new Error("prompt failed");
      });
    await assert.rejects(resumeAgent(session, "run"), /prompt failed/);
    await assert.rejects(session.compact());
    assert.deepEqual(observed, [
      ["compaction_start", false],
      ["compaction_end", false],
    ]);
  } finally {
    session.dispose();
  }
});
test("the main row shows the marker at its right end while the main session compacts", async (t) => {
  let mainCompacting = false;
  const child = await eventSession(t);
  const view = mount([agent("idle-child", child.session)], 240, () => mainCompacting);
  try {
    assert.equal(view.mainRow().includes(MARKER), false);
    mainCompacting = true;
    assert.match(view.mainRow(), /main\s+<warning>Compacting\.\.\.<\/warning>$/);
    assert.equal(view.row("idle-child").includes(MARKER), false, "only the compacting row");
    mainCompacting = false;
    assert.equal(view.mainRow().includes(MARKER), false);
  } finally {
    view.panel.dispose();
  }
});

test("the status line shows one compacting entry while any agent compacts", async (t) => {
  let mainCompacting = false;
  const first = await eventSession(t);
  const second = await eventSession(t);
  trackSessionCompaction(first.session);
  trackSessionCompaction(second.session);
  const view = mount(
    [agent("first", first.session), agent("second", second.session)],
    240,
    () => mainCompacting,
  );
  try {
    assert.equal(view.status(), undefined);
    first.start();
    second.start();
    assert.equal(view.status(), COMPACTION_STATUS_TEXT);
    first.end(false);
    assert.equal(view.status(), COMPACTION_STATUS_TEXT, "one child still compacts");
    mainCompacting = true;
    second.end(true);
    assert.equal(view.status(), COMPACTION_STATUS_TEXT, "main still compacts");
    mainCompacting = false;
    assert.equal(view.status(), undefined, "cleared once nothing compacts");
    assert.deepEqual(
      view.statusWrites,
      [COMPACTION_STATUS_TEXT, undefined],
      "written only on change, as a single entry",
    );
    first.start();
    assert.equal(view.status(), COMPACTION_STATUS_TEXT);
    view.panel.dispose();
    assert.equal(view.statusWrites.at(-1), undefined, "dispose clears the entry");
  } finally {
    view.panel.dispose();
  }
});

test("the status line follows the main session with no subagent rows and no panel update", async () => {
  let mainCompacting = false;
  const view = mount([], 240, () => mainCompacting);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  try {
    mainCompacting = true;
    await settle();
    assert.equal(view.statusWrites.at(-1), COMPACTION_STATUS_TEXT);
    mainCompacting = false;
    await settle();
    assert.equal(view.statusWrites.at(-1), undefined);
  } finally {
    view.panel.dispose();
  }
});

test("the main owner key matches the compaction extension's", () => {
  assert.equal(mainCoordinatorOwnerKey("abc"), mainOwnerKey("abc"));
});

test("main activity covers the host window and the main coordinator's preparation", () => {
  const sessionId = `fleet-main-${process.pid}-${Date.now()}`;
  const ownerKey = mainCoordinatorOwnerKey(sessionId);
  const coordinator = new FakeCoordinator(ownerKey, 1);
  const main = createMainCompactionActivity();
  try {
    assert.equal(main.isCompacting(), false, "unbound reads idle");
    main.bind(sessionId);
    main.hostStarted();
    assert.equal(main.isCompacting(), true);
    main.hostEnded();
    assert.equal(main.isCompacting(), false);
    main.hostStarted();
    main.bind(sessionId);
    assert.equal(main.isCompacting(), false, "rebinding closes the host window");

    assert.equal(setCoordinator(ownerKey, coordinator), true);
    for (const state of ["queued", "preparing", "adopting"] as const) {
      coordinator.state = state;
      assert.equal(main.isCompacting(), true, `${state} compacts`);
    }
    for (const state of ["ready", "installed", "canceled", "failed", "idle"] as const) {
      coordinator.state = state;
      assert.equal(main.isCompacting(), false, `${state} does not`);
    }
    coordinator.state = "preparing";
    main.bind("another-session");
    assert.equal(main.isCompacting(), false, "another session's coordinator is not read");
    main.bind(undefined);
    assert.equal(main.isCompacting(), false);
  } finally {
    release(ownerKey, 1, coordinator);
  }
});
