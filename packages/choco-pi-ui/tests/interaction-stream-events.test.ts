import assert from "node:assert/strict";
import test from "node:test";
import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";

type UpdateResult = { usageChanged: boolean; thoughtChanged: boolean };

type Tracker = {
  agentStart: () => RuntimeValue;
  turnStart: () => void;
  messageUpdate: (message: { role: string }, event: RuntimeValue) => UpdateResult;
};

type TrackerConstructor = new (now: () => number) => Tracker;

function isTrackerConstructor(value: RuntimeValue): value is TrackerConstructor {
  return isFunction(value);
}

async function streamUpdate(event: RuntimeValue): Promise<UpdateResult> {
  const { InteractionMetricsTracker } = await loadZentuiModule("interaction-summary.js");
  assert.ok(isTrackerConstructor(InteractionMetricsTracker));
  const tracker = new InteractionMetricsTracker(() => 1_000);
  tracker.agentStart();
  tracker.turnStart();
  return tracker.messageUpdate({ role: "assistant" }, event);
}

function partial(content: RuntimeValue[]) {
  return { role: "assistant", content };
}

const textItem = { type: "text", text: "hello" };
const toolCall = { type: "toolCall", id: "call-1", name: "lookup", arguments: {} };

const ACCEPTED = [
  [
    "a text delta on its text item",
    { type: "text_delta", contentIndex: 0, delta: "hello", partial: partial([textItem]) },
  ],
  [
    "a tool-call delta on a complete tool call",
    { type: "toolcall_delta", contentIndex: 0, delta: "{", partial: partial([toolCall]) },
  ],
] as const;

const REJECTED = [
  [
    "a text delta on a thinking item",
    {
      type: "text_delta",
      contentIndex: 0,
      delta: "hello",
      partial: partial([{ type: "thinking", thinking: "hello" }]),
    },
  ],
  [
    "a text delta without its delta",
    { type: "text_delta", contentIndex: 0, partial: partial([textItem]) },
  ],
  [
    "a negative content index",
    { type: "text_delta", contentIndex: -1, delta: "x", partial: partial([textItem]) },
  ],
  [
    "a partial message whose content is not an array",
    { type: "text_delta", contentIndex: 0, delta: "x", partial: { content: "x" } },
  ],
  [
    "a tool call without arguments",
    {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: "{",
      partial: partial([{ type: "toolCall", id: "call-1", name: "lookup" }]),
    },
  ],
  [
    "a tool-call delta past the content",
    { type: "toolcall_delta", contentIndex: 3, delta: "{", partial: partial([]) },
  ],
  ["an untracked event", { type: "start", partial: partial([]) }],
] as const;

for (const [name, event] of ACCEPTED) {
  test(`stream metrics count ${name}`, { skip: SKIP_WITHOUT_ZENTUI }, async () => {
    assert.equal((await streamUpdate(event)).usageChanged, true);
  });
}

for (const [name, event] of REJECTED) {
  test(`stream metrics ignore ${name}`, { skip: SKIP_WITHOUT_ZENTUI }, async () => {
    const update = await streamUpdate(event);
    assert.equal(update.usageChanged, false);
    assert.equal(update.thoughtChanged, false);
  });
}

test(
  "a thinking start opens a thought even before its item streams",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const update = await streamUpdate({
      type: "thinking_start",
      contentIndex: 2,
      partial: partial([]),
    });
    assert.equal(update.thoughtChanged, true);
  },
);
