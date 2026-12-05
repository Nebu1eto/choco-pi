import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { CacheManager } from "../clients/cache-manager.ts";
import {
  findIgnoredProjectFiles,
  isPathIgnoredByLoadedProject,
  isPathIgnoredByProject,
} from "../clients/file-utils.ts";
import { collectSourceFilesForWarmup } from "../clients/language-profile.ts";
import { resetProjectLensConfigCache } from "../clients/project-lsp-config.ts";
import { registerReadBridge } from "../clients/read-bridge.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { handleToolCall } from "../clients/runtime-tool-call.ts";

const NESTED_IGNORE_MODULES = [
  "/clients/file-utils.ts",
  "/clients/project-lsp-config.ts",
  "/clients/lsp-config.ts",
  "/clients/source-walker.ts",
  "/clients/language-profile.ts",
];

const PROJECT_FILES: ReadonlyArray<readonly [string, string]> = [
  [".gitignore", "root-skipped/\n"],
  ["src/a.ts", "export const a = 1;\n"],
  ["root-skipped/r.ts", "export const r = 1;\n"],
  ["pkg/.gitignore", "skipme/\nlocal.ts\n"],
  ["pkg/.choco-pi-lsp.json", JSON.stringify({ ignore: ["hidden-by-config/"] })],
  ["pkg/keep.ts", "export const keep = 1;\n"],
  ["pkg/local.ts", "export const local = 1;\n"],
  ["pkg/skipme/s.ts", "export const s = 1;\n"],
  ["pkg/hidden-by-config/h.ts", "export const h = 1;\n"],
  ["pkg/deep/.gitignore", "*.gen.ts\n"],
  ["pkg/deep/d.ts", "export const d = 1;\n"],
  ["pkg/deep/d.gen.ts", "export const generated = 1;\n"],
];

async function withNestedIgnoreProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nested-ignore-async-"));
  resetProjectLensConfigCache();
  try {
    await mkdir(join(root, ".git"));
    for (const [name, content] of PROJECT_FILES) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
    await run(root);
  } finally {
    resetProjectLensConfigCache();
    await rm(root, { recursive: true, force: true });
  }
}

function spyFromNestedIgnorePath<A extends unknown[], R>(
  name: string,
  original: (...args: A) => R,
  calls: string[],
): (...args: A) => R {
  return (...args) => {
    const stack = new Error("blocking fs probe").stack ?? "";
    if (NESTED_IGNORE_MODULES.some((modulePath) => stack.includes(modulePath))) calls.push(name);
    return original(...args);
  };
}

async function recordBlockingFsCalls(run: () => Promise<void>): Promise<string[]> {
  const calls: string[] = [];
  const originals = {
    readFileSync: fs.readFileSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    existsSync: fs.existsSync,
    accessSync: fs.accessSync,
    readdirSync: fs.readdirSync,
  };
  Object.assign(fs, {
    readFileSync: spyFromNestedIgnorePath("readFileSync", originals.readFileSync, calls),
    statSync: spyFromNestedIgnorePath("statSync", originals.statSync, calls),
    lstatSync: spyFromNestedIgnorePath("lstatSync", originals.lstatSync, calls),
    existsSync: spyFromNestedIgnorePath("existsSync", originals.existsSync, calls),
    accessSync: spyFromNestedIgnorePath("accessSync", originals.accessSync, calls),
    readdirSync: spyFromNestedIgnorePath("readdirSync", originals.readdirSync, calls),
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
  return calls;
}

test("a walk skips directories and files ignored by nested .gitignore and .choco-pi-lsp.json without blocking fs", async () => {
  await withNestedIgnoreProject(async (root) => {
    let walked: string[] = [];
    const calls = await recordBlockingFsCalls(async () => {
      walked = await collectSourceFilesForWarmup(root);
    });
    assert.deepEqual(calls, []);
    const walkedSources = walked.filter((filePath) => filePath.endsWith(".ts"));
    assert.deepEqual(walkedSources.map((filePath) => relative(root, filePath)).sort(), [
      join("pkg", "deep", "d.ts"),
      join("pkg", "keep.ts"),
      join("src", "a.ts"),
    ]);
  });
});

test("single-path checks load the nested ignore chain for the path without blocking fs", async () => {
  await withNestedIgnoreProject(async (root) => {
    const verdicts = new Map<string, boolean>();
    const calls = await recordBlockingFsCalls(async () => {
      for (const name of ["pkg/local.ts", "pkg/deep/d.gen.ts", "pkg/deep/d.ts", "pkg/keep.ts"]) {
        verdicts.set(name, await isPathIgnoredByProject(join(root, name), root));
      }
      verdicts.set(
        "pkg/skipme",
        await isPathIgnoredByProject(join(root, "pkg/skipme"), root, true),
      );
      verdicts.set(
        "pkg/hidden-by-config",
        await isPathIgnoredByProject(join(root, "pkg/hidden-by-config"), root, true),
      );
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(Object.fromEntries(verdicts), {
      "pkg/local.ts": true,
      "pkg/deep/d.gen.ts": true,
      "pkg/deep/d.ts": false,
      "pkg/keep.ts": false,
      "pkg/skipme": true,
      "pkg/hidden-by-config": true,
    });
  });
});

test("a nested config whose filename differs only in case contributes no ignore patterns", async () => {
  await withNestedIgnoreProject(async (root) => {
    await mkdir(join(root, "odd"));
    await writeFile(
      join(root, "odd", ".Choco-Pi-Lsp.json"),
      JSON.stringify({ ignore: ["secret.ts"] }),
    );
    await writeFile(join(root, "odd", "secret.ts"), "export const secret = 1;\n");
    assert.equal(await isPathIgnoredByProject(join(root, "odd", "secret.ts"), root), false);
    const walked = await collectSourceFilesForWarmup(root);
    assert.ok(walked.includes(join(root, "odd", "secret.ts")));
  });
});

test("batch checks honor nested ignores for files whose chains were never walked", async () => {
  await withNestedIgnoreProject(async (root) => {
    const candidates = ["pkg/hidden-by-config/h.ts", "pkg/skipme/s.ts", "pkg/keep.ts", "src/a.ts"];
    const ignored = await findIgnoredProjectFiles(
      candidates.map((name) => join(root, name)),
      root,
    );
    assert.deepEqual([...ignored].map((filePath) => relative(root, filePath)).sort(), [
      join("pkg", "hidden-by-config", "h.ts"),
      join("pkg", "skipme", "s.ts"),
    ]);
  });
});

test("a bridge read of a file under a nested-ignored directory is not recorded after its tool_call", async () => {
  await withNestedIgnoreProject(async (root) => {
    const runtime = new RuntimeCoordinator();
    runtime.projectRoot = root;
    const recorded: string[] = [];
    const pending: Promise<void>[] = [];
    const bridge = registerReadBridge({
      getReadGuard: () => ({
        recordReadAsync: (record) => {
          recorded.push(relative(root, record.filePath));
          return Promise.resolve();
        },
        trackPendingRead: (_filePath, recording) => {
          pending.push(recording);
        },
      }),
      getTurnIndex: () => 0,
      peekWriteIndex: () => 0,
      isRecordable: (filePath) => !isPathIgnoredByLoadedProject(filePath, runtime.projectRoot),
    });
    assert.ok(bridge);
    for (const name of ["pkg/skipme/s.ts", "pkg/keep.ts"]) {
      const filePath = join(root, name);
      await handleToolCall({
        event: { toolName: "read", input: { path: filePath } },
        ctx: { cwd: root },
        lensEnabled: true,
        getFlag: (flag) => flag === "no-lsp",
        dbg: () => {},
        runtime,
        cacheManager: new CacheManager(),
        ensureLSPConfigInitialized: () => Promise.resolve(),
        updateLspStatus: () => {},
        resetLSPService: () => {},
      });
      bridge.recordRead({ filePath, requestedOffset: 1, requestedLimit: 1, consumer: "test" });
    }
    await Promise.all(pending);
    assert.deepEqual(recorded, [join("pkg", "keep.ts")]);
  });
});
