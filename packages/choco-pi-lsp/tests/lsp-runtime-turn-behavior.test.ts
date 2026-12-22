import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CacheManager } from "../clients/cache-manager.ts";
import { readyClient } from "../clients/bootstrap.ts";
import type { CascadeRun } from "../clients/cascade-types.ts";
import { assertDbgIncludes } from "./dbg-assertions.ts";
import {
  isPartialTurnEndFindingsCache,
  isTestRunnerFindingsCache,
} from "../clients/cache-record-schemas.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { getEffectiveLspIdleResetMs, handleTurnEnd } from "../clients/runtime-turn.ts";
import { RUNNERS, TestRunnerClient, type TestResult } from "../clients/test-runner-client.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

class ScriptedTestRunner extends TestRunnerClient {
  override getTestRunTargetAsync(sourceFilePath: string, cwd: string) {
    if (!sourceFilePath.endsWith("a.ts")) return Promise.resolve(null);
    return Promise.resolve({
      testFile: join(cwd, "a.test.ts"),
      runner: "vitest",
      config: RUNNERS.vitest,
      strategy: "related" as const,
    });
  }

  override runTestFileAsync(testFile: string): Promise<TestResult> {
    return Promise.resolve({
      file: testFile,
      sourceFile: "",
      runner: "vitest",
      passed: 1,
      failed: 1,
      skipped: 0,
      failures: [{ name: "t", message: "boom" }],
      duration: 5,
    });
  }

  override suggestTestFilesAsync(sourceFiles: string[]) {
    return Promise.resolve(
      sourceFiles.map((sourceFile) => ({
        testFile: sourceFile.replace(".ts", ".test.ts"),
        sourceFile,
        runner: "vitest",
      })),
    );
  }
}

interface TurnHarness {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  dbg: string[];
  formatResets: () => number;
  modify(name?: string): Promise<string>;
  run(flags?: Record<string, boolean>): Promise<void>;
  findings(): ReturnType<typeof readFindings>;
  testFindings(): Promise<string | undefined>;
  turnFiles(): Promise<string[]>;
  takeDbg(): string[];
  waitForDbg(line: string): Promise<void>;
}

async function readFindings(cacheManager: CacheManager, cwd: string) {
  return (
    await cacheManager.readCacheAsync("turn-end-findings", cwd, isPartialTurnEndFindingsCache)
  )?.data;
}

async function waitForLine(lines: string[], line: string, deadline: number): Promise<void> {
  if (lines.includes(line) || Date.now() >= deadline) return;
  await delay(5);
  await waitForLine(lines, line, deadline);
}

async function withTurnHarness(body: (harness: TurnHarness) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-runtime-turn-"));
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = cwd;
  const cacheManager = new CacheManager();
  const dbg: string[] = [];
  let resets = 0;
  const harness: TurnHarness = {
    cwd,
    runtime,
    cacheManager,
    dbg,
    formatResets: () => resets,
    async modify(name = "a.ts") {
      const filePath = join(cwd, name);
      await writeFile(filePath, "export const a = 1;\nexport const b = 2;\n");
      await cacheManager.addModifiedRangeAsync(
        filePath,
        { start: 1, end: 2 },
        false,
        cwd,
        runtime.turnSessionId,
      );
      return filePath;
    },
    async run(flags = {}) {
      const flagMap = new Map([["no-lsp", true], ...Object.entries(flags)]);
      await handleTurnEnd({
        ctxCwd: cwd,
        getFlag: (name) => flagMap.get(name),
        dbg: (msg) => dbg.push(msg.replaceAll(cwd, "<cwd>")),
        runtime,
        cacheManager,
        testRunnerClient: readyClient(new ScriptedTestRunner()),
        resetLSPService: () => {},
        resetFormatService: () => {
          resets += 1;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
    findings: () => readFindings(cacheManager, cwd),
    testFindings: async () =>
      (await cacheManager.readCacheAsync("test-runner-findings", cwd, isTestRunnerFindingsCache))
        ?.data?.content,
    turnFiles: async () =>
      Object.keys((await cacheManager.readTurnStateAsync(cwd, runtime.turnSessionId)).files),
    takeDbg: () => dbg.splice(0),
    waitForDbg: (line) => waitForLine(dbg, line, Date.now() + 5000),
  };
  try {
    await body(harness);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const FAILED_TESTS =
  "[Tests] ✗ 1/2 failed, 1 passed (0.01s) — vitest\n  ✗ t\n    boom\n  → Fix failing tests before proceeding";

const TEST_RUN_DBG = [
  "turn_end: a.ts → test vitest a.test.ts (related)",
  "turn_end: firing 1 test target(s) async (non-blocking)",
];

const TEST_RESULT_DBG = [
  "turn_end: test vitest a.test.ts → FAIL 1p/1f (5ms)",
  "turn_end: 1 test failure(s) cached for next context injection",
];

const DUPLICATE_DBG = "turn_end: duplicate findings detected (same session), suppressing re-prompt";

function cascadeRun(filePath: string, overrides: Partial<CascadeRun>): CascadeRun {
  return { filePath, result: undefined, neighborCount: 0, diagnosticCount: 0, ...overrides };
}

test("turn_end without modified files schedules the idle reset and resets formatting", async () => {
  await withTurnHarness(async (harness) => {
    await harness.run();
    assertDbgIncludes(harness.takeDbg(), [
      `turn_end: no modified files, scheduling LSP idle reset (${getEffectiveLspIdleResetMs() / 1000}s)`,
    ]);
    assert.equal(harness.formatResets(), 1);
    assert.equal(await harness.findings(), undefined);
  });
});

test("turn_end clears state and forces through when the cycle limit is exceeded", async () => {
  await withTurnHarness(async (harness) => {
    await harness.modify();
    for (let cycle = 0; cycle < 5; cycle++)
      await harness.cacheManager.incrementTurnCycleAsync(
        harness.cwd,
        harness.runtime.turnSessionId,
      );
    const fixedPath = join(harness.cwd, "a.ts");
    harness.runtime.fixedThisTurn.add(fixedPath);
    await harness.run();
    assertDbgIncludes(harness.takeDbg(), [
      "turn_end: 1 file(s) modified, cycles: 5/3",
      "turn_end: max cycles exceeded, clearing state and forcing through",
    ]);
    assert.deepEqual(await harness.turnFiles(), []);
    assert.equal(harness.runtime.fixedThisTurn.has(fixedPath), false);
    assert.equal(harness.formatResets(), 1);
  });
});

test("turn_end persists unresolved blockers, runs tests and suppresses a duplicate re-prompt", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await harness.modify();
    const { runtime } = harness;
    runtime.recordInlineBlockers(
      filePath,
      "🔴 type error at line 1",
      runtime.nextWriteIndex(),
      ["tsc"],
      [1],
    );
    await harness.run();
    await harness.waitForDbg(TEST_RESULT_DBG[1]);
    assertDbgIncludes(harness.takeDbg(), [
      "turn_end: 1 file(s) modified, cycles: 0/3",
      ...TEST_RUN_DBG,
      "turn_end: 1 blocker section(s), 0 advisory section(s) found, persisting for next context",
      ...TEST_RESULT_DBG,
    ]);
    const findings = await harness.findings();
    assert.equal(findings?.content, "Unresolved from this turn — a.ts:\n🔴 type error at line 1");
    assert.deepEqual(findings?.affectedFiles, [filePath]);
    assert.equal(await harness.testFindings(), FAILED_TESTS);
    assert.deepEqual(await harness.turnFiles(), ["a.ts"]);
    await harness.run();
    assert.ok(harness.takeDbg().includes(DUPLICATE_DBG));
    assert.deepEqual(await harness.turnFiles(), []);
    assert.equal(harness.formatResets(), 2);
  });
});

test("turn_end demotes a blocker past the end of file to an advisory", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await harness.modify();
    const { runtime } = harness;
    runtime.recordInlineBlockers(filePath, "🔴 gone", runtime.nextWriteIndex(), ["tsc"], [99]);
    await harness.run();
    const content = (await harness.findings())?.content ?? "";
    assert.ok(content.startsWith("ℹ️ Advisory — no action required this turn:\n"), content);
    assert.ok(content.includes("a.ts:\n🔴 gone"), content);
    assert.deepEqual(await harness.turnFiles(), []);
  });
});

test("turn_end marks error debt and runs tests without findings", async () => {
  await withTurnHarness(async (harness) => {
    await harness.modify();
    harness.runtime.errorDebtBaseline = { testsPassed: true, buildPassed: true };
    await harness.run();
    await harness.waitForDbg(TEST_RESULT_DBG[1]);
    assertDbgIncludes(harness.takeDbg(), [
      "turn_end: 1 file(s) modified, cycles: 0/3",
      ...TEST_RUN_DBG,
      "turn_end: marking error debt check for next session",
      ...TEST_RESULT_DBG,
    ]);
    assert.equal(await harness.findings(), undefined);
    assert.deepEqual(await harness.turnFiles(), []);
  });
});

test("turn_end merges cascade results and reports indeterminate cascade advisories", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await harness.modify();
    const { cwd, runtime } = harness;
    const neighbor = join(cwd, "n.ts");
    const impact = {
      filePath,
      changedSymbols: [],
      directImporters: [],
      directCallers: [],
      neighborFiles: [],
      riskFlags: [],
    };
    const diagnostic = {
      id: "d1",
      message: "bad",
      filePath: neighbor,
      severity: "error" as const,
      semantic: "blocking" as const,
      tool: "tsc",
    };
    const neighbors = [
      {
        filePath: neighbor,
        reason: "imports" as const,
        diagnostics: [diagnostic],
        lspTouched: true,
      },
    ];
    const runs = [
      cascadeRun(filePath, {
        result: { filePath, impact, neighbors, formatted: "CASCADE SECTION" },
        neighborCount: 1,
        diagnosticCount: 1,
      }),
      cascadeRun(join(cwd, "g.ts"), {
        skipReason: "indeterminate",
        indeterminate: { reason: "graph_degraded" },
      }),
      cascadeRun(join(cwd, "h.ts"), {
        indeterminate: { reason: "lsp_binding_rejected", detail: "stale binding" },
      }),
      cascadeRun(join(cwd, "i.ts"), {
        indeterminate: {
          reason: "budget_truncated",
          budget: {
            candidateCount: 9,
            eligibleCount: 8,
            selectedCount: 3,
            truncatedCount: 5,
            transitiveTruncated: true,
          },
        },
      }),
    ];
    for (const run of runs) runtime.appendCascadePromise(Promise.resolve(run));
    await harness.run();
    assert.equal(
      harness.takeDbg()[4],
      "turn_end: 1 blocker section(s), 3 advisory section(s) found, persisting for next context",
    );
    const findings = await harness.findings();
    assert.deepEqual(findings?.affectedFiles, [filePath, neighbor]);
    const sections = (findings?.content ?? "").split(
      "\n\nℹ️ Advisory — no action required this turn:\n",
    );
    assert.deepEqual(sections.slice(0, 3), [
      "CASCADE SECTION\n\n🧪 Likely tests for affected neighbors:\n  n.test.ts (vitest)",
      "Cascade could not compute downstream impact for 1 edited file(s) this turn — the review graph was unavailable (review graph unavailable), so their dependents were not cascade-checked and a clean cascade result does not cover them.\n  • review graph unavailable: g.ts",
      "Cascade identified dependents for 1 edited file(s) this turn, but their diagnostics could not be freshly confirmed (stale binding) and were withheld — a clean cascade result does not cover them.\n  • stale binding: h.ts",
    ]);
    assert.ok(
      sections[3].startsWith(
        "Cascade checked the selected neighbors for 1 edited file(s) this turn, but some eligible dependents were not checked because the cascade budget was exhausted (cascade budget checked 3 of 8 eligible dependents (5 omitted); transitive expansion was capped",
      ),
      sections[3],
    );
  });
});

test("turn_end records the git guard with blocker and test failure content", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await harness.modify();
    const { runtime } = harness;
    runtime.recordInlineBlockers(filePath, "🔴 type error", runtime.nextWriteIndex(), ["tsc"], [1]);
    await harness.run({ "lens-guard": true });
    await harness.waitForDbg(TEST_RESULT_DBG[1]);
    const findings = await harness.findings();
    assert.equal(findings?.blockerContent, "Unresolved from this turn — a.ts:\n🔴 type error");
    assert.equal(
      findings?.content,
      `Unresolved from this turn — a.ts:\n🔴 type error\n\n${FAILED_TESTS}`,
    );
    assert.equal(findings?.hasBlockers, true);
    assert.deepEqual(findings?.blockingFiles, [filePath]);
    assert.equal(findings?.testFailures, true);
    await harness.run({ "lens-guard": true });
    assert.ok(harness.takeDbg().includes(DUPLICATE_DBG));
  });
});

test("turn_end reports incomplete call-graph coverage as an advisory", async () => {
  await withTurnHarness(async (harness) => {
    await harness.modify();
    harness.runtime.callGraph = {
      callees: new Map(),
      callers: new Map(),
      edges: [],
      inDegree: new Map(),
      unresolvedRefs: 0,
      totalRefs: 0,
      builtAt: "",
    };
    await harness.run();
    assert.equal(
      (await harness.findings())?.content,
      "ℹ️ Advisory — no action required this turn:\nCall-graph impact was not emitted because call-graph extraction coverage is incomplete; the affected files may have unreported callers.",
    );
  });
});
