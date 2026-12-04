import assert from "node:assert/strict";
import test from "node:test";
import { STALE_CONTEXT_ERROR_PREFIX } from "@choco-pi/shared/lifecycle";
import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import {
  assistantUsage,
  type AssistantUsage,
  type HostAssistantTrace,
} from "../src/runner/result-collection.ts";
import {
  getSessionContextUsage,
  getSessionCost,
  getSessionCostBaseline,
  type SessionLike,
  type SessionStatsLike,
} from "../src/usage.ts";
import { createSdkFixture } from "./sdk-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";

function session(stats: () => SessionStatsLike): SessionLike {
  return { getSessionStats: stats };
}

function stats(
  sessionId: string,
  cost: number,
  percent: number | null = 25,
  contextWindow = 200_000,
): SessionStatsLike {
  return {
    sessionId,
    cost,
    tokens: { input: 1, output: 2, cacheWrite: 3 },
    contextUsage: { percent, contextWindow },
  };
}

test("session cost reads live and subtracts only a matching /btw baseline", () => {
  let current = stats("btw-session", 4);
  const child = session(() => current);
  const baseline = getSessionCostBaseline(child);
  assert.deepEqual(baseline, { sessionId: "btw-session", cost: 4 });

  current = stats("btw-session", 5.25);
  assert.equal(getSessionCost(child, baseline ?? undefined), 1.25);
  current = stats("btw-session", 3);
  assert.equal(getSessionCost(child, baseline ?? undefined), 0, "negative deltas clamp to zero");

  current = stats("replacement-session", 0.75);
  assert.equal(
    getSessionCost(child, baseline ?? undefined),
    0.75,
    "a replacement session never inherits the cloned-session baseline",
  );
  assert.equal(getSessionCost(child), 0.75, "ordinary child cost is session-only");
});

test("context preserves a valid window when post-compaction percent is null", () => {
  const child = session(() => stats("child", 1, null, 372_000));
  assert.deepEqual(getSessionContextUsage(child), {
    percent: null,
    contextWindow: 372_000,
  });
});

test("malformed or unavailable session stats return null without throwing", () => {
  const failed = session(() => {
    throw new Error("stats unavailable");
  });
  assert.equal(getSessionCost(failed), null);
  assert.equal(getSessionCostBaseline(failed), null);
  assert.deepEqual(getSessionContextUsage(failed), { percent: null, contextWindow: null });

  const malformed = session(() =>
    // SAFETY: This fixture deliberately violates the declared stats value invariants.
    ({
      sessionId: "",
      cost: Number.NaN,
      tokens: { input: 0, output: 0, cacheWrite: 0 },
      contextUsage: { percent: Number.POSITIVE_INFINITY, contextWindow: -1 },
    }),
  );
  assert.equal(getSessionCost(malformed), null);
  assert.equal(getSessionCostBaseline(malformed), null);
  assert.deepEqual(getSessionContextUsage(malformed), { percent: null, contextWindow: null });
});

function assistantTrace(
  provider: string,
  model: string,
  input: number,
  cost: number,
  responseModel?: string,
): HostAssistantTrace {
  return {
    provider,
    model,
    responseModel,
    usage: {
      input,
      output: 1,
      cacheRead: 2,
      cacheWrite: 3,
      totalTokens: input + 6,
      cost: { input: cost, output: 0.5, cacheRead: 0, cacheWrite: 0, total: cost + 0.5 },
    },
  };
}

function modelUsage(input: number, messages: number, cost: number) {
  return {
    input,
    output: messages,
    cacheRead: 2 * messages,
    cacheWrite: 3 * messages,
    totalTokens: input + 6 * messages,
    cost: {
      input: cost,
      output: 0.5 * messages,
      cacheRead: 0,
      cacheWrite: 0,
      total: cost + 0.5 * messages,
      totalFromProvider: false,
    },
  };
}

type SdkFixture = Awaited<ReturnType<typeof createSdkFixture>>;

function scriptedUsageRunner(
  child: SdkFixture,
  runs: HostAssistantTrace[][],
  runRoots: (string | undefined)[],
): AgentManagerRunner {
  const emit = (report: ((usage: AssistantUsage) => void) | undefined) => {
    for (const trace of runs.shift() ?? []) {
      const usage = assistantUsage(trace);
      assert.ok(usage);
      report?.(usage);
    }
  };
  return {
    runAgent(_ctx, _type, _prompt, options) {
      return promiseFrom(() => {
        runRoots.push(options.rootSessionId);
        options.onSessionCreated?.(child.session);
        emit(options.onAssistantUsage);
        return { responseText: "done", session: child.session, aborted: false, steered: false };
      });
    },
    resumeAgent(_session, _prompt, options = {}) {
      return promiseFrom(() => {
        emit(options.onAssistantUsage);
        return { text: "resumed" };
      });
    },
  };
}

function usageEntriesOf(parent: SdkFixture) {
  return parent.ctx.sessionManager.getEntries().flatMap((entry) =>
    entry.type === "usage"
      ? [
          {
            kind: entry.kind,
            provider: entry.provider,
            model: entry.model,
            usage: entry.usage,
            note: entry.note,
          },
        ]
      : [],
  );
}

test("finished runs append per-model subagent usage once and a resume appends only its delta", async () => {
  const parent = await createSdkFixture();
  const child = await createSdkFixture();
  const runs: HostAssistantTrace[][] = [
    [
      assistantTrace("anthropic", "claude", 10, 0.25),
      assistantTrace("openai", "gpt-latest", 7, 1, "gpt"),
      assistantTrace("anthropic", "claude", 5, 0.125),
    ],
    [assistantTrace("openai", "gpt", 3, 0.75)],
    [assistantTrace("openai", "gpt", 4, 0.5)],
  ];
  const runRoots: (string | undefined)[] = [];
  const runner = scriptedUsageRunner(child, runs, runRoots);
  const manager = new AgentManager(undefined, 4, undefined, undefined, runner);
  const rootSessionId = parent.ctx.sessionManager.getSessionId();
  manager.setUsageSink({
    rootSessionId,
    append: (record) => {
      parent.pi.appendUsage(record);
    },
  });
  const usageEntries = () => usageEntriesOf(parent);
  try {
    const id = manager.spawn(parent.pi, parent.ctx, "implementer", "work", {
      description: "usage probe",
      name: "usage-probe",
      isBackground: true,
    });
    const record = manager.getRecord(id);
    assert.ok(record);
    await record.promise;
    const note = record.alias ?? record.handle;
    assert.ok(note);
    const first = [
      {
        kind: "subagent",
        provider: "anthropic",
        model: "claude",
        usage: modelUsage(15, 2, 0.375),
        note,
      },
      { kind: "subagent", provider: "openai", model: "gpt", usage: modelUsage(7, 1, 1), note },
    ];
    assert.deepEqual(usageEntries(), first);

    await manager.resume(id, "again");
    assert.equal(record.status, "completed");
    assert.deepEqual(usageEntries(), [
      ...first,
      { kind: "subagent", provider: "openai", model: "gpt", usage: modelUsage(3, 1, 0.75), note },
    ]);

    manager.setUsageSink({
      rootSessionId,
      append: () => {
        throw new Error(`${STALE_CONTEXT_ERROR_PREFIX} Replaced.`);
      },
    });
    await manager.resume(id, "after reload");
    assert.equal(record.status, "completed");
    assert.equal(usageEntries().length, 3);

    const nestedId = manager.spawn(parent.pi, child.ctx, "implementer", "nested work", {
      description: "nested usage probe",
      isBackground: true,
      parentAgentId: id,
      depth: 2,
    });
    await manager.getRecord(nestedId)?.promise;
    assert.notEqual(child.ctx.sessionManager.getSessionId(), rootSessionId);
    assert.deepEqual(
      runRoots,
      [rootSessionId, rootSessionId],
      "a nested run is told the usage root, not its parent session",
    );
  } finally {
    manager.dispose();
    child.session.dispose();
    parent.session.dispose();
  }
});
