import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { FunctionCallGraph } from "../clients/call-graph.ts";
import { buildCodebaseModel } from "../clients/codebase-model.ts";
import { dispatchLintWithResult, resetDispatchBaselines } from "../clients/dispatch/integration.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import {
  loadImportResolution,
  resolveImportToFiles,
} from "../clients/review-graph/import-resolvers.ts";
import { clearTsconfigPathsCache } from "../clients/review-graph/tsconfig-paths.ts";
import {
  clearModuleGraphCache,
  loadModuleGraph,
} from "../clients/review-graph/workspace-modules.ts";
import { loadDirectoryMarkers, resetWorkspaceTopology } from "../clients/workspace-topology.ts";

type ProjectFiles = ReadonlyArray<readonly [string, string]>;

async function withProject(
  files: ProjectFiles,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "project-walk-review-"));
  resetWorkspaceTopology();
  clearModuleGraphCache();
  clearTsconfigPathsCache();
  try {
    for (const [name, content] of files) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
    await run(root);
  } finally {
    resetWorkspaceTopology();
    clearModuleGraphCache();
    clearTsconfigPathsCache();
    await rm(root, { recursive: true, force: true });
  }
}

interface FsPromisesPatch {
  readFile?: (
    ...args: Parameters<typeof fsPromises.readFile>
  ) => ReturnType<typeof fsPromises.readFile>;
  stat?: (...args: Parameters<typeof fsPromises.stat>) => ReturnType<typeof fsPromises.stat>;
}

async function withPatchedFsPromises<T>(patch: FsPromisesPatch, run: () => Promise<T>): Promise<T> {
  const originals = { readFile: fsPromises.readFile, stat: fsPromises.stat };
  Object.assign(fsPromises, patch);
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    Object.assign(fsPromises, originals);
    syncBuiltinESMExports();
  }
}

test("a dispatch invalidated by a session reset never reads host flags", async () => {
  await withProject([["notes.txt", "plain notes\n"]], async (root) => {
    const flagReads: string[] = [];
    const pi = {
      getFlag: (flag: string): undefined => {
        flagReads.push(flag);
        return undefined;
      },
    };
    const pending = dispatchLintWithResult(join(root, "notes.txt"), root, pi);
    resetDispatchBaselines();
    const result = await pending;
    assert.deepEqual(flagReads, []);
    assert.equal(result.output, "");
    assert.deepEqual(result.diagnostics, []);
  });
});

const REFERENCE_FILES: ProjectFiles = [
  [
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } },
      references: [{ path: "./lib" }],
    }),
  ],
  ["src/util.ts", "export const util = 1;\n"],
  ["src/main.ts", "export {};\n"],
  ["lib/tsconfig.json", JSON.stringify({ compilerOptions: { rootDir: "src" } })],
  ["lib/package.json", JSON.stringify({ name: "@test/lib" })],
];

test("alias-only resolution does not pin a project-reference miss", async () => {
  await withProject(REFERENCE_FILES, async (root) => {
    const importer = join(root, "src", "main.ts");
    const aliasOnly = await loadImportResolution(root, "typescript", importer, ["@app/util"]);
    assert.deepEqual(
      await resolveImportToFiles(root, importer, "typescript", "@app/util", aliasOnly),
      [normalizeMapKey(join(root, "src", "util.ts"))],
    );
    await mkdir(join(root, "lib", "src"), { recursive: true });
    await writeFile(join(root, "lib", "src", "index.ts"), "export const lib = 1;\n");
    const referenced = await loadImportResolution(root, "typescript", importer, ["@test/lib"]);
    assert.deepEqual(
      await resolveImportToFiles(root, importer, "typescript", "@test/lib", referenced),
      [normalizeMapKey(join(root, "lib", "src", "index.ts"))],
    );
  });
});

const MEMBER_COUNT = 40;
const MAX_MANIFEST_READS = 8;

function workspaceFiles(): ProjectFiles {
  const files: Array<readonly [string, string]> = [
    ["pnpm-workspace.yaml", "packages:\n  - packages/*\n"],
  ];
  for (let i = 0; i < MEMBER_COUNT; i++) {
    files.push([`packages/m${i}/package.json`, JSON.stringify({ name: `m${i}` })]);
  }
  return files;
}

test("workspace manifest reads stay bounded, ordered, and skip unreadable members", async () => {
  await withProject(workspaceFiles(), async (root) => {
    const originalReadFile = fsPromises.readFile;
    const unreadable = join(root, "packages", "m3", "package.json");
    const manifests: ReadonlySet<Parameters<typeof originalReadFile>[0]> = new Set(
      Array.from({ length: MEMBER_COUNT }, (_, i) =>
        join(root, "packages", `m${i}`, "package.json"),
      ),
    );
    let inFlight = 0;
    let peak = 0;
    let manifestReads = 0;
    const readFile = async (...args: Parameters<typeof originalReadFile>) => {
      const target = args[0];
      if (!manifests.has(target)) return originalReadFile(...args);
      manifestReads += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (target === unreadable) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
        return await originalReadFile(...args);
      } finally {
        inFlight -= 1;
      }
    };
    const graph = await withPatchedFsPromises({ readFile }, () => loadModuleGraph(root));
    const memberDirs = (await readdir(join(root, "packages"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== "m3")
      .map((entry) => entry.name);
    assert.ok(manifestReads >= MEMBER_COUNT);
    assert.ok(peak <= MAX_MANIFEST_READS, `peak concurrent manifest reads ${peak}`);
    assert.deepEqual([...(graph?.modules.keys() ?? [])], memberDirs);
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

test("a marker lookup after a directory change does not join the pre-change load", async () => {
  await withProject([["package.json", "{}"]], async (root) => {
    const originalStat = fsPromises.stat;
    const gatedPath = join(root, "package.json");
    let releaseGate = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let gated = false;
    const stat = async (...args: Parameters<typeof originalStat>) => {
      if (!gated && String(args[0]) === gatedPath) {
        gated = true;
        await gate;
      }
      return originalStat(...args);
    };
    const [before, after] = await withPatchedFsPromises({ stat }, async () => {
      const first = loadDirectoryMarkers(root);
      await waitFor(() => gated);
      await mkdir(join(root, ".git"));
      const later = new Date(Date.now() + 60_000);
      await utimes(root, later, later);
      const second = loadDirectoryMarkers(root);
      releaseGate();
      return Promise.all([first, second]);
    });
    assert.equal(before.entryNames.has(".git"), false);
    assert.equal(after.entryNames.has(".git"), true);
  });
});

const ARTIFACT_SYMBOLS = 70;
const CLEAN_SYMBOLS = 3;

function artifactFiles(): ProjectFiles {
  const files: Array<readonly [string, string]> = [];
  for (let i = 0; i < ARTIFACT_SYMBOLS; i++) {
    files.push([`src/art${i}.ts`, "export {};\n"], [`src/art${i}.js`, "\n"]);
  }
  for (let i = 0; i < CLEAN_SYMBOLS; i++) files.push([`src/clean${i}.js`, "\n"]);
  return files;
}

function countingInDegree(root: string, onEntries: () => void): Map<string, number> {
  const inDegree = new Map<string, number>();
  for (let i = 0; i < ARTIFACT_SYMBOLS; i++) {
    inDegree.set(`${join(root, "src", `art${i}.js`)}:artFn${i}:function:1`, 1000 - i);
  }
  for (let i = 0; i < CLEAN_SYMBOLS; i++) {
    inDegree.set(`${join(root, "src", `clean${i}.js`)}:cleanFn${i}:function:1`, 10 - i);
  }
  const entries = inDegree.entries.bind(inDegree);
  return Object.assign(inDegree, {
    entries: () => {
      onEntries();
      return entries();
    },
  });
}

test("the codebase model ranks the call graph once across artifact probe batches", async () => {
  await withProject(artifactFiles(), async (root) => {
    let rankings = 0;
    const graph: FunctionCallGraph = {
      callees: new Map(),
      callers: new Map(),
      edges: [],
      inDegree: countingInDegree(root, () => {
        rankings += 1;
      }),
      unresolvedRefs: 0,
      totalRefs: 0,
      builtAt: "test",
    };
    const model = await buildCodebaseModel(graph, root, 1_000_000);
    assert.deepEqual(
      model.entries.map((entry) => entry.name),
      ["cleanFn0", "cleanFn1", "cleanFn2"],
    );
    assert.equal(rankings, 1);
  });
});
