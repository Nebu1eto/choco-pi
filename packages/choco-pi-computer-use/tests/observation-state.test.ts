import assert from "node:assert/strict";
import test from "node:test";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  executeAct,
  executeInspectUi,
  executeObserve,
  ObservationRefreshRequiredError,
  shutdownComputerUseSession,
  type UiAction,
} from "../src/bridge.ts";
import { restoreOutline, type LookResponse, type SerializedOutlineNode } from "../src/outline.ts";
import { replacePlatformBackendForTest } from "../src/platform/index.ts";
import { fixturePid } from "./helpers/fixture-pids.ts";
import { createTestExtensionContext } from "./helpers/extension-context.ts";
import type {
  ComputerUsePlatformBackend,
  PlatformObserveRequest,
  PlatformRoot,
} from "../src/platform/types.ts";

const root: PlatformRoot = {
  kind: "window",
  rootRef: "native-root-1",
  windowRef: "native-root-1",
  windowId: 41,
  pid: fixturePid(4242),
  appName: "Fixture App",
  bundleId: "test.fixture-app",
  title: "Fixture Window",
  role: "AXWindow",
  subrole: "AXStandardWindow",
  zOrder: 0,
  framePoints: { x: 0, y: 0, w: 640, h: 480 },
  scaleFactor: 1,
  isOnscreen: true,
  isFocused: true,
  isMinimized: false,
  isMain: true,
  isModal: false,
};

function serializedNode(): SerializedOutlineNode {
  return {
    ref: "@e1",
    wireRef: "wire-button-1",
    role: "Button",
    subrole: "",
    identifier: "fixture-button",
    title: "Continue",
    description: "",
    value: "",
    actions: ["press"],
    canPress: true,
    canFocus: true,
    canSetValue: false,
    canScroll: false,
    canIncrement: false,
    canDecrement: false,
    isTextInput: false,
    rect: { x: 10, y: 10, w: 120, h: 32 },
    focused: false,
    offscreen: false,
    pictureOnly: false,
    truncated: false,
    text: [],
    children: [],
  };
}

function stateIdFromContent<T>(content: AgentToolResult<T>["content"]): string {
  const text = content
    .filter(
      (part): part is Extract<(typeof content)[number], { type: "text" }> => part.type === "text",
    )
    .map((part) => part.text)
    .join("\n");
  const match = /\bstate(?:_id)? ([0-9a-f-]{36})\b/i.exec(text);
  if (!match?.[1]) throw new Error("Expected a state id in tool output.");
  return match[1];
}

function contextFixture(): Promise<ExtensionContext> {
  return createTestExtensionContext(process.cwd());
}

interface FixtureCounters {
  observations: number;
  actions: number;
}

function fixtureLook(request: PlatformObserveRequest, counters: FixtureCounters): LookResponse {
  counters.observations += 1;
  if (counters.observations === 1) {
    assert.equal(request.readText, "never", "automatic inspection must use semantic observation");
    assert.equal(request.includeImage, false, "automatic inspection must not capture an image");
  }
  const outline = restoreOutline({
    lookId: `look-${counters.observations}`,
    root: serializedNode(),
  });
  return {
    lookId: outline.lookId,
    capturedAt: Date.now() / 1000,
    window: {
      windowId: root.windowId!,
      rootRef: root.rootRef,
      framePoints: root.framePoints,
      scaleFactor: root.scaleFactor,
      isModal: false,
      role: root.role!,
      subrole: root.subrole!,
    },
    outline: outline.root,
    parsedOutline: outline,
    timings: {},
    readText: { requested: request.readText, executed: false },
  };
}

function fixtureBackend(counters: FixtureCounters): ComputerUsePlatformBackend {
  return {
    name: "macos",
    ensureReady(_ctx, state) {
      return Promise.resolve(state);
    },
    listApps() {
      return Promise.resolve([{ appName: root.appName!, bundleId: root.bundleId, pid: root.pid! }]);
    },
    listRoots() {
      return Promise.resolve([root]);
    },
    getFrontmost() {
      return Promise.resolve({
        appName: root.appName!,
        bundleId: root.bundleId,
        pid: root.pid!,
        windowTitle: root.title,
        windowId: root.windowId,
        rootRef: root.rootRef,
      });
    },
    focusWindow() {
      return Promise.reject(new Error("Read-only auto-observation must not focus a window."));
    },
    restoreUserFocus() {
      return Promise.reject(new Error("Read-only auto-observation must not restore focus."));
    },
    observe(request): Promise<LookResponse> {
      return new Promise((resolve) => {
        resolve(fixtureLook(request, counters));
      });
    },
    act() {
      counters.actions += 1;
      return Promise.resolve({ outcome: "worked" });
    },
    actBatch(requests) {
      counters.actions += requests.length;
      return Promise.resolve({
        outcome: "worked",
        performed: { transaction: true, actionCount: requests.length },
      });
    },
    readText() {
      return Promise.resolve({ text: "", offset: 0, limit: 0, totalChars: 0, hasMore: false });
    },
    waitFor() {
      return Promise.resolve({ found: true });
    },
    isBrowserApp() {
      return false;
    },
    isChromeFamilyApp() {
      return false;
    },
    openBrowserLocation() {
      return Promise.resolve(false);
    },
  };
}

interface ObservationFixture {
  counters: FixtureCounters;
  ctx: ExtensionContext;
  signal: AbortSignal;
}

function pressAction(stateId?: string): Parameters<typeof executeAct>[1] {
  const actions: UiAction[] = [{ action: "press", ref: "@e1" }];
  return stateId === undefined ? { actions } : { stateId, actions };
}

async function assertInspectSelfHeals(fixture: ObservationFixture): Promise<void> {
  await shutdownComputerUseSession();
  const inspected = await executeInspectUi(
    "inspect-fresh",
    { ref: "@e1" },
    fixture.signal,
    undefined,
    fixture.ctx,
  );
  assert.equal(fixture.counters.observations, 1);
  assert.match(inspected.content[0]?.type === "text" ? inspected.content[0].text : "", /Continue/);
}

async function assertActRefusedWithoutState(fixture: ObservationFixture): Promise<void> {
  await shutdownComputerUseSession();
  await assert.rejects(
    executeAct("act-missing", pressAction(), fixture.signal, undefined, fixture.ctx),
    (error: Error) => {
      assert.ok(error instanceof ObservationRefreshRequiredError);
      assert.deepEqual(error.requirement, {
        code: "observation_refresh_required",
        operation: "act_ui",
        reason: "missing",
        stateId: undefined,
        refresh: { tool: "observe_ui", arguments: { mode: "fused" } },
        staleness: undefined,
      });
      return true;
    },
  );
  assert.equal(fixture.counters.actions, 0, "missing-state refusal must not deliver an action");
}

async function assertStaleStateRefused(
  fixture: ObservationFixture,
  staleStateId: string,
): Promise<void> {
  await assert.rejects(
    executeAct("act-stale", pressAction(staleStateId), fixture.signal, undefined, fixture.ctx),
    (error: Error) => {
      assert.ok(error instanceof ObservationRefreshRequiredError);
      assert.equal(error.requirement.reason, "stale");
      assert.equal(error.requirement.stateId, staleStateId);
      assert.equal(error.requirement.refresh.tool, "observe_ui");
      assert.equal(error.requirement.refresh.arguments.mode, "fused");
      assert.equal(error.requirement.refresh.arguments.root, "@r1");
      assert.equal(error.requirement.staleness?.observationEpoch, 0);
      assert.equal(error.requirement.staleness?.currentEpoch, 1);
      return true;
    },
  );
  assert.equal(fixture.counters.actions, 1, "stale-state refusal must not deliver an action");
}

async function observeStateId(fixture: ObservationFixture, id: string): Promise<string> {
  const observed = await executeObserve(id, {}, fixture.signal, undefined, fixture.ctx);
  return stateIdFromContent(observed.content);
}

test("observation prerequisites self-heal for reads and fail safely for actions", async () => {
  const counters: FixtureCounters = { observations: 0, actions: 0 };
  const restoreBackend = replacePlatformBackendForTest(fixtureBackend(counters));
  const fixture: ObservationFixture = {
    counters,
    ctx: await contextFixture(),
    signal: new AbortController().signal,
  };
  const { signal, ctx } = fixture;
  try {
    await assertInspectSelfHeals(fixture);
    await assertActRefusedWithoutState(fixture);

    const initialStateId = await observeStateId(fixture, "observe-initial");
    const firstAction = await executeAct(
      "act-first",
      pressAction(initialStateId),
      signal,
      undefined,
      ctx,
    );
    assert.notEqual(stateIdFromContent(firstAction.content), initialStateId);
    assert.equal(counters.actions, 1);
    await assertStaleStateRefused(fixture, initialStateId);

    const refreshedStateId = await observeStateId(fixture, "observe-refresh");
    await executeAct("act-refreshed", pressAction(refreshedStateId), signal, undefined, ctx);
    assert.equal(counters.actions, 2, "an action using the refreshed observation must succeed");
  } finally {
    await shutdownComputerUseSession();
    restoreBackend();
  }
});
