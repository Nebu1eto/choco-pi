import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { compile, obj, str } from "@earendil-works/pi-schema";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = (relative: string) =>
  JSON.stringify(pathToFileURL(path.join(packageRoot, relative)).href);
const isGraphBody = compile(obj({ signature: str() }, { open: true })).check;
const RESTRICTED = ["--permission", "--allow-fs-read=*", "--allow-fs-write=*"];

interface Sandbox {
  root: string;
  cwd: string;
}

async function withSandbox(run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-persist-worker-"));
  try {
    const cwd = path.join(root, "project");
    await mkdir(cwd, { recursive: true });
    await run({ root, cwd });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runChild(root: string, lines: string[], flags: string[] = []): Promise<void> {
  const script = path.join(root, "child.mjs");
  await writeFile(script, lines.join("\n"));
  await execFileAsync(process.execPath, [...flags, script], {
    cwd: root,
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_ENV: "test",
      CHOCO_PI_LSP_TEST_MODE: "0",
      CHOCO_PI_LSP_HOME: path.join(root, "home"),
      PILENS_DATA_DIR: path.join(root, "data"),
      CHOCO_PI_LSP_GRAPH_PERSIST_DEBOUNCE_MS: "0",
    },
  });
}

async function cacheDirOf(root: string): Promise<string> {
  const [slug] = await readdir(path.join(root, "data"));
  return path.join(root, "data", slug ?? "", "cache");
}

async function readGzText(root: string, name: string): Promise<string> {
  return gunzipSync(await readFile(path.join(await cacheDirOf(root), name))).toString("utf-8");
}

async function latencyLines(root: string, phase: string): Promise<string[]> {
  const log = await readFile(path.join(root, "home", "latency.log"), "utf-8");
  return log.split("\n").filter((line) => line.includes('"phase":"' + phase + '"'));
}

const graphPrelude = (cwd: string) => [
  "const persist = await import(" + moduleUrl("clients/review-graph/builder/persist.ts") + ");",
  "const flush = await import(" + moduleUrl("clients/review-graph/builder/persist-flush.ts") + ");",
  'const { existsSync } = await import("node:fs");',
  "const cwd = " + JSON.stringify(cwd) + ";",
  'const graph = { version: "test", builtAt: new Date().toISOString(), nodes: new Map(), edges: [],',
  "  edgesByFrom: new Map(), edgesByTo: new Map(), fileNodes: new Map(), symbolNodesByFile: new Map() };",
  "const save = async (signature) => {",
  "  await persist.persistGraph(cwd, signature, new Map(), undefined, graph);",
  "  const target = await flush.reviewGraphCachePath(cwd);",
  "  for (let attempt = 0; attempt < 500 && !existsSync(target); attempt++)",
  "    await new Promise((resolve) => setTimeout(resolve, 10));",
  "  await flush.waitForReviewGraphPersistsForTests();",
  "};",
];

async function assertGraphSaved(root: string, offloaded: boolean): Promise<void> {
  const parsed: unknown = JSON.parse(await readGzText(root, "review-graph.json.gz"));
  assert.equal(isGraphBody(parsed) ? parsed.signature : undefined, "sig");
  const [line] = await latencyLines(root, "review_graph_persist");
  assert.match(line ?? "", new RegExp('"offloaded":' + offloaded));
}

test("a review graph is saved by a real worker thread", async () => {
  await withSandbox(async ({ root, cwd }) => {
    await runChild(root, [...graphPrelude(cwd), 'await save("sig");']);
    await assertGraphSaved(root, true);
  });
});

test("a review graph save falls back to the main thread when no worker can start", async () => {
  await withSandbox(async ({ root, cwd }) => {
    await runChild(
      root,
      [
        ...graphPrelude(cwd),
        'await save("first");',
        'await (await import("node:fs/promises")).rm(await flush.reviewGraphCachePath(cwd));',
        'await save("sig");',
      ],
      RESTRICTED,
    );
    const home = path.join(root, "home");
    const logs = await Promise.all(
      (await readdir(home, { recursive: true }))
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFile(path.join(home, name), "utf-8")),
    );
    const fallbacks = logs
      .join("\n")
      .split("\n")
      .filter((line) => line.includes('"phase":"worker_fallback"'));
    assert.equal(fallbacks.length, 1);
    await assertGraphSaved(root, false);
  });
});
