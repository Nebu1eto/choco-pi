import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { isString } from "../src/value-guards.ts";
import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import { resumeAgent } from "../src/agent-runner.ts";
import { buildRecordDetails } from "../src/delegation-render.ts";
import subagentsExtension from "../src/index.ts";
import { createNestedSubagentTools } from "../src/nested-tools.ts";
import type { AgentRecord } from "../src/types.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { createSdkFixture } from "./sdk-fixture.ts";
import { setRequireExplicitModel } from "../src/invocation-config.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { ownMethod } from "./fixtures/own-method.ts";

const answer: AssistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: "partial answer" }],
  api: "anthropic-messages",
  provider: "anthropic",
  model: "fixture",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 0,
};

type Scenario = "persist" | "settle" | "none" | "cancel" | "stale" | "handled";

function expectedOwnerStatus(scenario: Scenario): string {
  if (scenario === "persist") return "error";
  if (scenario === "cancel") return "stopped";
  return "completed";
}

type SdkFixture = Awaited<ReturnType<typeof createSdkFixture>>;
type DependentStatus = "running" | "queued" | "waiting_for_reset";
type RunOptions = Parameters<AgentManagerRunner["runAgent"]>[3];
type RunOutcome = Awaited<ReturnType<AgentManagerRunner["runAgent"]>>;

class GuardHarness {
  scenario: Scenario;
  readonly sdk: SdkFixture;
  readonly child: SdkFixture;
  readonly listeners = new Set<AgentSessionEventListener>();
  readonly steers: string[] = [];
  readonly releases: (() => void)[] = [];
  readonly runner: AgentManagerRunner;
  manager: AgentManager;
  ownerId = "";
  dependent: AgentRecord | undefined;
  dependentStatus: DependentStatus = "running";
  injectDependent = true;

  constructor(sdk: SdkFixture, child: SdkFixture, scenario: Scenario) {
    this.sdk = sdk;
    this.child = child;
    this.scenario = scenario;
    if (scenario !== "handled") this.captureSteers();
    this.stubChildSession();
    this.runner = {
      runAgent: (_ctx, _type, prompt, options) => this.runAgent(prompt, options),
      resumeAgent,
    };
    this.manager = new AgentManager(undefined, 4, undefined, undefined, this.runner);
  }

  fire(message: AssistantMessage = answer): void {
    for (const listener of this.listeners) listener({ type: "turn_end", message, toolResults: [] });
  }

  private captureSteers(): void {
    Object.defineProperty(this.child.session, "steer", {
      value: (message: string) =>
        promiseFrom(() => {
          this.steers.push(message);
          return "queued";
        }),
    });
  }

  private stubChildSession(): void {
    Object.defineProperties(this.child.session, {
      subscribe: {
        value: (listener: AgentSessionEventListener) => {
          this.listeners.add(listener);
          return () => {
            this.listeners.delete(listener);
          };
        },
      },
      clearQueue: { value: () => undefined },
      abort: { value: () => promiseFrom(() => undefined) },
      prompt: { value: () => this.promptOwner() },
    });
  }

  private spawnDependent(): void {
    const id = this.manager.spawn(this.sdk.pi, this.sdk.ctx, "general-purpose", "dependent", {
      description: "dependent",
      isBackground: true,
      parentAgentId: this.ownerId,
    });
    this.dependent = this.manager.getRecord(id);
    assert.ok(this.dependent);
    this.dependent.status = this.dependentStatus;
  }

  private bumpOwnerGeneration(): void {
    const owner = this.manager.getRecord(this.ownerId);
    assert.ok(owner);
    owner.resultGeneration = (owner.resultGeneration ?? 1) + 1;
  }

  private async answerCorrection(): Promise<void> {
    if (this.scenario === "settle") {
      assert.ok(this.dependent);
      for (const release of this.releases) release();
      await this.dependent.promise;
      assert.equal(this.dependent.status, "completed");
    }
    if (this.scenario === "cancel") this.manager.abort(this.ownerId);
    this.fire();
    this.fire();
  }

  private async promptOwner(): Promise<void> {
    this.steers.length = 0;
    if (this.scenario !== "none" && this.injectDependent) this.spawnDependent();
    this.fire({
      ...answer,
      content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
    });
    assert.equal(this.steers.length, 0);
    if (this.scenario === "stale") this.bumpOwnerGeneration();
    this.fire();
    if (this.steers.length > 0) await this.answerCorrection();
    this.child.session.messages.push(answer);
  }

  private async runAgent(prompt: string, options: RunOptions): Promise<RunOutcome> {
    if (prompt === "dependent") {
      await new Promise<void>((resolve) => {
        this.releases.push(resolve);
      });
      return {
        responseText: "dependent output",
        session: this.child.session,
        aborted: false,
        steered: false,
      };
    }
    this.ownerId = options.agentId ?? assert.fail("missing owner id");
    options.onSessionCreated?.(this.child.session);
    const result = await resumeAgent(this.child.session, prompt, options);
    return {
      responseText: result.text,
      session: this.child.session,
      aborted: result.aborted ?? false,
      steered: result.steered ?? false,
      failure: result.failure,
    };
  }

  async cleanup(): Promise<void> {
    const manager = this.manager;
    const records = manager.listAgents();
    for (const record of records) manager.abort(record.id);
    for (const release of this.releases) release();
    await Promise.all(records.flatMap((record) => (record.promise ? [record.promise] : [])));
    manager.dispose();
    if (this.child !== this.sdk) this.child.session.dispose();
    this.sdk.session.dispose();
  }
}

async function harness(scenario: Scenario, factories: Parameters<typeof createSdkFixture>[1] = []) {
  const sdk = await createSdkFixture(undefined, factories);
  const child =
    factories.length > 0
      ? await createSdkFixture(undefined, scenario === "handled" ? factories : [])
      : sdk;
  const guard = new GuardHarness(sdk, child, scenario);
  return {
    ...sdk,
    runner: guard.runner,
    steers: guard.steers,
    fire: (message?: AssistantMessage) => {
      guard.fire(message);
    },
    manager: () => guard.manager,
    useManager: (value: AgentManager) => {
      guard.manager.dispose();
      guard.manager = value;
    },
    dependent: () => guard.dependent,
    setDependentStatus: (value: DependentStatus) => {
      guard.dependentStatus = value;
    },
    setOwner: (id: string) => {
      guard.ownerId = id;
    },
    setScenario: (value: Scenario) => {
      guard.scenario = value;
    },
    reset: () => {
      guard.injectDependent = true;
    },
    withoutDependent: () => {
      guard.injectDependent = false;
    },
    cleanup: () => guard.cleanup(),
  };
}

test("a handled dependency correction fails with the pending snapshot", async () => {
  const sources: string[] = [];
  const fixture = await harness("handled", [
    (pi) => {
      pi.on("input", (event) => {
        sources.push(event.source);
        return { action: "handled" };
      });
    },
  ]);
  try {
    const { record } = await fixture
      .manager()
      .spawnAndWait(fixture.pi, fixture.ctx, "general-purpose", "owner", { description: "owner" });
    assert.equal(record.status, "error");
    assert.equal(record.error, "Owned delegated runs were unsettled at the terminal boundary.");
    assert.deepEqual(record.pendingDependents, [
      {
        id: fixture.dependent()?.id,
        handle: fixture.dependent()?.handle,
        status: "running",
      },
    ]);
    assert.deepEqual(sources, ["extension"]);
    assert.equal(record.result, "partial answer");
  } finally {
    await fixture.cleanup();
  }
});

for (const scenario of ["persist", "settle", "none", "cancel", "stale"] as const) {
  test(`spawn completion guard: ${scenario}`, async () => {
    const fixture = await harness(scenario);
    try {
      const { record } = await fixture
        .manager()
        .spawnAndWait(fixture.pi, fixture.ctx, "general-purpose", "owner", {
          description: "owner",
        });
      assert.equal(fixture.steers.length, scenario === "none" || scenario === "stale" ? 0 : 1);
      if (scenario === "stale") {
        assert.equal(record.pendingDependents, undefined);
        assert.equal(record.terminalResultGeneration, undefined);
        return;
      }
      assert.equal(record.status, expectedOwnerStatus(scenario));
      if (scenario === "persist") {
        const child = fixture.dependent();
        assert.ok(child);
        assert.deepEqual(record.pendingDependents, [
          { id: child.id, handle: child.handle, status: "running" },
        ]);
        assert.deepEqual(buildRecordDetails(record).pendingDependents, record.pendingDependents);
        assert.equal(record.result, "partial answer");
        assert.match(
          fixture.steers[0],
          /Await their result with get_subagent_result \(or stop them\)/,
        );
      } else assert.equal(record.pendingDependents, undefined);
    } finally {
      await fixture.cleanup();
    }
  });
}

for (const isBackground of [false, true]) {
  for (const status of ["running", "queued", "waiting_for_reset"] as const) {
    test(`resume completion guard: background=${isBackground}, dependent=${status}`, async () => {
      const fixture = await harness("persist");
      try {
        fixture.withoutDependent();
        const { id, record } = await fixture
          .manager()
          .spawnAndWait(fixture.pi, fixture.ctx, "general-purpose", "owner", {
            description: "owner",
          });
        assert.equal(record.status, "completed");
        fixture.setOwner(id);
        fixture.reset();
        fixture.setDependentStatus(status);
        const resumed = await fixture.manager().resume(id, "resume", undefined, { isBackground });
        assert.ok(resumed);
        await resumed.promise;
        assert.equal(resumed.status, "error");
        assert.equal(fixture.steers.length, 1);
        assert.equal(resumed.pendingDependents?.[0]?.status, status);
        assert.equal(resumed.result, "partial answer");
        fixture.withoutDependent();
        const clean = await fixture.manager().resume(id, "clean", undefined, { isBackground });
        assert.ok(clean);
        await clean.promise;
        assert.equal(clean.status, "completed");
        assert.equal(clean.pendingDependents, undefined);
        assert.equal(fixture.steers.length, 0);
      } finally {
        await fixture.cleanup();
      }
    });
  }
}

for (const isBackground of [false, true]) {
  for (const scenario of ["settle", "none", "cancel", "stale"] as const) {
    test(`resume completion guard: background=${isBackground}, ${scenario}`, async () => {
      const fixture = await harness("none");
      try {
        const { id, record } = await fixture
          .manager()
          .spawnAndWait(fixture.pi, fixture.ctx, "general-purpose", "owner", {
            description: "owner",
          });
        assert.equal(record.status, "completed");
        fixture.setScenario(scenario);
        const resumed = await fixture.manager().resume(id, "resume", undefined, { isBackground });
        assert.ok(resumed);
        await resumed.promise;
        assert.equal(fixture.steers.length, scenario === "none" || scenario === "stale" ? 0 : 1);
        assert.equal(resumed.pendingDependents, undefined);
        if (scenario !== "stale") {
          assert.equal(resumed.status, scenario === "cancel" ? "stopped" : "completed");
          assert.equal(resumed.terminalResultGeneration, resumed.resultGeneration);
        } else assert.notEqual(resumed.terminalResultGeneration, resumed.resultGeneration);
      } finally {
        await fixture.cleanup();
      }
    });
  }
}

const PendingPayload = obj(
  {
    pendingDependents: arr(
      obj(
        {
          id: str(),
          handle: opt(str()),
          status: str(),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);

const isPendingPayload = compile(PendingPayload).check;

type GuardFixture = Awaited<ReturnType<typeof harness>>;

async function runInlineOwner(fixture: GuardFixture) {
  const agent = fixture.session.extensionRunner.getToolDefinition("Agent");
  assert.ok(agent);
  setRequireExplicitModel(false);
  const inline = await agent.execute(
    "owner",
    {
      subagent_type: "general-purpose",
      prompt: "owner",
      description: "owner",
      run_in_background: false,
    },
    undefined,
    undefined,
    toolContext(fixture.ctx),
  );
  assert.ok(isPendingPayload(inline.details), JSON.stringify(inline));
  const actual = fixture.manager();
  const record = actual.listAgents().find((item) => !item.parentAgentId);
  assert.ok(record);
  assert.equal(record.status, "error");
  return { actual, record };
}

async function fetchRootResult(fixture: GuardFixture, record: AgentRecord): Promise<void> {
  const fetched = fixture.session.extensionRunner.getToolDefinition("get_subagent_result");
  assert.ok(fetched);
  record.resultConsumed = false;
  record.consumedResultGeneration = undefined;
  const result = await fetched.execute(
    "fetch",
    { agent_id: record.id },
    undefined,
    undefined,
    toolContext(fixture.ctx),
  );
  assert.ok(isPendingPayload(result.details), JSON.stringify(result));
  assert.deepEqual(result.details.pendingDependents, record.pendingDependents);
}

async function fetchNestedResult(
  fixture: GuardFixture,
  actual: AgentManager,
  record: AgentRecord,
): Promise<void> {
  record.parentAgentId = "outer";
  record.resultConsumed = false;
  record.consumedResultGeneration = undefined;
  const nested = (
    await createNestedSubagentTools({
      manager: actual,
      pi: fixture.pi,
      parentAgentId: "outer",
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: "all",
      configCwd: fixture.ctx.cwd,
    })
  ).find((tool) => tool.name === "get_subagent_result");
  assert.ok(nested);
  const nestedResult = await nested.execute(
    "nested-fetch",
    { agent_id: record.id },
    undefined,
    undefined,
    toolContext(fixture.ctx),
  );
  assert.ok(isPendingPayload(nestedResult.details));
  assert.deepEqual(nestedResult.details.pendingDependents, record.pendingDependents);
}

async function deliverPendingNotice(
  fixture: GuardFixture,
  actual: AgentManager,
  notices: readonly string[],
): Promise<void> {
  const notificationId = actual.spawn(fixture.pi, fixture.ctx, "general-purpose", "notification", {
    description: "notification",
    isBackground: true,
  });
  await actual.getRecord(notificationId)?.promise;
  await new Promise<void>((resolve) => setTimeout(resolve, 350));
  assert.ok(
    notices.some((notice) => notice.includes("Pending dependents (terminal-boundary snapshot):")),
  );
}

test("root notification, failed lifecycle and root/nested fetched details retain the snapshot", async (t) => {
  const notices: string[] = [];
  const failed: unknown[] = [];
  const spawn = ownMethod(AgentManager.prototype, "spawn");
  const fixture = await harness("persist", [
    async (pi) => {
      pi.sendMessage = (message) => {
        assert.ok(isString(message.content));
        notices.push(message.content);
      };
      pi.events.on("subagents:failed", (payload) => {
        failed.push(payload);
      });
      await subagentsExtension(pi);
    },
  ]);
  t.mock.method(
    AgentManager.prototype,
    "spawn",
    function (this: AgentManager, ...args: Parameters<AgentManager["spawn"]>) {
      if (this !== fixture.manager()) {
        fixture.useManager(this);
        assert.equal(Reflect.set(this, "runner", fixture.runner), true);
      }
      return spawn.apply(this, args);
    },
  );
  try {
    const { actual, record } = await runInlineOwner(fixture);
    assert.equal(failed.length, 1);
    assert.ok(isPendingPayload(failed[0]));
    assert.deepEqual(failed[0].pendingDependents, record.pendingDependents);
    await fetchRootResult(fixture, record);
    await fetchNestedResult(fixture, actual, record);
    await deliverPendingNotice(fixture, actual, notices);
  } finally {
    await fixture.cleanup();
  }
});
