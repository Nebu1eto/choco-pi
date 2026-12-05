import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createDispatchContext,
  resolveDispatchLanguageRoot,
} from "../clients/dispatch/dispatcher.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import treeSitterRunner from "../clients/dispatch/runners/tree-sitter.ts";
import type { Diagnostic, RunnerResult } from "../clients/dispatch/types.ts";

const SAMPLE = [
  "export function risky(input: string) {",
  "  debugger;",
  "  console.log(input);",
  "  eval(input);",
  "  const answer = 42;",
  "  return answer;",
  "}",
  "",
].join("\n");

const PROJECT_RULE = [
  "id: lsp-sub-magic-number",
  "name: Magic number",
  "severity: info",
  "category: style",
  "inline_tier: review",
  "language: typescript",
  'message: "Magic number {{NUM}} near {{MISSING}}"',
  "query: |",
  "  (number) @NUM",
  "metavars:",
  "  - NUM",
  "skip_test_files: true",
  "",
].join("\n");

const MAGIC = [
  "tree-sitter:lsp-sub-magic-number:5",
  "none",
  "Magic number 42 near {{MISSING}}",
  undefined,
  "unknown",
];
const CONSOLE = [
  "tree-sitter:console-statement:3",
  "warning",
  "log — remove debug statements before committing",
  "remove this statement",
  "safety",
];
const DEBUGGER = [
  "tree-sitter:debugger-statement:2",
  "blocking",
  "Debugger statement — remove before committing",
  "remove this statement",
  "safety",
];
const EVAL = [
  "tree-sitter:no-eval:4",
  "blocking",
  "eval() detected — security risk, never use eval",
  "Replace dynamic execution/string interpolation with parameterized or allowlisted operations.",
  "injection",
];

interface RunOptions {
  blockingOnly?: boolean;
  modifiedRanges?: Array<{ start: number; end: number }>;
  contentFact?: string;
}

async function createWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "lsp-sub-tree-sitter-"));
  const ruleDir = path.join(dir, "rules", "tree-sitter-queries", "typescript");
  await mkdir(ruleDir, { recursive: true });
  await writeFile(path.join(ruleDir, "magic.yml"), PROJECT_RULE);
  for (const name of ["sample.ts", "sample.test.ts", "notes.txt"]) {
    await writeFile(path.join(dir, name), SAMPLE);
  }
  return dir;
}

async function runOn(dir: string, name: string, options: RunOptions = {}): Promise<RunnerResult> {
  const filePath = path.join(dir, name);
  const facts = new FactStore();
  const ctx = createDispatchContext(filePath, dir, { getFlag: () => undefined }, facts, {
    languageRoot: await resolveDispatchLanguageRoot(filePath, dir),
    blockingOnly: options.blockingOnly,
    modifiedRanges: options.modifiedRanges,
  });
  if (options.contentFact !== undefined) {
    facts.setFileFact(ctx.filePath, "file.content", options.contentFact);
  }
  return treeSitterRunner.run(ctx);
}

function summarize(diagnostics: Diagnostic[]): unknown[] {
  return diagnostics.map((d) => [d.id, d.semantic, d.message, d.fixSuggestion, d.defectClass]);
}

test("tree-sitter runner reports bundled and project queries with suggestions and defect classes", async (t) => {
  const dir = await createWorkspace();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await runOn(dir, "sample.ts");
  assert.equal(first.status, "failed");
  assert.equal(first.semantic, "blocking");
  assert.deepEqual(summarize(first.diagnostics), [MAGIC, CONSOLE, DEBUGGER, EVAL]);
  const debuggerDiagnostic = first.diagnostics.find((d) => d.rule === "debugger-statement");
  assert.equal(debuggerDiagnostic?.fixKind, "suggestion");
  assert.equal(debuggerDiagnostic?.fixable, true);
  assert.equal(debuggerDiagnostic?.line, 2);

  const cached = await runOn(dir, "sample.ts");
  assert.deepEqual(summarize(cached.diagnostics), summarize(first.diagnostics));
});

test("tree-sitter runner keeps blocking-only runs to modified blocking lines and skips review queries", async (t) => {
  const dir = await createWorkspace();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const result = await runOn(dir, "sample.ts", {
    blockingOnly: true,
    modifiedRanges: [{ start: 4, end: 4 }],
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(summarize(result.diagnostics), [CONSOLE, EVAL]);
});

test("tree-sitter runner honours skip_test_files, unsupported extensions, and content facts", async (t) => {
  const dir = await createWorkspace();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const testFile = await runOn(dir, "sample.test.ts");
  assert.deepEqual(summarize(testFile.diagnostics), [CONSOLE, DEBUGGER, EVAL]);

  assert.deepEqual(await runOn(dir, "notes.txt"), {
    status: "skipped",
    diagnostics: [],
    semantic: "none",
  });

  const overridden = await runOn(dir, "sample.ts", { contentFact: "export const value = 7;\n" });
  assert.equal(overridden.status, "succeeded");
  assert.equal(overridden.semantic, "warning");
  assert.deepEqual(summarize(overridden.diagnostics), [
    [
      "tree-sitter:lsp-sub-magic-number:1",
      "none",
      "Magic number 7 near {{MISSING}}",
      undefined,
      "unknown",
    ],
  ]);
});
