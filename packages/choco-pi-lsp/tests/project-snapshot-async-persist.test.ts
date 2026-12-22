import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { compile, num, obj } from "@earendil-works/pi-schema";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const snapshotModuleUrl = pathToFileURL(path.join(packageRoot, "clients/project-snapshot.ts")).href;
const isPersistedSeq = compile(obj({ seq: num() }, { open: true })).check;

async function withRoot(run: (root: string, cwd: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-snapshot-async-"));
  try {
    const cwd = path.join(root, "project");
    await mkdir(cwd, { recursive: true });
    await run(root, cwd);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runChild(source: string, root: string): Promise<void> {
  await execFileAsync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: root,
    env: {
      ...process.env,
      CHOCO_PI_LSP_HOME: path.join(root, "home"),
      PILENS_DATA_DIR: path.join(root, "data"),
      CHOCO_PI_LSP_TEST_MODE: "0",
    },
  });
}

async function persistedSeq(root: string): Promise<number | undefined> {
  const dataDir = path.join(root, "data");
  const [slug] = await readdir(dataDir);
  const gzPath = path.join(dataDir, slug ?? "", "cache", "project-snapshot.json.gz");
  const parsed: unknown = JSON.parse(gunzipSync(await readFile(gzPath)).toString("utf-8"));
  return isPersistedSeq(parsed) ? parsed.seq : undefined;
}

const snapshotLiteral = (cwd: string) => `(seq) => ({
  version: 2, projectRoot: ${JSON.stringify(cwd)}, generatedAt: new Date().toISOString(), seq,
  files: {}, symbols: {}, reverseDeps: {}, cachedExports: [],
})`;

test("a snapshot body still being written asynchronously is flushed when the process exits", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      `const snapshots = await import(${JSON.stringify(snapshotModuleUrl)});`,
      `const snapshot = ${snapshotLiteral(cwd)};`,
      "snapshots.setProjectSnapshotPromotionSeamForTests(() => new Promise(() => {}));",
      `await snapshots.saveProjectSnapshotAsync(${JSON.stringify(cwd)}, snapshot(7));`,
      "process.exit(0);",
    ].join("\n");
    await runChild(source, root);
    assert.equal(await persistedSeq(root), 7);
  });
});

test("saves queued behind an unfinished write collapse into the newest one", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      `const snapshots = await import(${JSON.stringify(snapshotModuleUrl)});`,
      `const snapshot = ${snapshotLiteral(cwd)};`,
      "const gate = Promise.withResolvers();",
      "snapshots.setProjectSnapshotPromotionSeamForTests(() => gate.promise);",
      "for (const seq of [1, 2, 3])",
      `  await snapshots.saveProjectSnapshotAsync(${JSON.stringify(cwd)}, snapshot(seq));`,
      "gate.resolve();",
      "await snapshots.waitForProjectSnapshotPersistsForTests();",
    ].join("\n");
    await runChild(source, root);
    assert.equal(await persistedSeq(root), 3);
    const log = await readFile(path.join(root, "home", "latency.log"), "utf-8");
    const persists = log
      .split("\n")
      .filter((line) => line.includes('"phase":"project_snapshot_persist"'));
    assert.equal(persists.length, 1);
  });
});

test("concurrent async saves persist in submission order", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      `const snapshots = await import(${JSON.stringify(snapshotModuleUrl)});`,
      `const snapshot = ${snapshotLiteral(cwd)};`,
      "await Promise.all([1, 2, 3].map((seq) =>",
      `  snapshots.saveProjectSnapshotAsync(${JSON.stringify(cwd)}, snapshot(seq))));`,
      "await snapshots.waitForProjectSnapshotPersistsForTests();",
      `const loaded = await snapshots.loadProjectSnapshotAsync(${JSON.stringify(cwd)});`,
      "if (loaded?.seq !== 3) throw new Error(`loaded seq ${loaded?.seq}`);",
    ].join("\n");
    await runChild(source, root);
    assert.equal(await persistedSeq(root), 3);
  });
});

const promoteOlderSaveUnderNewerOne = (cwd: string) =>
  [
    'import { access, rename, stat, utimes, writeFile } from "node:fs/promises";',
    'import fsp from "node:fs/promises";',
    'import assert from "node:assert/strict";',
    'import { gzipSync } from "node:zlib";',
    `const snapshots = await import(${JSON.stringify(snapshotModuleUrl)});`,
    `const snapshot = ${snapshotLiteral(cwd)};`,
    `const cwd = ${JSON.stringify(cwd)};`,
    "const renaming = Promise.withResolvers();",
    "const releaseRename = Promise.withResolvers();",
    "const newerWrite = Promise.withResolvers();",
    "fsp.rename = async (from, to) => {",
    '  if (!String(to).endsWith("project-snapshot.json.gz")) return rename(from, to);',
    "  fsp.rename = rename;",
    "  renaming.resolve(String(to));",
    "  await releaseRename.promise;",
    "  return rename(from, to);",
    "};",
    "await snapshots.saveProjectSnapshotAsync(cwd, snapshot(1));",
    "const gzPath = await renaming.promise;",
    "snapshots.setProjectSnapshotPromotionSeamForTests(() => newerWrite.promise);",
    "await snapshots.saveProjectSnapshotAsync(cwd, snapshot(2));",
    "releaseRename.resolve();",
    "while (!(await access(gzPath).then(() => true, () => false))) await new Promise(setImmediate);",
  ].join("\n");

test("an update builds on the newest save while an older one reaches the disk", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      promoteOlderSaveUnderNewerOne(cwd),
      "const base = [];",
      "await snapshots.updateProjectSnapshotAsync(cwd, (existing) => {",
      "  base.push(existing?.seq);",
      "  return { ...existing, seq: existing.seq + 10 };",
      "});",
      "newerWrite.resolve();",
      "await snapshots.waitForProjectSnapshotPersistsForTests();",
      "assert.deepEqual(base, [2]);",
    ].join("\n");
    await runChild(source, root);
    assert.equal(await persistedSeq(root), 12);
  });
});

test("a pending save still notices a file that another process put in place", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      promoteOlderSaveUnderNewerOne(cwd),
      "const { mtimeMs } = await stat(gzPath);",
      'const foreign = gzPath + ".foreign";',
      "await writeFile(foreign, gzipSync(JSON.stringify(snapshot(99))));",
      "await utimes(foreign, new Date(mtimeMs - 60_000), new Date(mtimeMs - 60_000));",
      "await rename(foreign, gzPath);",
      "assert.equal((await snapshots.loadProjectSnapshotAsync(cwd))?.seq, 99);",
      "newerWrite.resolve();",
    ].join("\n");
    await runChild(source, root);
  });
});

test("a save that is still being written survives the warm-root limit", async () => {
  await withRoot(async (root, cwd) => {
    const source = [
      'import assert from "node:assert/strict";',
      'import { mkdir } from "node:fs/promises";',
      `const snapshots = await import(${JSON.stringify(snapshotModuleUrl)});`,
      `const snapshot = ${snapshotLiteral(cwd)};`,
      "const gate = Promise.withResolvers();",
      "snapshots.setProjectSnapshotPromotionSeamForTests(() => gate.promise);",
      `const roots = Array.from({ length: 9 }, (_, index) => ${JSON.stringify(cwd)} + "/" + index);`,
      "for (const [index, directory] of roots.entries()) {",
      "  await mkdir(directory);",
      "  await snapshots.saveProjectSnapshotAsync(directory, snapshot(index + 1));",
      "}",
      "const loaded = await Promise.all(roots.map((directory) => snapshots.loadProjectSnapshotAsync(directory)));",
      "assert.deepEqual(loaded.map((entry) => entry?.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);",
      "gate.resolve();",
      "await snapshots.waitForProjectSnapshotPersistsForTests();",
      "assert.equal(snapshots._getAuthoritativeSnapshotCacheKeysForTests().length, 8);",
    ].join("\n");
    await runChild(source, root);
  });
});
