import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-roam/v1";
import { isTranscriptEvent, parseEntries, parseInbound } from "../rpc-protocol.ts";
import { Transcript } from "../transcript.ts";

type Line = { readonly [field: string]: JsonValue };

function apply(transcript: Transcript, ...lines: readonly Line[]): void {
  for (const line of lines) {
    const event = parseInbound(JSON.stringify(line));
    assert.ok(event !== undefined && event.type !== "response" && isTranscriptEvent(event));
    transcript.apply(event);
  }
}

const update = (assistantMessageEvent: JsonValue) => ({
  type: "message_update",
  assistantMessageEvent,
});
const shown = (transcript: Transcript) =>
  transcript.rows.map(({ kind, text, tool }) => [kind, tool === null ? text : tool.state]);

test("a streamed answer is replaced by the final message, and its tool call finishes", () => {
  const transcript = new Transcript();
  apply(
    transcript,
    { type: "message_start", message: { role: "user", content: "fix it" } },
    { type: "message_start", message: { role: "assistant", content: [] } },
    update({ type: "thinking_start", contentIndex: 0 }),
    update({ type: "text_start", contentIndex: 1 }),
    update({ type: "text_delta", contentIndex: 1, delta: "I wil" }),
    update({ type: "toolcall_start", contentIndex: 2, id: "t1", toolName: "bash" }),
    update({ type: "toolcall_delta", contentIndex: 2, delta: '{"command"' }),
  );
  assert.deepEqual(shown(transcript), [
    ["user", "fix it"],
    ["thinking", ""],
    ["answer", "I wil"],
    ["tool", "running"],
  ]);
  const content: JsonValue = [
    { type: "text", text: "I will." },
    { type: "toolCall", id: "t1", name: "bash", arguments: { command: "node --test" } },
  ];
  apply(
    transcript,
    { type: "message_end", message: { role: "assistant", content, stopReason: "toolUse" } },
    {
      type: "tool_execution_end",
      toolCallId: "t1",
      result: { content: [{ type: "text", text: "1 failed" }] },
      isError: true,
    },
  );
  assert.deepEqual(shown(transcript), [
    ["user", "fix it"],
    ["answer", "I will."],
    ["tool", "failed"],
  ]);
  assert.deepEqual(transcript.rows[2]?.tool, {
    name: "bash",
    summary: "node --test",
    input: "node --test",
    output: "1 failed",
    state: "failed",
  });
});

test("a run that ends leaves nothing running", () => {
  const transcript = new Transcript();
  apply(
    transcript,
    { type: "message_start", message: { role: "assistant", content: [] } },
    update({ type: "text_start", contentIndex: 0 }),
    update({ type: "toolcall_start", contentIndex: 1, id: "t1", toolName: "bash" }),
  );
  transcript.settle();
  assert.deepEqual(
    transcript.rows.map(({ live, tool }) => [live, tool?.state]),
    [
      [false, undefined],
      [false, "failed"],
    ],
  );
});

test("history shows the current branch of the session file, skipping what it cannot read", () => {
  const entry = (id: string, parentId: string | null, message: JsonValue): string =>
    JSON.stringify({ type: "message", id, parentId, message });
  const file = [
    JSON.stringify({ type: "session", version: 3, id: "s", cwd: "/" }),
    entry("a", null, { role: "user", content: [{ type: "text", text: "first" }] }),
    entry("b", "a", { role: "assistant", content: [{ type: "text", text: "abandoned" }] }),
    "{ broken",
    entry("c", "a", { role: "assistant", content: [{ type: "text", text: "kept" }] }),
    JSON.stringify({ type: "compaction", id: "d", parentId: "c", summary: "…" }),
    JSON.stringify({
      type: "custom_message",
      id: "e",
      parentId: "d",
      content: "hidden",
      display: false,
    }),
    entry("f", "e", { role: "assistant", content: [], stopReason: "error", errorMessage: "limit" }),
  ].join("\n");
  const entries = parseEntries(file);
  const transcript = new Transcript();
  transcript.load(entries, entries.at(-1)?.id ?? null);
  assert.deepEqual(shown(transcript), [
    ["user", "first"],
    ["answer", "kept"],
    ["note", "Earlier messages were summarized to free up context."],
    ["problem", "limit"],
  ]);
});

test("a script's row says what the script does", () => {
  const summaries = [
    '// @description: Run the tests\nawait tools.exec_command({ description: "Node" })',
    'text(await tools.exec_command({description:"Fix the bug", cmd: "x"}))',
    "\nreturn 1;",
  ].map((code, at) => {
    const transcript = new Transcript();
    const call = { type: "toolCall", id: String(at), name: "exec", arguments: { code } };
    apply(transcript, { type: "message_end", message: { role: "assistant", content: [call] } });
    return transcript.rows[0]?.tool?.summary;
  });
  assert.deepEqual(summaries, ["Run the tests", "Fix the bug", "return 1;"]);
});

test("a completion notice is one row that says what ended", () => {
  const transcript = new Transcript();
  const notice = (customType: string, content: string) => ({
    type: "message_start",
    message: { role: "custom", customType, content, display: true },
  });
  apply(
    transcript,
    notice(
      "shell-completion-notification",
      '<shell-completion>{"shells":[{"shell_id":"1","name":"napper","state":"stopped"}]}</shell-completion>',
    ),
    notice("subagent-notification", "<task-notification>\n<summary>Agent done</summary>"),
  );
  assert.deepEqual(
    transcript.rows.map(({ tool }) => [tool?.name, tool?.summary]),
    [
      ["shell completion", "napper stopped"],
      ["subagent", "Agent done"],
    ],
  );
});
