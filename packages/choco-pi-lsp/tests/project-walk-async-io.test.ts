import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import type { FunctionCallGraph } from "../clients/call-graph.ts";
import { buildCodebaseModel } from "../clients/codebase-model.ts";
import {
  inspectGeneratedOrArtifactDetailed,
  type GeneratedArtifactClassification,
  type GeneratedArtifactInspectionOptions,
} from "../clients/generated-artifacts.ts";
import {
  detectProjectLanguageProfile,
  resolveLanguageRootForFile,
} from "../clients/language-profile.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import {
  loadImportResolution,
  resolveImportToFiles,
} from "../clients/review-graph/import-resolvers.ts";
import { clearTsconfigPathsCache } from "../clients/review-graph/tsconfig-paths.ts";
import {
  clearModuleGraphCache,
  loadModuleGraph,
  type ModuleGraph,
  type WorkspaceModule,
} from "../clients/review-graph/workspace-modules.ts";
import {
  collectSourceFilesWithBudget,
  collectSourceFilesWithBudgetAsync,
  findSourceSibling,
  type SourceCollectionResult,
} from "../clients/source-filter.ts";
import {
  findNearestDirWithAnyBasename,
  findNearestDirWithMarker,
  loadDirectoryMarkers,
  resetWorkspaceTopology,
} from "../clients/workspace-topology.ts";

type ProjectFiles = ReadonlyArray<readonly [string, string]>;

const HOME_OUTSIDE_FIXTURES = join(tmpdir(), "project-walk-io-home-sentinel", "home");

async function withProject(
  files: ProjectFiles,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "project-walk-io-"));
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

function directCallerFrame(): string {
  const frames = (new Error("blocking fs probe").stack ?? "").split("\n").slice(1);
  return (
    frames.find(
      (frame) => !frame.includes("project-walk-async-io.test.ts") && !frame.includes("node:"),
    ) ?? ""
  );
}

function blockingFsSpies(modules: readonly string[], calls: string[]) {
  const spy =
    <A extends unknown[], R>(name: string, original: (...args: A) => R) =>
    (...args: A): R => {
      const frame = directCallerFrame();
      const caller = modules.find((modulePath) => frame.includes(modulePath));
      if (caller) calls.push(`${name}@${caller}`);
      return original(...args);
    };
  return {
    readFileSync: spy("readFileSync", fs.readFileSync),
    statSync: spy("statSync", fs.statSync),
    lstatSync: spy("lstatSync", fs.lstatSync),
    existsSync: spy("existsSync", fs.existsSync),
    accessSync: spy("accessSync", fs.accessSync),
    readdirSync: spy("readdirSync", fs.readdirSync),
    openSync: spy("openSync", fs.openSync),
    readSync: spy("readSync", fs.readSync),
    closeSync: spy("closeSync", fs.closeSync),
    fstatSync: spy("fstatSync", fs.fstatSync),
  };
}

async function recordBlockingFsCalls(
  modules: readonly string[],
  run: () => Promise<void>,
): Promise<string[]> {
  const calls: string[] = [];
  const originals = {
    readFileSync: fs.readFileSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    existsSync: fs.existsSync,
    accessSync: fs.accessSync,
    readdirSync: fs.readdirSync,
    openSync: fs.openSync,
    readSync: fs.readSync,
    closeSync: fs.closeSync,
    fstatSync: fs.fstatSync,
  };
  Object.assign(fs, blockingFsSpies(modules, calls));
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
  return calls;
}

type ModuleSummary = Omit<WorkspaceModule, "root">;

function moduleSummary(graph: ModuleGraph | null): ModuleSummary[] {
  return [...(graph?.modules.values() ?? [])].map((mod) => ({
    name: mod.name,
    relativePath: mod.relativePath,
    entrypoints: mod.entrypoints,
    internalDeps: mod.internalDeps,
    externalDeps: mod.externalDeps,
  }));
}

function memberModule(
  name: string,
  relativePath: string,
  entrypoints: string[],
  deps: { internalDeps?: string[]; externalDeps?: string[] } = {},
): ModuleSummary {
  return {
    name,
    relativePath,
    entrypoints,
    internalDeps: deps.internalDeps ?? [],
    externalDeps: deps.externalDeps ?? [],
  };
}

const RUST_ENTRYPOINTS = ["src/lib.rs", "src/main.rs"];

const WORKSPACE_FIXTURES: ReadonlyArray<{ files: ProjectFiles; expected: ModuleSummary[] }> = [
  {
    files: [
      ["pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n"],
      [
        "packages/a/package.json",
        JSON.stringify({
          name: "@w/a",
          main: "lib/a.js",
          dependencies: { "@w/b": "*", "left-pad": "1" },
        }),
      ],
      ["packages/b/package.json", JSON.stringify({ name: "@w/b" })],
      ["packages/no-manifest/readme.md", "x\n"],
    ],
    expected: [
      memberModule("@w/a", "packages/a", ["lib/a.js"], {
        internalDeps: ["@w/b"],
        externalDeps: ["left-pad"],
      }),
      memberModule("@w/b", "packages/b", ["index.js"]),
    ],
  },
  {
    files: [
      ["package.json", JSON.stringify({ workspaces: ["libs/*"] })],
      ["libs/x/package.json", JSON.stringify({ name: "x" })],
    ],
    expected: [memberModule("x", "libs/x", ["index.js"])],
  },
  {
    files: [
      ["Cargo.toml", '[workspace]\nmembers = ["crates/core", "crates/cli"]\n'],
      ["crates/core/Cargo.toml", '[package]\nname = "core"\n\n[dependencies]\nserde = "1"\n'],
      [
        "crates/cli/Cargo.toml",
        '[package]\nname = "cli"\n\n[dependencies]\ncore = { path = "../core" }\n',
      ],
    ],
    expected: [
      memberModule("core", "crates/core", RUST_ENTRYPOINTS, { externalDeps: ["serde"] }),
      memberModule("cli", "crates/cli", RUST_ENTRYPOINTS, { internalDeps: ["core"] }),
    ],
  },
  {
    files: [
      ["go.work", "go 1.22\n\nuse (\n\t./svc\n\t./lib\n)\n"],
      ["svc/go.mod", "module example.com/svc\n"],
      ["lib/go.mod", "module example.com/lib\n"],
    ],
    expected: [
      memberModule("example.com/svc", "svc", ["."]),
      memberModule("example.com/lib", "lib", ["."]),
    ],
  },
];

test("pnpm, npm, cargo and go workspace members load without blocking fs", async () => {
  for (const fixture of WORKSPACE_FIXTURES) {
    await withProject(fixture.files, async (root) => {
      let graph: ModuleGraph | null = null;
      const calls = await recordBlockingFsCalls(
        ["/clients/review-graph/workspace-modules.ts", "/clients/workspace-topology.ts"],
        async () => {
          graph = await loadModuleGraph(root);
        },
      );
      assert.deepEqual(calls, []);
      assert.deepEqual(moduleSummary(graph), fixture.expected);
    });
  }
});

test("a directory without a workspace manifest yields no module graph", async () => {
  await withProject([["Cargo.toml", '[package]\nname = "solo"\n']], async (root) => {
    assert.equal(await loadModuleGraph(root), null);
  });
});

const HEADER_CASES: ReadonlyArray<
  readonly [string, GeneratedArtifactInspectionOptions, GeneratedArtifactClassification]
> = [
  ["src/header.ts", {}, { verdict: "generated", evidence: "content" }],
  ["src/model_generated.ts", {}, { verdict: "generated", evidence: "content" }],
  ["src/api.pb.ts", {}, { verdict: "override" }],
  ["src/plain.ts", {}, { verdict: "clean" }],
  ["src/types.d.ts", {}, { verdict: "generated", evidence: "strong" }],
  ["src/vendor.min.js", {}, { verdict: "generated", evidence: "strong" }],
  ["src/late.ts", {}, { verdict: "generated", evidence: "content" }],
  ["src/missing.pb.ts", {}, { verdict: "override" }],
  ["src/late.ts", { maxHeaderBytes: 16 }, { verdict: "clean" }],
  ["src/api.pb.ts", { readContentHeader: false }, { verdict: "generated", evidence: "name-only" }],
];

test("generated-file header sniffing keeps its verdicts without blocking fs", async () => {
  const files: ProjectFiles = [
    ["src/header.ts", "// @generated\nexport const a = 1;\n"],
    ["src/model_generated.ts", "// Code generated by sqlc. DO NOT EDIT.\n"],
    ["src/api.pb.ts", "export const api = 1;\n"],
    ["src/plain.ts", "export const plain = 1;\n"],
    ["src/types.d.ts", "export type T = 1;\n"],
    ["src/vendor.min.js", "var a=1;\n"],
    ["src/late.ts", `${"x".repeat(64)}\n// @generated\n`],
  ];
  await withProject(files, async (root) => {
    const verdicts: GeneratedArtifactClassification[] = [];
    const calls = await recordBlockingFsCalls(["/clients/generated-artifacts.ts"], async () => {
      for (const [name, options] of HEADER_CASES) {
        verdicts.push(
          await inspectGeneratedOrArtifactDetailed(join(root, name), {
            readContentHeader: true,
            includeDeclarations: true,
            ...options,
          }),
        );
      }
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(
      verdicts,
      HEADER_CASES.map(([, , expected]) => expected),
    );
  });
});

const TOPOLOGY_FILES: ProjectFiles = [
  [".choco-pi-lsp.json", "{}"],
  ["choco-pi-lsp.json", "{}"],
  ["tsconfig.json", "{}"],
  ["package.json/placeholder", "x"],
  ["Chart.yaml", "name: c\n"],
  ["App.csproj", "<Project />\n"],
  ["cfg/settings.toml", "a = 1\n"],
  ["sub/deep/keep.txt", "x\n"],
];

test("directory markers and nearest-marker walks keep their results without blocking fs", async () => {
  await withProject(TOPOLOGY_FILES, async (root) => {
    const deep = join(root, "sub", "deep");
    const found: Array<string | undefined> = [];
    let markerPaths: Array<string | undefined> = [];
    let listsPackageJson = false;
    const calls = await recordBlockingFsCalls(["/clients/workspace-topology.ts"], async () => {
      const markers = await loadDirectoryMarkers(root);
      markerPaths = [
        markers.piLensConfigPath,
        markers.tsconfigPath,
        markers.packageJsonPath,
        markers.chartYamlPath,
        markers.cargoTomlPath,
      ];
      listsPackageJson = markers.entryNames.has("package.json");
      found.push(
        await findNearestDirWithMarker(deep, "chartYamlPath", HOME_OUTSIDE_FIXTURES),
        await findNearestDirWithAnyBasename(deep, ["cfg/settings.toml"], HOME_OUTSIDE_FIXTURES),
        await findNearestDirWithAnyBasename(deep, ["*.csproj"], HOME_OUTSIDE_FIXTURES),
        await findNearestDirWithAnyBasename(deep, ["nope.txt"], HOME_OUTSIDE_FIXTURES),
        await findNearestDirWithMarker(deep, "tsconfigPath", HOME_OUTSIDE_FIXTURES),
      );
      await writeFile(join(deep, "tsconfig.json"), "{}");
      found.push(await findNearestDirWithMarker(deep, "tsconfigPath", HOME_OUTSIDE_FIXTURES));
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(markerPaths, [
      join(root, ".choco-pi-lsp.json"),
      join(root, "tsconfig.json"),
      undefined,
      join(root, "Chart.yaml"),
      undefined,
    ]);
    assert.equal(listsPackageJson, true);
    assert.deepEqual(found, [root, root, root, undefined, root, deep]);
  });
});

interface SourceWalkOutcome {
  files: string[];
  buildArtifactSkips: number | undefined;
  generatedOrArtifactSkips: number | undefined;
  generatedNameOverrides: number | undefined;
}

function sourceWalkOutcome(root: string, result: SourceCollectionResult): SourceWalkOutcome {
  return {
    files: result.files.map((file) => relative(root, file)).sort(),
    buildArtifactSkips: result.buildArtifactSkips,
    generatedOrArtifactSkips: result.generatedOrArtifactSkips,
    generatedNameOverrides: result.generatedNameOverrides,
  };
}

const SOURCE_FILTER_FILES: ProjectFiles = [
  [".git/HEAD", "ref: refs/heads/main\n"],
  ["src/a.ts", "export const a = 1;\n"],
  ["src/a.js", "exports.a = 1;\n"],
  ["src/b.js", "exports.b = 1;\n"],
  ["src/c.pb.ts", "export const c = 1;\n"],
  ["src/d.ts", "// @generated\nexport const d = 1;\n"],
  ["src/e.ts", "export const e = 1;\n"],
];

test("source walks skip build artifacts and generated headers without blocking fs", async () => {
  await withProject(SOURCE_FILTER_FILES, async (root) => {
    const outcomes: SourceWalkOutcome[] = [];
    const siblings: Array<string | null> = [];
    const calls = await recordBlockingFsCalls(
      ["/clients/source-filter.ts", "/clients/source-walker.ts", "/clients/generated-artifacts.ts"],
      async () => {
        outcomes.push(
          sourceWalkOutcome(root, await collectSourceFilesWithBudget(root)),
          sourceWalkOutcome(root, await collectSourceFilesWithBudgetAsync(root)),
        );
        siblings.push(
          await findSourceSibling(join(root, "src", "a.js")),
          await findSourceSibling(join(root, "src", "b.js")),
        );
      },
    );
    assert.deepEqual(calls, []);
    const expected: SourceWalkOutcome = {
      files: [
        join("src", "a.ts"),
        join("src", "b.js"),
        join("src", "c.pb.ts"),
        join("src", "e.ts"),
      ],
      buildArtifactSkips: 1,
      generatedOrArtifactSkips: 1,
      generatedNameOverrides: 1,
    };
    assert.deepEqual(outcomes, [expected, expected]);
    assert.deepEqual(siblings, [join(root, "src", "a.ts"), null]);
  });
});

const LANGUAGE_FILES: ProjectFiles = [
  ["package.json", "{}"],
  ["Cargo.toml", '[package]\nname = "r"\n'],
  ["App.csproj", "<Project />\n"],
  ["prisma/schema.prisma", "datasource db {}\n"],
  ["packages/app/package.json", "{}"],
  ["packages/app/src/x.ts", "export const x = 1;\n"],
  ["db/prisma/schema.prisma", "datasource db {}\n"],
  ["db/models/user.prisma", "model User {}\n"],
];

test("project language markers and language roots resolve without blocking fs", async () => {
  await withProject(LANGUAGE_FILES, async (root) => {
    const appFile = join(root, "packages", "app", "src", "x.ts");
    let configured: Partial<Record<string, boolean>> = {};
    const roots: string[] = [];
    const calls = await recordBlockingFsCalls(
      ["/clients/language-profile.ts", "/clients/workspace-topology.ts"],
      async () => {
        configured = (await detectProjectLanguageProfile(root, [])).configured;
        roots.push(
          await resolveLanguageRootForFile(appFile, root),
          await resolveLanguageRootForFile(join(root, "db", "models", "user.prisma"), root),
          await resolveLanguageRootForFile(appFile, join(root, "packages", "app", "src")),
        );
      },
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(configured, {
      jsts: true,
      rust: true,
      prisma: true,
      toml: true,
      csharp: true,
    });
    assert.deepEqual(roots, [
      join(root, "packages", "app"),
      join(root, "db"),
      join(root, "packages", "app", "src"),
    ]);
  });
});

const TSCONFIG_FILES: ProjectFiles = [
  [
    "tsconfig.json",
    [
      "{",
      "  // aliases",
      '  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] } },',
      '  "references": [{ "path": "./packages/lib" }],',
      "}",
    ].join("\n"),
  ],
  ["src/util.ts", "export const util = 1;\n"],
  ["src/main.ts", "export {};\n"],
  ["packages/lib/tsconfig.json", JSON.stringify({ compilerOptions: { rootDir: "src" } })],
  ["packages/lib/package.json", JSON.stringify({ name: "@acme/lib" })],
  ["packages/lib/src/index.ts", "export const lib = 1;\n"],
];

test("tsconfig path aliases and project references resolve without blocking fs", async () => {
  await withProject(TSCONFIG_FILES, async (root) => {
    const importer = join(root, "src", "main.ts");
    const sources = ["@app/util", "@acme/lib", "left-pad", "./util"];
    const resolved: string[][] = [];
    let hasModuleGraph = true;
    const calls = await recordBlockingFsCalls(
      [
        "/clients/review-graph/tsconfig-paths.ts",
        "/clients/review-graph/workspace-modules.ts",
        "/clients/workspace-topology.ts",
      ],
      async () => {
        const resolution = await loadImportResolution(root, "typescript", importer, sources);
        hasModuleGraph = resolution.moduleGraph !== null;
        for (const source of sources) {
          resolved.push(
            await resolveImportToFiles(root, importer, "typescript", source, resolution),
          );
        }
      },
    );
    assert.deepEqual(calls, []);
    assert.equal(hasModuleGraph, false);
    assert.deepEqual(resolved, [
      [normalizeMapKey(join(root, "src", "util.ts"))],
      [normalizeMapKey(join(root, "packages", "lib", "src", "index.ts"))],
      [],
      [normalizeMapKey(join(root, "src", "util.ts"))],
    ]);
  });
});

function symbolGraph(entries: ReadonlyArray<readonly [string, number]>): FunctionCallGraph {
  return {
    callees: new Map(),
    callers: new Map(),
    edges: [],
    inDegree: new Map(entries),
    unresolvedRefs: 0,
    totalRefs: 0,
    builtAt: "test",
  };
}

const ARTIFACT_SYMBOLS = 70;
const CLEAN_SYMBOLS = 5;

function codebaseModelFiles(): ProjectFiles {
  const files: Array<readonly [string, string]> = [];
  for (let i = 0; i < ARTIFACT_SYMBOLS; i++) {
    files.push([`src/art${i}.ts`, "export {};\n"], [`src/art${i}.js`, "\n"]);
  }
  for (let i = 0; i < CLEAN_SYMBOLS; i++) files.push([`src/clean${i}.js`, "\n"]);
  return files;
}

function rankedSymbols(root: string): Array<readonly [string, number]> {
  const ranked: Array<readonly [string, number]> = [];
  for (let i = 0; i < ARTIFACT_SYMBOLS; i++) {
    ranked.push([`${join(root, "src", `art${i}.js`)}:artFn${i}:function:1`, 1000 - i]);
  }
  for (let i = 0; i < CLEAN_SYMBOLS; i++) {
    ranked.push([`${join(root, "src", `clean${i}.js`)}:cleanFn${i}:function:1`, 10 - i]);
  }
  return ranked;
}

test("the codebase model drops build-artifact symbols across probe batches without blocking fs", async () => {
  await withProject(codebaseModelFiles(), async (root) => {
    let names: string[] = [];
    const calls = await recordBlockingFsCalls(
      ["/clients/codebase-model.ts", "/clients/source-filter.ts"],
      async () => {
        const model = await buildCodebaseModel(symbolGraph(rankedSymbols(root)), root, 1_000_000);
        names = model.entries.map((entry) => entry.name);
      },
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(names, ["cleanFn0", "cleanFn1", "cleanFn2", "cleanFn3", "cleanFn4"]);
  });
});
