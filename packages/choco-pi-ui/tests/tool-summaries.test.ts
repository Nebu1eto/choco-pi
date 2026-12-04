import assert from "node:assert/strict";
import test from "node:test";
import { arr, compile, map, str } from "@earendil-works/pi-schema";
import { summarizeToolInput, summarizeToolResult } from "../extensions/zentui/tool-rendering.ts";
import { readGolden } from "../../../tests/helpers/golden.ts";

type ToolResult = Parameters<typeof summarizeToolResult>[1];

const GOLDEN_URL = new URL("./fixtures/tool-summaries.golden.json", import.meta.url);
const goldenValidator = compile(map(arr(str())));

const INPUT_TOOL_NAMES = [
  "tool_search",
  "get_subagent_result",
  "agent_message",
  "workflow_run",
  "workflow_update",
  "get_workflow_result",
  "workflow_cancel",
  "session_create",
  "session_send",
  "session_list",
  "session_read",
  "session_wait",
  "create_goal",
  "update_goal",
  "get_goal",
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
  "symbol_search",
  "project_report",
  "module_report",
  "read_symbol",
  "read_enclosing",
  "lsp_diagnostics",
  "diagnostics_report",
  "mcp__linear__listIssues",
  "mcp__figma__get_file__v2",
  "unknown_tool",
];

const FULL_ARGS = {
  query: "find   the\nthing",
  limit: 5,
  agent_id: "agent-1234567890-abcdefghijklmnopqrstuvwxyz-0123456789",
  wait: true,
  verbose: true,
  to: "peer",
  type: "QUESTION",
  wait_for_reply: true,
  message: "m".repeat(130),
  name: "workflow name",
  steps: [1, 2, 3],
  dynamic: true,
  workflow_id: "wf-1",
  finish: true,
  model: "model-x",
  effort: "high",
  initial_prompt: "p".repeat(100),
  session_id: "session-1",
  mode: "queue",
  include_tools: true,
  timeout_ms: 2500,
  after_cursor: "cursor",
  objective: "o".repeat(120),
  status: "paused",
  reason: "r".repeat(70),
  queries: ["a", "b"],
  provider: "exa",
  claim: "c".repeat(110),
  urls: ["https://a", "https://b"],
  url: "https://example.com/page",
  response_id: "response-id",
  find_text: "f".repeat(70),
  lang: "typescript",
  focus: "the focus",
  view: "compact",
  path: "/very/long/" + "x".repeat(120),
  paths: ["a", "b", "c"],
  symbol: "Symbol",
  line: 12,
  severity: "error",
  server_scope: "all",
};

const SPARSE_ARGS = {
  limit: 0,
  steps: [],
  queries: [],
  urls: [],
  timeout_ms: 0,
  line: 0,
  wait: false,
  paths: ["only"],
  query: "  ",
  objective: "",
};

const INPUT_VARIANTS = { full: FULL_ARGS, sparse: SPARSE_ARGS, empty: {}, missing: undefined };

function textResult(text: string, details?: ToolResult["details"]): ToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "image", data: "x" },
    ],
    details,
  };
}

const RESULT_VARIANTS = {
  plain: textResult("first line\n\nsecond line\n```\nthird line\nfourth"),
  jsonRecord: textResult(
    'prefix {"status":"ok","name":"n","items":[1,2],"sourceCount":3,"timedOut":false,"extra":1}',
  ),
  jsonArray: textResult("[1,2,3]"),
  brokenJson: textResult("{not json"),
  empty: textResult(""),
  loaded: textResult("", { loaded: ["a", "b", "c", "d", 5] }),
  loadedNone: textResult("", { loaded: [] }),
  legacySearch: textResult("", { matches: [1, 2], added: [1] }),
  legacyNoAdds: textResult("", { matches: [], added: [] }),
  sourceCounts: textResult("", { sourceCount: 4, passageCount: 9, responseId: "resp-1" }),
  goalPaused: textResult("", {
    goal: { status: "paused", pause_reason: "waiting " + "w".repeat(70), objective: "goal" },
  }),
  goalActive: textResult("", { goal: { status: "active", objective: "o".repeat(130) } }),
  sessionDetails: textResult("", {
    sessionId: "s-1",
    delivered: true,
    messages: [1],
    dynamic: true,
  }),
  sessionArray: textResult("", [1, 2, 3]),
  detailRecord: textResult("text", { workflow_id: "wf", changed: true, steps: [1] }),
  errorText: textResult("  boom  \n\nline two\nline three\n"),
} satisfies Record<string, ToolResult>;

const RESULT_TOOL_NAMES = [
  "tool_search",
  "source_check",
  "session_list",
  "session_read",
  "get_goal",
  "update_goal",
  "workflow_run",
  "other",
];

function recordInputs(): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(INPUT_VARIANTS).map(([variant, args]) => [
      `input/${variant}`,
      INPUT_TOOL_NAMES.map((name) => `${name} => ${summarizeToolInput(name, args)}`),
    ]),
  );
}

function resultLines(result: ToolResult): string[] {
  return RESULT_TOOL_NAMES.flatMap((name) =>
    [false, true].flatMap((expanded) =>
      [false, true].map(
        (isError) =>
          `${name} expanded=${expanded} error=${isError} => ${summarizeToolResult(name, result, expanded, isError)}`,
      ),
    ),
  );
}

function recordResults() {
  return Object.fromEntries(
    Object.entries(RESULT_VARIANTS).map(([variant, result]) => [
      `result/${variant}`,
      resultLines(result),
    ]),
  );
}

test("tool input and result summaries match the recorded catalogue", async () => {
  const golden = await readGolden(GOLDEN_URL, goldenValidator);
  assert.deepEqual({ ...recordInputs(), ...recordResults() }, golden);
});
