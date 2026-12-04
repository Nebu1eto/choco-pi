import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { PiAcpSession } from "../src/acp/session.ts";
import {
  FakeAgentSideConnection,
  FakePiRpcProcess,
  asAgentConn,
  waitUntil,
} from "./helpers-fakes.ts";

type PiEvent = Parameters<FakePiRpcProcess["emit"]>[0];
type Step = { event: PiEvent } | { write: readonly [string, string] };

interface RecordedUpdates {
  readonly updates: SessionUpdate[];
  readonly cwd: string;
}

const PATCH = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch";

function start(toolCallId: string, toolName: string, args: Record<string, string>): Step {
  return { event: { type: "tool_execution_start", toolCallId, toolName, args } };
}

function progress(toolCallId: string, text: string): Step {
  return {
    event: {
      type: "tool_execution_update",
      toolCallId,
      partialResult: { content: [{ type: "text", text }] },
    },
  };
}

function end(toolCallId: string | undefined, text: string, isError = false): Step {
  return {
    event: {
      type: "tool_execution_end",
      toolCallId,
      isError,
      result: { content: [{ type: "text", text }] },
    },
  };
}

function textContent(text: string) {
  return [{ type: "content", content: { type: "text", text } }];
}

function rawText(text: string) {
  return { content: [{ type: "text", text }] };
}

function hasToolUpdate(conn: FakeAgentSideConnection, toolCallId: string, terminal: boolean) {
  return conn.updates.some(
    ({ update }) =>
      "toolCallId" in update &&
      update.toolCallId === toolCallId &&
      (!terminal || update.status === "completed" || update.status === "failed"),
  );
}

async function recordUpdates(steps: readonly Step[]): Promise<RecordedUpdates> {
  const cwd = await mkdtemp(join(tmpdir(), "acp-tool-lifecycle-"));
  const conn = new FakeAgentSideConnection();
  const proc = new FakePiRpcProcess();
  new PiAcpSession({
    sessionId: "s1",
    cwd,
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
    fileCommands: [],
  });
  try {
    const started: string[] = [];
    const ended: string[] = [];
    const delivered = () =>
      started.every((id) => hasToolUpdate(conn, id, false)) &&
      ended.every((id) => hasToolUpdate(conn, id, true));
    for (const step of steps) {
      if ("write" in step) {
        await waitUntil(delivered);
        await writeFile(join(cwd, step.write[0]), step.write[1]);
        continue;
      }
      proc.emit(step.event);
      const event = step.event;
      if (event.type === "tool_execution_start" && event.toolCallId) started.push(event.toolCallId);
      if (event.type === "tool_execution_end" && event.toolCallId) ended.push(event.toolCallId);
    }
    await waitUntil(delivered);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { updates: conn.updates.map((notification) => notification.update), cwd };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function withoutMeta(updates: readonly SessionUpdate[]) {
  return updates.map(({ _meta: _ignored, ...rest }) => rest);
}

test("PiAcpSession: a restarted tool call updates the open ACP tool call", async () => {
  const generic = await recordUpdates([
    start("x1", "read", { path: "a.txt" }),
    start("x1", "read", { path: "b.txt" }),
  ]);
  assert.deepEqual(withoutMeta(generic.updates).at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "x1",
    status: "in_progress",
    locations: [{ path: `${generic.cwd}/a.txt` }],
    rawInput: { path: "b.txt" },
  });

  const bash = await recordUpdates([
    start("b1", "bash", { command: "ls" }),
    start("b1", "bash", { command: "ls -la" }),
  ]);
  assert.deepEqual(bash.updates.at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    title: "ls -la",
    kind: "execute",
    status: "in_progress",
    locations: undefined,
  });
});

test("PiAcpSession: file mutations hide partial output and report realized diffs only on success", async () => {
  const written = await recordUpdates([
    start("w1", "write", { path: "new.txt", content: "hello\n" }),
    progress("w1", "writing"),
    { write: ["new.txt", "hello\n"] },
    end("w1", "wrote"),
  ]);
  assert.deepEqual(withoutMeta(written.updates).slice(1), [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "w1",
      status: "in_progress",
      content: undefined,
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "w1",
      status: "completed",
      content: [{ type: "diff", path: "new.txt", oldText: null, newText: "hello\n" }],
      locations: [{ path: `${written.cwd}/new.txt` }],
    },
  ]);

  const unchanged = await recordUpdates([
    { write: ["same.txt", "one\ntwo\n"] },
    start("e1", "edit", { path: "same.txt", oldText: "two", newText: "three" }),
    end("e1", "no change"),
  ]);
  assert.deepEqual(withoutMeta(unchanged.updates).at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "e1",
    status: "completed",
    content: textContent("no change"),
    locations: [{ path: `${unchanged.cwd}/same.txt` }],
    rawOutput: rawText("no change"),
  });

  const failed = await recordUpdates([
    { write: ["err.txt", "one\n"] },
    start("e3", "edit", { path: "err.txt", oldText: "one", newText: "two" }),
    { write: ["err.txt", "two\n"] },
    end("e3", "failed", true),
  ]);
  assert.deepEqual(withoutMeta(failed.updates).at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "e3",
    status: "failed",
    content: textContent("failed"),
    locations: [{ path: `${failed.cwd}/err.txt` }],
    rawOutput: rawText("failed"),
  });
});

test("PiAcpSession: apply_patch completion emits presentation diffs and a failed patch reports text", async () => {
  const applied = await recordUpdates([
    start("p1", "apply_patch", { input: PATCH }),
    end("p1", "ok"),
  ]);
  assert.deepEqual(withoutMeta(applied.updates).at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "p1",
    status: "completed",
    content: [{ type: "diff", path: `${applied.cwd}/a.txt`, oldText: "old\n", newText: "new\n" }],
    locations: [{ path: `${applied.cwd}/a.txt`, line: 1 }],
  });

  const failed = await recordUpdates([
    start("p2", "apply_patch", { input: PATCH }),
    end("p2", "failed", true),
  ]);
  assert.deepEqual(withoutMeta(failed.updates).at(1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "p2",
    status: "failed",
    content: textContent("failed"),
    locations: [{ path: `${failed.cwd}/a.txt`, line: 1 }],
    rawOutput: rawText("failed"),
  });
});

test("PiAcpSession: ignores tool events after the tool ends or without a tool call id", async () => {
  const ended = await recordUpdates([
    start("z1", "read", { path: "a.txt" }),
    end("z1", "ok"),
    progress("z1", "late"),
    end("z1", "again"),
  ]);
  assert.deepEqual(
    ended.updates.map((update) => update.sessionUpdate),
    ["tool_call", "tool_call_update"],
  );

  const anonymous = await recordUpdates([
    { event: { type: "tool_execution_update", partialResult: rawText("x") } },
    end(undefined, "y"),
  ]);
  assert.deepEqual(anonymous.updates, []);
});
