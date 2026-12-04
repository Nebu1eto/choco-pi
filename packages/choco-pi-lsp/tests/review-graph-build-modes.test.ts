import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import {
  buildOrUpdateGraph,
  getGraphBuildInfoForGraph,
  waitForReviewGraphPersistsForTests,
  type GraphSeqHint,
} from "../clients/review-graph/builder.ts";
import { computeImpactCascade } from "../clients/review-graph/service.ts";
import type { ReviewGraph } from "../clients/review-graph/types.ts";

const FIXTURE = {
  "src/a.ts": "export function a() {\n  return helper();\n}\nfunction helper() {\n  return 1;\n}\n",
  "src/b.ts": "import { a } from './a';\nexport function b() {\n  return a() + 1;\n}\n",
  "src/c.ts": "import { b } from './b';\nexport const c = () => b();\n",
  "py/util.py": "def u():\n    return 1\n",
  "py/main.py": "from util import u\n\ndef main():\n    return u()\n",
} satisfies Record<string, string>;

interface Workspace {
  root: string;
  facts: FactStore;
  file: (relative: string) => string;
  build: (changed: string[], seqHint?: GraphSeqHint) => Promise<ReviewGraph>;
}

async function createWorkspace(): Promise<{ workspace: Workspace; dispose: () => Promise<void> }> {
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-review-graph-"));
  process.env.CHOCO_PI_LSP_HOME = path.join(scratch, "lsp-home");
  const root = path.join(scratch, "project");
  for (const [relative, text] of Object.entries(FIXTURE)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
  const facts = new FactStore();
  const file = (relative: string): string => path.join(root, relative);
  const workspace: Workspace = {
    root,
    facts,
    file,
    build: (changed, seqHint) => buildOrUpdateGraph(root, changed.map(file), facts, seqHint),
  };
  const dispose = async (): Promise<void> => {
    await waitForReviewGraphPersistsForTests();
    await rm(scratch, { recursive: true, force: true });
  };
  return { workspace, dispose };
}

function seqHint(projectSeq: number, changedSince: string[]): GraphSeqHint {
  return { projectSeq: () => projectSeq, getFilesChangedSince: () => changedSince };
}

function buildMode(graph: ReviewGraph): string {
  return getGraphBuildInfoForGraph(graph).mode ?? "unknown";
}

function importsOf(graph: ReviewGraph, workspace: Workspace, relative: string): string[] {
  const fileNodeId = graph.fileNodes.get(workspace.file(relative));
  assert.ok(fileNodeId, relative);
  return (graph.edgesByFrom.get(fileNodeId) ?? [])
    .filter((edge) => edge.kind === "imports")
    .map((edge) => graph.nodes.get(edge.to)?.filePath ?? edge.to)
    .map((target) => path.relative(workspace.root, target))
    .sort();
}

test("review graph builds walk the full, cached, incremental and sequence fast paths", async () => {
  const { workspace, dispose } = await createWorkspace();
  try {
    const full = await workspace.build(["src/a.ts"]);
    assert.equal(buildMode(full), "full");
    assert.deepEqual(importsOf(full, workspace, "src/b.ts"), ["src/a.ts"]);
    assert.deepEqual(importsOf(full, workspace, "src/c.ts"), ["src/b.ts"]);
    const cascade = await computeImpactCascade(full, workspace.file("src/a.ts"), workspace.root);
    assert.deepEqual(
      cascade.directImporters.map((importer) => path.relative(workspace.root, importer)),
      ["src/b.ts"],
    );

    const cached = await workspace.build([]);
    assert.equal(buildMode(cached), "cached");
    assert.equal(cached.nodes.size, full.nodes.size);

    await writeFile(
      workspace.file("py/util.py"),
      "def u():\n    return 2\n\ndef v():\n    return u()\n",
    );
    const incremental = await workspace.build(["py/util.py"]);
    assert.equal(buildMode(incremental), "incremental");
    assert.ok(incremental.nodes.size > cached.nodes.size);

    const seqBase = await workspace.build(["src/b.ts"], seqHint(1, []));
    assert.equal(buildMode(seqBase), "cached");
    assert.equal(getGraphBuildInfoForGraph(seqBase).seqFastpathFallback, "no-seq");

    await writeFile(workspace.file("src/a.ts"), "export function a() {\n  return 2;\n}\n");
    const seqChange = await workspace.build(
      ["src/a.ts", "src/b.ts"],
      seqHint(2, [workspace.file("src/a.ts")]),
    );
    assert.equal(buildMode(seqChange), "seq-fastpath");
    assert.equal(getGraphBuildInfoForGraph(seqChange).graphChanged, true);

    const seqSame = await workspace.build(["src/c.ts"], seqHint(3, []));
    assert.equal(buildMode(seqSame), "seq-fastpath");
    assert.equal(getGraphBuildInfoForGraph(seqSame).graphChanged, false);

    await unlink(workspace.file("src/c.ts"));
    const removed = await workspace.build(["py/main.py"], seqHint(4, [workspace.file("src/c.ts")]));
    assert.equal(buildMode(removed), "full");
    assert.equal(getGraphBuildInfoForGraph(removed).seqFastpathFallback, "removed-file");
    assert.equal(removed.fileNodes.has(workspace.file("src/c.ts")), false);
  } finally {
    await dispose();
  }
});
