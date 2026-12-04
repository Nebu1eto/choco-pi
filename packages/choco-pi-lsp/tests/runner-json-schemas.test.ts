import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { parseBiomeJson } from "../clients/dispatch/runners/biome-check.ts";
import { parseCredoJson } from "../clients/dispatch/runners/credo.ts";

test("a Biome diagnostic without location source or end is reported", () => {
  const raw = JSON.stringify({
    diagnostics: [
      {
        severity: "error",
        category: "lint/suspicious/noDoubleEquals",
        message: "Use === instead of ==",
        location: { start: { line: 3, column: 7 } },
      },
    ],
  });
  const result = parseBiomeJson(raw, "/repo/a.ts");
  assert.equal(result.parseError, undefined);
  assert.deepEqual(
    result.diagnostics.map((d) => [d.rule, d.line, d.column, d.severity]),
    [["lint/suspicious/noDoubleEquals", 3, 7, "error"]],
  );
});

test("a Biome diagnostic without a start position is a parse failure", () => {
  const raw = JSON.stringify({
    diagnostics: [{ severity: "error", category: "lint/x", message: "m", location: {} }],
  });
  assert.notEqual(parseBiomeJson(raw, "/repo/a.ts").parseError, undefined);
});

test("a Credo issue without filename, column or category falls back to the checked file", () => {
  const raw = JSON.stringify({
    issues: [
      { line_no: 4, message: "Pipe chain", check: "Credo.Check.Refactor.PipeChain", priority: 12 },
      {
        filename: null,
        line_no: 9,
        column: null,
        message: "IO.inspect",
        check: "Credo.Check.Warning.IoInspect",
        priority: 5,
      },
    ],
  });
  const diagnostics = parseCredoJson(raw, "/repo/lib/a.ex", "/repo");
  assert.deepEqual(
    diagnostics?.map((d) => [d.filePath, d.line, d.column, d.severity]),
    [
      ["/repo/lib/a.ex", 4, 1, "warning"],
      ["/repo/lib/a.ex", 9, 1, "error"],
    ],
  );
});

test("a Credo issue with a relative filename resolves against cwd", () => {
  const raw = JSON.stringify({
    issues: [
      {
        filename: "lib/b.ex",
        line_no: 2,
        column: 3,
        message: "m",
        category: "warning",
        check: "C",
        priority: 1,
      },
    ],
  });
  assert.equal(
    parseCredoJson(raw, "/repo/lib/a.ex", "/repo")?.[0]?.filePath,
    path.resolve("/repo", "lib/b.ex"),
  );
});

test("unparsable Credo output is distinct from a clean run", () => {
  assert.equal(parseCredoJson("Compiling 3 files (.ex)", "/repo/lib/a.ex", "/repo"), undefined);
  assert.equal(
    parseCredoJson(JSON.stringify({ issues: "none" }), "/repo/lib/a.ex", "/repo"),
    undefined,
  );
  assert.deepEqual(parseCredoJson(JSON.stringify({ issues: [] }), "/repo/lib/a.ex", "/repo"), []);
});
