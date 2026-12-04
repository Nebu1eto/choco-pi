import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { compile, map, obj, str } from "@earendil-works/pi-schema";
import { isFiniteNumber } from "@choco-pi/shared/value-guards";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { realZentuiLoader, SKIP_WITHOUT_ZENTUI, ZENTUI_BUILD } from "./zentui-build.ts";
import { assertStringArray, hasFunctions, importModuleRecord } from "./helpers/runtime-load.ts";

const LabelTable = compile(map(str()));
const UserMessageConfig = compile(
  obj(
    {
      components: obj(
        { userMessages: obj({ style: str(), paddingRows: str() }, { open: true }) },
        { open: true },
      ),
    },
    { open: true },
  ),
);
const EditorConfig = compile(
  obj(
    { components: obj({ editor: obj({ paddingRows: str() }, { open: true }) }, { open: true }) },
    { open: true },
  ),
);
const ShippedPaddingConfig = compile(
  obj(
    {
      components: obj(
        {
          editor: obj({ paddingRows: str() }, { open: true }),
          userMessages: obj({ paddingRows: str() }, { open: true }),
        },
        { open: true },
      ),
    },
    { open: true },
  ),
);

async function loadZentuiModule(file: string): Promise<Record<string, RuntimeValue>> {
  await realZentuiLoader();
  assert.ok(ZENTUI_BUILD);
  return importModuleRecord(pathToFileURL(path.resolve(ZENTUI_BUILD, file)).href);
}

function exportedFunction(
  module: Record<string, RuntimeValue>,
  name: string,
): (...args: RuntimeValue[]) => RuntimeValue {
  assert.ok(hasFunctions(module, [name]), `the compiled package exports ${name}`);
  return module[name];
}

function exportedLabelTable(
  module: Record<string, RuntimeValue>,
  name: string,
): Record<string, string> {
  const table = module[name];
  assert.ok(LabelTable.check(table), `the compiled package exports the ${name} label table`);
  return table;
}

function renderedRowCount(rows: RuntimeValue): number {
  assertStringArray(rows, "the renderer returns rendered rows");
  return rows.length;
}

test(
  "tool labels describe the work instead of the registered name",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const module = await loadZentuiModule("tool-labels.js");
    const resolve = exportedFunction(module, "resolveToolLabel");

    assert.equal(resolve("apply_patch"), "File: Patching");
    assert.equal(resolve("exec_command"), "Shell: Running");
    assert.equal(resolve("shell_start"), "Shell: Starting");
    assert.equal(resolve("shell_read"), "Shell: Reading");
    assert.equal(resolve("shell_stop"), "Shell: Stopping");
    assert.equal(resolve("shell_list"), "Shell: Listing");
    assert.equal(resolve("read"), "File: Reading");
    assert.equal(resolve("symbol_search"), "LSP: Searching Symbols");
    assert.equal(resolve("module_report"), "LSP: Analysing Module");
    assert.equal(resolve("Agent"), "Delegation: Launching");
    assert.equal(resolve("agent_message"), "Delegation: Messaging");
    assert.equal(resolve("get_subagent_result"), "Delegation: Retrieving");

    assert.equal(resolve("mcp__linear_workspace__save_document"), "MCP: linear_workspace");
    assert.equal(resolve("tool_search"), "Tools: Searching");
    assert.equal(resolve("mcpScript"), "mcpScript");
    assert.equal(resolve("brand_new_tool"), "brand_new_tool", "an unknown tool keeps its name");
    assert.equal(resolve("apply_patch", { apply_patch: "Applying" }), "Applying");
    assert.equal(
      resolve("apply_patch", { apply_patch: "  " }),
      "File: Patching",
      "a blank override is ignored",
    );
  },
);

test("a settled tool call reads in the past tense", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const module = await loadZentuiModule("tool-labels.js");
  const resolve = exportedFunction(module, "resolveFinishedToolLabel");

  assert.equal(resolve("exec_command"), "Shell: Ran");
  assert.equal(resolve("shell_start"), "Shell: Started");
  assert.equal(resolve("shell_read"), "Shell: Read");
  assert.equal(resolve("shell_stop"), "Shell: Stopped");
  assert.equal(resolve("shell_list"), "Shell: Listed");
  assert.equal(resolve("apply_patch"), "File: Patched");
  assert.equal(resolve("agent_message"), "Delegation: Messaged");
  assert.equal(resolve("get_subagent_result"), "Delegation: Retrieved");
  assert.equal(resolve("module_report"), "LSP: Analysed Module");

  assert.equal(resolve("mcp__linear_workspace__save_document"), "MCP: linear_workspace");
  assert.equal(resolve("tool_search"), "Tools: Searched");
  assert.equal(resolve("mcp"), "mcp");
  assert.equal(resolve("brand_new_tool"), "brand_new_tool");
  assert.equal(
    resolve("apply_patch", { apply_patch: "Applying" }),
    "Applying",
    "an override names the tool in both states",
  );
});

test(
  "every built-in label carries a category prefix and a present-participle action",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const labels = await loadZentuiModule("tool-labels.js");
    const table = exportedLabelTable(labels, "DEFAULT_TOOL_LABELS");

    for (const [tool, label] of Object.entries(table)) {
      const match = /^([A-Za-z]+): ([A-Z][a-z]+ing)(?: [A-Z][A-Za-z]*)?$/.exec(label);
      assert.ok(match, `${tool} label "${label}" is not "Category: Doing [Object]"`);
    }
  },
);

test(
  "the finished table covers exactly the same tools and categories",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const labels = await loadZentuiModule("tool-labels.js");
    const running = exportedLabelTable(labels, "DEFAULT_TOOL_LABELS");
    const finished = exportedLabelTable(labels, "DEFAULT_FINISHED_TOOL_LABELS");

    assert.deepEqual(Object.keys(finished), Object.keys(running));
    for (const [tool, label] of Object.entries(finished)) {
      const match = /^([A-Za-z]+): [A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)?$/.exec(label);
      assert.ok(match, `${tool} label "${label}" is not "Category: Done [Object]"`);
      assert.equal(
        match[1],
        running[tool].split(":")[0],
        `${tool} changes category once it finishes`,
      );
    }
  },
);

test(
  "every built-in label fits the working line's tool budget",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const labels = await loadZentuiModule("tool-labels.js");
    const workingLine = await loadZentuiModule("working-line.js");
    const table = exportedLabelTable(labels, "DEFAULT_TOOL_LABELS");
    const finished = exportedLabelTable(labels, "DEFAULT_FINISHED_TOOL_LABELS");
    const max = workingLine.MAX_WORKING_LINE_TOOL_CELLS;
    assert.ok(isFiniteNumber(max), "the compiled package exports the cell budget as a number");

    for (const [tool, label] of [...Object.entries(table), ...Object.entries(finished)]) {
      assert.ok(
        label.length <= max,
        `${tool} label "${label}" is ${label.length} cells, over the ${max} cell budget`,
      );
    }
  },
);

test("framed user messages pad only where configured", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const module = await loadZentuiModule("user-message-styles.js");
  const configModule = await loadZentuiModule("config.js");
  const render = exportedFunction(module, "renderUserMessageStyle");
  const defaults = configModule.defaultConfig;

  const rowsFor = (paddingRows: string): number => {
    const base = structuredClone(defaults);
    assert.ok(UserMessageConfig.check(base), "the default config carries user message styles");
    base.components.userMessages.style = "framed";
    base.components.userMessages.paddingRows = paddingRows;
    return renderedRowCount(render({ text: "one line", width: 40, config: base }));
  };

  const none = rowsFor("none");
  assert.equal(rowsFor("top"), none + 1);
  assert.equal(rowsFor("bottom"), none + 1);
  assert.equal(rowsFor("both"), none + 2);
});

test("the editor frame pads both ends on request", { skip: SKIP_WITHOUT_ZENTUI }, async () => {
  const ui = await loadZentuiModule("ui.js");
  const configModule = await loadZentuiModule("config.js");
  const renderFrame = exportedFunction(ui, "renderPolishedEditorFrame");
  const defaults = configModule.defaultConfig;
  const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text };

  const rowsFor = (paddingRows: string): number => {
    const config = structuredClone(defaults);
    assert.ok(EditorConfig.check(config), "the default config carries editor settings");
    config.components.editor.paddingRows = paddingRows;
    return renderedRowCount(
      renderFrame({
        width: 60,
        editorLines: ["hello"],
        uiTheme: theme,
        config,
        modelMeta: {
          modelLabel: "model",
          modelId: "model",
          modelName: "model",
          providerLabel: "provider",
          sessionName: "session",
        },
        thinkingLevel: "medium",
      }),
    );
  };

  const none = rowsFor("none");
  assert.equal(rowsFor("top"), none + 1, "the top row is optional");
  assert.equal(
    rowsFor("bottom"),
    none + 1,
    "the row above the metadata line is optional, not structural",
  );
  assert.equal(rowsFor("both"), none + 2);
});

test(
  "the shipped editor default keeps only the metadata gap",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const configModule = await loadZentuiModule("config.js");
    const defaults = configModule.defaultConfig;
    assert.ok(ShippedPaddingConfig.check(defaults), "the default config carries padding settings");
    assert.equal(defaults.components.editor.paddingRows, "bottom");
    assert.equal(defaults.components.userMessages.paddingRows, "none");
  },
);
