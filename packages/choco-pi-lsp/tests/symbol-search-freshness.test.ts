import assert from "node:assert/strict";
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
