import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isReviewGraphMigrationNeeded } from "../clients/review-graph/builder.ts";
import { gzipAsync } from "../clients/review-graph/builder/gzip-async.ts";
import { REVIEW_GRAPH_VERSION } from "../clients/review-graph/builder/workspace-cache.ts";

async function withPersistedGraph(
  version: string,
  run: (cwd: string) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), "lsp-review-graph-head-"));
  const savedDataDir = process.env.PILENS_DATA_DIR;
  delete process.env.PILENS_DATA_DIR;
  try {
    const cacheDir = path.join(cwd, ".choco-pi-lsp", "cache");
    await mkdir(cacheDir, { recursive: true });
    const padding = randomBytes(64 * 1024).toString("hex");
    const body = JSON.stringify({ version, padding });
    const compressed = await gzipAsync(body);
    assert.ok(compressed.byteLength > 4096);
    await writeFile(path.join(cacheDir, "review-graph.json.gz"), compressed);
    await run(cwd);
  } finally {
    if (savedDataDir === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = savedDataDir;
    await rm(cwd, { recursive: true, force: true });
  }
}

test("the version is read from the truncated head of a large gzip graph cache", async () => {
  await withPersistedGraph("0-outdated", async (cwd) => {
    assert.equal(await isReviewGraphMigrationNeeded(cwd), true);
  });
  await withPersistedGraph(REVIEW_GRAPH_VERSION, async (cwd) => {
    assert.equal(await isReviewGraphMigrationNeeded(cwd), false);
  });
});
