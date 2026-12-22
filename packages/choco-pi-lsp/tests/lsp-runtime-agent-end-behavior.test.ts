import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { CacheManager } from "../clients/cache-manager.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import { readyClient } from "../clients/bootstrap.ts";
import { FormatService, type FormatSummary } from "../clients/format-service.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { handleAgentEnd, type AgentEndFormatSummary } from "../clients/runtime-agent-end.ts";
import { RuntimeCoordinator, type DeferredMutationKind } from "../clients/runtime-coordinator.ts";
import { runWithAmbientAbortSignal } from "../clients/safe-spawn.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

type FormatOutcome = "changed" | "unchanged" | "failed";

class FixingRuffClient extends RuffClient {
  readonly fixed: string[] = [];

  override ensureAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }

  override async fixFileAsync(filePath: string) {
    this.fixed.push(basename(filePath));
    await writeFile(filePath, "value = 2\n");
    return { success: true, changed: true, fixed: 2 };
  }
}

class ScriptedFormatService extends FormatService {
  readonly formatted: string[] = [];
  private readonly outcomes: ReadonlyMap<string, FormatOutcome>;

  constructor(outcomes: ReadonlyMap<string, FormatOutcome>) {
    super("agent-end-behavior", true);
    this.outcomes = outcomes;
  }

  override async recordReadAsync(): Promise<void> {}

  override async formatFile(filePath: string): Promise<FormatSummary> {
    this.formatted.push(basename(filePath));
    const outcome = this.outcomes.get(basename(filePath)) ?? "unchanged";
    if (outcome === "changed") await writeFile(filePath, "export const formatted = 1;\n");
    return {
      filePath,
      formatters: [
        {
          name: "fake",
          success: outcome !== "failed",
          changed: outcome === "changed",
          error: outcome === "failed" ? "boom" : undefined,
        },
      ],
      anyChanged: outcome === "changed",
      allSucceeded: outcome !== "failed",
    };
  }
}

interface Harness {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  dbg: string[];
  notices: string[];
  queue(name: string, kind: DeferredMutationKind, owner?: string, originCwd?: string): string;
  file(name: string, content?: string): Promise<string>;
  run(options?: {
    flags?: Record<string, boolean>;
    outcomes?: Record<string, FormatOutcome>;
    formatServiceError?: Error;
    currentSessionId?: string;
    staleAfterMs?: number;
    ruffClient?: RuffClient;
  }): Promise<AgentEndFormatSummary | undefined>;
}

async function withHarness(body: (harness: Harness) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-runtime-agent-end-"));
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = cwd;
  const cacheManager = new CacheManager();
  const dbg: string[] = [];
  const notices: string[] = [];
  const harness: Harness = {
    cwd,
    runtime,
    cacheManager,
    dbg,
    notices,
    queue(name, kind, owner, originCwd) {
      const filePath = join(cwd, name);
      runtime.deferMutation(filePath, cwd, "write", cwd, kind, owner, originCwd);
      return filePath;
    },
    async file(name, content = "export const value = 1;\n") {
      const filePath = join(cwd, name);
      await writeFile(filePath, content);
      return filePath;
    },
    run(options = {}) {
      const flags = new Map([["no-lsp", true], ...Object.entries(options.flags ?? {})]);
      const formatService = new ScriptedFormatService(
        new Map(Object.entries(options.outcomes ?? {})),
      );
      return handleAgentEnd({
        ctxCwd: cwd,
        getFlag: (name) => flags.get(name),
        notify: (msg, level) => notices.push(`${level}: ${msg}`),
        dbg: (msg) => dbg.push(msg.replaceAll(cwd, "<cwd>")),
        runtime,
        cacheManager,
        getFormatService: () => {
          if (options.formatServiceError) throw options.formatServiceError;
          return formatService;
        },
        currentSessionId: options.currentSessionId,
        staleAfterMs: options.staleAfterMs,
        biomeClient: options.ruffClient ? readyClient(new BiomeClient()) : undefined,
        ruffClient: options.ruffClient ? readyClient(options.ruffClient) : undefined,
      });
    },
  };
  try {
    await body(harness);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function relativeSummary(summary: AgentEndFormatSummary | undefined, cwd: string) {
  assert.ok(summary);
  const strip = (filePath: string) => filePath.replace(`${cwd}/`, "");
  return {
    queued: summary.queued,
    formatted: summary.formatted,
    changed: summary.changed.map(strip),
    failed: summary.failed.map((entry) => ({ ...entry, filePath: strip(entry.filePath) })),
    skipped: summary.skipped.map((entry) => ({ ...entry, filePath: strip(entry.filePath) })),
  };
}

test("agent_end returns undefined without queued mutations or an actionable report", async () => {
  await withHarness(async (harness) => {
    assert.equal(await harness.run(), undefined);
    assert.deepEqual(harness.dbg, []);
    assert.deepEqual(harness.notices, []);
  });
});

test("agent_end formats queued files and reports changed and missing files", async () => {
  await withHarness(async (harness) => {
    const changedPath = await harness.file("a.ts");
    harness.queue("a.ts", "format");
    await harness.file("b.ts");
    harness.queue("b.ts", "format");
    harness.queue("c.ts", "format");
    await harness.file("d.ts");
    harness.queue("d.ts", "format");
    const seqBefore = harness.runtime.getFileSeq(changedPath);
    const summary = await harness.run({ outcomes: { "a.ts": "changed" }, flags: {} });
    assert.deepEqual(relativeSummary(summary, harness.cwd), {
      queued: 4,
      formatted: 3,
      changed: ["a.ts"],
      failed: [],
      skipped: [{ filePath: "c.ts", reason: "missing" }],
    });
    assert.equal(harness.runtime.getFileSeq(changedPath), seqBefore + 1);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 0);
    assert.deepEqual(harness.notices, [
      "info: choco-pi-lsp deferred format applied to 1 file(s): a.ts",
    ]);
    assert.deepEqual(harness.dbg.slice(0, 2), [
      "agent_end deferred_format: 4 file(s)",
      "autoformat: fake(changed)",
    ]);
    assert.ok(harness.dbg.includes("agent_end deferred_format skipped missing file: <cwd>/c.ts"));
    assert.equal(
      harness.dbg.at(-1),
      "agent_end deferred_format complete: formatted=3 changed=1 failed=0 skipped=1",
    );
  });
});

test("agent_end skips files whose autoformat flag is disabled before formatting", async () => {
  await withHarness(async (harness) => {
    await harness.file("d.ts");
    harness.queue("d.ts", "format");
    const summary = await harness.run({ flags: { "no-autoformat": true } });
    assert.deepEqual(relativeSummary(summary, harness.cwd), {
      queued: 1,
      formatted: 0,
      changed: [],
      failed: [],
      skipped: [{ filePath: "d.ts", reason: "no-autoformat" }],
    });
    assert.deepEqual(harness.dbg, [
      "agent_end deferred_format: 1 file(s)",
      "agent_end deferred_format: skipping <cwd>/d.ts (--no-autoformat)",
      "agent_end deferred_format complete: formatted=0 changed=0 failed=0 skipped=1",
    ]);
    assert.deepEqual(harness.notices, []);
  });
});

test("agent_end requeues formatter failures and warns", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.ts");
    harness.queue("a.ts", "format");
    const summary = await harness.run({ outcomes: { "a.ts": "failed" } });
    assert.deepEqual(relativeSummary(summary, harness.cwd), {
      queued: 1,
      formatted: 1,
      changed: [],
      failed: [{ filePath: "a.ts", errors: ["fake: boom"] }],
      skipped: [],
    });
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
    assert.deepEqual(harness.notices, [
      "warning: choco-pi-lsp deferred format: 0 changed, 1 failed",
    ]);
  });
});

test("agent_end records a thrown format phase as a failed file", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.ts");
    harness.queue("a.ts", "format");
    const summary = await harness.run({ formatServiceError: new Error("no service") });
    assert.deepEqual(relativeSummary(summary, harness.cwd).failed, [
      { filePath: "a.ts", errors: ["no service"] },
    ]);
    assert.ok(harness.dbg.includes("agent_end deferred_format failed for <cwd>/a.ts: no service"));
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
  });
});

test("agent_end requeues autofix work when no autofix clients are available", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.ts");
    harness.queue("a.ts", "autofix");
    const summary = await harness.run();
    assert.deepEqual(relativeSummary(summary, harness.cwd), {
      queued: 1,
      formatted: 0,
      changed: [],
      failed: [],
      skipped: [],
    });
    assert.deepEqual(harness.dbg, [
      "agent_end deferred_autofix: clients unavailable for <cwd>/a.ts",
      "agent_end deferred_format: 1 file(s)",
      "agent_end deferred_format complete: formatted=0 changed=0 failed=0 skipped=0",
    ]);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
  });
});

test("agent_end applies deferred autofix and records the changed file", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.py", "value = 1\n");
    harness.queue("a.py", "autofix");
    const ruffClient = new FixingRuffClient();
    const summary = await harness.run({ ruffClient });
    assert.deepEqual(ruffClient.fixed, ["a.py"]);
    assert.deepEqual(relativeSummary(summary, harness.cwd), {
      queued: 1,
      formatted: 0,
      changed: [],
      failed: [],
      skipped: [],
    });
    assert.equal(harness.runtime.getFileSeq(join(harness.cwd, "a.py")), 1);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 0);
    assert.deepEqual(harness.dbg, [
      "autofix: policy for <cwd>/a.py -> ruff (preferred: ruff, gate: smart-default, safe: yes)",
      "autofix: ruff fixed 2 issue(s) in <cwd>/a.py",
      "agent_end deferred_format: 1 file(s)",
      "agent_end deferred_format complete: formatted=0 changed=0 failed=0 skipped=0",
    ]);
  });
});

test("agent_end requeues every pending mutation when the turn is aborted", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.ts");
    harness.queue("a.ts", "autofix");
    harness.queue("a.ts", "format");
    const controller = new AbortController();
    controller.abort();
    const summary = await runWithAmbientAbortSignal(controller.signal, () => harness.run());
    assert.equal(relativeSummary(summary, harness.cwd).formatted, 0);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
    const [pending] = harness.runtime.consumeDeferredFormatFiles();
    assert.deepEqual([...pending.kinds].sort(), ["autofix", "format"]);
  });
});

test("agent_end claims stale foreign records and leaves mismatched origins queued", async () => {
  await withHarness(async (harness) => {
    await harness.file("a.ts");
    harness.queue("a.ts", "format", "other-session", harness.cwd);
    harness.queue("b.ts", "format", "other-session", "/elsewhere");
    const summary = await harness.run({ currentSessionId: "me", staleAfterMs: -1 });
    assert.equal(relativeSummary(summary, harness.cwd).queued, 1);
    assert.deepEqual(harness.dbg.slice(0, 2), [
      "agent_end deferred_format: left 1 orphaned file(s) queued due to a mismatched origin (unclaimed >-1ms, not formatted by this flush): <cwd>/b.ts origin=/elsewhere",
      "agent_end deferred_format: staleness fallback claimed 1 orphaned file(s) (unclaimed >-1ms): <cwd>/a.ts",
    ]);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
  });
});

test("agent_end leaves records owned by a live session queued", async () => {
  await withHarness(async (harness) => {
    harness.queue("a.ts", "format", "other-session");
    assert.equal(await harness.run({ currentSessionId: "me" }), undefined);
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
  });
});

test("agent_end reports an absent actionable-warnings cache when the writer is enabled", async () => {
  await withHarness(async (harness) => {
    const summary = await harness.run({
      flags: { "lens-actionable-warnings": true, "lens-actionable-warning-autofix": true },
    });
    assert.equal(relativeSummary(summary, harness.cwd).queued, 0);
    assert.deepEqual(harness.dbg, [
      "agent_end deferred_format: 0 file(s)",
      "agent_end actionable_warnings_autofix: cache absent, skipping fixes",
      "agent_end deferred_format complete: formatted=0 changed=0 failed=0 skipped=0",
    ]);
  });
});

async function writeActionableReport(
  harness: Harness,
  projectSeqEnd: number | undefined,
): Promise<void> {
  await harness.cacheManager.writeCacheAsync(
    "actionable-warnings",
    {
      generatedAt: new Date().toISOString(),
      scope: "turn_delta",
      sessionId: "s",
      turnIndex: 0,
      projectSeqEnd,
      deltaOnly: true,
      includeLspCodeActions: false,
      files: [],
      summary: {
        warnings: 0,
        unsuppressed: 0,
        suppressed: 0,
        files: 0,
        actions: 0,
        autoFixEligible: 0,
      },
    },
    harness.cwd,
  );
}

const actionableFlags = {
  "lens-actionable-warnings": true,
  "lens-actionable-warning-autofix": true,
};

test("agent_end skips actionable fixes for a report without a project sequence", async () => {
  await withHarness(async (harness) => {
    await writeActionableReport(harness, undefined);
    await harness.run({ flags: actionableFlags });
    assert.equal(
      harness.dbg[1],
      `agent_end actionable_warnings_autofix: stale report (missing_project_seq; reportProjectSeqEnd=missing; currentProjectSeq=${harness.runtime.projectSeq}), skipping fixes`,
    );
  });
});

test("agent_end skips actionable fixes for a fresh report without eligible warnings", async () => {
  await withHarness(async (harness) => {
    await writeActionableReport(harness, harness.runtime.projectSeq);
    await harness.run({ flags: actionableFlags });
    assert.equal(
      harness.dbg[1],
      "agent_end actionable_warnings_autofix: fresh report, 0 autofix-eligible warnings, skipping",
    );
    assert.deepEqual(harness.notices, []);
  });
});
