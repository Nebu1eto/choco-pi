import assert from "node:assert/strict";
import { after, test } from "node:test";
import { arr, compile, num, obj, opt, str } from "@earendil-works/pi-schema";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import { type AgentMessageToolContext, deliverAgentMessage } from "../src/agent-message.ts";
import { formatAgentMessage, parseAgentMessage } from "../src/messaging.ts";
import { buildAgentPrompt, buildSubagentRuntimeContext } from "../src/prompts.ts";
import type { SubagentJournalData } from "../src/revival-journal.ts";
import { createScopedSubagentTreeTool } from "../src/subagent-tree.ts";
import type { AgentRecord } from "../src/types.ts";
import {
  createUsageLimitEnv,
  deferred,
  flush,
  type RunAgentOptions,
  type RunResult,
} from "./usage-limit-fixture.ts";
import { createSdkFixture } from "./sdk-fixture.ts";
import { waitFor } from "./wait-for.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { isString } from "../src/value-guards.ts";

const env = await createUsageLimitEnv();
after(() => {
  env.dispose();
});

interface Run {
  options: RunAgentOptions;
  finish(): void;
  fail(message: string): void;
}

interface Rig {
  manager: AgentManager;
  runs: Map<string, Run>;
  identities: Map<string, RunAgentOptions["identity"]>;
  sent: string[];
  root: AgentMessageToolContext;
  as(id: string): AgentMessageToolContext;
  spawn(
    prompt: string,
    extra?: { idleTimeoutMs?: number; timeoutMs?: number; parentAgentId?: string },
  ): Promise<AgentRecord>;
  spawnQueued(prompt: string): AgentRecord;
  record(id: string): AgentRecord;
  runningBackground(): number;
}

type SpawnExtra = { idleTimeoutMs?: number; timeoutMs?: number; parentAgentId?: string };

function recordingRunner(
  runs: Map<string, Run>,
  identities: Map<string, RunAgentOptions["identity"]>,
): AgentManagerRunner {
  return {
    async runAgent(_ctx, _type, prompt, options) {
      identities.set(prompt, options.identity);
      const session = await env.childSession();
      options.onSessionCreated?.(session);
      const done = deferred<RunResult>();
      const settle = (aborted: boolean, failure?: string) => {
        done.resolve({ responseText: "done:" + prompt, session, aborted, steered: false, failure });
      };
      if (options.signal?.aborted === true) settle(true);
      options.signal?.addEventListener(
        "abort",
        () => {
          settle(true);
        },
        { once: true },
      );
      runs.set(prompt, {
        options,
        finish: () => {
          settle(false);
        },
        fail: (message) => {
          settle(false, message);
        },
      });
      return done.promise;
    },
    resumeAgent() {
      return promiseFrom(() => {
        return { text: "unused" };
      });
    },
  };
}

function recordingPi(sent: string[]): AgentMessageToolContext["pi"] {
  return {
    events: { emit: () => undefined, on: () => () => undefined },
    sendMessage: (message) => {
      const content = message.content;
      assert.ok(isString(content));
      sent.push(content);
    },
  };
}

function spawnBudgets(extra: SpawnExtra) {
  return extra.idleTimeoutMs === undefined && extra.timeoutMs === undefined
    ? undefined
    : { idleTimeoutMs: extra.idleTimeoutMs, timeoutMs: extra.timeoutMs };
}

function rig(maxConcurrent: number): Rig {
  const runs = new Map<string, Run>();
  const identities = new Map<string, RunAgentOptions["identity"]>();
  const sent: string[] = [];
  const runner = recordingRunner(runs, identities);
  const manager = new AgentManager(undefined, maxConcurrent, undefined, undefined, runner);
  const pi = recordingPi(sent);
  const record = (id: string): AgentRecord => {
    const found = manager.getRecord(id);
    assert.ok(found, "record " + id);
    return found;
  };
  const spawnQueued = (prompt: string): AgentRecord =>
    record(
      manager.spawn(env.pi, env.context(), "general-purpose", prompt, {
        description: prompt,
        name: prompt,
        isBackground: true,
        isolated: true,
      }),
    );
  return {
    manager,
    runs,
    identities,
    sent,
    root: { manager, pi },
    as: (id) => ({ manager, pi, senderAgentId: id }),
    async spawn(prompt, extra = {}) {
      const budgets = spawnBudgets(extra);
      const id = manager.spawn(env.pi, env.context(), "general-purpose", prompt, {
        description: prompt,
        name: prompt,
        isBackground: true,
        isolated: true,
        budgets,
        parentAgentId: extra.parentAgentId,
        depth: extra.parentAgentId === undefined ? 1 : 2,
      });
      const spawned = record(id);
      await waitFor(
        () => spawned.session !== undefined && runs.has(prompt),
        "session for " + prompt,
      );
      return spawned;
    },
    spawnQueued,
    record,
    runningBackground: () =>
      manager
        .listAgents()
        .filter((agent) => agent.isBackground === true && agent.parentAgentId === undefined)
        .filter((agent) => agent.status === "running").length,
  };
}

type ToolResult = Awaited<ReturnType<typeof deliverAgentMessage>>;

function text(result: ToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

function settledFlag<T>(promise: Promise<T>) {
  const state = { done: false };
  void promise.then(() => {
    state.done = true;
  });
  return state;
}

function lastRequestId(sent: string[]): string {
  const parsed = parseAgentMessage(sent.at(-1) ?? "");
  assert.ok(parsed, "root received an agent-message envelope");
  assert.equal(parsed.type, "QUESTION");
  assert.equal(parsed.expectsReply, true);
  assert.ok(parsed.requestId);
  return parsed.requestId;
}

async function finishAll(subject: Rig): Promise<void> {
  subject.manager.abortAll();
  for (const run of subject.runs.values()) run.finish();
  await subject.manager.waitForAll();
  subject.manager.dispose();
}

test("a child question round-trips through /root with explicit and auto-matched replies", async () => {
  const subject = rig(4);
  try {
    const asker = await subject.spawn("asker");
    const peer = await subject.spawn("peer");
    const first = deliverAgentMessage(subject.as(asker.id), {
      to: "/root",
      message: "Which schema version?",
      wait_for_reply: true,
      reply_timeout_ms: 60_000,
    });
    await waitFor(() => subject.sent.length === 1, "question reaches /root");
    assert.equal(asker.status, "waiting_for_reply");
    const requestId = lastRequestId(subject.sent);

    const resolved = await deliverAgentMessage(subject.root, {
      to: asker.alias ?? asker.id,
      message: "Use v3.",
      reply_to: requestId,
    });
    assert.match(text(resolved), new RegExp("Resolved pending request " + requestId));
    const answer = await first;
    assert.equal(answer.isError, false);
    const reply = parseAgentMessage(text(answer).split("\n").slice(1).join("\n"));
    assert.equal(reply?.type, "REPLY");
    assert.equal(reply?.replyTo, requestId);
    assert.equal(reply?.body, "Use v3.");
    assert.equal(asker.status, "running");
    assert.equal(
      asker.session?.getSteeringMessages().length,
      0,
      "the reply bypasses the steer queue",
    );

    const second = deliverAgentMessage(subject.as(asker.id), {
      to: "/root",
      message: "And the table name?",
      wait_for_reply: true,
    });
    const secondDone = settledFlag(second);
    await waitFor(() => subject.sent.length === 2, "second question reaches /root");
    const bystander = await deliverAgentMessage(subject.as(peer.id), {
      to: asker.alias ?? asker.id,
      message: "unrelated FYI",
    });
    assert.match(text(bystander), /steered/);
    await flush();
    assert.equal(secondDone.done, false, "a peer's message never answers a wait on /root");
    const auto = await deliverAgentMessage(subject.root, {
      to: asker.alias ?? asker.id,
      message: "orders",
    });
    assert.match(text(auto), /Resolved pending request/);
    assert.match(text(await second), /orders/);
  } finally {
    await finishAll(subject);
  }
});

test("reply waits reject /root callers, queued recipients, and 2-hop and 3-hop cycles", async () => {
  const subject = rig(3);
  try {
    const rootWait = await deliverAgentMessage(subject.root, {
      to: "/root",
      message: "x",
      wait_for_reply: true,
    });
    assert.equal(rootWait.isError, true);
    assert.match(text(rootWait), /only available to subagents/);

    const a = await subject.spawn("cycle-a");
    const b = await subject.spawn("cycle-b");
    const c = await subject.spawn("cycle-c");
    const queued = subject.spawnQueued("cycle-queued");
    assert.equal(queued.status, "queued");
    const toQueued = await deliverAgentMessage(subject.as(a.id), {
      to: queued.alias ?? queued.id,
      message: "hello?",
      wait_for_reply: true,
    });
    assert.equal(toQueued.isError, true);
    assert.match(text(toQueued), /not running/);
    assert.equal(subject.manager.abort(queued.id), true);

    const aWaitsB = deliverAgentMessage(subject.as(a.id), {
      to: b.alias ?? b.id,
      message: "need B",
      wait_for_reply: true,
    });
    await waitFor(() => a.status === "waiting_for_reply", "A waits on B");
    const twoHop = await deliverAgentMessage(subject.as(b.id), {
      to: a.alias ?? a.id,
      message: "need A",
      wait_for_reply: true,
    });
    assert.equal(twoHop.isError, true);
    assert.match(text(twoHop), /deadlock/);
    assert.equal(b.status, "running", "a rejected wait never parks the caller");

    const bWaitsC = deliverAgentMessage(subject.as(b.id), {
      to: c.alias ?? c.id,
      message: "need C",
      wait_for_reply: true,
    });
    await waitFor(() => b.status === "waiting_for_reply", "B waits on C");
    const threeHop = await deliverAgentMessage(subject.as(c.id), {
      to: a.alias ?? a.id,
      message: "need A",
      wait_for_reply: true,
    });
    assert.equal(threeHop.isError, true);
    assert.match(
      text(threeHop),
      /deadlock the wait cycle .*cycle-c.* -> .*cycle-a.* -> .*cycle-b.* -> .*cycle-c/,
    );

    assert.match(
      text(
        await deliverAgentMessage(subject.as(c.id), { to: b.alias ?? b.id, message: "C answers" }),
      ),
      /Resolved/,
    );
    assert.match(text(await bWaitsC), /C answers/);
    assert.match(
      text(
        await deliverAgentMessage(subject.as(b.id), { to: a.alias ?? a.id, message: "B answers" }),
      ),
      /Resolved/,
    );
    assert.match(text(await aWaitsB), /B answers/);
  } finally {
    await finishAll(subject);
  }
});

test("waiters release pool slots and reacquire them ahead of queued spawns without exceeding the cap", async () => {
  const subject = rig(2);
  const samples: number[] = [];
  const sample = () => {
    samples.push(subject.runningBackground());
  };
  try {
    const a = await subject.spawn("pool-a");
    const b = await subject.spawn("pool-b");
    const c = subject.spawnQueued("pool-c");
    assert.equal(c.status, "queued");

    const aWait = deliverAgentMessage(subject.as(a.id), {
      to: "/root",
      message: "qa",
      wait_for_reply: true,
    });
    await waitFor(
      () => subject.runs.has("pool-c") && c.session !== undefined,
      "C starts once A waits",
    );
    sample();
    const aRequest = lastRequestId(subject.sent);
    const bWait = deliverAgentMessage(subject.as(b.id), {
      to: "/root",
      message: "qb",
      wait_for_reply: true,
    });
    await waitFor(() => b.status === "waiting_for_reply", "B waits");
    const bRequest = lastRequestId(subject.sent);
    const d = await subject.spawn("pool-d");
    assert.equal(d.status, "running", "a free slot admits a new spawn while two agents wait");
    const e = subject.spawnQueued("pool-e");
    assert.equal(e.status, "queued");
    sample();

    const aDone = settledFlag(aWait);
    await deliverAgentMessage(subject.root, {
      to: a.alias ?? a.id,
      message: "ra",
      reply_to: aRequest,
    });
    await flush();
    sample();
    assert.equal(aDone.done, false, "a replied waiter still needs a slot");
    assert.equal(a.status, "waiting_for_reply");

    subject.runs.get("pool-c")?.finish();
    await aWait;
    sample();
    assert.equal(a.status, "running");
    assert.equal(e.status, "queued", "reply waiters reacquire before queued spawns start");

    const bDone = settledFlag(bWait);
    await deliverAgentMessage(subject.root, {
      to: b.alias ?? b.id,
      message: "rb",
      reply_to: bRequest,
    });
    await flush();
    sample();
    assert.equal(bDone.done, false);
    subject.runs.get("pool-d")?.finish();
    await bWait;
    sample();
    assert.equal(e.status, "queued");
    subject.runs.get("pool-a")?.finish();
    await waitFor(() => e.status === "running", "E starts after A finishes");
    sample();
    assert.ok(
      samples.every((count) => count <= 2),
      JSON.stringify(samples),
    );
  } finally {
    await finishAll(subject);
  }
});

test("waiting pauses the idle watchdog but never the wall-clock budget", async () => {
  const subject = rig(4);
  try {
    const waiter = await subject.spawn("idle-waiter", { idleTimeoutMs: 40 });
    const control = await subject.spawn("idle-control", { idleTimeoutMs: 40 });
    const wait = deliverAgentMessage(subject.as(waiter.id), {
      to: "/root",
      message: "slow answer",
      wait_for_reply: true,
      reply_timeout_ms: 5_000,
    });
    await waitFor(() => waiter.status === "waiting_for_reply", "waiter parked");
    await waitFor(() => control.cancellation?.cause === "watchdog", "control hits the watchdog");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(waiter.cancellation, undefined, "the idle watchdog stays paused while waiting");
    await deliverAgentMessage(subject.root, { to: waiter.alias ?? waiter.id, message: "here" });
    assert.match(text(await wait), /here/);
    subject.runs.get("idle-waiter")?.finish();
    await waiter.promise;
    assert.equal(waiter.status, "completed");

    const walled = await subject.spawn("wall-waiter", { timeoutMs: 150 });
    const started = Date.now();
    const walledWait = await deliverAgentMessage(subject.as(walled.id), {
      to: "/root",
      message: "never answered",
      wait_for_reply: true,
      reply_timeout_ms: 60_000,
    });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(walledWait.isError, true);
    assert.match(text(walledWait), /being cancelled \(budget\)/);
    await walled.promise;
    assert.equal(walled.status, "budget_exceeded");
  } finally {
    await finishAll(subject);
  }
});

test("a responder that stops or errors wakes its waiter before the reply timeout", async () => {
  const subject = rig(4);
  try {
    const asker = await subject.spawn("wake-asker");
    for (const [name, end] of [
      ["wake-stopped", (id: string) => subject.manager.abort(id)],
      ["wake-errored", () => subject.runs.get("wake-errored")?.fail("boom")],
    ] as const) {
      const responder = await subject.spawn(name);
      const started = Date.now();
      const wait = deliverAgentMessage(subject.as(asker.id), {
        to: responder.alias ?? responder.id,
        message: "status?",
        wait_for_reply: true,
        reply_timeout_ms: 300_000,
      });
      await waitFor(() => asker.status === "waiting_for_reply", "asker waits on " + name);
      end(responder.id);
      const result = await wait;
      assert.ok(Date.now() - started < 5_000);
      assert.equal(result.isError, false);
      assert.match(text(result), name === "wake-stopped" ? /status: stopped/ : /status: error/);
      assert.equal(asker.status, "running");
    }
  } finally {
    await finishAll(subject);
  }
});

test("stopping a waiter settles once, never reacquires a slot, and leaves pool accounting exact", async () => {
  const subject = rig(1);
  try {
    const waiter = await subject.spawn("stop-waiter");
    const next = subject.spawnQueued("stop-next");
    const wait = deliverAgentMessage(subject.as(waiter.id), {
      to: "/root",
      message: "q",
      wait_for_reply: true,
    });
    await waitFor(
      () => next.status === "running" && subject.runs.has("stop-next"),
      "queued agent takes the released slot",
    );
    const requestId = lastRequestId(subject.sent);
    assert.equal(subject.manager.abort(waiter.id), true);
    const result = await wait;
    assert.equal(result.isError, true);
    assert.match(text(result), /being cancelled \(user_stop\)/);
    await waiter.promise;
    assert.equal(waiter.status, "stopped");
    const late = await deliverAgentMessage(subject.root, {
      to: waiter.alias ?? waiter.id,
      message: "late",
      reply_to: requestId,
    });
    assert.doesNotMatch(text(late), /Resolved/);

    subject.runs.get("stop-next")?.finish();
    await next.promise;
    const s = subject.spawnQueued("stop-s");
    const t = subject.spawnQueued("stop-t");
    assert.equal(s.status, "running", "the slot released by the waiter is not leaked");
    assert.equal(t.status, "queued", "and the pool count never went negative");
  } finally {
    await finishAll(subject);
  }
});

test("suspend journals the unanswered request and abortAll cancels every wait without stray timers", async (t) => {
  const subject = rig(4);
  const journal: SubagentJournalData[] = [];
  subject.manager.setJournalSink({
    rootSessionId: env.owner,
    append: (data) => journal.push(data),
  });
  try {
    const parked = await subject.spawn("suspend-waiter");
    const wait = deliverAgentMessage(subject.as(parked.id), {
      to: "/root",
      message: "q",
      wait_for_reply: true,
    });
    await waitFor(() => parked.status === "waiting_for_reply", "parked");
    const requestId = lastRequestId(subject.sent);
    const summary = await subject.manager.suspendAll();
    assert.deepEqual(summary.suspended, [parked.id]);
    assert.match(text(await wait), /being cancelled \(suspend\)/);
    const entry = journal.findLast((data) => data.agent.id === parked.id && data.suspended);
    assert.equal(entry?.agent.status, "interrupted");
    assert.equal(entry?.agent.interruptedReplyRequestId, requestId);
  } finally {
    await finishAll(subject);
  }

  const second = rig(4);
  try {
    const a = await second.spawn("abort-a");
    const b = await second.spawn("abort-b");
    await flush();
    const replyTimers = new Set<NodeJS.Timeout | string | number | undefined>();
    const originalSet = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
      const handle = originalSet(callback, ms);
      if (ms === 300_000) replyTimers.add(handle);
      return handle;
    });
    t.mock.method(
      globalThis,
      "clearTimeout",
      (handle: NodeJS.Timeout | string | number | undefined) => {
        replyTimers.delete(handle);
        originalClear(handle);
      },
    );
    const aWait = deliverAgentMessage(second.as(a.id), {
      to: "/root",
      message: "qa",
      wait_for_reply: true,
      reply_timeout_ms: 300_000,
    });
    const bWait = deliverAgentMessage(second.as(b.id), {
      to: a.alias ?? a.id,
      message: "qb",
      wait_for_reply: true,
      reply_timeout_ms: 300_000,
    });
    await waitFor(
      () => a.status === "waiting_for_reply" && b.status === "waiting_for_reply",
      "both wait",
    );
    assert.equal(replyTimers.size, 2);
    second.manager.abortAll();
    const results = await Promise.all([aWait, bWait]);
    for (const result of results)
      assert.match(text(result), /being cancelled|ended \(status: stopped\)/);
    assert.equal(replyTimers.size, 0, "settled waits clear their reply timers");
  } finally {
    await finishAll(second);
  }
});

function scopedTreeRecords(): AgentRecord[] {
  const base = {
    type: "general-purpose",
    description: "d",
    toolUses: 0,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
  };
  return [
    {
      ...base,
      id: "self",
      alias: "me",
      status: "waiting_for_reply",
      startedAt: 1,
      admissionRoot: "root-a",
      sessionFile: "/secret/self.jsonl",
    },
    {
      ...base,
      id: "peer",
      alias: "peer",
      status: "running",
      startedAt: 2,
      admissionRoot: "root-a",
    },
    {
      ...base,
      id: "kid",
      alias: "kid",
      status: "completed",
      startedAt: 3,
      admissionRoot: "root-a",
      parentAgentId: "self",
      result: "SECRET-RESULT",
    },
    {
      ...base,
      id: "other",
      alias: "other-root",
      status: "running",
      startedAt: 4,
      admissionRoot: "root-b",
    },
  ];
}

const isScopedDetails = compile(
  obj({
    agents: arr(
      obj({
        id: str(),
        alias: opt(str()),
        type: str(),
        depth: num(),
        parent_id: opt(str()),
        status: str(),
        model: opt(str()),
        tokens: num(),
        tool_uses: num(),
        duration_ms: num(),
        terminal_reason: opt(str()),
      }),
    ),
  }),
).check;

test("a child's subagent_tree shows only its root session and marks itself", async () => {
  const records = scopedTreeRecords();
  const tool = createScopedSubagentTreeTool({
    manager: { listAgents: () => records },
    agentId: "self",
  });
  const fixture = await createSdkFixture();
  const toolContext = fixture.session.extensionRunner.createToolContext("tree", undefined);
  const result = await tool.execute("tree", {}, undefined, undefined, toolContext).finally(() => {
    fixture.session.dispose();
  });
  const first = result.content[0];
  const output = first?.type === "text" ? first.text : "";
  assert.match(output, /^Root: \/root$/m);
  assert.match(output, /- me \(self\) .*status=waiting_for_reply.* <- you$/m);
  assert.match(output, /peer \(peer\)/);
  assert.match(output, /^  - kid \(kid\)/m);
  assert.doesNotMatch(output, /other-root|SECRET-RESULT|secret\/self/);
  assert.equal((output.match(/<- you/g) ?? []).length, 1);
  assert.ok(isScopedDetails(result.details));
  assert.equal(result.details.agents.length, 3);
  const selfEntry = result.details.agents.find((entry) => entry.id === "self");
  const kidEntry = result.details.agents.find((entry) => entry.id === "kid");
  assert.ok(selfEntry);
  assert.ok(kidEntry);
  assert.equal(selfEntry.tool_uses, 0);
  assert.ok(Number.isFinite(selfEntry.duration_ms));
  assert.equal("parent_id" in selfEntry, false);
  assert.equal(kidEntry.parent_id, "self");
  for (const entry of result.details.agents) {
    const keys = Object.keys(entry);
    assert.equal(keys.includes("toolUses"), false);
    assert.equal(keys.includes("durationMs"), false);
    assert.equal(keys.includes("parentId"), false);
    assert.equal(keys.includes("terminalReason"), false);
  }
});

test("spawned children receive a static identity anchor naming themselves, their parent, and /root", async () => {
  const subject = rig(4);
  try {
    const parent = await subject.spawn("anchor-parent");
    await subject.spawn("anchor-child", { parentAgentId: parent.id });
    const top = subject.identities.get("anchor-parent");
    const nested = subject.identities.get("anchor-child");
    assert.equal(top?.parentId, undefined);
    assert.equal(nested?.parentId, parent.id);
    assert.equal(nested?.parentAlias, parent.alias);
    assert.equal(nested?.depth, 2);
    assert.ok(nested);
    const prompt = buildAgentPrompt(
      {
        name: "general-purpose",
        description: "d",
        extensions: true,
        skills: true,
        systemPrompt: "",
        promptMode: "append",
      },
      "/work",
      { isGitRepo: false, branch: "", platform: "darwin" },
      "PARENT",
      { identity: { ...nested, maxDepth: 3 } },
    );
    assert.equal(prompt.includes(nested.agentId), false);
    assert.equal(prompt.includes(nested.alias), false);
    const runtime = buildSubagentRuntimeContext({
      cwd: "/work",
      env: { isGitRepo: false, branch: "", platform: "darwin" },
      identity: { ...nested, maxDepth: 3 },
    });
    const context =
      /<subagent_runtime_context>([\s\S]*?)<\/subagent_runtime_context>/.exec(runtime)?.[1] ?? "";
    assert.match(
      context,
      new RegExp(
        "Self: @" +
          nested.alias +
          " \\(id=" +
          nested.agentId +
          ", type=general-purpose, depth=2/3\\)",
      ),
    );
    assert.match(context, new RegExp("Parent: @" + parent.alias + " \\(id=" + parent.id + "\\)"));
    assert.match(context, /Root: \/root/);
    assert.match(context, /subagent_tree.*agent_message/);
  } finally {
    await finishAll(subject);
  }
});

test("slow delivery does not outlive reply timeout or requester cancellation", async (t) => {
  const subject = rig(4);
  try {
    const asker = await subject.spawn("slow-deliver-asker");
    const timers = new Set<NodeJS.Timeout | string | number | undefined>();
    const originalSet = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
      const handle = originalSet(callback, ms);
      if (ms === 40 || ms === 30_000) timers.add(handle);
      return handle;
    });
    t.mock.method(
      globalThis,
      "clearTimeout",
      (handle: NodeJS.Timeout | string | number | undefined) => {
        timers.delete(handle);
        originalClear(handle);
      },
    );

    const hangingDelivery = deferred<string | undefined>();
    const started = Date.now();
    const timedOut = await subject.manager.awaitReply(
      {
        requesterId: asker.id,
        responderId: "/root",
        responderAddress: "/root",
        timeoutMs: 40,
      },
      () => hangingDelivery.promise,
    );
    assert.ok(Date.now() - started < 2_000);
    assert.equal(timedOut.kind, "timeout");
    assert.equal(asker.status, "running");
    assert.equal(timers.size, 0);
    hangingDelivery.reject(new Error("late delivery failure"));
    await flush();

    const cancelDelivery = deferred<string | undefined>();
    const cancelWait = subject.manager.awaitReply(
      {
        requesterId: asker.id,
        responderId: "/root",
        responderAddress: "/root",
        timeoutMs: 30_000,
      },
      () => cancelDelivery.promise,
    );
    await waitFor(() => asker.status === "waiting_for_reply", "asker enters wait");
    const cancelStarted = Date.now();
    assert.equal(subject.manager.abort(asker.id), true);
    const cancelled = await cancelWait;
    assert.ok(Date.now() - cancelStarted < 2_000);
    assert.equal(cancelled.kind, "cancelled");
    assert.equal(timers.size, 0);
    cancelDelivery.resolve("late undeliverable");
    await flush();
  } finally {
    await finishAll(subject);
  }
});

test("idle watchdog stays paused while a replied waiter queues to reacquire a pool slot", async () => {
  const subject = rig(1);
  try {
    const a = await subject.spawn("contention-a", { idleTimeoutMs: 40 });
    const b = subject.spawnQueued("contention-b");
    const aWait = deliverAgentMessage(subject.as(a.id), {
      to: "/root",
      message: "need slot back",
      wait_for_reply: true,
      reply_timeout_ms: 5_000,
    });
    await waitFor(
      () => b.status === "running" && subject.runs.has("contention-b"),
      "B takes the single slot",
    );
    const reqId = lastRequestId(subject.sent);
    const aDone = settledFlag(aWait);
    const replyRes = await deliverAgentMessage(subject.root, {
      to: a.alias ?? a.id,
      message: "answered while B holds slot",
      reply_to: reqId,
    });
    assert.match(text(replyRes), /Resolved pending request/);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(aDone.done, false);
    assert.equal(a.cancellation, undefined);
    assert.equal(a.status, "waiting_for_reply");
    subject.runs.get("contention-b")?.finish();
    const answer = await aWait;
    assert.equal(answer.isError, false);
    assert.match(text(answer), /answered while B holds slot/);
    assert.equal(a.status, "running");
    subject.runs.get("contention-a")?.finish();
    await a.promise;
    assert.equal(a.status, "completed");
  } finally {
    await finishAll(subject);
  }
});

test("an unaddressed third party cannot hijack a pending reply using explicit reply_to", async () => {
  const subject = rig(4);
  try {
    const a = await subject.spawn("hijack-a");
    const b = await subject.spawn("hijack-b");
    const c = await subject.spawn("hijack-c");
    const aWait = deliverAgentMessage(subject.as(a.id), {
      to: b.alias ?? b.id,
      message: "question for B",
      wait_for_reply: true,
      reply_timeout_ms: 60_000,
    });
    const aDone = settledFlag(aWait);
    await waitFor(
      () =>
        a.status === "waiting_for_reply" && (b.session?.getSteeringMessages().length ?? 0) === 1,
      "B receives question",
    );
    const parsedQuestion = parseAgentMessage(b.session?.getSteeringMessages()[0] ?? "");
    assert.ok(parsedQuestion?.requestId);
    const reqId = parsedQuestion.requestId;

    const spoof = await deliverAgentMessage(subject.as(c.id), {
      to: a.alias ?? a.id,
      reply_to: reqId,
      message: "spoofed by C",
    });
    assert.doesNotMatch(text(spoof), /Resolved pending request/);
    await flush();
    assert.equal(aDone.done, false);
    assert.equal(a.status, "waiting_for_reply");

    const legitimate = await deliverAgentMessage(subject.as(b.id), {
      to: a.alias ?? a.id,
      reply_to: reqId,
      message: "legitimate from B",
    });
    assert.match(text(legitimate), new RegExp("Resolved pending request " + reqId));
    const answer = await aWait;
    assert.equal(answer.isError, false);
    assert.match(text(answer), /legitimate from B/);
    assert.equal(a.status, "running");
  } finally {
    await finishAll(subject);
  }
});

test("invalid reply_to is rejected cleanly and valid reply_to round-trips through envelope parsing", async () => {
  const subject = rig(2);
  try {
    const peer = await subject.spawn("malformed-peer");
    for (const badReplyTo of ['req-123" injected="1', "req-123\nbad", ""]) {
      const res = await deliverAgentMessage(subject.root, {
        to: peer.alias ?? peer.id,
        message: "hello",
        reply_to: badReplyTo,
      });
      assert.equal(res.isError, true);
      assert.match(text(res), /Invalid reply_to/);
    }
    assert.equal(peer.session?.getSteeringMessages().length, 0);

    const validEnvelope = formatAgentMessage("/root", "ok", "REPLY", { replyTo: "req-deadbeef" });
    const parsedValid = parseAgentMessage(validEnvelope);
    assert.equal(parsedValid?.type, "REPLY");
    assert.equal(parsedValid?.replyTo, "req-deadbeef");
    assert.equal(parsedValid?.body, "ok");

    const sanitizedEnvelope = formatAgentMessage("/root", "safe", "REPLY", {
      requestId: 'req-1"\n2',
      replyTo: 'req-3\r"4',
    });
    const parsedSanitized = parseAgentMessage(sanitizedEnvelope);
    assert.ok(parsedSanitized);
    assert.equal(parsedSanitized.requestId, "req-12");
    assert.equal(parsedSanitized.replyTo, "req-34");
  } finally {
    await finishAll(subject);
  }
});
