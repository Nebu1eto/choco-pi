import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  buildCodeModeToolsPrompt,
  injectCodeModeToolsPrompt,
  replaceCodeModeToolsPrompt,
} from "../src/tools/code-mode/custom-tool-prompt.ts";
import type {
  CodeModeToolDefinition,
  ProgrammaticCodeModeToolDefinition,
} from "../src/tools/code-mode/types.ts";

function tool(
  name: string,
  deferLoading = false,
  summary?: string,
  description?: string,
): ProgrammaticCodeModeToolDefinition {
  return {
    name,
    usage: `await tools.${name}({})`,
    summary,
    description,
    deferLoading,
    kind: "function",
    invoke() {
      return Promise.resolve(undefined);
    },
  };
}

const LISTED = { inlineBudget: 3000 };

test("root capabilities receive a shell example built from exec_command", () => {
  const prompt = buildCodeModeToolsPrompt([
    tool("exec_command"),
    tool("write_stdin"),
    tool("module_report", true),
    tool("lsp_diagnostics", true),
  ]);

  assert.match(
    prompt,
    /text\(await Promise\.all\(\[tools\.exec_command\(\{description:"List files"/,
  );
  assert.doesNotMatch(prompt, /^Code navigation:/m);
});

test("root capabilities with semantic tools demonstrate them instead of shell search", () => {
  const prompt = buildCodeModeToolsPrompt([
    tool("exec_command"),
    tool("read", true),
    tool("symbol_search", true),
    tool("ast_grep_outline", true),
    tool("read_symbol", true),
  ]);
  assert.match(
    prompt,
    /^Pattern: text\(await Promise\.all\(\[tools\.symbol_search\(\{query:"target symbol",limit:5\}\),tools\.ast_grep_outline\(\{paths:\["src\/example\.ts"\]\}\)\]\)\)$/m,
  );
  assert.doesNotMatch(prompt, /rg -n TODO|rg --files/);
  assert.match(
    prompt,
    /^Code navigation: for large or unfamiliar source files \(over ~150 lines\), use tools\.symbol_search, tools\.ast_grep_outline, tools\.read_symbol instead of paging whole files with tools\.read or dumping source files via tools\.exec_command \(cat\/sed\/head\/tail\); use tools\.read or tools\.grep for small files, configs, docs, or when semantic tools fail\.$/m,
  );

  const single = buildCodeModeToolsPrompt([tool("exec_command"), tool("ast_grep_search", true)]);
  assert.match(
    single,
    /^Pattern: text\(await Promise\.all\(\[tools\.exec_command\(\{description:"List files",cmd:"rg --files"\}\),tools\.ast_grep_search\(\{lang:"typescript",pattern:"targetCall\(\$ARG\)",paths:\["src"\]\}\)\]\)\)$/m,
  );
});

test("restricted child example preserves successful and failed read-only outcomes", async () => {
  const tools: CodeModeToolDefinition[] = [
    tool("module_report", true),
    tool("lsp_diagnostics", true),
  ];
  const prompt = buildCodeModeToolsPrompt(tools);

  assert.match(prompt, /Promise\.allSettled\(\[tools\.module_report/);
  assert.match(prompt, /tools\.lsp_diagnostics/);
  assert.doesNotMatch(prompt, /tools\.exec_command\(/);
  assert.doesNotMatch(prompt, /tools\.read(?:\(|\b)/);
  assert.doesNotMatch(prompt, /read_text/);

  const example = prompt
    .split("\n")
    .find((line) => line.startsWith("Pattern: "))
    ?.slice("Pattern: ".length);
  assert.ok(example);
  let successfulCalls = 0;
  let rendered = "";
  await runInNewContext(`(async () => { ${example} })()`, {
    tools: {
      module_report() {
        successfulCalls += 1;
        return Promise.resolve({ path: "src/example.ts" });
      },
      lsp_diagnostics() {
        return Promise.reject(new Error("diagnostics unavailable"));
      },
    },
    text(value: string) {
      rendered = value;
    },
  });

  assert.equal(successfulCalls, 1);
  assert.deepEqual(JSON.parse(rendered), [
    { status: "fulfilled", value: { path: "src/example.ts" } },
    { status: "rejected", reason: "Error: diagnostics unavailable" },
  ]);
});

test("prompt injection is idempotent and remains useful with minimal permissions", () => {
  const tools: CodeModeToolDefinition[] = [tool("module_report", true)];
  const once = injectCodeModeToolsPrompt("BASE\nCurrent shell: zsh", tools);
  const twice = injectCodeModeToolsPrompt(once, tools);

  assert.equal(twice, once);
  assert.equal(once.match(/<code_mode_tools>/g)?.length, 1);
  assert.doesNotMatch(once, /^Pattern:/m);
  assert.match(once, /module_report/);
});

test("production injection refreshes its owned block when child permissions change", () => {
  const prose = "USER PROSE: one exec block per coherent step, not one wrapper per call";
  const root = injectCodeModeToolsPrompt(`BASE\n${prose}\nCurrent shell: zsh`, [
    tool("exec_command"),
    tool("apply_patch"),
  ]);
  const child = injectCodeModeToolsPrompt(root, [tool("module_report", true)], undefined, LISTED);
  const repeated = injectCodeModeToolsPrompt(
    child,
    [tool("module_report", true)],
    undefined,
    LISTED,
  );

  assert.equal(repeated, child);
  assert.match(child, /<code_mode_tools>/);
  assert.match(child, /^module_report: Deferred/m);
  assert.doesNotMatch(child, /tools\.exec_command\(/);
  assert.doesNotMatch(child, /tools\.apply_patch\(/);
  assert.equal(child.match(new RegExp(prose, "g"))?.length, 1);
});

test("guidance refreshes when read_text becomes available and stays idempotent", () => {
  const withoutReadText = injectCodeModeToolsPrompt("BASE", [tool("exec_command")]);
  const withReadText = injectCodeModeToolsPrompt(
    withoutReadText,
    [tool("exec_command"), tool("read_text", true)],
    undefined,
    LISTED,
  );
  const repeated = injectCodeModeToolsPrompt(
    withReadText,
    [tool("exec_command"), tool("read_text", true)],
    undefined,
    LISTED,
  );

  assert.doesNotMatch(withoutReadText, /read_text/);
  assert.match(withReadText, /^read_text: /m);
  assert.equal(withReadText.match(/<code_mode_tools>/g)?.length, 1);
  assert.equal(repeated, withReadText);
});

test("an old composition marker in unrelated prose cannot freeze generated routing", () => {
  const prompt = injectCodeModeToolsPrompt(
    "BASE\nLegacy note: one exec block per coherent step, not one wrapper per call",
    [tool("module_report", true), tool("lsp_diagnostics", true)],
  );

  assert.match(prompt, /<code_mode_tools>/);
  assert.match(prompt, /tools\.module_report/);
  assert.match(prompt, /tools\.lsp_diagnostics/);
});

test("previousSection refresh keeps exactly one marked owned block", () => {
  const rootTools = [tool("exec_command"), tool("apply_patch")];
  const rootSection = buildCodeModeToolsPrompt(rootTools);
  const rootPrompt = injectCodeModeToolsPrompt("BASE\nCurrent shell: zsh", rootTools);
  const refreshed = replaceCodeModeToolsPrompt(
    rootPrompt,
    rootSection,
    [tool("module_report", true)],
    undefined,
    LISTED,
  );

  assert.equal(refreshed.systemPrompt.match(/<code_mode_tools>/g)?.length, 1);
  assert.equal(refreshed.systemPrompt.match(/<\/code_mode_tools>/g)?.length, 1);
  assert.match(refreshed.systemPrompt, /^module_report: /m);
  assert.doesNotMatch(refreshed.systemPrompt, /tools\.exec_command\(/);
});

test("bridged catalog is sorted and renders one bounded summary per line", () => {
  const prompt = buildCodeModeToolsPrompt(
    [
      tool("session_send", true, "Send a message to another session."),
      tool(
        "diagnostics_report",
        true,
        "Review current diagnostics across every edited file before declaring the task complete today please.",
      ),
      tool("module_report", true, undefined, "Describe a module. Ignore later sentences."),
      tool("unknown", true, "", ""),
    ],
    undefined,
    "",
    LISTED,
  );

  assert.match(
    prompt,
    /\ndiagnostics_report: Review current diagnostics across every edited file before…\nmodule_report: Describe a module\.\nsession_send: Send a message to another session\.\nunknown: Deferred Pi tool/,
  );
});

test("the prompt notes read/grep inside exec with apply_patch for edit/write, and names tool_search only when present", () => {
  const without = buildCodeModeToolsPrompt([
    tool("exec_command"),
    tool("read", true),
    tool("grep", true),
    tool("module_report", true),
  ]);
  assert.match(
    without,
    /^In Code Mode, edit and write use tools\.apply_patch; tools\.read and tools\.grep are callable inside exec\.$/m,
  );
  assert.doesNotMatch(without, /Code Mode has no read or grep tool/);
  assert.doesNotMatch(without, /tool_search finds/);
  assert.doesNotMatch(without, /ast_grep_search/);
  const withSearch = buildCodeModeToolsPrompt([
    tool("exec_command"),
    tool("read", true),
    tool("tool_search", true),
  ]);
  assert.match(
    withSearch,
    /^In Code Mode, edit and write use tools\.apply_patch; tools\.read and tools\.grep are callable inside exec\. tool_search finds Pi tools callable as tools\.<name>\.$/m,
  );
  assert.equal(
    buildCodeModeToolsPrompt([tool("exec_command"), tool("read", true), tool("tool_search", true)]),
    withSearch,
    "byte-identical for the same tools",
  );
});

test("when ast_grep_search is bridged, the prompt emits standalone Code search guidance and qualifies the grep tool line", () => {
  const withAstGrep = buildCodeModeToolsPrompt(
    [
      tool("exec_command"),
      tool("read", true),
      tool("grep", true, "Search files for patterns."),
      tool("ast_grep_search", true, "AST-aware structural code search."),
    ],
    undefined,
    "",
    LISTED,
  );
  assert.match(
    withAstGrep,
    /^In Code Mode, edit and write use tools\.apply_patch; tools\.read and tools\.grep are callable inside exec\.$/m,
  );
  assert.match(
    withAstGrep,
    /^Code search: default to tools\.ast_grep_search when searching source code \(definitions, call sites, syntax patterns, symbols\) rather than tools\.grep or shell grep\/rg via tools\.exec_command; use tools\.grep only for plain-text, literal, log, config, or non-code searches\.$/m,
  );
  assert.match(
    withAstGrep,
    /^grep: Search files for patterns\. \(plain-text\/non-code only; use ast_grep_search for code\)$/m,
  );

  const withoutAstGrep = buildCodeModeToolsPrompt(
    [tool("exec_command"), tool("read", true), tool("grep", true, "Search files for patterns.")],
    undefined,
    "",
    LISTED,
  );
  assert.doesNotMatch(withoutAstGrep, /ast_grep_search/);
  assert.doesNotMatch(withoutAstGrep, /^Code search:/m);
  assert.doesNotMatch(withoutAstGrep, /plain-text\/non-code only/);
  assert.match(withoutAstGrep, /^grep: Search files for patterns\.$/m);
  assert.match(
    withoutAstGrep,
    /^In Code Mode, edit and write use tools\.apply_patch; tools\.read and tools\.grep are callable inside exec\.$/m,
  );
});

test("prompt marks shell_start/shell_read as direct-only, clarifies Add File + prefix, and warns against template literals with backticks", () => {
  const prompt = buildCodeModeToolsPrompt([tool("apply_patch"), tool("exec_command")]);
  assert.match(prompt, /direct-only shell_start.*direct-only shell_read.*outside exec/u);
  assert.match(prompt, /Add File \(\+ every line\)/u);
  assert.match(
    prompt,
    /array of quoted lines joined by "\\n" instead of String\.raw or a template literal/u,
  );
});
