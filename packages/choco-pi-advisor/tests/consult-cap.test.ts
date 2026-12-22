import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import advisorExtension from "../src/index.ts";
import {
  FixtureModelRegistry,
  loadFixtureExtension,
  makeExtensionToolContext,
  makeReadonlySessionManager,
  testModel,
} from "../../../tests/helpers/host-fixtures.ts";

const MANAGER_SLOT = Symbol.for("pi-subagents:manager");
const ADVISOR_MODEL = testModel("fixture", "advisor-model");
const CAPPED = "advisor per-turn cap reached (maxUses=2)";
const ADVICE = "advice";
const SKIPPED = /^advisor is disabled for this session/;

interface AdvisorHost {
  spawns: number;
  childStatus: "completed" | "error";
}

function assertStarts(text: string, prefix: string): void {
  assert.equal(text.slice(0, prefix.length), prefix);
}

async function advisorHost(t: TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "advisor-cap-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousManager = Object.getOwnPropertyDescriptor(globalThis, MANAGER_SLOT);
  const host: AdvisorHost = { spawns: 0, childStatus: "completed" };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      chocoPi: { advisor: { enabled: true, model: "fixture/advisor-model", maxUses: 2 } },
    }),
  );
  Object.defineProperty(globalThis, MANAGER_SLOT, {
    configurable: true,
    value: {
      spawnInternal: () => {
        host.spawns += 1;
        return "advisor-run";
      },
      getRecord: () => ({
        promise: Promise.resolve(),
        status: host.childStatus,
        result: "advice",
        error: "child failed",
      }),
    },
  });
  t.after(async () => {
    if (previousManager) Object.defineProperty(globalThis, MANAGER_SLOT, previousManager);
    else Reflect.deleteProperty(globalThis, MANAGER_SLOT);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });

  async function openSession(entries: SessionEntry[]) {
    const loaded = await loadFixtureExtension(advisorExtension, {
      appendEntry: (customType, data) => {
        entries.push({
          ...envelope,
          type: "custom",
          id: `custom-${entries.length}`,
          customType,
          data,
        });
      },
    });
    const ctx = makeExtensionToolContext({
      sessionManager: makeReadonlySessionManager({ getBranch: () => [...entries] }),
    });
    ctx.modelRegistry = new FixtureModelRegistry([ADVISOR_MODEL]);
    const consult = async (id: string, signal?: AbortSignal): Promise<string> => {
      const result = await loaded
        .tool("advisor")
        .execute(id, { question: "q" }, signal, undefined, ctx);
      const [first] = result.content;
      return first?.type === "text" ? first.text : "";
    };
    return { ctx, consult };
  }
  return { host, openSession };
}

const envelope = { parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };

function user(id: string): SessionEntry {
  return {
    ...envelope,
    type: "message",
    id,
    message: { role: "user", content: "question", timestamp: 0 },
  };
}

function advisorResult(toolCallId: string, text: string): SessionEntry {
  return {
    ...envelope,
    type: "message",
    id: `result-${toolCallId}`,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "advisor",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 0,
    },
  };
}

function scriptResult(texts: readonly string[]): SessionEntry {
  return {
    ...envelope,
    type: "message",
    id: "script",
    message: {
      role: "toolResult",
      toolCallId: "exec-1",
      toolName: "exec",
      content: [],
      details: {
        codeMode: true,
        cellId: "1",
        status: "completed",
        traces: texts.map((text, index) => ({
          id: `0:1:trace-${index}`,
          name: "advisor",
          input: { question: "q" },
          status: "done",
          result: { content: [{ type: "text", text }] },
        })),
      },
      isError: false,
      timestamp: 0,
    },
  };
}

test("parallel consults of one running script stop at the per-turn cap", async (t) => {
  const { host, openSession } = await advisorHost(t);
  const session = await openSession([user("u1")]);
  const texts = await Promise.all(["1", "2", "3", "4"].map((n) => session.consult(`exec-1/${n}`)));
  assert.equal(host.spawns, 2);
  assert.equal(texts.filter((text) => text.startsWith(ADVICE)).length, 2);
  assert.equal(texts.filter((text) => text.startsWith(CAPPED)).length, 2);
});

test("a consult counts once when its result is recorded, and a new user turn resets the cap", async (t) => {
  const { host, openSession } = await advisorHost(t);
  const entries = [user("u1")];
  const session = await openSession(entries);
  entries.push(scriptResult([await session.consult("exec-1/1")]));
  entries.push(advisorResult("direct-2", await session.consult("direct-2")));
  assert.equal(host.spawns, 2);
  assertStarts(await session.consult("exec-3/1"), CAPPED);

  entries.push(user("u2"));
  entries.push(advisorResult("direct-4", await session.consult("direct-4")));
  assertStarts(await session.consult("exec-5/1"), ADVICE);
  assertStarts(await session.consult("exec-5/2"), CAPPED);
});

test("a consult recorded only after the next user message stays in the turn it started in", async (t) => {
  const { openSession } = await advisorHost(t);
  const entries = [user("u1")];
  const session = await openSession(entries);
  const text = await session.consult("exec-1/1");
  entries.push(user("u2"), scriptResult([text]));
  assertStarts(await session.consult("exec-2/1"), ADVICE);
  assertStarts(await session.consult("exec-2/2"), ADVICE);
  assertStarts(await session.consult("exec-2/3"), CAPPED);
});

test("a session resumed mid-turn keeps the consults its branch already records", async (t) => {
  const { openSession } = await advisorHost(t);
  const session = await openSession([user("u1"), scriptResult(["advice"])]);
  assertStarts(await session.consult("exec-2/1"), ADVICE);
  assertStarts(await session.consult("exec-2/2"), CAPPED);
});

test("same-model skips spend nothing while failed and aborted consults do", async (t) => {
  const { host, openSession } = await advisorHost(t);
  const session = await openSession([user("u1")]);
  session.ctx.model = ADVISOR_MODEL;
  const skips = await Promise.all(["1", "2", "3"].map((n) => session.consult(`exec-1/${n}`)));
  for (const text of skips) assert.match(text, SKIPPED);

  session.ctx.model = undefined;
  host.childStatus = "error";
  assert.equal(await session.consult("exec-1/4"), "advisor consult failed: child failed");
  assert.equal(
    await session.consult("exec-1/5", AbortSignal.abort()),
    "advisor consult failed: aborted",
  );
  assertStarts(await session.consult("exec-1/6"), CAPPED);
});

test("a child session in the same process has its own cap", async (t) => {
  const { openSession } = await advisorHost(t);
  const parent = await openSession([user("u1")]);
  const child = await openSession([user("u1")]);
  await Promise.all([parent.consult("exec-1/1"), parent.consult("exec-1/2")]);
  assertStarts(await parent.consult("exec-1/3"), CAPPED);
  assertStarts(await child.consult("exec-1/1"), ADVICE);
});

test("each branch counts the consults of its own turn after tree navigation", async (t) => {
  const { openSession } = await advisorHost(t);
  const branch = [user("a1")];
  const session = await openSession(branch);
  assertStarts(await session.consult("exec-1/1"), ADVICE);
  const branchA = [...branch];

  branch.splice(0, branch.length, user("b1"), scriptResult(["advice", "advice"]));
  assertStarts(await session.consult("exec-2/1"), CAPPED);

  branch.splice(0, branch.length, ...branchA);
  assertStarts(await session.consult("exec-3/1"), ADVICE);
  assertStarts(await session.consult("exec-3/2"), CAPPED);
});

test("a restart in the same turn keeps consults whose traces the script result dropped", async (t) => {
  const { openSession } = await advisorHost(t);
  const branch = [user("u1")];
  const session = await openSession(branch);
  assertStarts(await session.consult("exec-1/1"), ADVICE);
  assertStarts(await session.consult("exec-1/2"), ADVICE);
  branch.push(scriptResult([]));

  const resumed = await openSession(branch);
  assertStarts(await resumed.consult("exec-2/1"), CAPPED);
});

test("a restart in the same turn counts a consult with both a trace and a record once", async (t) => {
  const { openSession } = await advisorHost(t);
  const branch = [user("u1")];
  const session = await openSession(branch);
  branch.push(scriptResult([await session.consult("exec-1/1")]));

  const resumed = await openSession(branch);
  assertStarts(await resumed.consult("exec-2/1"), ADVICE);
  assertStarts(await resumed.consult("exec-2/2"), CAPPED);
});
