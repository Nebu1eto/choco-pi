import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { arr, compile, obj, opt, unknown } from "@earendil-works/pi-schema";
import {
  type ProjectSnapshot,
  getSnapshotBodyReadCountForTests,
  getProjectSnapshotPathsAsync,
  resetSnapshotBodyReadCountForTests,
  saveProjectSnapshotAsync,
  waitForProjectSnapshotPersistsForTests,
} from "../clients/project-snapshot.ts";
import { flushWordIndexPersistsForTests, scheduleWordIndexPersist } from "../clients/word-index.ts";
import {
  deserializeWordIndex,
  serializeWordIndex,
  type SerializedWordIndex,
  type WordIndex,
} from "../clients/word-index-codec.ts";
import { PathKeyedMap } from "../clients/path-keyed-map.ts";
import { elapsedMs } from "./timing-support.ts";

const isWordSnapshot = compile(
  obj(
    {
      cachedExports: arr(unknown()),
      wordIndex: opt(obj({ docLengths: arr(unknown()) }, { open: true })),
    },
    { open: true },
  ),
).check;

function realisticIndex(fileCount = 1_000, tokenCount = 8_000): WordIndex {
  const files = Array.from({ length: fileCount }, (_, index) => `/repo/src/file-${index}.ts`);
  const docLengths = new PathKeyedMap<number>((value) => value);
  const fileMtimes = new PathKeyedMap<number>((value) => value);
  const fileSizes = new PathKeyedMap<number>((value) => value);
  const forward = new PathKeyedMap<Map<string, number>>((value) => value);
  for (const [index, file] of files.entries()) {
    docLengths.set(file, 24);
    fileMtimes.set(file, 1_700_000_000_000 + index);
    fileSizes.set(file, 1_024 + index);
    forward.set(file, new Map([[`token${index % tokenCount}`, 1]]));
  }
  return {
    postings: new Map(
      Array.from({ length: tokenCount }, (_, token) => [
        `token${token}`,
        Array.from({ length: 12 }, (__, hit) => ({
          file: files[(token * 13 + hit) % files.length],
          line: hit + 1,
        })),
      ]),
    ),
    docLengths,
    totalTokens: tokenCount * 12,
    docCount: fileCount,
    truncated: false,
    forward,
    fileMtimes,
    fileSizes,
  };
}

test("round-trips word-index semantics", () => {
  const serialized = serializeWordIndex(realisticIndex(20, 80));
  const hydrated = deserializeWordIndex(serialized);
  assert.ok(hydrated);
  assert.deepEqual(serializeWordIndex(hydrated), serialized);
});

test("returns the rebuild sentinel for stale and corrupt snapshots", () => {
  const valid = serializeWordIndex(realisticIndex(4, 8));
  const stale = structuredClone(valid);
  Object.defineProperty(stale, "version", { value: 1 });
  assert.equal(deserializeWordIndex(stale), null);

  const corruptCases: SerializedWordIndex[] = [
    { ...valid, docLengths: valid.docLengths.slice(1) },
    { ...valid, postings: [["broken", [999, 1]]] },
    { ...valid, postings: [["broken", [0]]] },
    { ...valid, forward: [[999, [["token", 1]]]] },
    { ...valid, fileSizes: [1] },
    { ...valid, totalTokens: Number.NaN },
  ];
  for (const corrupt of corruptCases) assert.equal(deserializeWordIndex(corrupt), null);
});

test("hydrates a realistic snapshot faster than parsing its JSON", async (context) => {
  const serialized: SerializedWordIndex = serializeWordIndex(realisticIndex());
  const text = JSON.stringify(serialized);
  const size = Buffer.byteLength(text);
  assert.ok(size > 500_000, `benchmark fixture is only ${size} bytes`);
  assert.ok(deserializeWordIndex(serialized));
  let hydrateMs = Number.POSITIVE_INFINITY;
  let parseMs = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 20; attempt++) {
    parseMs = Math.min(parseMs, await elapsedMs(() => void JSON.parse(text)));
    hydrateMs = Math.min(hydrateMs, await elapsedMs(() => void deserializeWordIndex(serialized)));
  }
  const summary = `hydrated ${size} bytes in ${hydrateMs.toFixed(2)}ms, parsed in ${parseMs.toFixed(2)}ms`;
  assert.ok(hydrateMs < parseMs, summary);
  context.diagnostic(summary);
});

const persisted = (cwd: string): ProjectSnapshot => ({
  version: 2,
  projectRoot: cwd,
  generatedAt: new Date().toISOString(),
  seq: 1,
  files: {},
  symbols: {},
  reverseDeps: {},
  cachedExports: [],
});

test("word-index saves reuse the retained snapshot parts until another writer replaces the file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-word-save-"));
  const savedDataDir = process.env.PILENS_DATA_DIR;
  const savedDebounce = process.env.CHOCO_PI_LSP_WORD_INDEX_PERSIST_DEBOUNCE_MS;
  process.env.PILENS_DATA_DIR = path.join(root, "data");
  process.env.CHOCO_PI_LSP_WORD_INDEX_PERSIST_DEBOUNCE_MS = "0";
  try {
    const cwd = path.join(root, "project");
    await mkdir(cwd);
    const { gzPath } = await getProjectSnapshotPathsAsync(cwd);
    const onDisk = async () => {
      try {
        const parsed: unknown = JSON.parse(gunzipSync(await readFile(gzPath)).toString("utf-8"));
        return isWordSnapshot(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    };
    const saveWordIndex = async (docCount: number, exportName: string) => {
      scheduleWordIndexPersist(cwd, realisticIndex(docCount, 8));
      flushWordIndexPersistsForTests();
      for (let attempt = 0; attempt < 500; attempt++) {
        const current = await onDisk();
        if (current?.wordIndex?.docLengths.length === docCount) {
          await waitForProjectSnapshotPersistsForTests();
          assert.deepEqual(current.cachedExports, [[exportName, "a.ts"]]);
          return;
        }
        await delay(10);
      }
      assert.fail("word index with " + docCount + " files was never saved");
    };

    await saveProjectSnapshotAsync(cwd, { ...persisted(cwd), cachedExports: [["first", "a.ts"]] });
    await waitForProjectSnapshotPersistsForTests();
    await saveWordIndex(2, "first");

    resetSnapshotBodyReadCountForTests();
    await saveWordIndex(3, "first");
    await saveWordIndex(4, "first");
    assert.equal(getSnapshotBodyReadCountForTests(), 0);

    await saveProjectSnapshotAsync(cwd, { ...persisted(cwd), cachedExports: [["own", "a.ts"]] });
    await saveWordIndex(5, "own");
    assert.equal(getSnapshotBodyReadCountForTests(), 0);

    const before = await stat(gzPath);
    const replacement = { ...(await onDisk()), cachedExports: [["other", "a.ts"]] };
    await writeFile(gzPath + ".other", gzipSync(JSON.stringify(replacement)));
    await utimes(gzPath + ".other", before.atime, before.mtime);
    await rename(gzPath + ".other", gzPath);
    await saveWordIndex(6, "other");
    assert.equal(getSnapshotBodyReadCountForTests(), 1);
  } finally {
    if (savedDataDir === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = savedDataDir;
    if (savedDebounce === undefined) delete process.env.CHOCO_PI_LSP_WORD_INDEX_PERSIST_DEBOUNCE_MS;
    else process.env.CHOCO_PI_LSP_WORD_INDEX_PERSIST_DEBOUNCE_MS = savedDebounce;
    await rm(root, { recursive: true, force: true });
  }
});
