import assert from "node:assert/strict";
import test from "node:test";
import { type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import { registerGoalTools, type ToolHost } from "../packages/choco-pi-goal/src/tools.ts";
import { summarizeToolResult } from "../packages/choco-pi-ui/extensions/zentui/tool-rendering.ts";
import { compile, map, str } from "@earendil-works/pi-schema";
import { isString, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { assertStringArray, hasFunctions } from "./helpers/runtime-load.ts";
import { assertValid } from "./helpers/schema-assert.ts";
import { ALWAYS_ACTIVE_TOOL_NAMES } from "../profile/extensions/tool-search.ts";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "./zentui-build.ts";

const labelTableValidator = compile(map(str()));

function renderedLines(component: RuntimeValue, width: number): string[] {
  assert.ok(hasFunctions(component, ["render"]), "the renderer returns a Pi component");
  const lines = component.render(width);
  assertStringArray(lines, "the component renders string lines");
  return lines;
}

function renderingFunctions<Name extends string>(
  rendering: Record<string, RuntimeValue>,
  names: readonly Name[],
): Record<Name, (...args: RuntimeValue[]) => RuntimeValue> {
  assert.ok(hasFunctions(rendering, names), "the compiled module exports its renderers");
  return rendering;
}

function summaryText(value: RuntimeValue): string {
  assert.ok(isString(value), "a summary is text");
  return value;
}

const THEME = {
  fg: (role: string, text: string) => `<${role}>${text}</${role}>`,
  bold: (text: string) => `<bold>${text}</bold>`,
};

test(
  "every eager tool has a human label and semantic fallback renderers",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const labels = await loadZentuiModule("tool-labels.js");
    const rendering = await loadZentuiModule("tool-rendering.js");
    const table = assertValid(labelTableValidator, labels.DEFAULT_TOOL_LABELS, "label table");
    const { decorateToolDefinition: decorate } = renderingFunctions(rendering, [
      "decorateToolDefinition",
    ]);

    for (const name of ALWAYS_ACTIVE_TOOL_NAMES) {
      assert.ok(table[name], `${name} needs a human Zentui label`);
      const decorated = decorate({
        name,
        label: name,
        description: name,
        parameters: {},
        execute: () => undefined,
      });
      assert.ok(
        hasFunctions(decorated, ["renderCall", "renderResult"]),
        `${name} needs call and result rendering`,
      );

      const call = decorated.renderCall({ query: "needle", status: "running" }, THEME, {
        isPartial: true,
      });
      const callText = renderedLines(call, 200).join("\n");
      assert.match(callText, new RegExp(table[name].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.ok(!callText.includes('{"'), `${name} call renderer exposed raw JSON`);

      const result = decorated.renderResult(
        {
          content: [{ type: "text", text: '{"status":"ok","count":2}' }],
          details: { status: "ok", count: 2 },
        },
        { expanded: false, isPartial: false },
        THEME,
        { isPartial: false, isError: false },
      );
      assert.ok(
        !renderedLines(result, 200).join("\n").includes('{"'),
        `${name} result exposed raw JSON`,
      );
    }
  },
);

test("specialized tool renderers keep their identity", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const rendering = await loadZentuiModule("tool-rendering.js");
  const { decorateToolDefinition: decorate } = renderingFunctions(rendering, [
    "decorateToolDefinition",
  ]);
  const renderCall = () => ({ render: () => ["special call"], invalidate: () => {} });
  const renderResult = () => ({ render: () => ["special result"], invalidate: () => {} });
  const definition = {
    name: "exec",
    label: "Exec",
    description: "Exec",
    parameters: {},
    execute: () => undefined,
    renderCall,
    renderResult,
  };

  assert.equal(decorate(definition), definition);
});

test(
  "built-in MCP names summarize calls without exposing arguments",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const rendering = await loadZentuiModule("tool-rendering.js");
    const { summarizeToolInput: summarize } = renderingFunctions(rendering, ["summarizeToolInput"]);
    const summary = summaryText(
      summarize("mcp__linear_workspace__list_issues", { credential: "fake-sensitive-argument" }),
    );

    assert.equal(summary, "linear_workspace · list issues");
    assert.doesNotMatch(summary, /fake-sensitive-argument/);
    assert.equal(
      summarize("tool_search", { query: "find issues", limit: 3 }),
      "find issues · limit 3",
    );
  },
);

test(
  "tool_search results report Pi's loaded tools instead of claiming no matches",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const rendering = await loadZentuiModule("tool-rendering.js");
    const { summarizeToolResult } = renderingFunctions(rendering, ["summarizeToolResult"]);
    const summarize = (name: string, value: RuntimeValue, expanded?: boolean) =>
      summaryText(summarizeToolResult(name, value, expanded));
    const result = (details: RuntimeValue, text = "") => ({
      content: [{ type: "text", text }],
      details,
    });
    const loaded = [
      "mcp__slack__slack_create_list",
      "mcp__slack__slack_create_canvas",
      "mcp__slack__slack_update_canvas",
      "mcp__1password__create_environment",
    ];

    assert.equal(
      summarize("tool_search", result({ loaded })),
      "Loaded 4 tools: mcp__slack__slack_create_list, mcp__slack__slack_create_canvas, mcp__slack__slack_update_canvas, +1 more",
    );
    assert.match(
      summarize("tool_search", result({ loaded }), true),
      /mcp__1password__create_environment$/,
    );
    assert.equal(
      summarize("tool_search", result({ loaded: ["advisor"] })),
      "Loaded 1 tool: advisor",
    );
    assert.equal(
      summarize("tool_search", result({ loaded: [] }, "No matching tools found.")),
      "No matching tools",
    );
    assert.equal(
      summarize("tool_search", result({ matches: [1, 2], added: [1] })),
      "2 matches · 1 activated",
    );
    assert.equal(
      summarize("tool_search", result(undefined, "Loaded 2 tools. They are available")),
      "Loaded 2 tools. They are available",
    );
  },
);

test(
  "tool summaries read snake_case arguments and snake_case result text",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const rendering = await loadZentuiModule("tool-rendering.js");
    const { summarizeToolInput: summarizeInput, summarizeToolResult: summarizeResult } =
      renderingFunctions(rendering, ["summarizeToolInput", "summarizeToolResult"]);

    assert.equal(
      summarizeInput("get_search_content", { response_id: "resp-1", find_text: "needle" }),
      "resp-1 · find needle",
    );
    assert.equal(summarizeInput("get_search_content", { responseId: "resp-1" }), "");
    assert.equal(
      summarizeInput("lsp_diagnostics", { path: "src/a.ts", server_scope: "primary" }),
      "src/a.ts · primary",
    );
    const text = JSON.stringify({ workflow_id: "wf-1", timed_out: false, message_count: 3 });
    assert.equal(
      summarizeResult("workflow_update", { content: [{ type: "text", text }] }),
      "workflow id wf-1 · message count 3 · timed out no",
    );
  },
);

function createGoalValidationError(): string {
  const registered: Tool[] = [];
  const host: ToolHost = {
    getGoal: () => null,
    setGoal: () => {},
    completeGoal: () => ({ ok: false, goal: null, message: "none" }),
    pauseGoalForAgent: () => ({ ok: false, goal: null, message: "none" }),
    amendObjectiveForAgent: () => ({ ok: false, goal: null, message: "none" }),
  };
  registerGoalTools(
    {
      registerTool(definition) {
        registered.push({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
        });
      },
    },
    host,
  );
  const createGoal = registered.find((tool) => tool.name === "create_goal");
  assert.ok(createGoal);
  try {
    validateToolArguments(createGoal, {
      type: "toolCall",
      id: "call-1",
      name: "create_goal",
      arguments: {},
    });
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  return assert.fail("create_goal accepted empty arguments");
}

test("goal tool errors show the error text instead of a goal or JSON summary", () => {
  const result = (text: string, details: RuntimeValue = {}) => ({
    content: [{ type: "text", text }],
    details,
  });
  const validationError = createGoalValidationError();
  assert.match(validationError, /Received arguments:\n\{\}$/);

  const collapsed = summarizeToolResult("create_goal", result(validationError), false, true);
  assert.equal(collapsed, 'Validation failed for tool "create_goal":\n- objective: missing');
  assert.equal(
    summarizeToolResult("create_goal", result(validationError), true, true),
    validationError,
  );
  assert.equal(
    summarizeToolResult("update_goal", result("Tool update_goal not found"), false, true),
    "Tool update_goal not found",
  );
  assert.equal(summarizeToolResult("update_goal", result(""), false, true), "Goal tool failed");
  assert.equal(
    summarizeToolResult("update_goal", result("", { goal: null }), false, false),
    "No goal",
  );
});
