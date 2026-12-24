import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Diagnostic } from "../clients/dispatch/types.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { sweepInlineBlockerFreshness } from "../clients/blocker-freshness.ts";
import { sweepInlineBlockerPastEofAsync } from "../clients/blocker-past-eof.ts";

async function sourceFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "lsp-blocker-retirement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "a.ts");
  await writeFile(filePath, "export const a = 1;\n");
  return filePath;
}

function blocker(filePath: string, tool: string, line: number): Diagnostic {
  return {
    id: `${tool}:${line}`,
    message: `${tool} says no`,
    filePath,
    line,
    severity: "error",
    semantic: "blocking",
    tool,
  };
}

test("a clean check clears a finding recorded in an earlier turn or another session", async (t) => {
  const filePath = await sourceFile(t);
  const runtime = new RuntimeCoordinator();
  runtime.adoptPrimarySession("root");
  runtime.adoptSecondarySession("helper");
  runtime.runInSession("helper", () => {
    runtime.nextWriteIndex();
    runtime.nextWriteIndex();
    runtime.recordInlineBlockers({ filePath, summary: "🔴 bad", sources: ["lsp"], lines: [1] });
  });
  runtime.beginTurn();
  assert.equal(
    runtime.retireInlineBlockerOnConfirmedClean(filePath, runtime.nextWriteIndex(), ["lsp"]),
    true,
  );
  assert.deepEqual(await runtime.getInlineBlockersSnapshotAsync(), []);
});

test("a check that started before the edit does not clear the edit's finding", async (t) => {
  const filePath = await sourceFile(t);
  const runtime = new RuntimeCoordinator();
  runtime.nextWriteIndex();
  const checkStarted = runtime.nextWriteIndex();
  runtime.recordInlineBlockers({ filePath, summary: "🔴 bad", sources: ["lsp"], lines: [1] });
  assert.equal(runtime.retireInlineBlockerOnConfirmedClean(filePath, checkStarted, ["lsp"]), false);
  assert.equal((await runtime.getInlineBlockersSnapshotAsync()).length, 1);
});

test("a clean check removes only the findings of the checkers it covered", async (t) => {
  const filePath = await sourceFile(t);
  const runtime = new RuntimeCoordinator();
  const diagnostics = [
    blocker(filePath, "lsp", 1),
    blocker(filePath, "oxlint", 2),
    blocker(join(filePath, "../other.ts"), "oxlint", 90),
  ];
  runtime.recordInlineBlockers({
    filePath,
    summary: "🔴 STOP — 3 issue(s) must be fixed",
    sources: ["lsp", "oxlint"],
    lines: [1, 2],
    diagnostics,
  });
  const checkClean = (sources: string[]) =>
    runtime.retireInlineBlockerOnConfirmedClean(filePath, runtime.nextWriteIndex(), sources);
  assert.equal(checkClean(["typos"]), false);
  assert.equal(checkClean(["lsp", "typos"]), true);
  const [remaining] = await runtime.getInlineBlockersSnapshotAsync();
  assert.equal(
    remaining?.summary,
    "🔴 STOP — 2 issue(s) must be fixed:\n  L2: oxlint says no\n  L90: oxlint says no",
  );
  assert.deepEqual(remaining?.sources, ["oxlint"]);
  assert.deepEqual(remaining?.lines, [2]);
  assert.equal(checkClean(["lsp"]), false);
});

test("a finding that outlives a cleared one past the end of its file is current again", async (t) => {
  const filePath = await sourceFile(t);
  const runtime = new RuntimeCoordinator();
  const { line: _line, ...wholeFile } = blocker(filePath, "oxlint", 0);
  runtime.recordInlineBlockers({
    filePath,
    summary: "🔴 STOP — 2 issue(s) must be fixed",
    sources: ["lsp", "oxlint"],
    lines: [99],
    diagnostics: [blocker(filePath, "lsp", 99), wholeFile],
  });
  await sweepInlineBlockerPastEofAsync(runtime, dirname(filePath), () => true, {
    resync: () => {},
  });
  const [mixed] = await runtime.getInlineBlockersSnapshotAsync();
  assert.equal(mixed?.stale, true);
  runtime.retireInlineBlockerOnConfirmedClean(filePath, runtime.nextWriteIndex(), ["lsp"]);
  assert.equal(runtime.setInlineBlockerPastEofStale(mixed, true), false);
  assert.equal(runtime.markInlineBlockerStale(mixed, "content-changed"), false);
  assert.equal((await runtime.getInlineBlockersSnapshotAsync())[0]?.stale, false);
});

test("a freshness sweep leaves a finding alone that was recorded while it ran", async (t) => {
  const filePath = await sourceFile(t);
  const runtime = new RuntimeCoordinator();
  const old = { filePath, summary: "🔴 old", sources: ["lsp"], lines: [1], contentHash: "old" };
  runtime.recordInlineBlockers(old);
  await sweepInlineBlockerFreshness(runtime, dirname(filePath), {
    resolveForwardImports: () => {
      runtime.recordInlineBlockers({ ...old, summary: "🔴 new" });
      return [];
    },
  });
  const [current] = await runtime.getInlineBlockersSnapshotAsync();
  assert.equal(current?.summary, "🔴 new");
  assert.equal(current.stale, false);
});
