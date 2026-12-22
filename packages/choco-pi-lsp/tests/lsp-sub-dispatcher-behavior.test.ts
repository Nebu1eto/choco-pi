import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { dispatchForFile, getLatencyReports } from "../clients/dispatch/dispatcher.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import type { RunnerGroup, RunnerResult } from "../clients/dispatch/types.ts";
import {
  createDispatchWorkspace,
  dispatchContextFor,
  fakeDiagnostic,
  fakeRunner,
  registryOf,
} from "./lsp-sub-dispatch-support.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

function succeeded(diagnostics: RunnerResult["diagnostics"]): Promise<RunnerResult> {
  return Promise.resolve({ status: "succeeded", semantic: "warning", diagnostics });
}

const registry = registryOf([
  fakeRunner("blocker", () =>
    Promise.resolve({
      status: "failed",
      semantic: "blocking",
      diagnostics: [fakeDiagnostic("b1", "blocking")],
    }),
  ),
  fakeRunner("warner", () =>
    succeeded([
      fakeDiagnostic("w1", "warning", { fixable: true, filePath: "" }),
      fakeDiagnostic("w2", "none", { line: 9 }),
    ]),
  ),
  fakeRunner("second", () => succeeded([fakeDiagnostic("never", "warning")])),
  fakeRunner("gated", () => succeeded([]), { when: () => false }),
  fakeRunner("throws", () => Promise.reject(new Error("kaboom"))),
  fakeRunner("fixed", () => succeeded([fakeDiagnostic("f1", "fixed")])),
]);

const GROUPS: RunnerGroup[] = [
  { mode: "all", runnerIds: ["blocker", "missing", "gated", "throws"] },
  { mode: "fallback", runnerIds: ["warner", "second"] },
  { mode: "all", runnerIds: ["fixed"], filterKinds: ["python"] },
  { mode: "all", runnerIds: ["fixed"], semantic: "blocking" },
];

test("dispatch merges group results, normalizes paths, and formats blockers and fixes", async (t) => {
  const workspace = await createDispatchWorkspace();
  t.after(() => rm(workspace.dir, { recursive: true, force: true }));
  const calls: Array<[string, string, number]> = [];

  const ctx = await dispatchContextFor(workspace);
  const result = await dispatchForFile(ctx, GROUPS, registry, (id, r) => {
    calls.push([id, r.status, r.diagnostics.length]);
  });

  const firstGroupCalls = calls.filter(([id]) => id === "blocker" || id === "throws");
  assert.deepEqual(firstGroupCalls, [
    ["blocker", "failed", 1],
    ["throws", "failed", 0],
  ]);
  assert.deepEqual(
    calls.filter(([id]) => id === "warner" || id === "second"),
    [["warner", "succeeded", 2]],
  );
  assert.deepEqual(
    calls.filter(([id]) => id === "fixed"),
    [["fixed", "succeeded", 1]],
  );

  assert.deepEqual(
    result.diagnostics.map((d) => [d.id, d.semantic, path.basename(d.filePath), d.defectClass]),
    [
      ["b1", "blocking", "module.ts", "unknown"],
      ["w1", "warning", "module.ts", "unknown"],
      ["w2", "none", "module.ts", "unknown"],
      ["f1", "fixed", "module.ts", "unknown"],
    ],
  );
  assert.deepEqual(
    result.blockers.map((d) => d.id),
    ["b1"],
  );
  assert.deepEqual(
    result.warnings.map((d) => d.id),
    ["w1", "w2"],
  );
  assert.deepEqual(
    result.fixed.map((d) => d.id),
    ["f1"],
  );
  assert.equal(result.baselineWarningCount, 0);
  assert.equal(result.resolvedCount, 0);
  assert.equal(result.hasBlockers, true);
  assert.equal(result.blockerOutput, "\n🔴 STOP — 1 issue(s) must be fixed:\n  L3: b1 message\n");
  assert.equal(
    result.output,
    "\n🔴 STOP — 1 issue(s) must be fixed:\n  L3: b1 message\n\n✅ Auto-fixed 1 issue(s):\n  L3: f1 message\n",
  );

  const report = getLatencyReports().at(-1);
  assert.equal(report?.stoppedEarly, true);
  assert.deepEqual(
    report?.runners.map((r) => [r.runnerId, r.status, r.diagnosticCount]),
    [
      ["blocker", "failed", 1],
      ["missing", "skipped", 0],
      ["gated", "when_skipped", 0],
      ["throws", "failed", 0],
      ["warner", "succeeded", 2],
      ["fixed", "succeeded", 1],
    ],
  );
});

test("dispatch delta mode hides diagnostics already in the session baseline", async (t) => {
  const workspace = await createDispatchWorkspace();
  t.after(() => rm(workspace.dir, { recursive: true, force: true }));
  const ctx = await dispatchContextFor(workspace);

  await dispatchForFile(ctx, GROUPS, registry);
  const repeat = await dispatchForFile(ctx, GROUPS, registry);

  assert.deepEqual(repeat.diagnostics, []);
  assert.deepEqual(repeat.blockers, []);
  assert.deepEqual(repeat.warnings, []);
  assert.equal(repeat.baselineWarningCount, 2);
  assert.equal(repeat.resolvedCount, 0);
  assert.equal(repeat.output, "");
  assert.equal(repeat.hasBlockers, false);
  assert.equal(repeat.openBlockerCount, 1);
});

test("one relative path in two folders does not share a session baseline", async (t) => {
  const facts = new FactStore();
  const workspaces = [await createDispatchWorkspace(), await createDispatchWorkspace()];
  t.after(() =>
    Promise.all(workspaces.map(({ dir }) => rm(dir, { recursive: true, force: true }))),
  );
  const reported: string[][] = [];
  for (const workspace of workspaces) {
    const ctx = await dispatchContextFor(workspace, {}, facts);
    const { blockers } = await dispatchForFile(ctx, GROUPS, registry);
    reported.push(blockers.map(({ id }) => id));
  }
  assert.deepEqual(reported, [["b1"], ["b1"]]);
});

test("dispatch without delta mode reports every diagnostic again", async (t) => {
  const workspace = await createDispatchWorkspace();
  t.after(() => rm(workspace.dir, { recursive: true, force: true }));
  const ctx = await dispatchContextFor(workspace, { "no-delta": true });

  await dispatchForFile(ctx, GROUPS, registry);
  const repeat = await dispatchForFile(ctx, GROUPS, registry);

  assert.equal(repeat.diagnostics.length, 4);
  assert.equal(repeat.baselineWarningCount, 0);
  assert.equal(repeat.hasBlockers, true);
});

test("dispatch skips generated files entirely", async (t) => {
  const workspace = await createDispatchWorkspace("bundle.generated.ts");
  t.after(() => rm(workspace.dir, { recursive: true, force: true }));
  const ctx = { ...(await dispatchContextFor(workspace)), fileRole: "generated" as const };
  let ran = false;
  const result = await dispatchForFile(
    ctx,
    [{ mode: "all", runnerIds: ["probe"] }],
    registryOf([
      fakeRunner("probe", () => {
        ran = true;
        return succeeded([]);
      }),
    ]),
  );
  assert.equal(ran, false);
  assert.deepEqual(result, {
    diagnostics: [],
    blockers: [],
    warnings: [],
    baselineWarningCount: 0,
    fixed: [],
    resolvedCount: 0,
    output: "",
    blockerOutput: "",
    hasBlockers: false,
  });
});
