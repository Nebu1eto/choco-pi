import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateGraphToFiles,
  computeLayout,
  renderMapHtml,
  type AggregatedFileGraph,
} from "../clients/lsp-map.ts";
import type {
  ReviewGraph,
  ReviewGraphEdge,
  ReviewGraphNode,
} from "../clients/review-graph/types.ts";

function graphOf(nodes: ReviewGraphNode[], edges: ReviewGraphEdge[]): ReviewGraph {
  return {
    version: "test",
    builtAt: "test",
    nodes: new Map(nodes.map((node) => [node.id, node])),
    edges,
    edgesByFrom: new Map(),
    edgesByTo: new Map(),
    fileNodes: new Map(),
    symbolNodesByFile: new Map(),
    changedSymbolsByFile: new Map(),
  };
}

function fileNode(filePath: string, language = "typescript"): ReviewGraphNode {
  return { id: `file:${filePath}`, kind: "file", language, filePath };
}

function symbolNode(
  filePath: string,
  name: string,
  symbolKind = "function",
  line = 1,
): ReviewGraphNode {
  const language = filePath.endsWith(".js") ? "javascript" : "typescript";
  return {
    id: `${filePath}:${name}:${symbolKind}:${line}`,
    kind: "symbol",
    language,
    filePath,
    symbolName: name,
    symbolKind,
  };
}

function edge(
  from: ReviewGraphNode,
  to: ReviewGraphNode,
  kind: ReviewGraphEdge["kind"],
): ReviewGraphEdge {
  return { from: from.id, to: to.id, kind };
}

const LIB = "/p/src/lib.ts";
const LIB_JS = "/p/src/lib.js";
const A = "/p/src/a.ts";
const B = "/p/src/b.ts";
const TEST = "/p/src/c.test.ts";
const GEN = "/p/src/gen.ts";
const ONLY_JS = "/p/out/only.js";

const files = {
  lib: fileNode(LIB),
  libJs: fileNode(LIB_JS, "javascript"),
  a: fileNode(A),
  b: fileNode(B, ""),
  test: fileNode(TEST),
  gen: fileNode(GEN),
  onlyJs: fileNode(ONLY_JS, "javascript"),
};

const symbols = {
  shared: symbolNode(LIB, "shared"),
  other: symbolNode(LIB, "other"),
  dupFirst: symbolNode(LIB, "dup", "function", 1),
  dupSecond: symbolNode(LIB, "dup", "function", 9),
  kinded: symbolNode(LIB, "kinded", "class"),
  sharedJs: symbolNode(LIB_JS, "shared"),
  otherJs: symbolNode(LIB_JS, "other"),
  dupJs2: symbolNode(LIB_JS, "dup", "function", 2),
  dupJs3: symbolNode(LIB_JS, "dup", "function", 3),
  dupJs4: symbolNode(LIB_JS, "dup", "function", 4),
  kindedJs: symbolNode(LIB_JS, "kinded", "variable"),
  jsOnly: symbolNode(LIB_JS, "jsOnly"),
  useIt: symbolNode(A, "useIt"),
  v: symbolNode(B, "v", "variable"),
  t: symbolNode(TEST, "t"),
  w: symbolNode(GEN, "w"),
  o: symbolNode(ONLY_JS, "o"),
};

const external: ReviewGraphNode = { id: "ext:fs", kind: "external", language: "" };
const moduleNode: ReviewGraphNode = { id: "mod:x", kind: "module", language: "" };
const missingFile: ReviewGraphNode = fileNode("/p/missing.ts");

const fixtureGraph = graphOf(
  [...Object.values(files), ...Object.values(symbols), external, moduleNode],
  [
    edge(symbols.useIt, symbols.shared, "calls"),
    edge(symbols.useIt, symbols.sharedJs, "calls"),
    edge(symbols.useIt, symbols.sharedJs, "references"),
    edge(symbols.v, symbols.otherJs, "references"),
    edge(symbols.v, symbols.jsOnly, "calls"),
    edge(symbols.v, symbols.kindedJs, "calls"),
    edge(symbols.v, symbols.dupJs3, "calls"),
    edge(files.a, files.lib, "imports"),
    edge(files.a, files.libJs, "imports"),
    edge(files.b, files.a, "imports"),
    edge(files.test, files.a, "imports"),
    edge(files.gen, files.b, "imports"),
    edge(files.b, files.b, "imports"),
    edge(files.onlyJs, files.lib, "imports"),
    edge(files.a, external, "imports"),
    edge(files.a, missingFile, "imports"),
  ],
);

function summarize(aggregated: AggregatedFileGraph) {
  return {
    nodes: aggregated.nodes.map((node) => [
      node.id,
      node.language,
      node.symbolCount,
      node.outDegree,
      node.inDegree,
      node.dependents,
    ]),
    edges: aggregated.edges.map((fileEdge) => [fileEdge.from, fileEdge.to, fileEdge.weight]),
    counts: [
      aggregated.externalCount,
      aggregated.testFileCount,
      aggregated.compiledTwinCount,
      aggregated.ignoredFileCount,
    ],
    truncated: aggregated.truncated,
  };
}

test("file aggregation merges compiled twins into sources and drops tests", () => {
  assert.deepEqual(summarize(aggregateGraphToFiles(fixtureGraph)), {
    nodes: [
      [ONLY_JS, "javascript", 1, 1, 0, 0],
      [A, "typescript", 1, 1, 1, 2],
      [B, "", 1, 2, 1, 1],
      [GEN, "typescript", 1, 1, 0, 0],
      [LIB, "typescript", 7, 0, 3, 4],
    ],
    edges: [
      [A, LIB, 3],
      [B, LIB, 4],
      [B, A, 1],
      [GEN, B, 1],
      [ONLY_JS, LIB, 1],
    ],
    counts: [1, 1, 1, 0],
    truncated: false,
  });
});

test("file aggregation keeps the best-connected files when capped", () => {
  assert.deepEqual(summarize(aggregateGraphToFiles(fixtureGraph, { maxNodes: 2 })), {
    nodes: [
      [B, "", 1, 1, 0, 0],
      [LIB, "typescript", 7, 0, 1, 1],
    ],
    edges: [[B, LIB, 4]],
    counts: [1, 1, 1, 0],
    truncated: true,
  });
  assert.deepEqual(summarize(aggregateGraphToFiles(fixtureGraph, { maxNodes: 0 })).nodes, [
    [B, "", 1, 0, 0, 0],
  ]);
});

test("excluded files are dropped unless they merge into a kept source", () => {
  assert.deepEqual(
    summarize(aggregateGraphToFiles(fixtureGraph, { excludeIds: new Set([GEN, LIB_JS, ONLY_JS]) })),
    {
      nodes: [
        [A, "typescript", 1, 1, 1, 1],
        [B, "", 1, 2, 0, 0],
        [LIB, "typescript", 7, 0, 2, 2],
      ],
      edges: [
        [A, LIB, 3],
        [B, LIB, 4],
        [B, A, 1],
      ],
      counts: [1, 1, 1, 2],
      truncated: false,
    },
  );
  const withoutSource = summarize(
    aggregateGraphToFiles(fixtureGraph, { excludeIds: new Set([LIB]) }),
  );
  assert.deepEqual(withoutSource.nodes.at(-1), [LIB_JS, "javascript", 7, 0, 2, 3]);
  assert.deepEqual(withoutSource.counts, [1, 1, 0, 1]);
});

test("the force layout is deterministic and stays inside the margins", () => {
  const aggregated = aggregateGraphToFiles(fixtureGraph);
  const options = { width: 800, height: 600, iterations: 50 };
  const layout = computeLayout(aggregated.nodes, aggregated.edges, options);
  assert.deepEqual(computeLayout(aggregated.nodes, aggregated.edges, options), layout);
  assert.deepEqual(
    layout.map((point) => point.id),
    aggregated.nodes.map((node) => node.id),
  );
  for (const point of layout) {
    assert.ok(point.x >= 40 && point.x <= 760, `x ${point.x}`);
    assert.ok(point.y >= 40 && point.y <= 560, `y ${point.y}`);
  }
  assert.deepEqual(computeLayout([{ id: "only" }], [], { iterations: 1 }), [
    { id: "only", x: 800, y: 600 },
  ]);
  assert.deepEqual(computeLayout([], []), []);
});

test("the map page embeds the payload with script-safe escaping", () => {
  const html = renderMapHtml({
    generatedAt: "now",
    projectLabel: "</script><b>",
    fileCount: 0,
    edgeCount: 0,
    externalCount: 0,
    testFileCount: 0,
    compiledTwinCount: 0,
    ignoredFileCount: 0,
    truncated: false,
    maxNodes: 5,
    width: 1,
    height: 1,
    nodes: [],
    edges: [],
  });
  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">'));
  assert.ok(html.includes('"projectLabel":"\\u003c/script\\u003e\\u003cb\\u003e"'));
  assert.ok(html.includes("<style>\n  :root {"));
  assert.ok(html.endsWith("})();\n</script>\n</body>\n</html>\n"));
});
