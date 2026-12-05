import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createDiskBindingCache,
  hashDiagnosticContent,
} from "../clients/lsp/diagnostic-binding.ts";

test("async disk binding agrees with the sync check and refreshes on mtime change", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "disk-binding-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "a.ts");
  await writeFile(filePath, "const a = 1;\n");
  const stored = { contentHash: hashDiagnosticContent("const a = 1;\n") };
  const cache = createDiskBindingCache();

  assert.equal(await cache.boundToCurrentDiskAsync(filePath, {}), "unknown");
  assert.equal(
    await cache.boundToCurrentDiskAsync(path.join(dir, "missing.ts"), stored),
    "unknown",
  );
  assert.equal(await cache.boundToCurrentDiskAsync(filePath, stored), true);
  assert.equal(cache.boundToCurrentDisk(filePath, stored), true);

  await writeFile(filePath, "const a = 2;\n");
  const later = new Date(Date.now() + 60_000);
  await utimes(filePath, later, later);
  assert.equal(await cache.boundToCurrentDiskAsync(filePath, stored), false);
  assert.equal(cache.boundToCurrentDisk(filePath, stored), false);
});
