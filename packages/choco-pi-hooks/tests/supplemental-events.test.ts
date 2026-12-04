import assert from "node:assert/strict";
import test from "node:test";
import type { EventBus, Extension } from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { registerSupplementalEvents } from "../src/index.ts";
import type { MergedHookResult } from "../src/index.ts";
import type { HookDispatch } from "../src/supplemental-events.ts";
import { scalarText } from "../src/validation.ts";
import { createHostFixtures, loadTestExtension } from "./host-fixtures.ts";

type EventHandler = (data: RuntimeValue) => RuntimeValue;
type Supplemental = ReturnType<typeof registerSupplementalEvents>;

interface SupplementalHarness {
  supplemental: Supplemental;
  extensionHandlers: Extension["handlers"];
  eventHandlers: Map<string, EventHandler[]>;
  emitted: string[];
}

const host = createHostFixtures();

function recordingEventBus(
  eventHandlers: Map<string, EventHandler[]>,
  emitted: string[],
): EventBus {
  return {
    on(channel: string, handler: EventHandler) {
      const registered = eventHandlers.get(channel) ?? [];
      registered.push(handler);
      eventHandlers.set(channel, registered);
      return () => {
        eventHandlers.set(
          channel,
          registered.filter((candidate) => candidate !== handler),
        );
      };
    },
    emit(channel) {
      emitted.push(channel);
    },
  };
}

async function loadSupplemental(dispatch: HookDispatch): Promise<SupplementalHarness> {
  const eventHandlers = new Map<string, EventHandler[]>();
  const emitted: string[] = [];
  let supplemental: Supplemental | undefined;
  const { extension } = await loadTestExtension(
    (pi) => {
      supplemental = registerSupplementalEvents(pi, dispatch);
    },
    { events: recordingEventBus(eventHandlers, emitted) },
  );
  assert.ok(supplemental);
  return { supplemental, extensionHandlers: extension.handlers, eventHandlers, emitted };
}

function emptyResult(): MergedHookResult {
  return {
    invocations: [],
    blocked: false,
    continue: true,
    systemMessages: [],
    terminalSequences: [],
    additionalContext: [],
    exitTwoStderr: [],
  };
}

test("in-flight supplemental event stops without touching a disposed context", async () => {
  let resolveIdle!: (result: MergedHookResult) => void;
  const idle = new Promise<MergedHookResult>((resolve) => {
    resolveIdle = resolve;
  });
  const dispatched: string[] = [];
  let stale = false;
  let contextAccesses = 0;
  const oldContext = host.makeContext({
    get mode() {
      contextAccesses += 1;
      if (stale) throw new Error("stale getter was touched");
      return "tui" as const;
    },
  });
  const { supplemental, eventHandlers, emitted } = await loadSupplemental((event, ctx) => {
    assert.equal(ctx.mode, "tui");
    dispatched.push(event);
    return event === "TeammateIdle" ? idle : Promise.resolve(emptyResult());
  });
  supplemental.setContext(oldContext);

  const stopped = eventHandlers.get("subagents:completed")?.[0];
  assert.ok(stopped);
  stopped({ id: "agent-1", workflowId: "flow-1", workflowStepId: "step-1" });
  assert.deepEqual(dispatched, ["TeammateIdle"]);
  supplemental.dispose();
  stale = true;
  resolveIdle(emptyResult());
  await idle;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(dispatched, ["TeammateIdle"]);
  assert.deepEqual(emitted, []);
  assert.equal(contextAccesses, 1);
  assert.equal(supplemental.getContext(), undefined);
});

test("in-flight subagent completion survives an ordinary fresh context update", async () => {
  let resolveIdle!: (result: MergedHookResult) => void;
  const idle = new Promise<MergedHookResult>((resolve) => {
    resolveIdle = resolve;
  });
  const dispatched: string[] = [];
  const { supplemental, eventHandlers, emitted } = await loadSupplemental((event) => {
    dispatched.push(event);
    return event === "TeammateIdle" ? idle : Promise.resolve(emptyResult());
  });
  supplemental.setContext(host.makeContext());

  const stopped = eventHandlers.get("subagents:completed")?.[0];
  assert.ok(stopped);
  stopped({ id: "agent-1", workflowId: "flow-1", workflowStepId: "step-1" });
  assert.deepEqual(dispatched, ["TeammateIdle"]);

  supplemental.setContext(host.makeContext());
  const blocked = emptyResult();
  blocked.blocked = true;
  blocked.reason = "continue working";
  resolveIdle(blocked);
  await idle;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(dispatched, ["TeammateIdle", "TaskCompleted"]);
  assert.deepEqual(emitted, ["choco-pi-hooks:subagent-continue"]);
});

test("in-flight instruction loading stops before dispatching again with a disposed context", async () => {
  let resolveFirst!: (result: MergedHookResult) => void;
  const first = new Promise<MergedHookResult>((resolve) => {
    resolveFirst = resolve;
  });
  const dispatched: string[] = [];
  const ctx = host.makeContext({ cwd: "/one" });
  const { supplemental, extensionHandlers } = await loadSupplemental(
    (_event, dispatchContext, extra) => {
      assert.equal(dispatchContext, ctx);
      dispatched.push(scalarText(extra?.file_path));
      return first;
    },
  );
  const beforeAgentStart = extensionHandlers.get("before_agent_start")?.[0];
  assert.ok(beforeAgentStart);

  const completion = Promise.resolve(
    beforeAgentStart(
      {
        systemPromptOptions: {
          contextFiles: [{ path: "/one/AGENTS.md" }, { path: "/two/AGENTS.md" }],
        },
      },
      ctx,
    ),
  );
  assert.deepEqual(dispatched, ["/one/AGENTS.md"]);

  supplemental.dispose();
  resolveFirst(emptyResult());
  await completion;

  assert.deepEqual(dispatched, ["/one/AGENTS.md"]);
  assert.equal(supplemental.getContext(), undefined);
});

test("awaited supplemental handlers propagate unrelated dispatch errors", async () => {
  const failure = new Error("unrelated dispatch failure");
  const { extensionHandlers } = await loadSupplemental(() => {
    return Promise.reject(failure);
  });
  const turnEnd = extensionHandlers.get("turn_end")?.[0];
  assert.ok(turnEnd);

  await assert.rejects(
    Promise.resolve(
      turnEnd(
        { toolResults: [{ toolName: "bash", toolCallId: "call-1", content: [] }] },
        host.makeContext(),
      ),
    ),
    (error) => error === failure,
  );
});

test("retired adapter elicitation event has no consumer", async () => {
  const { eventHandlers } = await loadSupplemental(() => Promise.resolve(emptyResult()));
  assert.equal(eventHandlers.has("choco-pi-hooks:elicitation"), false);
});
