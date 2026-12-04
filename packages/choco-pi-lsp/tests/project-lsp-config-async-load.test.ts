import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EMPTY_PROJECT_CONFIG,
  findPiLensProjectConfig,
  loadPiLensConfigInDir,
  loadPiLensProjectConfig,
  loadProjectLensConfig,
  resetProjectLensConfigCache,
} from "../clients/project-lsp-config.ts";

const BLOCKING_FS_APIS = [
  "readFileSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "readdirSync",
] as const;

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "project-lsp-config-"));
  resetProjectLensConfigCache();
  try {
    await run(root);
  } finally {
    resetProjectLensConfigCache();
    await rm(root, { recursive: true, force: true });
  }
}

async function recordBlockingFsCalls(run: () => Promise<void>): Promise<string[]> {
  const calls: string[] = [];
  const originals = BLOCKING_FS_APIS.map((name) => [name, fs[name]] as const);
  for (const name of BLOCKING_FS_APIS) {
    Object.assign(fs, {
      [name]: () => {
        calls.push(name);
        throw new Error(`blocking ${name} called`);
      },
    });
  }
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    for (const [name, original] of originals) Object.assign(fs, { [name]: original });
    syncBuiltinESMExports();
  }
  return calls;
}

test("project config lookups return defaults before the load and the loaded values after it, without blocking fs", async () => {
  await withProject(async (root) => {
    const configPath = join(root, ".choco-pi-lsp.json");
    const sourceDir = join(root, "pkg", "src");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({ ignore: ["dist"], maxProjectFiles: 123, rules: { r1: { threshold: 2 } } }),
    );

    assert.equal(loadPiLensProjectConfig(sourceDir), EMPTY_PROJECT_CONFIG);
    assert.equal(findPiLensProjectConfig(sourceDir), undefined);

    const calls = await recordBlockingFsCalls(async () => {
      const loaded = await loadProjectLensConfig(sourceDir);
      assert.equal(loaded.maxProjectFiles, 123);
      const config = loadPiLensProjectConfig(sourceDir);
      assert.deepEqual(config.ignore, ["dist"]);
      assert.equal(config.maxProjectFiles, 123);
      assert.deepEqual(config.rules, { r1: { threshold: 2 } });
      assert.equal(config.configPath, configPath);
      assert.equal(findPiLensProjectConfig(sourceDir)?.dir, root);
      assert.equal(loadPiLensProjectConfig(root), config);
    });
    assert.deepEqual(calls, []);
  });
});

test("reloading the project config picks up edits and deletions", async () => {
  await withProject(async (root) => {
    const configPath = join(root, "choco-pi-lsp.json");
    await writeFile(configPath, JSON.stringify({ maxProjectFiles: 5 }));
    await loadProjectLensConfig(root);
    assert.equal(loadPiLensProjectConfig(root).maxProjectFiles, 5);

    await writeFile(configPath, JSON.stringify({ maxProjectFiles: 4000, ignore: ["build"] }));
    await loadProjectLensConfig(root);
    assert.equal(loadPiLensProjectConfig(root).maxProjectFiles, 4000);
    assert.deepEqual(loadPiLensProjectConfig(root).ignore, ["build"]);

    await unlink(configPath);
    await loadProjectLensConfig(root);
    assert.equal(loadPiLensProjectConfig(root), EMPTY_PROJECT_CONFIG);
  });
});

test("the nearest loaded config wins and every loaded directory keeps its own config", async () => {
  await withProject(async (root) => {
    const packageDir = join(root, "pkg");
    const sourceDir = join(packageDir, "src");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(root, ".choco-pi-lsp.json"), JSON.stringify({ ignore: ["root-only"] }));
    await writeFile(join(packageDir, ".choco-pi-lsp.json"), JSON.stringify({ ignore: ["nested"] }));

    await loadProjectLensConfig(sourceDir);

    assert.deepEqual(loadPiLensProjectConfig(sourceDir).ignore, ["nested"]);
    assert.deepEqual(loadPiLensConfigInDir(root).ignore, ["root-only"]);
    assert.deepEqual(loadPiLensProjectConfig(root).ignore, ["root-only"]);
  });
});
