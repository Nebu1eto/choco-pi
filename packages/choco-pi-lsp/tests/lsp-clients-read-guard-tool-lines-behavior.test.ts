import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getTouchedLinesForGuard, relocateEditRange } from "../clients/read-guard-tool-lines.ts";

const SAMPLE = [
  'import { a } from "./a";',
  "function alpha() {",
  "\treturn 1;",
  "}",
  "const label = 'hello';",
  "const repeated = 1;",
  "const repeated = 1;",
  "function beta() {",
  "  return alpha() + 2;",
  "}",
  "",
].join("\n");

interface EditEntry {
  oldText?: string;
  newText?: string;
  originalIndex?: number;
}

async function withSample(
  run: (filePath: string, root: string) => Promise<void> | void,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-read-guard-lines-"));
  try {
    const filePath = path.join(root, "sample.ts");
    await writeFile(filePath, SAMPLE);
    await run(filePath, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function guardEdits(filePath: string, edits: EditEntry[]) {
  return getTouchedLinesForGuard(
    { toolName: "edit", input: { path: filePath, edits } },
    filePath,
    "session",
    "corr",
  );
}

function replacing(oldText: string): EditEntry {
  return { oldText, newText: "X" };
}

const RETRYABLE = "🔄 RETRYABLE — Edit target not found";

test("unique oldText edits resolve to touched lines and ranges", async () => {
  await withSample(async (filePath) => {
    const single = await guardEdits(filePath, [replacing("const label = 'hello';")]);
    assert.deepEqual(single.touchedLines, [5, 5]);
    assert.equal(single.editRanges, undefined);
    assert.equal(single.contentMatchValidated, true);
    assert.equal(single.editBatchSummary?.terminalStatus, "success");
    const pair = await guardEdits(filePath, [
      replacing("const label = 'hello';"),
      replacing("function beta() {"),
    ]);
    assert.deepEqual(pair.touchedLines, [5, 8]);
    assert.deepEqual(pair.editRanges, [
      [5, 5],
      [8, 8],
    ]);
    const reindented = await guardEdits(filePath, [
      replacing("function alpha() {\n    return 1;\n}"),
    ]);
    assert.deepEqual(reindented.touchedLines, [2, 4]);
  });
});

test("missing oldText explains the likely cause and escalates on repeats", async () => {
  await withSample(async (filePath) => {
    const missing = await guardEdits(filePath, [replacing("totally missing text here")]);
    assert.equal(
      missing.preflightError,
      `${RETRYABLE}\n\nedits[0].oldText ("totally missing text here") was not found in the current file content. This text does not appear anywhere in the file, even ignoring indentation differences — the file has likely changed significantly. Re-read the relevant section before retrying.`,
    );
    assert.equal(missing.touchedLines, undefined);
    assert.deepEqual(missing.editBatchSummary?.rejectedReasons, [
      { index: 0, code: "oldtext_not_found" },
    ]);

    const drifted = "function beta() {\n  return 99;\n}";
    const firstDrift = await guardEdits(filePath, [replacing(drifted)]);
    assert.equal(
      firstDrift.preflightError,
      `${RETRYABLE}\n\nedits[0].oldText ("function beta() {↵  return 99;↵}") was not found in the current file content. The first line of your oldText appears near line 8 but the rest doesn't match. The file has likely changed since your last read — this is a content-drift issue, not indentation. Re-read \`offset=6 limit=20\` and rebuild oldText from the verbatim file content.\n\nDid you mean one of these current lines?\n         8 │ function beta() {`,
    );
    const secondDrift = await guardEdits(filePath, [replacing(drifted)]);
    assert.ok(
      secondDrift.preflightError?.startsWith(
        "🛑 RE-READ REQUIRED — You have submitted this oldText before",
      ),
    );
    assert.ok(
      secondDrift.preflightError?.includes(
        "This is attempt #2 — the first line of your oldText appears near line 8",
      ),
    );
  });
});

test("quote-style and duplicate mismatches get targeted guidance", async () => {
  await withSample(async (filePath) => {
    const quoted = await guardEdits(filePath, [replacing('const label = "hello";')]);
    assert.equal(
      quoted.preflightError,
      `${RETRYABLE}\n\nedits[0].oldText ("const label = "hello";") was not found in the current file content. The file uses a different quote style — your oldText has double quotes but the file has single quotes. Fix the quote style in both oldText and newText before retrying.`,
    );
    const duplicate = await guardEdits(filePath, [replacing("const repeated = 1;")]);
    assert.equal(
      duplicate.preflightError,
      [
        RETRYABLE,
        "",
        'edits[0].oldText ("const repeated = 1;") appears 2 times:',
        "  • Line 6:",
        "         5 │ const label = 'hello';",
        "         6 │ const repeated = 1;  ← match",
        "         7 │ const repeated = 1;",
        "  • Line 7:",
        "         6 │ const repeated = 1;",
        "         7 │ const repeated = 1;  ← match",
        "         8 │ function beta() {",
        "Pick the location you want and extend your oldText with the unique line above or below it (shown as context).",
      ].join("\n"),
    );
    assert.deepEqual(duplicate.editBatchSummary?.rejectedReasons, [
      { index: 0, code: "oldtext_duplicate" },
    ]);
  });
});

test("a partly resolvable batch reports which edits can still apply", async () => {
  await withSample(async (filePath) => {
    const mixed = await guardEdits(filePath, [
      replacing("const label = 'hello';"),
      replacing("nope nope nope"),
      { oldText: "function beta() {", newText: "y", originalIndex: 7 },
    ]);
    assert.deepEqual(mixed.partiallyApplicable, [
      { oldText: "const label = 'hello';", newText: "X", originalIndex: 0 },
      { oldText: "function beta() {", newText: "y", originalIndex: 2 },
    ]);
    assert.ok(
      mixed.preflightError?.endsWith(
        "\n\nedits[0], edits[2] were applied — do NOT re-submit them.",
      ),
    );
    assert.deepEqual(mixed.editBatchSummary?.resolvedIndexes, [0, 2]);
    assert.equal(mixed.editBatchSummary?.terminalStatus, "blocked");
  });
});

test("batches without oldText or without a readable file are blocked without errors", async () => {
  await withSample(async (filePath, root) => {
    const empty = await guardEdits(filePath, [{ oldText: "" }, { newText: "x" }]);
    assert.equal(empty.touchedLines, undefined);
    assert.equal(empty.preflightError, undefined);
    assert.equal(empty.editBatchSummary?.terminalStatus, "blocked");
    const absent = await guardEdits(path.join(root, "absent.ts"), [
      replacing("a"),
      { oldText: "b", originalIndex: 4 },
    ]);
    assert.equal(absent.preflightError, undefined);
    assert.deepEqual(absent.editBatchSummary?.rejectedReasons, [
      { index: 0, code: "preflight_blocked" },
      { index: 1, code: "preflight_blocked" },
    ]);
  });
});

test("large batches cap the recorded indexes at 100", async () => {
  await withSample(async (_filePath, root) => {
    const bigFile = path.join(root, "big.ts");
    await writeFile(
      bigFile,
      Array.from({ length: 120 }, (_, i) => `const value${i} = ${i};`).join("\n"),
    );
    const edits = Array.from({ length: 105 }, (_, i) => replacing(`const value${i} = ${i};`));
    const result = await guardEdits(bigFile, edits);
    assert.deepEqual(result.touchedLines, [1, 105]);
    assert.equal(result.editRanges?.length, 105);
    assert.equal(result.editBatchSummary?.requestedCount, 100);
    assert.equal(result.editBatchSummary?.resolvedTotal, 105);
    assert.equal(result.editBatchSummary?.indexesTruncated, true);
  });
});

test("relocateEditRange shifts only ranges that match the original span", () => {
  const oldRangeInput = { oldRange: { start: { line: 3 }, end: { line: 5 } } };
  assert.equal(relocateEditRange(oldRangeInput, [3, 5], [7, 9]), true);
  assert.deepEqual(oldRangeInput, { oldRange: { start: { line: 7 }, end: { line: 9 } } });
  assert.equal(
    relocateEditRange({ oldRange: { start: { line: 3 }, end: { line: 5 } } }, [3, 6], [7, 9]),
    false,
  );
  const editsInput = {
    edits: [
      { range: { start: { line: 3 }, end: { line: 5 } } },
      { range: { start: { line: 3 } } },
      { range: { start: { line: 4 } } },
      {},
    ],
  };
  assert.equal(relocateEditRange(editsInput, [3, 5], [10, 12]), true);
  assert.deepEqual(editsInput.edits, [
    { range: { start: { line: 10 }, end: { line: 12 } } },
    { range: { start: { line: 3 } } },
    { range: { start: { line: 4 } } },
    {},
  ]);
  const startOnly = { edits: [{ range: { start: { line: 3 } } }] };
  assert.equal(relocateEditRange(startOnly, [3, 3], [5, 5]), true);
  assert.deepEqual(startOnly.edits, [{ range: { start: { line: 5 } } }]);
  assert.equal(
    relocateEditRange({ oldRange: { start: { line: "3" }, end: { line: 5 } } }, [3, 5], [7, 9]),
    false,
  );
  assert.equal(relocateEditRange(null, [1, 1], [2, 2]), false);
  assert.equal(
    relocateEditRange({ oldRange: { start: { line: 1 }, end: { line: 1 } } }, [1, 1], [1, 1]),
    false,
  );
});
