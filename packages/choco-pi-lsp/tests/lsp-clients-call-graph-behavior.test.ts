import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCallGraph,
  loadCallGraphAsync,
  saveCallGraphAsync,
  type CallGraphEvidenceCoverage,
  type FunctionCallGraph,
} from "../clients/call-graph.ts";
import type { Symbol, SymbolKind, SymbolRef } from "../clients/symbol-types.ts";

const A = "/p/a.ts";
const B = "/p/b.ts";
const C = "/p/c.ts";

function symbolAt(
  filePath: string,
  name: string,
  kind: SymbolKind,
  line: number,
  endLine: number,
): Symbol {
  return {
    id: `${filePath}:${name}:${kind}:${line}`,
    name,
    kind,
    filePath,
    line,
    endLine,
    column: 0,
    isExported: true,
  };
}

const main = symbolAt(A, "main", "function", 1, 10);
const helperA = symbolAt(A, "helperA", "function", 12, 20);
const klass = symbolAt(A, "Klass", "class", 30, 40);
const run = symbolAt(B, "run", "function", 1, 10);
const sharedB = symbolAt(B, "shared", "function", 12, 15);
const sharedC = symbolAt(C, "shared", "function", 1, 5);
const util = symbolAt(C, "util", "method", 7, 9);

function refAt(filePath: string, line: number, extra: Partial<SymbolRef>): SymbolRef {
  return { symbolId: "", filePath, line, column: 0, ...extra };
}

const exactCall = { resolution: "exact", evidenceKind: "calls", referenceKind: "call" } as const;

function fixtureSymbols(): Map<string, Symbol[]> {
  return new Map([
    [A, [main, helperA, klass]],
    [B, [run, sharedB]],
    [C, [sharedC, util]],
  ]);
}

function fixtureRefs(): Map<string, SymbolRef[]> {
  return new Map([
    [
      A,
      [
        refAt(A, 2, { symbolName: "Thing", referenceKind: "type" }),
        refAt(A, 3, { symbolName: "run", evidenceKind: "references", referenceKind: "unknown" }),
        refAt(A, 4, { ...exactCall, targetId: run.id, callerSymbolId: main.id }),
        refAt(A, 5, { ...exactCall, targetId: run.id, callerSymbolId: main.id }),
        refAt(A, 6, { ...exactCall, targetId: "/p/missing.ts:gone:function:1" }),
        refAt(A, 7, { ...exactCall, targetId: run.id, resolution: "name-only" }),
        refAt(A, 8, { symbolName: "Promise" }),
        refAt(A, 9, { symbolName: "nonexistent" }),
        refAt(A, 13, { symbolName: "helperA" }),
        refAt(A, 15, { symbolName: "shared" }),
        refAt(A, 16, { symbolName: "shared", evidenceKind: "calls", referenceKind: "call" }),
        refAt(A, 50, { symbolName: "util" }),
        refAt(A, 51, { symbolId: util.id }),
      ],
    ],
    [
      B,
      [
        refAt(B, 2, { ...exactCall, targetId: sharedB.id, callerSymbolId: run.id }),
        refAt(B, 3, {
          ...exactCall,
          resolution: "import",
          evidenceKind: "references",
          targetId: helperA.id,
          callerSymbolId: run.id,
        }),
        refAt(B, 4, {
          evidenceKind: "calls",
          referenceKind: "call",
          targetId: helperA.id,
          callerSymbolId: run.id,
        }),
      ],
    ],
  ]);
}

function inputCoverage(
  overrides: Partial<CallGraphEvidenceCoverage> = {},
): CallGraphEvidenceCoverage {
  return {
    totalEvidence: 20,
    callsEvidence: 15,
    referencesEvidence: 5,
    eligibleEvidence: 10,
    resolvedEvidence: 10,
    unresolvedEvidence: 4,
    typeOnlyEvidence: 2,
    unsupportedEvidence: 0,
    sameFileEvidence: 4,
    duplicateEvidence: 1,
    complete: true,
    languages: { typescript: "complete" },
    ...overrides,
  };
}

function edgeSummaries(
  graph: FunctionCallGraph,
): Array<
  readonly [string, string, string | undefined, string | undefined, number | undefined, number]
> {
  return graph.edges.map(
    (edge) =>
      [
        edge.callerKey,
        edge.calleeKey,
        edge.evidenceKind,
        edge.resolution,
        edge.evidenceCount,
        edge.weight,
      ] as const,
  );
}

function adjacency(map: Map<string, Set<string>>): Array<[string, string[]]> {
  return [...map].map(([key, values]) => [key, [...values]]);
}

test("buildCallGraph resolves, weights, and deduplicates call evidence", () => {
  const graph = buildCallGraph(fixtureSymbols(), fixtureRefs());
  assert.deepEqual(edgeSummaries(graph), [
    [main.id, run.id, "calls", "exact", 2, 1],
    [helperA.id, sharedB.id, undefined, "name-only", 1, 0.5],
    [helperA.id, sharedC.id, undefined, "name-only", 1, 0.5],
    ["file:/p/a.ts", util.id, undefined, "exact", 2, 1],
    [run.id, helperA.id, "mixed", "import", 2, 1],
  ]);
  assert.deepEqual(graph.edges[0], {
    callerFile: A,
    callerSymbol: "main",
    callerKey: main.id,
    callerKind: "function",
    callerLine: 1,
    callerColumn: 0,
    calleeFile: B,
    calleeSymbol: "run",
    calleeKey: run.id,
    calleeKind: "function",
    calleeLine: 1,
    calleeColumn: 0,
    evidenceKind: "calls",
    resolution: "exact",
    evidenceCount: 2,
    weight: 1,
  });
  assert.deepEqual(adjacency(graph.callees), [
    [main.id, [run.id]],
    [helperA.id, [sharedB.id, sharedC.id]],
    ["file:/p/a.ts", [util.id]],
    [run.id, [helperA.id]],
  ]);
  assert.deepEqual(adjacency(graph.callers), [
    [run.id, [main.id]],
    [sharedB.id, [helperA.id]],
    [sharedC.id, [helperA.id]],
    [util.id, ["file:/p/a.ts"]],
    [helperA.id, [run.id]],
  ]);
  assert.deepEqual(
    [...graph.inDegree],
    [
      [run.id, 1],
      [sharedB.id, 0.5],
      [sharedC.id, 0.5],
      [util.id, 1],
      [helperA.id, 1],
    ],
  );
});

test("buildCallGraph counts evidence coverage when none is supplied", () => {
  const graph = buildCallGraph(fixtureSymbols(), fixtureRefs());
  assert.equal(graph.unresolvedRefs, 4);
  assert.equal(graph.totalRefs, 16);
  assert.deepEqual(graph.coverage, {
    totalEvidence: 16,
    callsEvidence: 13,
    referencesEvidence: 3,
    eligibleEvidence: 7,
    resolvedEvidence: 7,
    unresolvedEvidence: 4,
    typeOnlyEvidence: 1,
    unsupportedEvidence: 3,
    sameFileEvidence: 1,
    duplicateEvidence: 3,
    complete: false,
  });
});

test("buildCallGraph adjusts supplied coverage without mutating it", () => {
  const supplied = inputCoverage();
  const graph = buildCallGraph(fixtureSymbols(), fixtureRefs(), supplied);
  assert.deepEqual(
    graph.coverage,
    inputCoverage({
      eligibleEvidence: 9,
      resolvedEvidence: 9,
      sameFileEvidence: 5,
      duplicateEvidence: 4,
    }),
  );
  assert.equal(graph.unresolvedRefs, 4);
  assert.equal(graph.totalRefs, 20);
  assert.deepEqual(supplied, inputCoverage());
});

test("buildCallGraph reports completeness only for fully covered languages with evidence", () => {
  const partial = buildCallGraph(
    fixtureSymbols(),
    fixtureRefs(),
    inputCoverage({ languages: { typescript: "partial" } }),
  );
  assert.equal(partial.coverage?.complete, false);
  const empty = buildCallGraph(new Map(), new Map(), inputCoverage({ totalEvidence: 0 }));
  assert.equal(empty.coverage?.complete, false);
  const covered = buildCallGraph(new Map(), new Map(), inputCoverage());
  assert.equal(covered.coverage?.complete, true);
});

const identity = { reviewGraphVersion: "v1", reviewGraphSignature: "sig" };

async function withCacheDir(run: (cwd: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-call-graph-"));
  const previous = process.env.PILENS_DATA_DIR;
  process.env.PILENS_DATA_DIR = path.join(root, "data");
  try {
    const cwd = path.join(root, "project");
    await run(cwd);
  } finally {
    if (previous === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function savedGraph(): FunctionCallGraph {
  return buildCallGraph(
    fixtureSymbols(),
    fixtureRefs(),
    inputCoverage({
      totalEvidence: 16,
      callsEvidence: 13,
      referencesEvidence: 3,
      eligibleEvidence: 8,
      resolvedEvidence: 8,
      unresolvedEvidence: 4,
      typeOnlyEvidence: 1,
      unsupportedEvidence: 3,
      sameFileEvidence: 0,
      duplicateEvidence: 0,
      complete: false,
    }),
  );
}

test("a saved call graph loads back identically when its identity matches", async () => {
  await withCacheDir(async (cwd) => {
    const graph = savedGraph();
    await saveCallGraphAsync(cwd, graph, identity);
    const loaded = await loadCallGraphAsync(cwd, identity);
    assert.ok(loaded);
    assert.deepEqual(loaded.identity, identity);
    assert.deepEqual({ ...loaded.graph, edges: [] }, { ...graph, edges: [] });
    assert.equal(JSON.stringify(loaded.graph.edges), JSON.stringify(graph.edges));
    assert.equal(
      await loadCallGraphAsync(cwd, { ...identity, reviewGraphSignature: "other" }),
      undefined,
    );
  });
});

type GraphCorruption = (graph: FunctionCallGraph, coverage: CallGraphEvidenceCoverage) => void;

const corruptions: ReadonlyArray<readonly [string, GraphCorruption]> = [
  [
    "blank builtAt",
    (graph) => {
      graph.builtAt = " ";
    },
  ],
  [
    "out-of-range edge weight",
    (graph) => {
      graph.edges[0].weight = 0;
    },
  ],
  [
    "duplicate edge pair",
    (graph) => {
      graph.edges.push({ ...graph.edges[0] });
    },
  ],
  [
    "mismatched callee symbol",
    (graph) => {
      graph.edges[0].calleeSymbol = "other";
    },
  ],
  [
    "missing callee adjacency",
    (graph) => {
      graph.callees.delete(main.id);
    },
  ],
  [
    "wrong in-degree",
    (graph) => {
      graph.inDegree.set(run.id, 3);
    },
  ],
  [
    "inconsistent evidence totals",
    (_graph, coverage) => {
      coverage.callsEvidence = 1;
    },
  ],
  [
    "complete with unsupported evidence",
    (_graph, coverage) => {
      coverage.complete = true;
    },
  ],
  [
    "blank language name",
    (_graph, coverage) => {
      coverage.languages = { "": "complete" };
    },
  ],
  [
    "mismatched totalRefs",
    (graph) => {
      graph.totalRefs = 15;
    },
  ],
];

test("a corrupted call graph cache is rejected", async () => {
  await withCacheDir(async (cwd) => {
    for (const [label, corrupt] of corruptions) {
      const graph = savedGraph();
      const coverage = graph.coverage;
      assert.ok(coverage);
      corrupt(graph, coverage);
      await saveCallGraphAsync(cwd, graph, identity);
      assert.equal(await loadCallGraphAsync(cwd, identity), undefined, label);
    }
  });
});
