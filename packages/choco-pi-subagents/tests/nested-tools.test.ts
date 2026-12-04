import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import { claimSubagentResultRead, publishTerminalResult } from "../src/result-read.ts";
import type { AgentRecord } from "../src/types.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { createSdkFixture, modellessHost } from "./sdk-fixture.ts";
import { createUsageLimitEnv } from "./usage-limit-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { reasonValidator } from "./fixtures/json-shapes.ts";
import { parseJson } from "./fixtures/parse-json.ts";

type SpawnOptions = Parameters<NestedAgentManager["spawn"]>[4];
type ResumeOptions = Parameters<NestedAgentManager["resume"]>[3];
type RecordFields = Pick<AgentRecord, "id" | "type" | "description" | "status"> &
  Partial<AgentRecord>;

function recordFixture(fields: RecordFields): AgentRecord {
  return {
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...fields,
  };
}

function stubManager(
  records: AgentRecord[],
  overrides: Partial<NestedAgentManager> = {},
): NestedAgentManager {
  return {
    spawn: () => assert.fail("unexpected spawn"),
    spawnAndWait: () => assert.fail("unexpected spawn and wait"),
    getRecord: (id: string) => records.find((record) => record.id === id),
    listAgents: () => records,
    getActiveCount: () => 1,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
    ...overrides,
  };
}

function nestedTools(
  manager: NestedAgentManager,
  pi: ExtensionAPI,
  parentAgentId: string,
  configCwd: string,
) {
  return createNestedSubagentTools({
    manager,
    pi,
    parentAgentId,
    depth: 1,
    maxSubagentDepth: 3,
    allowedSubagents: "all",
    configCwd,
  });
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

test("nested Agent exposes name and forwards it to the manager alias option", async (t) => {
  const env = await createUsageLimitEnv(["anthropic"]);
  t.after(() => {
    env.dispose();
  });
  const parent = recordFixture({
    id: "parent",
    type: "general-purpose",
    handle: "general-purpose",
    description: "parent",
    status: "running",
  });
  let capturedOptions: SpawnOptions | undefined;
  let spawnCalls = 0;
  const manager = stubManager([parent], {
    spawn(_pi, _ctx, _type, _prompt, options) {
      spawnCalls += 1;
      capturedOptions = options;
      return "child";
    },
    spawnAndWait: () => assert.fail("background spawn must not wait"),
  });
  const [agentTool] = await nestedTools(
    manager,
    env.pi,
    parent.id,
    "/tmp/choco-pi-nested-name-test",
  );
  assert.match(JSON.stringify(agentTool.parameters), /"name":/, "nested Agent schema accepts name");

  const hostCtx = toolContext(
    env.context({ cwd: "/tmp/choco-pi-nested-name-test", model: undefined }),
  );

  const refused = await agentTool.execute(
    "call-refused",
    {
      prompt: "do work",
      description: "child work",
      subagent_type: "general-purpose",
      run_in_background: true,
    },
    undefined,
    undefined,
    hostCtx,
  );
  assert.match(
    firstText(refused),
    /^Spawn refused: pass model and thinking\. Role "general-purpose" \(/,
  );
  assert.equal(spawnCalls, 0, "a refused spawn never reaches the manager");

  const result = await agentTool.execute(
    "call",
    {
      prompt: "do work",
      description: "child work",
      name: "beta",
      subagent_type: "general-purpose",
      model: "anthropic/claude-opus-4-5",
      thinking: "low",
      run_in_background: true,
    },
    undefined,
    undefined,
    hostCtx,
  );

  const text = firstText(result);
  assert.match(text, /^Nested agent started in background\. Agent ID: child\n/);
  assert.match(
    text,
    /\nModel: anthropic\/claude-opus-4-5 \(source: caller\) · thinking: low · definition: [^\n]+\n/,
  );
  assert.match(text, /retrieve the result exactly once with get_subagent_result/);
  assert.equal(capturedOptions?.name, "beta");
  assert.equal(capturedOptions?.modelProvenance?.source, "caller");
});

test("nested resume forwards alias rename and refuses live records actionably", async (t) => {
  const host = await modellessHost(t);
  const parent = recordFixture({
    id: "parent-resume",
    type: "general-purpose",
    handle: "general-purpose",
    description: "parent",
    status: "running",
  });
  const child = recordFixture({
    id: "child-resume",
    type: "implementer",
    handle: "implementer",
    alias: "old-alias",
    description: "child",
    status: "completed",
    result: "continued",
    startedAt: 2,
    completedAt: 3,
    parentAgentId: parent.id,
  });
  let resumeCalls = 0;
  let capturedOptions: ResumeOptions;
  const manager = stubManager([parent, child], {
    spawn: () => assert.fail("resume must not spawn"),
    spawnAndWait: () => assert.fail("resume must not spawn and wait"),
    resume(_id, _prompt, _signal, options) {
      return promiseFrom(() => {
        resumeCalls += 1;
        capturedOptions = options;
        child.alias = options?.name ?? child.alias;
        return child;
      });
    },
  });
  const [agentTool] = await nestedTools(
    manager,
    host.pi,
    parent.id,
    "/tmp/choco-pi-nested-resume-test",
  );
  const schema = JSON.stringify(agentTool.parameters);
  assert.match(schema, /explicitly renames/, "nested name/resume schema states rename semantics");

  const resumed = await agentTool.execute(
    "resume-call",
    {
      prompt: "continue",
      description: "continue child",
      name: "new-alias",
      subagent_type: "implementer",
      resume: child.id,
    },
    undefined,
    undefined,
    toolContext(host.ctx),
  );
  assert.equal(capturedOptions?.name, "new-alias");
  assert.match(firstText(resumed), /^Agent alias: @new-alias/);

  child.status = "running";
  const refused = await agentTool.execute(
    "refused-call",
    {
      prompt: "continue again",
      description: "continue child",
      subagent_type: "implementer",
      resume: child.id,
    },
    undefined,
    undefined,
    toolContext(host.ctx),
  );
  assert.equal(resumeCalls, 1, "live pre-check never reaches the manager resume boundary");
  assert.match(
    firstText(refused),
    /continue other work.*terminal completion notification.*exactly once with get_subagent_result.*agent_message/is,
  );
});

test("nested result reads enforce one shared run generation", async (t) => {
  const host = await modellessHost(t);
  const parent = recordFixture({
    id: "parent-result",
    type: "general-purpose",
    description: "parent",
    status: "running",
    resultGeneration: 1,
  });
  const child = recordFixture({
    id: "child-result",
    type: "implementer",
    description: "nested result",
    status: "running",
    startedAt: 2,
    resultGeneration: 1,
    parentAgentId: parent.id,
  });
  const manager = stubManager([parent, child], {
    spawn: () => assert.fail("result read must not spawn"),
    spawnAndWait: () => assert.fail("result read must not spawn and wait"),
    getActiveCount: () => 2,
  });
  const tools = await nestedTools(manager, host.pi, parent.id, "/tmp/choco-pi-nested-result-test");
  const resultTool = tools[1];
  assert.ok(resultTool);
  assert.equal(resultTool.name, "get_subagent_result");
  const hostContext = toolContext(host.ctx);
  const read = (toolCallId: string) =>
    resultTool.execute(toolCallId, { agent_id: child.id }, undefined, undefined, hostContext);

  assert.match(firstText(await read("first")), /is running/);
  assert.equal(
    parseJson(firstText(await read("repeated")), reasonValidator).reason,
    "active_generation_already_read",
  );

  child.status = "completed";
  child.result = "nested terminal output";
  child.completedAt = 3;
  publishTerminalResult(child);
  assert.equal(firstText(await read("terminal")), "nested terminal output");
  assert.equal(child.consumedResultGeneration, 1);
  assert.equal(
    parseJson(firstText(await read("consumed")), reasonValidator).reason,
    "terminal_generation_already_consumed",
  );
});

test("nested result wait cancellation is benign and releases its read claim", async (t) => {
  const host = await modellessHost(t);
  const parent: AgentRecord = {
    id: "parent-cancelled-result",
    type: "general-purpose",
    description: "parent",
    status: "running",
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
  };
  const child: AgentRecord = {
    id: "child-cancelled-result",
    type: "implementer",
    description: "nested result",
    status: "running",
    promise: new Promise<string>(() => undefined),
    toolUses: 0,
    startedAt: 2,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    parentAgentId: parent.id,
  };
  const manager: NestedAgentManager = {
    spawn: () => assert.fail("result read must not spawn"),
    spawnAndWait: () => assert.fail("result read must not spawn and wait"),
    getRecord: (id) => [parent, child].find((record) => record.id === id),
    listAgents: () => [parent, child],
    getActiveCount: () => 2,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
  };
  const resultTool = (
    await createNestedSubagentTools({
      manager,
      pi: host.pi,
      parentAgentId: parent.id,
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: "all",
      configCwd: "/tmp/choco-pi-nested-cancelled-result-test",
    })
  )[1];
  assert.ok(resultTool);

  const controller = new AbortController();
  const wait = resultTool.execute(
    "cancelled",
    { agent_id: child.id, wait: true },
    controller.signal,
    undefined,
    toolContext(host.ctx),
  );
  controller.abort(new Error("user cancelled tool call"));
  const cancelled = await wait;
  assert.equal("isError" in cancelled && cancelled.isError === true, false);
  assert.match(cancelled.content[0]?.type === "text" ? cancelled.content[0].text : "", /cancelled/);
  assert.equal(child.status, "running");
  assert.equal(claimSubagentResultRead(child).kind, "active");
});

test("nested result wait still propagates non-abort rejections", async (t) => {
  const host = await modellessHost(t);
  const failure = new Error("child wait failed");
  const parent = {
    id: "parent-rejected-result",
    type: "general-purpose",
    description: "parent",
    status: "running",
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
  } satisfies AgentRecord;
  const child = {
    id: "child-rejected-result",
    type: "implementer",
    description: "nested result",
    status: "running",
    promise: Promise.reject(failure),
    toolUses: 0,
    startedAt: 2,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    parentAgentId: parent.id,
  } satisfies AgentRecord;
  child.promise.catch(() => undefined);
  const manager = {
    spawn: () => assert.fail("result read must not spawn"),
    spawnAndWait: () => assert.fail("result read must not spawn and wait"),
    getRecord: (id: string) => [parent, child].find((record) => record.id === id),
    listAgents: () => [parent, child],
    getActiveCount: () => 2,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
  } satisfies NestedAgentManager;
  const resultTool = (
    await createNestedSubagentTools({
      manager,
      pi: host.pi,
      parentAgentId: parent.id,
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: "all",
      configCwd: "/tmp/choco-pi-nested-rejected-result-test",
    })
  )[1];
  assert.ok(resultTool);

  await assert.rejects(
    resultTool.execute(
      "rejected",
      { agent_id: child.id, wait: true },
      undefined,
      undefined,
      toolContext(host.ctx),
    ),
    failure,
  );
  assert.equal(claimSubagentResultRead(child).kind, "active");
});

function aliasFamily() {
  const parent = recordFixture({
    id: "parent-alias",
    type: "general-purpose",
    description: "parent",
    status: "running",
  });
  const scout = recordFixture({
    id: "child-scout",
    type: "explore",
    handle: "explore-3",
    alias: "scout",
    description: "scout",
    status: "running",
    startedAt: 2,
    parentAgentId: parent.id,
  });
  const foreign = recordFixture({
    id: "child-foreign",
    type: "explore",
    alias: "foreign",
    description: "other branch",
    status: "running",
    startedAt: 3,
    parentAgentId: "someone-else",
  });
  return { parent, scout, foreign };
}

test("nested get/stop/resume resolve an owned child by alias and list children when unknown", async (t) => {
  const fixture = await createSdkFixture();
  t.after(() => {
    fixture.session.dispose();
  });
  const hostCtx = toolContext(fixture.ctx);
  const { parent, scout, foreign } = aliasFamily();
  const aborted: string[] = [];
  const resumedIds: string[] = [];
  const manager = stubManager([parent, scout, foreign], {
    spawn: () => assert.fail("no spawn"),
    spawnAndWait: () => assert.fail("no spawn"),
    getActiveCount: () => 2,
    getScheduledActiveCount: () => 2,
    abort: (id: string) => {
      aborted.push(id);
      return true;
    },
    resume(id) {
      return promiseFrom(() => {
        resumedIds.push(id);
        return scout;
      });
    },
  });
  const [agentTool, resultTool, stopTool] = await nestedTools(
    manager,
    fixture.pi,
    parent.id,
    "/tmp/choco-pi-nested-alias-test",
  );

  const stopped = await stopTool.execute(
    "stop",
    { agent_id: "@scout" },
    undefined,
    undefined,
    hostCtx,
  );
  assert.deepEqual(aborted, ["child-scout"]);
  assert.match(firstText(stopped), /Nested agent child-scout stopped/);

  const unknown = await resultTool.execute(
    "get",
    { agent_id: "foreign" },
    undefined,
    undefined,
    hostCtx,
  );
  assert.equal(unknown.isError, true);
  assert.equal(
    firstText(unknown),
    'Nested agent not found or not owned by this parent: "foreign" — unknown id or alias. ' +
      "This parent's nested agents: @scout (child-scout, running).",
  );

  scout.status = "completed";
  scout.result = "done";
  await agentTool.execute(
    "resume",
    { prompt: "more", description: "more", subagent_type: "explore", resume: "Scout" },
    undefined,
    undefined,
    hostCtx,
  );
  assert.deepEqual(resumedIds, ["child-scout"], "alias resolves to the owned child's id");
});
