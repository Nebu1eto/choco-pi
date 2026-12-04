import assert from "node:assert/strict";
import test from "node:test";
import { createCodeModeRenderTracker } from "../packages/choco-pi-code-mode/src/tools/code-mode/render-tracker.ts";
import { renderTrackedCodeModeResult } from "../packages/choco-pi-code-mode/src/tools/code-mode/result-rendering.ts";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { PlainTheme, plainTheme } from "./helpers/host-fixtures.ts";

class SemanticTheme extends PlainTheme {
  override fg(color: ThemeColor, text: string): string {
    return `<${color}>${text}</${color}>`;
  }

  override bold(text: string): string {
    return `<bold>${text}</bold>`;
  }
}

const PLAIN_THEME = plainTheme();
const SEMANTIC_THEME = new SemanticTheme();
const RESULT = {
  content: [
    { type: "text", text: "Script completed" },
    { type: "text", text: "first output line\nsecond output line" },
  ],
  details: { status: "result" },
};

function render(expanded: boolean): string {
  return renderTrackedCodeModeResult(
    RESULT,
    { expanded, isPartial: false },
    PLAIN_THEME,
    { toolCallId: `call-${expanded}` },
    createCodeModeRenderTracker(),
    [],
  )
    .render(200)
    .join("\n");
}

test("concise Code Mode results summarize hidden output and reveal it on expansion", () => {
  const collapsed = render(false);
  assert.match(collapsed, /2 output lines · .*to expand/);
  assert.doesNotMatch(collapsed, /first output line/);

  const expanded = render(true);
  assert.match(expanded, /first output line/);
  assert.match(expanded, /second output line/);
  assert.doesNotMatch(expanded, /output lines · .*to expand/);
});

test("concise results use the native tool output hierarchy", () => {
  const rendered = renderTrackedCodeModeResult(
    RESULT,
    { expanded: false, isPartial: false },
    SEMANTIC_THEME,
    { toolCallId: "styled-call" },
    createCodeModeRenderTracker(),
    [],
  )
    .render(200)
    .join("\n");

  assert.match(rendered, /<toolOutput><bold>2 output lines<\/bold><\/toolOutput>/);
  assert.match(rendered, /<muted> · .*to expand<\/muted>/);
});

const NESTED_RESULT = {
  content: [
    { type: "text" as const, text: "Script completed" },
    { type: "text" as const, text: "final output" },
  ],
  details: {
    status: "result" as const,
    droppedTraceCount: 2,
    traces: [
      {
        id: "trace-1",
        name: "exec_command",
        input: { cmd: "npm run test -- --watch=false" },
        status: "done" as const,
        result: {
          content: "nested command output",
        },
      },
      {
        id: "trace-2",
        name: "apply_patch",
        input: [
          "*** Begin Patch",
          "*** Update File: src/example.ts",
          "@@",
          "-old value",
          "+new value",
          "*** End Patch",
        ].join("\n"),
        status: "done" as const,
      },
    ],
  },
};

const NESTED_TOOLS = [
  {
    name: "exec_command",
    label: "exec_command",
    usage: "exec_command({ cmd })",
    description: "Execute a shell command",
    deferLoading: false,
    kind: "function" as const,
    invoke: () => Promise.resolve(undefined),
    renderCall: () => new Text("Execute command: npm run test -- --watch=false", 0, 0),
    renderResult: () => new Text("nested command output", 0, 0),
  },
  {
    name: "apply_patch",
    label: "apply_patch",
    usage: "apply_patch(patch)",
    description: "Apply a patch",
    deferLoading: false,
    kind: "freeform" as const,
    invoke: () => Promise.resolve(undefined),
    renderCall: () => new Text("Apply patch: src/example.ts\n-old value\n+new value", 0, 0),
  },
];

function renderNested(expanded: boolean, toolCallId: string): string {
  return renderTrackedCodeModeResult(
    NESTED_RESULT,
    { expanded, isPartial: false },
    PLAIN_THEME,
    { toolCallId },
    createCodeModeRenderTracker(),
    NESTED_TOOLS,
  )
    .render(200)
    .join("\n");
}

test("collapsed nested calls show ordered labels while expansion reveals inputs and outputs", () => {
  const collapsed = renderNested(false, "ordered-call");
  assert.match(collapsed, /3\. • Exec command · completed/);
  assert.doesNotMatch(collapsed, /npm run test/);
  assert.match(collapsed, /4\. • Apply patch · completed · src\/example\.ts/);
  assert.doesNotMatch(collapsed, /--watch=false/);
  assert.doesNotMatch(collapsed, /nested command output/);
  assert.doesNotMatch(collapsed, /new value/);
  assert.doesNotMatch(collapsed, /final output/);
  assert.ok(collapsed.indexOf("3. •") < collapsed.indexOf("4. •"));

  const expanded = renderNested(true, "ordered-call-expanded");
  assert.match(expanded, /npm run test -- --watch=false/);
  assert.match(expanded, /nested command output/);
  assert.match(expanded, /src\/example\.ts/);
  assert.match(expanded, /\+new value/);
  assert.match(expanded, /final output/);
});

test("collapsed exec calls hide every chained command", () => {
  const renderCommand = (cmd: string) =>
    renderTrackedCodeModeResult(
      {
        content: [{ type: "text" as const, text: "Script completed" }],
        details: {
          status: "result" as const,
          traces: [
            {
              id: "trace-1",
              name: "exec_command",
              input: { cmd },
              status: "done" as const,
            },
          ],
        },
      },
      { expanded: false, isPartial: false },
      PLAIN_THEME,
      { toolCallId: `chained-${cmd}` },
      createCodeModeRenderTracker(),
    )
      .render(200)
      .join("\n");

  for (const command of [
    "cd /Users/Nebuleto/Workspace/choco-pi && rm -f /tmp/e2e-ro.txt && nohup pi -p 'Use the Agent tool'",
    "cd /tmp && wc -c e2e-ro.txt e2e-ro.err; tail -30 e2e-ro.txt",
  ]) {
    const rendered = renderCommand(command);
    assert.match(rendered, /Exec command · completed/);
    assert.doesNotMatch(rendered, /cd|rm|nohup|wc|tail/);
  }
});

test("collapsed output stays concise regardless of the former detail flag", () => {
  const rendered = renderTrackedCodeModeResult(
    {
      content: [
        { type: "text", text: "Script completed" },
        { type: "text", text: "secret" },
      ],
      details: { status: "result" },
    },
    { expanded: false, isPartial: false },
    PLAIN_THEME,
    { toolCallId: "detail-independent" },
    createCodeModeRenderTracker(),
    [],
  )
    .render(200)
    .join("\n");

  assert.match(rendered, /1 output line/);
  assert.doesNotMatch(rendered, /secret/);
});
