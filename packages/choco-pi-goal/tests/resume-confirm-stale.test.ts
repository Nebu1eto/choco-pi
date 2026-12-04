import assert from "node:assert/strict";
import test from "node:test";
import type {
  SessionEntry,
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

import { createGoalRuntimeController } from "../src/goal-runtime-controller.ts";
import { createGoal, setEntry, updateGoalStatus } from "../src/state.ts";
import { CUSTOM_ENTRY_TYPE, type ThreadGoal } from "../src/types.ts";
import { createHostFixtures, makeExtensionApi } from "./helpers/host-fixtures.ts";

function pausedGoal(): ThreadGoal {
  const created = createGoal(null, "Ship the feature");
  assert.ok(created.goal);
  const paused = updateGoalStatus(created.goal, "paused");
  assert.ok(paused.ok && paused.goal);
  return paused.goal;
}

function branchWith(goal: ThreadGoal): SessionEntry[] {
  return [
    {
      type: "custom",
      id: "e1",
      parentId: null,
      timestamp: new Date(0).toISOString(),
      customType: CUSTOM_ENTRY_TYPE,
      data: setEntry(goal, "tool"),
    },
  ];
}

function fixture() {
  const host = createHostFixtures();
  const entries: string[] = [];
  const messages: unknown[] = [];
  const pi = makeExtensionApi({
    appendEntry: (customType, data) => {
      entries.push(`${customType}:${JSON.stringify(data)}`);
    },
    events: { emit: () => {}, on: () => () => {} },
    sendMessage: () => {},
    sendUserMessage: (text) => {
      messages.push(text);
    },
  });
  const controller = createGoalRuntimeController(pi);
  let answer: (value: boolean) => void = () => {};
  let asked = false;
  const goal = pausedGoal();
  const ctx = host.makeContext({
    hasUI: true,
    ui: host.makeUi({
      setStatus: () => {},
      notify: () => {},
      confirm: () =>
        new Promise<boolean>((resolve) => {
          asked = true;
          answer = resolve;
        }),
    }),
    sessionManager: host.makeSessionManager({
      getSessionId: () => "session-old",
      getBranch: () => branchWith(goal),
    }),
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
  });
  const resume: SessionStartEvent = { type: "session_start", reason: "resume" };
  const shutdownEvent: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
  return {
    controller,
    ctx,
    entries,
    messages,
    start: () => controller.onSessionStart(resume, ctx),
    shutdown: () => controller.onSessionShutdown(shutdownEvent, ctx),
    asked: () => asked,
    answer: (value: boolean) => {
      answer(value);
    },
  };
}

test("control: accepting the dialog in a live session resumes the paused goal", async () => {
  const f = fixture();
  const started = f.start();
  assert.equal(f.asked(), true);
  f.answer(true);
  await started;
  assert.equal(f.messages.length, 1);
  assert.match(f.controller.getGoalForDisplay()?.status ?? "", /active/);
  await f.shutdown();
});

test("a confirmation answered after session shutdown does nothing", async () => {
  const f = fixture();
  const started = f.start();
  assert.equal(f.asked(), true);
  await f.shutdown();
  const entriesAtShutdown = f.entries.length;
  f.answer(true);
  await started;
  assert.deepEqual(f.messages, []);
  assert.equal(f.entries.length, entriesAtShutdown);
});

test("a confirmation answered after the goal was cleared does nothing", async () => {
  const f = fixture();
  const started = f.start();
  f.controller.clearGoal("command", f.ctx);
  const entriesAfterClear = f.entries.length;
  f.answer(true);
  await started;
  assert.deepEqual(f.messages, []);
  assert.equal(f.entries.length, entriesAfterClear);
  assert.equal(f.controller.getGoalForDisplay(), null);
  await f.shutdown();
});

test("a confirmation answered after the goal was replaced does nothing", async () => {
  const f = fixture();
  const started = f.start();
  const replacement = pausedGoal();
  f.controller.setGoal(replacement, "command", f.ctx);
  const entriesAfterReplace = f.entries.length;
  f.answer(true);
  await started;
  assert.deepEqual(f.messages, []);
  assert.equal(f.entries.length, entriesAfterReplace);
  assert.equal(f.controller.getGoalForDisplay()?.status, "paused");
  await f.shutdown();
});
