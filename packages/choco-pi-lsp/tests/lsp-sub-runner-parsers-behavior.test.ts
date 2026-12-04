import assert from "node:assert/strict";
import test from "node:test";
import { parseElixirOutput } from "../clients/dispatch/runners/elixir-check.ts";
import { parseHelmLintOutput } from "../clients/dispatch/runners/helm-lint.ts";
import { parseClippyOutput } from "../clients/dispatch/runners/rust-clippy.ts";
import { parseSpotbugsXml } from "../clients/dispatch/runners/spotbugs.ts";
import { parseTerragruntOutput } from "../clients/dispatch/runners/terragrunt.ts";
import { classifyProbeFailure } from "../clients/dispatch/runners/utils/availability-policy.ts";
import {
  expectedClippy,
  expectedClippyWithoutCargoDir,
  expectedElixir,
  expectedHelmLint,
  expectedProbeClassifications,
  expectedSpotbugs,
  expectedTerragruntArray,
  expectedTerragruntInvalidFiles,
} from "./lsp-sub-runner-parsers-behavior.expected.ts";

const elixirOutput = [
  "** (CompileError) lib/foo.ex:12:5: undefined function bar/0",
  "** (SyntaxError) lib/other.ex:3: unexpected token",
  "** (TokenMissingError) lib/foo.ex:40: missing terminator",
  'warning: variable "x" is unused',
  "  │",
  " 3 │   x = 1",
  "  │   ~",
  "  │",
  "  └─ lib/foo.ex:3:3: Foo.run/0",
  "",
  'error: undefined variable "y"',
  "  lib/foo.ex:7:",
  "",
  "warning: elsewhere",
  "  └─ lib/other.ex:9: Other.f/0",
  "warning: no location here",
  "error: header followed by header",
  "warning: trailing location",
  "    lib/foo.ex:20:",
  "warning: snippet wins over trailing location",
  "  lib/foo.ex:30:",
  "  └─ lib/other.ex:31:2",
  "error: located at end",
  "  └─ lib/foo.ex:50",
  "x".repeat(2001),
].join("\n");

const clippyOutput = [
  JSON.stringify({ reason: "compiler-artifact" }),
  "not json",
  JSON.stringify({
    reason: "compiler-message",
    message: {
      code: { code: "clippy::needless_return" },
      message: "unneeded return statement",
      level: "warning",
      spans: [
        { file_name: "src/lib.rs", line_start: 4, column_start: 5 },
        {
          file_name: "src/lib.rs",
          line_start: 4,
          column_start: 5,
          suggested_replacement: "x",
          suggestion_applicability: "MachineApplicable",
        },
      ],
    },
  }),
  JSON.stringify({
    reason: "compiler-message",
    message: {
      message: "mismatched types",
      level: "error",
      spans: [{ file: "/abs/main.rs", line_start: 0 }],
    },
  }),
  JSON.stringify({
    reason: "compiler-message",
    message: { message: "no spans", level: "warning" },
  }),
  JSON.stringify({ reason: "compiler-message", message: null }),
  JSON.stringify({
    reason: "compiler-message",
    message: { code: null, level: "note", spans: [{ line_start: 2, column_start: 0 }] },
  }),
].join("\n");

const spotbugsXml = [
  "<BugCollection>",
  '<BugInstance type="SQL_INJECTION" priority="1" category="SECURITY">',
  "<ShortMessage>SQL &amp; injection</ShortMessage>",
  "<LongMessage>Query built from &lt;input&gt;. Use prepared statements. More text.</LongMessage>",
  '<SourceLine sourcepath="com/a/Other.java" start="5"/>',
  '<SourceLine sourcepath="com/a/Main.java" sourcefile="Main.java" start="42" primary="true"/>',
  "</BugInstance>",
  '<BugInstance type="NO_SOURCE" priority="2"><ShortMessage>none</ShortMessage></BugInstance>',
  '<BugInstance priority="3" category="STYLE">',
  '<SourceLine sourcefile="Util.java" start="x"/>',
  "</BugInstance>",
  '<BugInstance type="DM_DEFAULT" category="PERFORMANCE">',
  "<LongMessage>Only a long message</LongMessage>",
  '<SourceLine start="7"/>',
  '<SourceLine sourcepath="" sourcefile="Fallback.java" start="9"/>',
  "</BugInstance>",
  "</BugCollection>",
].join("\n");

const terragruntArray = JSON.stringify([
  {
    severity: "error",
    summary: "Unsupported argument",
    range: { filename: "terragrunt.hcl", start: { line: 3, column: 2 } },
  },
  { severity: 1, detail: "only detail", range: { filename: "other/terragrunt.hcl" } },
  { severity: 2 },
  { severity: "Warning", summary: "Deprecated", range: { start: { line: 8 } } },
]);

const terragruntInvalidFiles = JSON.stringify({
  invalid_files: [{ diagnostics: [{ severity: "ERROR", summary: "Bad block!" }] }, {}],
});

const helmLintOutput = [
  "==> Linting ./chart",
  "[INFO] Chart.yaml: icon is recommended",
  "[WARNING] templates/deployment.yaml:12: object name does not conform",
  "    continuation detail",
  "[ERROR] templates/svc.yaml: unable to parse YAML",
  "\tsecond detail",
  "[ERROR] ../outside.yaml:3: escapes chart",
  "",
  "1 chart(s) linted, 1 chart(s) failed",
].join("\n");

test("elixir compiler output keeps syntax, snippet, and trailing-location diagnostics for the target file", () => {
  assert.deepEqual(parseElixirOutput(elixirOutput, "lib/foo.ex", "/proj"), expectedElixir);
});

test("clippy JSON lines resolve span files against the cargo dir and surface machine-applicable fixes", () => {
  assert.deepEqual(
    parseClippyOutput(clippyOutput, "/proj/src/fallback.rs", "/proj/crate"),
    expectedClippy,
  );
  assert.deepEqual(
    parseClippyOutput(clippyOutput, "/proj/src/fallback.rs"),
    expectedClippyWithoutCargoDir,
  );
});

test("spotbugs XML prefers the primary source line and decodes message entities", () => {
  assert.deepEqual(parseSpotbugsXml(spotbugsXml), expectedSpotbugs);
});

test("terragrunt hclvalidate output filters to the unit file in both report shapes", () => {
  const absPath = "/proj/unit/terragrunt.hcl";
  assert.deepEqual(
    parseTerragruntOutput(terragruntArray, "unit/terragrunt.hcl", absPath),
    expectedTerragruntArray,
  );
  assert.deepEqual(
    parseTerragruntOutput(terragruntInvalidFiles, "unit/terragrunt.hcl", absPath),
    expectedTerragruntInvalidFiles,
  );
  assert.deepEqual(
    [
      parseTerragruntOutput("", "a"),
      parseTerragruntOutput("{", "a"),
      parseTerragruntOutput("42", "a"),
    ],
    [[], [], []],
  );
});

test("helm lint output maps levels, chart-relative locations, and continuation lines", () => {
  assert.deepEqual(parseHelmLintOutput(helmLintOutput, "/proj/chart"), expectedHelmLint);
});

test("probe failure classification separates missing, transient, and rejected outcomes", () => {
  const classified = [
    classifyProbeFailure(
      { spawnFailure: { kind: "tool-not-found" }, failure: "timeout" },
      { command: "x" },
    ),
    classifyProbeFailure({ failure: "signal" }, { hostStallMs: 100000 }),
    classifyProbeFailure({ spawnFailure: { kind: "killed" } }),
    classifyProbeFailure({ error: Object.assign(new Error("busy"), { code: "EBUSY" }) }),
    classifyProbeFailure({ status: 2 }),
    classifyProbeFailure({ status: 127 }, { unclassifiedFailureOutcome: "missing" }),
    classifyProbeFailure({ status: 1 }, { unclassifiedFailureOutcome: "transient" }),
  ];
  assert.deepEqual(classified, expectedProbeClassifications);
});
