import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { CascadeRun } from "../clients/cascade-types.ts";
import { computeCascadeForFile, resetDispatchBaselines } from "../clients/dispatch/integration.ts";
import type { DiagnosticBinding, TouchFileResult } from "../clients/lsp/diagnostic-binding.ts";
import type { LSPDiagnostic } from "../clients/lsp/client.ts";
import { getLSPService, resetLSPService } from "../clients/lsp/index.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

interface SnapshotEntry {
  diags: LSPDiagnostic[];
  ts: number;
  binding?: DiagnosticBinding;
}

interface CascadeHarness {
  dir: string;
  touched: string[];
  file(name: string): string;
}

const CLEAN: TouchFileResult = { diags: [], confirmation: "confirmed" };

function typeError(line: number): LSPDiagnostic {
  return {
    severity: 1,
    message: "Argument of type 'number' is not assignable",
    code: 2345,
    source: "ts",
    range: { start: { line, character: 20 }, end: { line, character: 21 } },
  };
}

async function createCascadeWorkspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-sub-cascade-")));
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", type: "module" }),
  );
  await writeFile(
    path.join(dir, "a.ts"),
    "export function greet(name: string): string {\n  return name;\n}\n",
  );
  await writeFile(
    path.join(dir, "b.ts"),
    'import { greet } from "./a.ts";\nexport const b = greet(1);\n',
  );
  await writeFile(
    path.join(dir, "c.ts"),
    'import { greet } from "./a.ts";\nexport const c = greet("y");\n',
  );
  await writeFile(path.join(dir, "notes.md"), "# notes\n");
  await writeFile(path.join(dir, "Main.java"), "class Main {}\n");
  return dir;
}

function stubLsp(
  harness: CascadeHarness,
  touch: (fileName: string) => TouchFileResult,
  snapshots: Array<[string, SnapshotEntry]> = [],
): void {
  const service = getLSPService();
  service.getAllDiagnostics = () =>
    Promise.resolve(
      new Map(snapshots.map(([name, entry]) => [normalizeMapKey(harness.file(name)), entry])),
    );
  service.references = () => Promise.resolve([]);
  service.getCapabilitySnapshots = () => Promise.resolve([]);
  service.getClientForFile = () => Promise.resolve(undefined);
  service.touchFile = (filePath) => {
    const name = path.basename(filePath);
    harness.touched.push(name);
    return Promise.resolve(touch(name));
  };
}

async function withCascadeWorkspace(t: import("node:test").TestContext): Promise<CascadeHarness> {
  const dir = await createCascadeWorkspace();
  resetDispatchBaselines(dir);
  t.after(async () => {
    resetLSPService();
    resetDispatchBaselines(dir);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, touched: [], file: (name) => path.join(dir, name) };
}

function cascadeFor(harness: CascadeHarness, name: string, seq: number): Promise<CascadeRun> {
  return computeCascadeForFile(harness.file(name), harness.dir, { turnSeq: seq, writeSeq: seq });
}

function neighborSummary(run: CascadeRun): unknown[] {
  return (run.result?.neighbors ?? []).map((n) => [
    path.basename(n.filePath),
    n.reason,
    n.lspTouched,
    n.diagnostics.map((d) => [d.id, d.line, d.column, d.rule]),
  ]);
}

const B_ERROR_OUTPUT = [
  "🕸️ Impact cascade from edited file:",
  "Direct importers: b.ts, c.ts",
  "Check next: b.ts, c.ts",
  "Risk: exported symbol changed",
  "📐 Cascade errors in 1 neighbor file(s) — fix before finishing turn:",
  '<diagnostics file="b.ts" reason="imports">',
  "  line 2, col 21 rule=ts:2345: Argument of type 'number' is not assignable",
  "</diagnostics>",
].join("\n");

test("cascade skips primaries with blockers, non-code files, and unsupported graph kinds", async (t) => {
  const harness = await withCascadeWorkspace(t);
  stubLsp(harness, () => CLEAN);
  const skip = (filePath: string, skipReason: string) => ({
    filePath,
    result: undefined,
    neighborCount: 0,
    diagnosticCount: 0,
    skipReason,
  });

  assert.deepEqual(
    await computeCascadeForFile(harness.file("a.ts"), harness.dir, { hasBlockers: true }),
    skip(harness.file("a.ts"), "blockers"),
  );
  assert.deepEqual(
    await computeCascadeForFile(harness.file("notes.md"), harness.dir),
    skip(harness.file("notes.md"), "non_code"),
  );
  assert.deepEqual(
    await computeCascadeForFile(harness.file("Main.java"), harness.dir),
    skip(harness.file("Main.java"), "non_code"),
  );
  assert.deepEqual(harness.touched, []);
});

test("cascade touches cold importers and reports their errors with the impact header", async (t) => {
  const harness = await withCascadeWorkspace(t);
  stubLsp(harness, (name) =>
    name === "b.ts" ? { diags: [typeError(1)], confirmation: "confirmed" } : CLEAN,
  );

  const run = await cascadeFor(harness, "a.ts", 1);
  assert.deepEqual(harness.touched.sort(), ["b.ts", "c.ts"]);
  assert.equal(run.neighborCount, 2);
  assert.equal(run.diagnosticCount, 1);
  assert.equal(run.skipReason, undefined);
  assert.deepEqual(
    run.result?.impact.directImporters.map((p) => path.basename(p)),
    ["b.ts", "c.ts"],
  );
  assert.deepEqual(run.result?.impact.riskFlags, ["exported symbol changed"]);
  assert.deepEqual(neighborSummary(run), [
    ["b.ts", "imports", true, [["lsp:2345:1", 2, 21, "ts:2345"]]],
    ["c.ts", "imports", true, []],
  ]);
  assert.equal(run.result?.formatted, B_ERROR_OUTPUT);

  harness.touched.length = 0;
  const repeat = await cascadeFor(harness, "a.ts", 2);
  assert.deepEqual(harness.touched, ["b.ts"]);
  assert.deepEqual(repeat, {
    filePath: harness.file("a.ts"),
    result: undefined,
    neighborCount: 2,
    diagnosticCount: 0,
    skipReason: "clean",
  });
});

test("cascade reports clean and neighbourless files", async (t) => {
  const harness = await withCascadeWorkspace(t);
  stubLsp(harness, () => CLEAN);

  const clean = await cascadeFor(harness, "a.ts", 4);
  assert.equal(clean.skipReason, "clean");
  assert.equal(clean.neighborCount, 2);

  const leaf = await cascadeFor(harness, "b.ts", 4);
  assert.equal(leaf.skipReason, "no_neighbors");
  assert.equal(leaf.neighborCount, 0);
});

test("cascade reads fresh snapshots passively and re-touches binding-rejected ones", async (t) => {
  const harness = await withCascadeWorkspace(t);
  stubLsp(harness, () => CLEAN, [
    ["b.ts", { diags: [typeError(1)], ts: Date.now() }],
    ["c.ts", { diags: [typeError(0)], ts: Date.now(), binding: { boundToCurrentDisk: false } }],
  ]);

  const run = await cascadeFor(harness, "a.ts", 5);
  assert.deepEqual(harness.touched, ["c.ts"]);
  assert.equal(run.diagnosticCount, 1);
  assert.deepEqual(neighborSummary(run), [
    ["b.ts", "imports", false, [["lsp:2345:1", 2, 21, "ts:2345"]]],
    ["c.ts", "imports", true, []],
  ]);
  assert.equal(run.result?.formatted, B_ERROR_OUTPUT);
});

test("cascade falls back to fresh snapshot errors when neighbor touches fail", async (t) => {
  const harness = await withCascadeWorkspace(t);
  stubLsp(harness, () => {
    throw new Error("touch exploded");
  }, [["c.ts", { diags: [typeError(0)], ts: Date.now() - 1 }]]);

  const run = await cascadeFor(harness, "a.ts", 6);
  assert.equal(run.diagnosticCount, 1);
  assert.deepEqual(neighborSummary(run), [
    ["c.ts", "imports", false, [["lsp:2345:0", 1, 21, "ts:2345"]]],
    ["b.ts", "fallback", false, []],
  ]);

  resetDispatchBaselines(harness.dir);
  stubLsp(harness, () => {
    throw new Error("touch exploded");
  });
  const withoutSnapshots = await cascadeFor(harness, "a.ts", 7);
  assert.equal(withoutSnapshots.skipReason, "clean");
  assert.equal(withoutSnapshots.neighborCount, 2);
});
