import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import {
  moduleReport,
  readEnclosing,
  readSymbol,
  renderCompactModuleReport,
} from "../clients/module-report.ts";
import { buildOrUpdateGraph } from "../clients/review-graph/builder.ts";

const SERVICE_SOURCE = [
  'import { readFile } from "node:fs/promises";',
  'import { helper } from "./helper.ts";',
  'import lodash from "lodash";',
  "",
  "export interface Options {",
  "  verbose: boolean;",
  "}",
  "",
  "export class Service {",
  "  private count = 0;",
  "",
  "  start(options: Options): void {",
  "    setTimeout(() => {",
  "      this.count += 1;",
  "    }, 10);",
  "  }",
  "",
  "  async load(path: string): Promise<string> {",
  '    return readFile(path, "utf-8").then((text) => text.trim());',
  "  }",
  "}",
  "",
  "export function register(pi: { on(event: string, cb: (ctx: unknown) => void): void }): void {",
  '  pi.on("session_start", (ctx) => {',
  "    void ctx;",
  "  });",
  "}",
  "",
  "const handlers = {",
  "  onSave: () => helper(),",
  "};",
  "",
  "function internalHelper(value: number): number {",
  "  const doubled = value * 2;",
  "  return doubled + lodash.size(handlers);",
  "}",
  "",
  "export const compute = (input: number): number => internalHelper(input);",
  "",
  "export function start(): void {}",
].join("\n");

async function withProject(
  files: Record<string, string>,
  run: (cwd: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-module-report-"));
  const previousDataDir = process.env.PILENS_DATA_DIR;
  process.env.PILENS_DATA_DIR = path.join(root, "data");
  try {
    const cwd = path.join(root, "proj");
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(cwd, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    await run(cwd);
  } finally {
    if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true });
  }
}

const COLD_FILES = {
  "src/service.ts": `${SERVICE_SOURCE}\n`,
  "src/helper.ts": "export function helper(): void {}\n",
  "notes.txt": "plain\n",
};

const COLD_COMPACT_REPORT = [
  "src/service.ts jsts 41L — 8 symbols, 5 exported | imports: helper, lodash, promises",
  "API:",
  "  5-7    iface Options",
  "  9-21   class Service",
  "    12-16  fn    start(options: Options)",
  "    18-20  fn    load(path: string)  [async]",
  "  23-27  fn    register(pi: { on(event: string, cb: (ctx: unknown) => void): void })",
  "  38-38  fn    compute(input: number)",
  "  40-40  fn    start()",
  "INTERNAL:",
  "  33-36  fn    internalHelper(value: number)",
  "CALLBACKS:",
  "  13-15  timer_callback      setTimeout@13  [detached timer]  (in start)",
  '  19-19  promise_callback    readFile(path, "utf-8").then@19  (in load)',
  '  24-26  event_handler       pi.on("session_start")@24  [captures ctx, lifecycle]  (in register)',
  "  30-30  object_property_callbackonSave@30",
  "  38-38  assigned_callback   compute.compute@38  (in compute)",
  "CALL GRAPH:",
  "  unavailable (review-graph-missing)",
  "RECOMMENDED:",
  '  24-26  pi.on("session_start")@24  — captures ctx, lifecycle',
  "  13-15  setTimeout@13  — detached timer",
  "  5-7    Options  — exported",
  "  9-21   Service  — exported",
  "  12-16  start  — exported",
].join("\n");

test("a cold module report outlines symbols, imports, and callbacks from syntax", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const compact = await moduleReport("src/service.ts", cwd, {
      view: "compact",
      callGraph: true,
      blastRadius: true,
    });
    assert.equal(renderCompactModuleReport(compact), COLD_COMPACT_REPORT);
    assert.deepEqual(compact.provenance, {
      symbols: "syntax",
      imports: "syntax",
      usedBy: "none",
      callbacks: "heuristic-tree-sitter",
      blastRadius: "none",
      callGraph: "none",
    });

    const report = await moduleReport("src/service.ts", cwd);
    assert.equal(report.view, undefined);
    assert.equal(report.warnings, undefined);
    assert.equal(report.callbackSupport, "tuned");
    assert.deepEqual(report.imports, {
      external: ["lodash", "node:fs/promises"],
      internal: ["src/helper.ts"],
    });
    assert.deepEqual(report.semantic, {
      source: "none",
      references: false,
      implementations: false,
    });
    assert.deepEqual(report.callbacks[2], {
      name: 'pi.on("session_start")@24',
      kind: "event_handler",
      rawKind: "arrow_function",
      startLine: 24,
      endLine: 26,
      signature: "(ctx) => {",
      parentChain: ["register"],
      flags: ["captures ctx", "lifecycle"],
    });
  });
});

test("the summary view drops callbacks and member flags and honors the focus", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const report = await moduleReport("src/service.ts", cwd, { view: "summary", focus: "load" });
    assert.equal(report.view, "summary");
    assert.deepEqual(report.callbacks, []);
    assert.equal(report.provenance?.callbacks, "none");
    assert.deepEqual(report.api[1]?.members?.[1], {
      name: "load",
      kind: "method",
      startLine: 18,
      endLine: 20,
      exported: true,
      signature: "(path: string)",
    });
    assert.deepEqual(report.recommendedReads[0], {
      reason: "matches focus, exported",
      symbol: "load",
      startLine: 18,
      endLine: 20,
    });
  });
});

test("missing and unsupported files produce unavailable reports", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const missing = await moduleReport("src/nope.ts", cwd);
    assert.equal(renderCompactModuleReport(missing), "src/nope.ts — unavailable");
    assert.equal(missing.provenance, undefined);
    const text = await moduleReport("notes.txt", cwd);
    assert.equal(text.available, false);
    assert.equal(text.lineCount, 2);
    assert.equal(text.callbackSupport, "generic");
    assert.deepEqual(text.provenance, {
      symbols: "none",
      imports: "none",
      usedBy: "none",
      callbacks: "none",
    });
  });
});

const WARM_FILES = {
  "src/lib.ts":
    "import { x } from 'ext';\nexport function shared(a: number): number {\n  return a + 1;\n}\nexport class Box {\n  get(): number {\n    return shared(1);\n  }\n}\n",
  "src/a.ts":
    "import { shared, Box } from './lib.ts';\nexport function useIt(): number {\n  return shared(2) + new Box().get();\n}\n",
  "src/b.ts":
    "import { shared } from './lib.ts';\nexport const v = shared(3);\nexport function again(): number { return shared(4); }\n",
};

const WARM_COMPACT_REPORT = [
  "src/lib.ts jsts 10L — 3 symbols, 2 exported | imports: ext",
  "API:",
  "  2-4    fn    shared(a: number)  used-by: src/a.ts",
  "  5-9    class Box",
  "    6-8    fn    get()",
  "CALL GRAPH:",
  "  unavailable (stale)",
  "RECOMMENDED:",
  "  2-4    shared  — exported, used by 1",
  "  6-8    get  — exported",
  "  5-9    Box  — exported",
].join("\n");

test("a cached review graph supplies imports, users, and the blast radius", async () => {
  await withProject(WARM_FILES, async (cwd) => {
    await buildOrUpdateGraph(cwd, [], new FactStore());
    const report = await moduleReport("src/lib.ts", cwd, {
      blastRadius: true,
      callGraph: true,
      maxRefsPerSymbol: 1,
    });
    assert.equal(renderCompactModuleReport(report), WARM_COMPACT_REPORT);
    assert.deepEqual(report.provenance, {
      symbols: "syntax",
      imports: "cached-review-graph",
      usedBy: "cached-review-graph",
      callbacks: "heuristic-tree-sitter",
      blastRadius: "cached-review-graph",
      callGraph: "none",
    });
    assert.deepEqual(
      report.blastRadius?.files.map((file) => [file.file, file.dependents, file.relations]),
      [
        ["src/a.ts", 2, ["calls", "imports"]],
        ["src/b.ts", 2, ["calls", "imports"]],
      ],
    );
    assert.ok(report.graphBuiltAt);

    const summary = await moduleReport("src/lib.ts", cwd, { view: "summary", blastRadius: true });
    assert.equal(summary.blastRadius, undefined);

    await writeFile(path.join(cwd, "src/new.ts"), "export function fresh(): void {}\n");
    const fresh = await moduleReport("src/new.ts", cwd);
    assert.equal(fresh.warnings?.length, 1);
    assert.match(fresh.warnings?.[0] ?? "", /has no node for it/);
    assert.equal(fresh.provenance?.imports, "syntax");
  });
});

test("readSymbol finds symbols, qualified members, and callbacks", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const filePath = path.join(cwd, "src/service.ts");
    const qualified = await readSymbol("src/service.ts", "Service.start", cwd);
    assert.equal(qualified.kind, "method");
    assert.equal(qualified.ambiguous, undefined);
    const ambiguous = await readSymbol("src/service.ts", "start", cwd);
    assert.deepEqual(ambiguous.ambiguous, { count: 2, kinds: ["method", "function"] });
    assert.equal(ambiguous.startLine, 12);
    const byKind = await readSymbol("src/service.ts", "start", cwd, { kind: "function" });
    assert.deepEqual(byKind, {
      found: true,
      path: filePath,
      name: "start",
      kind: "function",
      startLine: 40,
      endLine: 40,
      signature: "()",
      source: "export function start(): void {}",
    });
    const callback = await readSymbol("src/service.ts", "setTimeout@13", cwd);
    assert.equal(callback.kind, "timer_callback");
    assert.equal(callback.source, "    setTimeout(() => {\n      this.count += 1;\n    }, 10);");
  });
});

test("readSymbol reports misses with similar-name suggestions", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const filePath = path.join(cwd, "src/service.ts");
    assert.deepEqual(await readSymbol("src/service.ts", "registr", cwd), {
      found: false,
      path: filePath,
      name: "registr",
      suggestions: ["register"],
    });
    assert.deepEqual(await readSymbol("src/service.ts", "zzzzzzzzzz", cwd), {
      found: false,
      path: filePath,
      name: "zzzzzzzzzz",
    });
    assert.deepEqual(await readSymbol("notes.txt", "x", cwd), {
      found: false,
      path: path.join(cwd, "notes.txt"),
      name: "x",
    });
  });
});

test("readEnclosing selects the smallest enclosing symbol or callback", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const inCallback = await readEnclosing("src/service.ts", 14, cwd);
    assert.equal(inCallback.name, "setTimeout@13");
    assert.deepEqual(inCallback.parentChain, ["start"]);
    assert.deepEqual(inCallback.selection, {
      strategy: "range-containment",
      source: "tree-sitter",
      confidence: "high",
    });
    const asType = await readEnclosing("src/service.ts", 14, cwd, { kinds: ["type"] });
    assert.equal(asType.name, "Service");
    assert.equal(asType.parentChain, undefined);
    const fractional = await readEnclosing("src/service.ts", 34.7, cwd);
    assert.equal(fractional.line, 34);
    assert.equal(fractional.name, "internalHelper");
    assert.deepEqual(await readEnclosing("src/service.ts", 4, cwd), {
      found: false,
      path: path.join(cwd, "src/service.ts"),
      line: 4,
    });
  });
});

test("readEnclosing handles oversized symbols by error, slice, or outline", async () => {
  await withProject(COLD_FILES, async (cwd) => {
    const asClass = { kinds: ["class"], maxLines: 5 };
    const refused = await readEnclosing("src/service.ts", 19, cwd, asClass);
    assert.equal(refused.found, false);
    assert.equal(refused.error, "Enclosing class spans 13 lines, above max_lines 5");
    assert.equal(refused.selection, undefined);
    const slice = await readEnclosing("src/service.ts", 19, cwd, {
      ...asClass,
      onOversize: "slice",
      aroundLine: 3,
    });
    assert.equal(slice.found, true);
    assert.equal(slice.partial, true);
    assert.deepEqual(
      [slice.startLine, slice.endLine, slice.enclosingStartLine, slice.enclosingEndLine],
      [18, 20, 9, 21],
    );
    assert.equal(slice.selection?.strategy, "oversize-slice");
    const outline = await readEnclosing("src/service.ts", 11, cwd, {
      kinds: ["class", "method"],
      maxLines: 5,
      onOversize: "outline",
    });
    assert.equal(outline.found, false);
    assert.equal(outline.selection?.strategy, "oversize-outline");
    assert.deepEqual(
      outline.outline?.map((item) => [
        item.name,
        item.kind,
        item.startLine,
        item.endLine,
        item.parentChain,
      ]),
      [
        ["start", "method", 12, 16, ["Service"]],
        ["load", "method", 18, 20, ["Service"]],
      ],
    );
  });
});
