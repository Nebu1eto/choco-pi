import assert from "node:assert/strict";
import test from "node:test";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import runtimeAgentPreferences from "../profile/extensions/runtime-agent-preferences.ts";
import {
  isSubagentSystemPrompt,
  StatusCadenceTracker,
  thresholdForAgentStyle,
} from "../profile/extensions/lib/status-cadence.ts";
import { loadFixtureExtension, makeExtensionContext } from "./helpers/host-fixtures.ts";

const BeforeStartPromptResult = compile(obj({ systemPrompt: str() }, { open: true }));
const ToolResultPatch = compile(
  obj(
    {
      content: arr(obj({ type: str(), text: opt(str()) }, { open: true })),
      structuredContent: obj({ status: str() }),
    },
    { open: true },
  ),
);

function silentToolMessage(toolCallIds: string[]) {
  return {
    role: "assistant",
    stopReason: "toolUse",
    content: toolCallIds.map((id) => ({ type: "toolCall", id, name: "exec", arguments: {} })),
  };
}

function textToolMessage(text: string, toolCallId: string) {
  return {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "text", text },
      { type: "toolCall", id: toolCallId, name: "exec", arguments: {} },
    ],
  };
}

test("StatusCadenceTracker nudges once on the last completed tool call at the style threshold and resets", () => {
  const tracker = new StatusCadenceTracker();
  tracker.beginAgentRun({ styleName: "balanced", isSubagent: false });
  assert.equal(thresholdForAgentStyle("balanced"), 5);

  for (let i = 1; i <= 4; i++) {
    tracker.observeMessageEnd(silentToolMessage([`c${i}`]));
    assert.equal(tracker.takeToolResultNudge({ toolCallId: `c${i}` }), undefined);
  }

  tracker.observeMessageEnd(silentToolMessage(["c5a", "c5b"]));
  assert.equal(
    tracker.takeToolResultNudge({ toolCallId: "c5a/1", parentToolCallId: "c5a" }),
    undefined,
  );
  assert.equal(tracker.takeToolResultNudge({ toolCallId: "c5b" }), undefined);
  const nudge = tracker.takeToolResultNudge({ toolCallId: "c5a" });
  assert.ok(nudge?.includes("[status-cadence: 5 silent tool turns."));
  assert.ok(nudge?.includes("instead of stopping"));

  tracker.observeMessageEnd(silentToolMessage(["c6"]));
  assert.equal(tracker.takeToolResultNudge({ toolCallId: "c6" }), undefined);
});

test("StatusCadenceTracker resets on visible assistant text and honors concise threshold", () => {
  const tracker = new StatusCadenceTracker();
  tracker.beginAgentRun({ styleName: "concise", isSubagent: false });
  assert.equal(thresholdForAgentStyle("concise"), 7);

  for (let i = 1; i <= 4; i++) {
    tracker.observeMessageEnd(silentToolMessage([`s${i}`]));
    assert.equal(tracker.takeToolResultNudge({ toolCallId: `s${i}` }), undefined);
  }
  tracker.observeMessageEnd(textToolMessage("Checked areas 1-2.", "s5"));
  assert.equal(tracker.takeToolResultNudge({ toolCallId: "s5" }), undefined);

  for (let i = 6; i <= 11; i++) {
    tracker.observeMessageEnd(silentToolMessage([`s${i}`]));
    assert.equal(tracker.takeToolResultNudge({ toolCallId: `s${i}` }), undefined);
  }
  tracker.observeMessageEnd(silentToolMessage(["s12"]));
  const nudge = tracker.takeToolResultNudge({ toolCallId: "s12" });
  assert.ok(nudge?.includes("[status-cadence: 7 silent tool turns."));
  assert.ok(nudge?.includes("one-line status update"));
});

test("StatusCadenceTracker stays disabled for subagents and ignores errored turns", () => {
  assert.equal(isSubagentSystemPrompt('<active_agent name="implementer"/>'), true);
  assert.equal(isSubagentSystemPrompt("<sub_agent_context>...</sub_agent_context>"), true);
  assert.equal(isSubagentSystemPrompt("# choco-pi Agent Operating Rules"), false);

  const sub = new StatusCadenceTracker();
  sub.beginAgentRun({ styleName: "balanced", isSubagent: true });
  for (let i = 1; i <= 8; i++) {
    sub.observeMessageEnd(silentToolMessage([`sub${i}`]));
    assert.equal(sub.takeToolResultNudge({ toolCallId: `sub${i}` }), undefined);
  }

  const root = new StatusCadenceTracker();
  root.beginAgentRun({ styleName: "balanced", isSubagent: false });
  for (let i = 1; i <= 6; i++) {
    root.observeMessageEnd({
      role: "assistant",
      stopReason: "error",
      content: [{ type: "toolCall", id: `err${i}`, name: "exec", arguments: {} }],
    });
    assert.equal(root.takeToolResultNudge({ toolCallId: `err${i}` }), undefined);
  }
});

test("runtimeAgentPreferences appends cadence nudge without mutating systemPrompt or dropping structuredContent", async () => {
  const extension = await loadFixtureExtension(runtimeAgentPreferences);
  const beforeStartHandlers = extension.handlers("before_agent_start");
  const [messageEnd] = extension.handlers("message_end");
  const [toolResult] = extension.handlers("tool_result");
  assert.ok(beforeStartHandlers.length >= 1);
  assert.ok(messageEnd);
  assert.ok(toolResult);

  const ctx = makeExtensionContext({});
  const baseSystem = "# choco-pi Agent Operating Rules";
  const firstStart = await beforeStartHandlers[0](
    { type: "before_agent_start", messageType: "user", prompt: "check", systemPrompt: baseSystem },
    ctx,
  );
  const composedSystem = BeforeStartPromptResult.check(firstStart)
    ? firstStart.systemPrompt
    : baseSystem;

  for (let i = 1; i <= 4; i++) {
    await messageEnd({ type: "message_end", message: silentToolMessage([`t${i}`]) }, ctx);
    const res = await toolResult(
      {
        type: "tool_result",
        toolName: "exec",
        toolCallId: `t${i}`,
        input: {},
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      ctx,
    );
    assert.equal(res, undefined);
  }

  await messageEnd({ type: "message_end", message: silentToolMessage(["t5"]) }, ctx);
  const structured = { status: "ok" };
  const fifth = await toolResult(
    {
      type: "tool_result",
      toolName: "exec",
      toolCallId: "t5",
      input: {},
      content: [{ type: "text", text: "ok" }],
      structuredContent: structured,
      isError: false,
    },
    ctx,
  );
  assert.ok(ToolResultPatch.check(fifth));
  assert.deepEqual(fifth.structuredContent, structured);
  const texts = fifth.content.map((item) => item.text ?? "").join("");
  assert.ok(texts.includes("[status-cadence: 5 silent tool turns."));
  assert.ok(!composedSystem.includes("[status-cadence:"));
});
