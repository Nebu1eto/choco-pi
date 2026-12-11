import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { isJsonObject } from "../src/adapter/runtime-values.ts";
import {
  matchToolName,
  TOOL_NAME_KEY_SOURCE,
  toolNameKey,
} from "../src/tools/code-mode/tool-name-key.ts";
import { unavailableToolsGuardPreamble } from "../src/tools/code-mode/tools-namespace.ts";
import { isString } from "../src/value-guards.ts";

function runCell(source: string, cellTools: Record<string, () => string>): string {
  let emitted = "";
  runInNewContext(source, {
    tools: cellTools,
    text(value: string) {
      emitted = value;
    },
  });
  return emitted;
}

function thrownMessage(run: () => void): string {
  try {
    run();
  } catch (error) {
    return isJsonObject(error) && isString(error.message) ? error.message : String(error);
  }
  return assert.fail("expected the cell to throw");
}

test("the in-cell name key matches the host name key", () => {
  for (const name of ["Bash", "MCP__Docs__search", "read-file", "a$b", "ÉTÉ_x"]) {
    assert.equal(
      runInNewContext(`(${TOOL_NAME_KEY_SOURCE})(${JSON.stringify(name)})`),
      toolNameKey(name),
    );
  }
});

test("matchToolName prefers the exact name and reports ambiguity", () => {
  assert.deepEqual(matchToolName("bash", ["bash", "Bash"]), { kind: "exact", name: "bash" });
  assert.deepEqual(matchToolName("BASH", ["bash", "read"]), { kind: "alias", name: "bash" });
  assert.equal(matchToolName("ReadFile", ["read_file", "readFile"]).kind, "ambiguous");
  assert.deepEqual(matchToolName("__", ["_"]), { kind: "none" });
});

test("a unique case or punctuation variant calls the one tool it names", () => {
  const names = ["bash", "mcp__docs__search"];
  const source = `${unavailableToolsGuardPreamble(names)}text([tools.Bash(), tools.MCP__Docs__search()].join(","));`;
  assert.equal(
    runCell(source, { bash: () => "bash", mcp__docs__search: () => "docs" }),
    "bash,docs",
  );
});

test("the exact name wins over a case variant of another tool", () => {
  const source = `${unavailableToolsGuardPreamble(["Bash", "bash"])}text(tools.Bash());`;
  assert.equal(runCell(source, { Bash: () => "upper", bash: () => "lower" }), "upper");
});

test("an ambiguous variant fails with its close matches", () => {
  const source = `${unavailableToolsGuardPreamble(["read_file", "readFile"])}tools.READFILE();`;
  const message = thrownMessage(() =>
    runCell(source, { read_file: () => "a", readFile: () => "b" }),
  );
  assert.match(message, /\[unavailable_tool\]: tools\.READFILE is ambiguous/);
  assert.match(message, /Close matches: (read_file, readFile|readFile, read_file)\./);
});

test("a variant of a direct-only tool stays direct-only", () => {
  const source = `${unavailableToolsGuardPreamble(["exec_command"], ["get_subagent_result"], ["get_subagent_result"])}tools.Get_Subagent_Result();`;
  const message = thrownMessage(() => runCell(source, { exec_command: () => "x" }));
  assert.equal(
    message,
    "Code mode tool error [unavailable_tool]: tools.get_subagent_result is direct-only; call it natively outside exec.",
  );
});

test("a variant matching a cell tool and a direct-only tool is ambiguous, not a call", () => {
  const source = `${unavailableToolsGuardPreamble(["subagent_tree"], ["Subagent_Tree"], ["Subagent_Tree"])}tools.SUBAGENTTREE();`;
  const message = thrownMessage(() => runCell(source, { subagent_tree: () => "x" }));
  assert.match(message, /is ambiguous/);
});
