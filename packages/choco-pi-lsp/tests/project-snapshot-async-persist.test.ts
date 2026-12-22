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
