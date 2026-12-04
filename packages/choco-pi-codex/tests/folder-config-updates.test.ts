import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../src/adapter/activation/config.ts";
import {
  getProjectCodexConversionConfigPath,
  readCodexConversionConfigFile,
  updateFolderCodexConversionConfig,
} from "../src/adapter/activation/config-store.ts";

test("overlapping folder updates keep both changes", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-folder-updates-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fast = !DEFAULT_CODEX_CONVERSION_CONFIG.openai.fast;
  const webRun = !DEFAULT_CODEX_CONVERSION_CONFIG.tools.webRun;

  const results = await Promise.all([
    updateFolderCodexConversionConfig(cwd, true, (config) => ({
      ...config,
      openai: { ...config.openai, fast },
    })),
    updateFolderCodexConversionConfig(cwd, true, (config) => ({
      ...config,
      tools: { ...config.tools, webRun },
    })),
  ]);

  assert.deepEqual(
    results.map((result) => result.ok),
    [true, true],
  );
  const stored = readCodexConversionConfigFile(getProjectCodexConversionConfigPath(cwd));
  assert.equal(stored.openai.fast, fast);
  assert.equal(stored.tools.webRun, webRun);
});
