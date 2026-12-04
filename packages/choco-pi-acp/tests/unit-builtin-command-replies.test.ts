import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { runBuiltinCommand } from "../src/acp/agent-builtin-commands.ts";
import { PiAcpSession } from "../src/acp/session.ts";
import type { PiRpcEvent, PiRpcProcessLike } from "../src/pi-rpc/process.ts";
import type {
  PiCompactResult,
  PiExportHtml,
  PiPromptDisposition,
  PiSessionStats,
  PiState,
} from "../src/pi-rpc/protocol.ts";
import { FakeAgentSideConnection, asAgentConn } from "./helpers-fakes.ts";

class ReplyProcess implements PiRpcProcessLike {
  readonly calls: string[] = [];
  state: PiState = {};
  compact?: (customInstructions?: string) => Promise<PiCompactResult>;
  getSessionStats?: () => Promise<PiSessionStats>;
  setSessionName?: (name: string) => Promise<void>;
  exportHtml?: (outputPath: string) => Promise<PiExportHtml>;
  setAutoCompaction?: (enabled: boolean) => Promise<void>;

  onEvent(_handler: (ev: PiRpcEvent) => void): () => void {
    return () => {};
  }

  prompt(): Promise<PiPromptDisposition> {
    return Promise.resolve("started");
  }

  getState(): Promise<PiState> {
    return Promise.resolve(this.state);
  }
}

async function runCommand(proc: ReplyProcess, text: string, cwd = process.cwd()) {
  const conn = new FakeAgentSideConnection();
  const session = new PiAcpSession({
    sessionId: "s/1",
    cwd,
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
    fileCommands: [],
  });
  const name = text.slice(1).split(" ", 1)[0] ?? "";
  const response = await runBuiltinCommand(
    session,
    { name, text },
    { piCommand: undefined, assertCurrent: () => {} },
  );
  return { response, updates: conn.updates.map((notification) => notification.update) };
}

function texts(updates: readonly SessionUpdate[]): string[] {
  return updates.flatMap((update) =>
    update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
      ? [update.content.text]
      : [],
  );
}

test("builtin /compact reports instructions, tokens and summary, and needs the capability", async () => {
  const proc = new ReplyProcess();
  await assert.rejects(runCommand(proc, "/compact"), {
    message: "pi compact is unavailable for this session",
  });
  proc.compact = (customInstructions) => {
    proc.calls.push(`compact:${String(customInstructions)}`);
    return Promise.resolve({ tokensBefore: 1200, summary: "short" });
  };
  const custom = await runCommand(proc, "/compact keep tests");
  assert.deepEqual(custom.response, { stopReason: "end_turn" });
  assert.deepEqual(texts(custom.updates), [
    "Compaction completed. (custom instructions applied)\nTokens before: 1200\n\nshort",
  ]);
  proc.compact = () => Promise.resolve({});
  const plain = await runCommand(proc, "/compact");
  assert.deepEqual(texts(plain.updates), ["Compaction completed."]);
  assert.deepEqual(proc.calls, ["compact:keep tests"]);
});

test("builtin /session formats known stats and falls back to JSON", async () => {
  const proc = new ReplyProcess();
  proc.getSessionStats = () =>
    Promise.resolve({
      sessionId: "abc",
      sessionFile: "/tmp/s.jsonl",
      totalMessages: 4,
      cost: 0.5,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    });
  const full = await runCommand(proc, "/session");
  assert.deepEqual(texts(full.updates), [
    "Session: abc\nSession file: /tmp/s.jsonl\nMessages: 4\nCost: 0.5\nTokens: in 1, out 2, cache read 3, cache write 4, total 10",
  ]);
  proc.getSessionStats = () => Promise.resolve({ tokens: {} });
  const empty = await runCommand(proc, "/session");
  assert.deepEqual(texts(empty.updates), ['Session stats:\n{\n  "tokens": {}\n}']);
});

test("builtin /name reports usage and failures without renaming", async () => {
  const proc = new ReplyProcess();
  const usage = await runCommand(proc, "/name");
  assert.deepEqual(texts(usage.updates), ["Usage: /name <name>"]);
  const missing = await runCommand(proc, "/name New");
  assert.deepEqual(texts(missing.updates), [
    "Failed to set session name: pi set_session_name is unavailable for this session This requires a newer pi version that supports `set_session_name` in RPC mode.",
  ]);
  proc.setSessionName = () => Promise.reject(new Error("disk full"));
  const failed = await runCommand(proc, "/name New");
  assert.deepEqual(texts(failed.updates), ["Failed to set session name: disk full"]);
  assert.equal(
    failed.updates.some((update) => update.sessionUpdate === "session_info_update"),
    false,
  );
});

test("builtin /export explains every unavailable state and links the exported file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-export-"));
  try {
    const proc = new ReplyProcess();
    const nothing = await runCommand(proc, "/export", cwd);
    assert.deepEqual(texts(nothing.updates), [
      "Nothing to export yet (no session messages). Send a prompt first.",
    ]);

    const sessionFile = join(cwd, "session.jsonl");
    await writeFile(sessionFile, "  \n");
    proc.state = { sessionFile, messageCount: 2 };
    const empty = await runCommand(proc, "/export", cwd);
    assert.deepEqual(texts(empty.updates), [
      "Nothing to export yet (empty session file). Send a prompt first.",
    ]);

    proc.state = { sessionFile: cwd, messageCount: 2 };
    const unreadable = await runCommand(proc, "/export", cwd);
    assert.deepEqual(texts(unreadable.updates), [
      "Couldn't read session file for export. Try sending a prompt first.",
    ]);

    await writeFile(sessionFile, "{}\n");
    proc.state = { sessionFile, messageCount: 2 };
    const missing = await runCommand(proc, "/export", cwd);
    assert.deepEqual(texts(missing.updates), [
      "Export failed: pi export_html is unavailable for this session",
    ]);

    proc.exportHtml = () => Promise.resolve({ path: "" });
    const noPath = await runCommand(proc, "/export", cwd);
    assert.deepEqual(texts(noPath.updates), ["Export failed: no output path returned by pi."]);

    proc.exportHtml = (outputPath) => {
      proc.calls.push(outputPath);
      return Promise.resolve({ path: "/out/session.html" });
    };
    const exported = await runCommand(proc, "/export", cwd);
    assert.deepEqual(proc.calls, [join(cwd, "pi-session-s_1.html")]);
    assert.deepEqual(exported.updates, [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Session exported: " },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "resource_link",
          name: "pi-session-s_1.html",
          uri: "file:///out/session.html",
          mimeType: "text/html",
          title: "Session exported",
        },
      },
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("builtin /autocompact accepts explicit modes and toggles from Pi state otherwise", async () => {
  const proc = new ReplyProcess();
  const requested: boolean[] = [];
  proc.setAutoCompaction = (enabled) => {
    requested.push(enabled);
    return Promise.resolve();
  };
  const replies: string[] = [];
  for (const command of [
    "/autocompact ON",
    "/autocompact disabled",
    "/autocompact",
    "/autocompact maybe",
  ]) {
    proc.state = { autoCompactionEnabled: command === "/autocompact" };
    replies.push(...texts((await runCommand(proc, command)).updates));
  }
  assert.deepEqual(requested, [true, false, false, true]);
  assert.deepEqual(replies, [
    "Auto-compaction enabled.",
    "Auto-compaction disabled.",
    "Auto-compaction disabled.",
    "Auto-compaction enabled.",
  ]);
});

test("non-builtin commands are left for Pi", async () => {
  const { response, updates } = await runCommand(new ReplyProcess(), "/status");
  assert.equal(response, undefined);
  assert.deepEqual(updates, []);
});
