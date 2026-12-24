import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CacheManager } from "../clients/cache-manager.ts";
import { readyClient } from "../clients/bootstrap.ts";
import type { CascadeRun } from "../clients/cascade-types.ts";
import { assertDbgIncludes } from "./dbg-assertions.ts";
import { isTestRunnerFindingsCache, isTurnEndMessage } from "../clients/cache-record-schemas.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { advisoryFileHashAsync } from "../clients/advisory-provenance.ts";
import { evaluateGitGuard, isTurnEndFindingsCache } from "../clients/git-guard.ts";
import { consumeTurnEndFindingsAsync } from "../clients/runtime-context.ts";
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

class FailingCacheManager extends CacheManager {
  failWrites = false;

  override writeCacheAsync(...args: Parameters<CacheManager["writeCacheAsync"]>) {
    if (this.failWrites) return Promise.reject(new Error("disk full"));
    return super.writeCacheAsync(...args);
  }
}

interface TurnHarness {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: FailingCacheManager;
  dbg: string[];
  formatResets: () => number;
  modify(name?: string): Promise<string>;
  run(flags?: Record<string, boolean>): Promise<void>;
  findings(): ReturnType<typeof readFindings>;
  guardRecord(): ReturnType<typeof readGuardRecord>;
  consume(): Promise<string | undefined>;
  testFindings(): Promise<string | undefined>;
  turnFiles(): Promise<string[]>;
  takeDbg(): string[];
  waitForDbg(line: string): Promise<void>;
}

async function readFindings(cacheManager: CacheManager, cwd: string) {
  return (await cacheManager.readCacheAsync("turn-end-findings", cwd, isTurnEndMessage))?.data;
}

async function readGuardRecord(cacheManager: CacheManager, cwd: string) {
  return (await cacheManager.readCacheAsync("git-guard-findings", cwd, isTurnEndFindingsCache))
    ?.data;
}

function citedPaths(message: Awaited<ReturnType<typeof readFindings>>) {
  return message?.provenance?.files.map((file) => file.path);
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
  const cacheManager = new FailingCacheManager();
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
    guardRecord: () => readGuardRecord(cacheManager, cwd),
    consume: async () =>
      (await consumeTurnEndFindingsAsync(cacheManager, cwd, runtime))?.messages[0]?.content,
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
    runtime.recordInlineBlockers({
      filePath,
      summary: "🔴 type error at line 1",
      sources: ["tsc"],
      lines: [1],
    });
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
    assert.deepEqual(citedPaths(findings), [filePath]);
    assert.equal(await harness.testFindings(), FAILED_TESTS);
    assert.deepEqual(await harness.turnFiles(), ["a.ts"]);
    assert.ok(await harness.consume());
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
    runtime.recordInlineBlockers({ filePath, summary: "🔴 gone", sources: ["tsc"], lines: [99] });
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
    assert.deepEqual(citedPaths(findings), [filePath, neighbor]);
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
    runtime.recordInlineBlockers({
      filePath,
      summary: "🔴 type error",
      sources: ["tsc"],
      lines: [1],
    });
    await harness.run({ "lens-guard": true });
    await harness.waitForDbg(TEST_RESULT_DBG[1]);
    const record = await harness.guardRecord();
    assert.equal(record?.blockerContent, "Unresolved — a.ts:\n🔴 type error");
    assert.equal(record?.content, `Unresolved — a.ts:\n🔴 type error\n\n${FAILED_TESTS}`);
    assert.equal(record?.hasBlockers, true);
    assert.deepEqual(record?.blockingFiles, [filePath]);
    assert.equal(record?.testFailures, true);
    assert.ok(await harness.consume());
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

async function recordBlocker(
  harness: TurnHarness,
  name: string,
  summary: string,
  sources: readonly string[] = ["lsp"],
): Promise<string> {
  const filePath = await harness.modify(name);
  const contentHash = await advisoryFileHashAsync(filePath);
  harness.runtime.recordInlineBlockers({ filePath, summary, sources, lines: [1], contentHash });
  return filePath;
}

function assertMentions(reported: string | undefined, present: string[], absent: string[] = []) {
  for (const text of present) assert.ok(reported?.includes(text), `missing ${text}: ${reported}`);
  for (const text of absent) assert.ok(!reported?.includes(text), `has ${text}: ${reported}`);
}

function startSessions({ runtime }: TurnHarness) {
  runtime.adoptPrimarySession("root");
  runtime.setSessionLifecycle({ sessionId: "root" });
  runtime.adoptSecondarySession("helper");
  return <T>(fn: () => T): T => runtime.runInSession("helper", fn);
}

const GUARD = { "lens-guard": true };

test("a finding is reported only to the session whose edit caused it", async () => {
  await withTurnHarness(async (harness) => {
    const { runtime } = harness;
    const inHelper = startSessions(harness);
    await inHelper(() => recordBlocker(harness, "b.ts", "🔴 bad"));
    await harness.modify("c.ts");
    await harness.run();
    assert.equal(await harness.consume(), undefined);

    await inHelper(() => harness.run());
    assert.equal(await harness.consume(), undefined);
    assertMentions(await inHelper(() => harness.consume()), [
      "Unresolved from this turn — b.ts:\n🔴 bad",
    ]);
    assert.equal(await inHelper(() => harness.consume()), undefined);

    await runtime.endSession("helper");
    await runtime.updateGitGuardStatusAsync(false, "");
    assert.equal(runtime.gitGuardHasBlockers, true);
  });
});

test("a replaced session's unread findings are not given to the next session", async () => {
  await withTurnHarness(async (harness) => {
    startSessions(harness);
    harness.runtime.appendCascadeRun(
      cascadeRun(join(harness.cwd, "b.ts"), {
        skipReason: "indeterminate",
        indeterminate: { reason: "graph_degraded" },
      }),
    );
    await harness.run();
    assert.equal((await harness.findings())?.provenance, undefined);
    harness.runtime.adoptPrimarySession("next");
    harness.runtime.setSessionLifecycle({ sessionId: "next" });
    assert.equal(await harness.consume(), undefined);
    harness.runtime.adoptPrimarySession("root");
    harness.runtime.setSessionLifecycle({ sessionId: "root" });
    assertMentions(await harness.consume(), ["review graph unavailable"]);
  });
});

test("the commit guard covers every session without mixing up their messages", async () => {
  await withTurnHarness(async (harness) => {
    const inHelper = startSessions(harness);
    await inHelper(() => recordBlocker(harness, "c.ts", "🔴 helper"));
    await harness.run();
    assert.equal(await harness.consume(), undefined);
    await harness.run(GUARD);
    assertMentions(await harness.consume(), ["Unresolved from another agent's edit — c.ts"]);
    harness.takeDbg();
    await harness.run(GUARD);
    assert.ok(harness.takeDbg().some((line) => line.includes("no modified files")));
  });
  await withTurnHarness(async (harness) => {
    const inHelper = startSessions(harness);
    await inHelper(async () => {
      await recordBlocker(harness, "c.ts", "🔴 helper");
      await harness.run(GUARD);
      assertMentions(await harness.consume(), ["🔴 helper"]);
    });
    await recordBlocker(harness, "b.ts", "🔴 root");
    await harness.run(GUARD);
    await inHelper(async () => {
      await harness.modify("d.ts");
      await harness.run(GUARD);
      assert.equal(await harness.consume(), undefined);
    });
    assertMentions((await harness.guardRecord())?.blockerContent, ["🔴 helper", "🔴 root"]);
    await rm(join(harness.cwd, "c.ts"));
    assertMentions(await harness.consume(), [
      "Unresolved from this turn — b.ts:\n🔴 root",
      "Unresolved from another agent's edit — c.ts:\n🔴 helper",
    ]);
  });
});

test("a finding that no later check cleared blocks commits after a reload", async () => {
  for (const source of ["fact-rules", "lsp"]) {
    await withTurnHarness(async (harness) => {
      const filePath = await recordBlocker(harness, "b.ts", "🔴 bad", [source]);
      await writeFile(filePath, "export const b = 9;\n");
      await harness.run(GUARD);
      assertMentions(await harness.consume(), ["[stale"]);
      const reloaded = new RuntimeCoordinator();
      reloaded.projectRoot = harness.cwd;
      const decision = await evaluateGitGuard(reloaded, harness.cacheManager, harness.cwd);
      assert.equal(decision.block, true, source);
    });
  }
});

test("a finding is stale once its file's content changed, whichever checker found it", async () => {
  await withTurnHarness(async (harness) => {
    const { runtime } = harness;
    const filePath = await recordBlocker(harness, "b.ts", "🔴 old", ["lsp", "oxlint"]);
    const later = new Date(Date.now() + 5000);
    await utimes(filePath, later, later);
    await harness.run();
    assertMentions(await harness.consume(), ["Unresolved from this turn — b.ts:\n🔴 old"]);

    await writeFile(filePath, "export const b = 9;\n");
    await harness.modify("c.ts");
    await harness.run();
    assertMentions(
      await harness.consume(),
      ["[stale — re-run to confirm] b.ts:\n🔴 old"],
      ["Unresolved"],
    );
    runtime.beginTurn();
    await recordBlocker(harness, "c.ts", "🔴 new");
    await harness.run();
    assertMentions(await harness.consume(), ["🔴 new"], ["🔴 old"]);
  });
});

test("known findings are sent again only behind a new one", async () => {
  await withTurnHarness(async (harness) => {
    const { runtime } = harness;
    await recordBlocker(harness, "b.ts", "🔴 first");
    await harness.run();
    assertMentions(await harness.consume(), ["🔴 first"]);

    runtime.beginTurn();
    await harness.modify("c.ts");
    await harness.run();
    assert.equal(await harness.consume(), undefined);

    runtime.beginTurn();
    await recordBlocker(harness, "c.ts", "🔴 second");
    await harness.run();
    assertMentions(await harness.consume(), [
      "Unresolved from this turn — c.ts:\n🔴 second\n\nUnresolved from an earlier turn — b.ts:\n🔴 first",
    ]);
  });
});

test("a finding that was resolved and came back is sent again", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await recordBlocker(harness, "b.ts", "🔴 bad");
    await harness.run();
    assertMentions(await harness.consume(), ["🔴 bad"]);
    harness.runtime.clearInlineBlockers(filePath);
    await recordBlocker(harness, "b.ts", "🔴 bad");
    await harness.run();
    assertMentions(await harness.consume(), ["🔴 bad"]);
  });
});

test("findings stay due until a message that contains them was read", async () => {
  await withTurnHarness(async (harness) => {
    await recordBlocker(harness, "b.ts", `🔴 first ${"x".repeat(600)}`);
    await recordBlocker(harness, "c.ts", `🔴 second ${"y".repeat(600)}`);
    await harness.run();
    await recordBlocker(harness, "d.ts", "🔴 third");
    await harness.run();
    assertMentions(await harness.consume(), ["🔴 first", "(truncated)"], ["🔴 third"]);
    await harness.modify("e.ts");
    await harness.run();
    assertMentions(await harness.consume(), ["y".repeat(600), "🔴 third"]);
    await harness.modify("e.ts");
    await harness.run();
    assert.equal(await harness.consume(), undefined);
  });
});

test("a message that could not be saved is sent after the next turn", async () => {
  await withTurnHarness(async (harness) => {
    await recordBlocker(harness, "b.ts", "🔴 bad");
    harness.cacheManager.failWrites = true;
    await assert.rejects(harness.run(GUARD), /disk full/);
    harness.cacheManager.failWrites = false;
    await harness.run(GUARD);
    assertMentions(await harness.consume(), ["🔴 bad"]);
    assert.equal((await harness.guardRecord())?.hasBlockers, true);
  });
});

test("an unread message is withdrawn once its findings are resolved", async () => {
  await withTurnHarness(async (harness) => {
    const filePath = await recordBlocker(harness, "b.ts", "🔴 bad");
    await harness.run();
    harness.runtime.clearInlineBlockers(filePath);
    await harness.modify("b.ts");
    await harness.run();
    assert.equal(await harness.consume(), undefined);
  });
});

test("a turn without edits still compares its findings with their files", async () => {
  const report = (changeFile: boolean) =>
    withTurnHarness(async (harness) => {
      const { cwd, runtime } = harness;
      const filePath = join(cwd, "b.ts");
      await writeFile(filePath, "export const b = 1;\n");
      runtime.recordInlineBlockers({ filePath, summary: "🔴 bad", sources: ["lsp"], lines: [1] });
      runtime.appendCascadeRun(cascadeRun(filePath, {}));
      await harness.run();
      if (changeFile) await writeFile(filePath, "export const b = 2;\n");
      const reported = await harness.consume();
      assertMentions(reported, ["🔴 bad"], ["unknown"]);
      assert.equal(reported?.includes("changed since"), changeFile, reported);
    });
  await report(false);
  await report(true);
});

test("findings that cannot be compared do not claim that files changed", async () => {
  await withTurnHarness(async (harness) => {
    await harness.cacheManager.writeCacheAsync(
      "turn-end-findings",
      { content: "🔴 legacy" },
      harness.cwd,
    );
    assertMentions(
      await harness.consume(),
      ["🔴 legacy", "re-run to confirm"],
      ["changed since", "unknown"],
    );
  });
});
