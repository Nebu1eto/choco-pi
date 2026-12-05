import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadGuard, type ReadGuard, type ReadRecord } from "../clients/read-guard.ts";

const LINES = Array.from(
  { length: 40 },
  (_, i) => `line ${String(i + 1).padStart(2, "0")} = ${String(i * 7).padStart(3, "0")}`,
);
const PAST = new Date("2020-01-01T00:00:00Z");
const READ_AT = 1_700_000_000_000;

function text(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

async function withFiles(
  run: (write: (name: string, lines: string[]) => Promise<string>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-read-guard-"));
  const write = async (name: string, lines: string[]) => {
    const filePath = path.join(root, name);
    await writeFile(filePath, text(lines));
    await utimes(filePath, PAST, PAST);
    return filePath;
  };
  try {
    await run(write);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function readRange(
  guard: ReadGuard,
  filePath: string,
  offset: number,
  limit: number,
  extra: Partial<ReadRecord> = {},
): Promise<void> {
  return guard.recordReadAsync({
    filePath,
    requestedOffset: offset,
    requestedLimit: limit,
    effectiveOffset: offset,
    effectiveLimit: limit,
    expandedByLsp: false,
    turnIndex: 1,
    writeIndex: 0,
    timestamp: READ_AT,
    ...extra,
  });
}

async function guardWithStaleRead(
  filePath: string,
  newLines: string[],
  timestamp = READ_AT,
): Promise<ReadGuard> {
  const reader = createReadGuard(`reader-${path.basename(filePath)}`);
  await readRange(reader, filePath, 1, 20);
  const record = reader.exportState().reads[0]?.[1][0];
  assert.ok(record);
  await writeFile(filePath, text(newLines));
  const guard = createReadGuard(`stale-${path.basename(filePath)}`);
  await guard.recordReadAsync({ ...record, timestamp });
  return guard;
}

function unreadMessage(filePath: string): string {
  return `🔄 RETRYABLE — Edit without read\n\nYou are trying to edit \`${filePath}\` but have not read it in this conversation.\n\nRead the file first, then retry the edit: \`read path="${filePath}"\``;
}

test("edits to unread files are blocked unless exempted or authored this session", async () => {
  await withFiles(async (write) => {
    const source = await write("a.ts", LINES);
    const notes = await write("notes.txt", ["x"]);
    const doc = await write("doc.md", ["x"]);
    const authored = await write("w.ts", ["a", "b"]);
    const guard = createReadGuard("unread");
    assert.deepEqual(await guard.checkEdit(source, [1, 2]), {
      action: "block",
      reason: unreadMessage(source),
      details: undefined,
    });
    assert.deepEqual(await guard.checkEdit(notes, [1, 1]), { action: "allow" });
    assert.deepEqual(await guard.checkEdit(doc, [1, 1]), {
      action: "warn",
      reason: unreadMessage(doc),
      details: undefined,
    });
    guard.addExemption(source);
    assert.deepEqual(await guard.checkEdit(source, [1, 2]), { action: "allow" });
    assert.equal((await guard.checkEdit(source, [1, 2])).action, "block");
    await guard.recordWrittenAsync(authored);
    assert.deepEqual(await guard.checkEdit(authored, [1, 1]), { action: "allow" });
    const lenient = createReadGuard("lenient", {
      mode: "warn",
      exemptions: [{ pattern: "*.gen.ts", mode: "warn" }],
    });
    assert.equal((await lenient.checkEdit(source, [1, 2])).action, "warn");
  });
});

test("edits must stay inside a read range, its context lines, or a read symbol", async () => {
  await withFiles(async (write) => {
    const source = await write("a.ts", LINES);
    const guard = createReadGuard("coverage");
    await readRange(guard, source, 1, 10);
    assert.deepEqual(await guard.checkEdit(source), { action: "allow" });
    assert.deepEqual(await guard.checkEdit(source, [11, 13]), { action: "allow" });
    const outside = await guard.checkEdit(source, [20, 22]);
    assert.deepEqual(outside, {
      action: "block",
      reason: `🔄 RETRYABLE — Edit outside read range\n\nYou read \`${source}\` lines 1-10, but your edit touches lines 20-22.\n\nRead the relevant section first, then retry the edit:\n  \`read path="${source}" offset=15 limit=12\``,
      details: { editRange: [20, 22], readRanges: [{ start: 1, end: 10 }], symbolRanges: [] },
    });
    assert.equal(
      (await guard.checkEdit(source, [20, 22], undefined, { oldTextResolved: true })).action,
      "warn",
    );
    assert.equal(
      (
        await guard.checkEdit(
          source,
          [2, 22],
          [
            [2, 3],
            [20, 22],
          ],
        )
      ).action,
      "block",
    );
    await guard.recordSymbolReadAsync(
      source,
      { name: "fn", kind: "function", startLine: 25, endLine: 35 },
      1,
      1,
    );
    assert.deepEqual(
      await guard.checkEdit(
        source,
        [2, 30],
        [
          [2, 3],
          [26, 30],
        ],
      ),
      { action: "allow" },
    );
    const pastSymbol = await guard.checkEdit(source, [38, 39]);
    assert.ok(
      pastSymbol.reason?.includes("lines 25-35 (function `fn`), but your edit touches lines 38-39"),
    );
    assert.deepEqual(pastSymbol.details?.symbolRanges, [{ name: "fn", start: 25, end: 35 }]);
  });
});

test("stale snapshots block with a relocation hint when the read content moved", async () => {
  await withFiles(async (write) => {
    const source = await write("s1.ts", LINES);
    const guard = await guardWithStaleRead(source, [...LINES.slice(2), ...LINES.slice(0, 2)]);
    const moved = await guard.checkEdit(source, [3, 6]);
    assert.equal(moved.action, "block");
    assert.deepEqual(moved.relocation, { from: [3, 6], to: [1, 4] });
    assert.deepEqual(moved.details?.snapshot, {
      status: "mismatch",
      mismatchedLines: [3, 4, 5, 6],
      missingLines: [],
    });
    assert.ok(
      moved.reason?.includes(
        "📍 The content you read at lines 3-6 now appears unchanged at lines 1-4",
      ),
    );
    assert.deepEqual(
      await guard.checkEdit(source, [3, 6], undefined, { skipSnapshotCheck: true }),
      {
        action: "allow",
      },
    );
    assert.equal((await guard.checkEdit(source, [3, 3])).relocation, undefined);
    const multi = await guard.checkEdit(
      source,
      [3, 12],
      [
        [3, 6],
        [10, 12],
      ],
    );
    assert.equal(multi.relocation, undefined);
    assert.deepEqual(multi.details?.relocation, { from: [3, 6], to: [1, 4] });
  });
});

test("modified files block until re-read unless the edited lines are unchanged", async () => {
  await withFiles(async (write) => {
    const bound = await write("d.ts", LINES);
    const guard = createReadGuard("modified");
    await readRange(guard, bound, 1, 20, {
      contentBinding: { hash: "deadbeef", fullFile: true, offset: 1, limit: 40 },
    });
    const mismatch = await guard.checkEdit(bound, [2, 3]);
    assert.equal(mismatch.action, "block");
    assert.ok(
      mismatch.reason?.includes("The file content no longer matches the bridge-recorded read."),
    );

    const tail = await write("c.ts", LINES);
    await readRange(guard, tail, 1, 20);
    await writeFile(tail, text([...LINES.slice(0, 30), "changed tail", ...LINES.slice(31)]));
    const future = new Date(Date.now() + 5000);
    await utimes(tail, future, future);
    assert.deepEqual(await guard.checkEdit(tail, [3, 6]), { action: "allow" });
    assert.deepEqual(await guard.checkEdit(tail), { action: "allow" });

    const shifted = await write("h.ts", LINES);
    await readRange(guard, shifted, 1, 20);
    await writeFile(shifted, text(["shifted", ...LINES]));
    await utimes(shifted, future, future);
    const modified = await guard.checkEdit(shifted, [5, 6]);
    assert.equal(modified.action, "block");
    assert.ok(modified.reason?.includes("The file has been modified on disk since then"));
  });
});

test("a recent own edit downgrades a stale range block to a warning", async () => {
  await withFiles(async (write) => {
    const source = await write("f.ts", LINES);
    const guard = createReadGuard("own-edit");
    await readRange(guard, source, 1, 20, { timestamp: Date.now() - 1000 });
    assert.deepEqual(await guard.checkEdit(source, [2, 3]), { action: "allow" });
    await writeFile(source, text(["zz", ...LINES.slice(1)]));
    const future = new Date(Date.now() + 5000);
    await utimes(source, future, future);
    const stale = await guard.checkEdit(source, [1, 2]);
    assert.equal(stale.action, "warn");
    assert.deepEqual(stale.details?.snapshot, {
      status: "mismatch",
      mismatchedLines: [1],
      missingLines: [],
    });
    assert.deepEqual(await guard.checkEdit(source, [5, 6]), { action: "allow" });
    const summary = guard.getSummary();
    assert.equal(summary.totalEdits, 3);
    assert.equal(summary.totalBlocks, 0);
  });
});

test("importStateAsync stores no reads once its owner is no longer current", async () => {
  await withFiles(async (write) => {
    const source = await write("g.ts", LINES);
    const reader = createReadGuard("import-source");
    await reader.recordReadAsync({
      filePath: source,
      requestedOffset: 1,
      requestedLimit: 20,
      effectiveOffset: 1,
      effectiveLimit: 20,
      expandedByLsp: false,
      turnIndex: 1,
      writeIndex: 0,
      timestamp: READ_AT,
    });
    const persisted = reader.exportState();

    const stale = createReadGuard("import-stale");
    assert.deepEqual(await stale.importStateAsync(persisted, () => false), {
      imported: 0,
      dropped: 0,
    });
    assert.deepEqual(stale.exportState().reads, []);

    const current = createReadGuard("import-current");
    const imported = await current.importStateAsync(persisted, () => true);
    assert.equal(imported.imported, 1);
    assert.equal(current.exportState().reads.length, 1);
  });
});
