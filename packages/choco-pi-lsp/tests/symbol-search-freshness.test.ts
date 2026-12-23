import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { symbolSearch } from "../clients/lsp-engine.ts";
import { getWordIndexBuildStatus } from "../clients/word-index.ts";

test("a search finds what was indexed or changed after an earlier search", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "symbol-search-cold-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(path.join(project, "src"));
  await writeFile(
    path.join(project, "src", "price.ts"),
    "export function lineTotal(cents: number, count: number): number {\n  return cents * count;\n}\n",
  );

  const first = await symbolSearch("lineTotal", project);
  assert.equal(first.unavailableReason, "building");
  while (getWordIndexBuildStatus(project)?.state === "building") await delay(10);

  const second = await symbolSearch("lineTotal", project);
  assert.equal(second.available, true);
  assert.equal(second.results.length, 1);

  await writeFile(path.join(project, "src", "cart.ts"), "export const cartTotal = 0;\n");
  const third = await symbolSearch("cartTotal", project);
  assert.equal(path.basename(third.results[0]?.file ?? ""), "cart.ts");
});

test("searches that join a running refresh see an edit saved before they began", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "symbol-search-joined-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const source = path.join(project, "price.ts");
  await writeFile(source, "export const lineTotal = 1;\n");
  await symbolSearch("lineTotal", project);
  while (getWordIndexBuildStatus(project)?.state === "building") await delay(10);
  await symbolSearch("lineTotal", project);

  let reportStatted = (): void => {};
  let release = (): void => {};
  const statted = new Promise<void>((resolve) => {
    reportStatted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readStat = fs.promises.stat.bind(fs.promises);
  let sourceStats = 0;
  t.mock.method(fs.promises, "stat", async (file: string) => {
    const stat = await readStat(file);
    if (path.basename(file) !== "price.ts") return stat;
    sourceStats++;
    if (sourceStats === 1) {
      reportStatted();
      await released;
    }
    return stat;
  });

  const running = symbolSearch("lineTotal", project);
  await statted;
  await writeFile(source, "export const lineTotal = 1;\nexport const zebra = 2;\n");
  const joined = [symbolSearch("zebra", project), symbolSearch("zebra", project)];
  await delay(20);
  release();
  await running;

  for (const { results } of await Promise.all(joined)) {
    assert.deepEqual(
      results.map((result) => path.basename(result.file)),
      ["price.ts"],
    );
  }
  assert.equal(sourceStats, 2);
});
