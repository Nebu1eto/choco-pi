import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { detectWorkspaceDiagnosticsSupport } from "../clients/lsp/client/capabilities.ts";
import type { LSPClientInfo, LSPDiagnostic } from "../clients/lsp/client.ts";
import { hashDiagnosticContent, type TouchFileResult } from "../clients/lsp/diagnostic-binding.ts";
import {
  createLSPServiceInternals,
  type LSPServiceInternals,
} from "../clients/lsp/service-internals.ts";
import type {
  LSPTouchFileOptions,
  LSPWorkspaceDiagnosticResult,
} from "../clients/lsp/service-types.ts";
import { runWorkspaceDiagnosticsSwept } from "../clients/lsp/service-workspace.ts";
import { latencyRecords, type LatencyRecord } from "./lsp-client-fake-server.ts";
import { createFakeClient, FakeLspService } from "./lsp-sub-lsp-fakes.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

type TouchPlan =
  | "diags"
  | "budget"
  | "inconclusive"
  | "coverage-gap"
  | "throw"
  | "destroy"
  | "abort";

interface WarmupVerdict {
  performedWarmup: boolean;
  failedServerIds: string[];
  skippedFromCache?: boolean;
}

interface SweepScenario {
  label: string;
  files: Record<string, TouchPlan>;
  warmup?: WarmupVerdict;
  primary?: "open" | "hang" | "pull" | "none";
  auxiliary?: boolean;
  destroyed?: boolean;
  preAborted?: boolean;
  withSignal?: boolean;
  maxFiles?: number;
  pull?: boolean;
  rerun?: boolean;
  unordered?: boolean;
}

interface SweepResultSummary {
  file: string;
  count: number;
  timedOut: boolean | undefined;
  unconfirmedReason: string | undefined;
  error: string | undefined;
  hasContentHash: boolean;
  boundToCurrentDisk: boolean | "unknown" | undefined;
  writeIndex: number | undefined;
  skippedWarmupFailure: boolean | undefined;
  cached: boolean;
}

interface SweepRunOutcome {
  results: SweepResultSummary[];
  events: string[];
  progress: string[];
  serverReady: number;
}

interface SweepOutcome {
  runs: SweepRunOutcome[];
  phases: Array<{ phase: string; metadata: LatencyRecord["metadata"] }>;
}

interface SweepHarness {
  cwd: string;
  core: LSPServiceInternals;
  scenario: SweepScenario;
  service: SweepService;
  events: string[];
  controller: AbortController;
}

const ERROR_DIAGNOSTIC: LSPDiagnostic = {
  severity: 1,
  message: "boom",
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};

function touchResultFor(plan: TouchPlan, content: string): TouchFileResult | undefined {
  if (plan === "budget") return undefined;
  if (plan === "inconclusive") return { diags: [], inconclusive: true };
  if (plan === "coverage-gap") return { diags: [], unconfirmedServerIds: ["aux"] };
  return {
    diags: [ERROR_DIAGNOSTIC],
    binding: { contentHash: hashDiagnosticContent(content), boundToCurrentDisk: true },
  };
}

class SweepService extends FakeLspService {
  harness: SweepHarness | undefined;

  override touchFile(
    filePath: string,
    content: string,
    options: LSPTouchFileOptions = {},
  ): Promise<TouchFileResult | undefined> {
    const harness = this.harness;
    if (!harness) return Promise.reject(new Error("unbound sweep service"));
    const name = path.basename(filePath);
    const excluded = [...(options.excludeServerIds ?? [])].join(",");
    harness.events.push(
      `touch ${name} ${options.diagnostics} ${options.collectDiagnostics} ${options.clientScope} ${options.source} ${excluded} gate=${options.sweepIndexGate !== undefined}`,
    );
    const plan = harness.scenario.files[name] ?? "diags";
    if (plan === "throw") return Promise.reject(new Error(`touch failed for ${name}`));
    if (plan === "destroy") harness.core.isDestroyed = true;
    if (plan === "abort") harness.controller.abort();
    return Promise.resolve(touchResultFor(plan, content));
  }

  override ensureWarmForSweep(representativeFile: string): Promise<WarmupVerdict> {
    this.harness?.events.push(`warmup ${path.basename(representativeFile)}`);
    return Promise.resolve(
      this.harness?.scenario.warmup ?? { performedWarmup: false, failedServerIds: [] },
    );
  }
}

function withOpenEvents(harness: SweepHarness, client: LSPClientInfo): LSPClientInfo {
  return {
    ...client,
    notify: {
      ...client.notify,
      open: (filePath, content, languageId, preserve, silent) => {
        harness.events.push(`open ${client.serverId} ${path.basename(filePath)} ${languageId}`);
        return client.notify.open(filePath, content, languageId, preserve, silent);
      },
    },
  };
}

function withWorkspacePull(harness: SweepHarness, client: LSPClientInfo): LSPClientInfo {
  const pulled = Object.keys(harness.scenario.files).filter((name) => !name.startsWith("missing"));
  return {
    ...client,
    getWorkspaceDiagnosticsSupport: () => ({
      ...detectWorkspaceDiagnosticsSupport(undefined),
      workspaceDiagnostics: true,
    }),
    requestWorkspaceDiagnostics: (budgetMs) => {
      harness.events.push(`pull ${budgetMs}`);
      return Promise.resolve(
        pulled.map((name) => ({
          filePath: path.join(harness.cwd, name),
          diagnostics: [ERROR_DIAGNOSTIC],
          contentHash: `pulled-${name}`,
        })),
      );
    },
  };
}

function installClients(harness: SweepHarness): void {
  const mode = harness.scenario.primary ?? "open";
  if (mode !== "none") {
    const fake = createFakeClient({
      serverId: "primary",
      root: harness.cwd,
      openBehavior: mode === "hang" ? "hang" : "resolve",
    });
    const opened = withOpenEvents(harness, fake.entry.client);
    const client = mode === "pull" ? withWorkspacePull(harness, opened) : opened;
    harness.service.primary = { client, info: fake.entry.info };
  }
  if (!harness.scenario.auxiliary) return;
  const aux = createFakeClient({ serverId: "aux", role: "auxiliary", root: harness.cwd });
  harness.service.auxiliaries = [
    { client: withOpenEvents(harness, aux.entry.client), info: aux.entry.info },
  ];
}

async function createHarness(dir: string, scenario: SweepScenario): Promise<SweepHarness> {
  const cwd = path.join(dir, scenario.label);
  await mkdir(cwd, { recursive: true });
  for (const name of Object.keys(scenario.files)) {
    if (!name.startsWith("missing"))
      await writeFile(path.join(cwd, name), `export const ${name.replace(/\W/g, "_")} = 1;\n`);
  }
  const service = new SweepService();
  const harness: SweepHarness = {
    cwd,
    core: createLSPServiceInternals(service, undefined),
    scenario,
    service,
    events: [],
    controller: new AbortController(),
  };
  service.harness = harness;
  installClients(harness);
  if (scenario.destroyed) harness.core.isDestroyed = true;
  if (scenario.preAborted) harness.controller.abort();
  return harness;
}

function summarizeResult(
  harness: SweepHarness,
  result: LSPWorkspaceDiagnosticResult,
): SweepResultSummary {
  return {
    file: path.basename(result.filePath),
    count: result.count,
    timedOut: result.timedOut,
    unconfirmedReason: result.unconfirmedReason,
    error: result.error?.replaceAll(harness.cwd, "<cwd>"),
    hasContentHash: result.contentHash !== undefined,
    boundToCurrentDisk: result.boundToCurrentDisk,
    writeIndex: result.writeIndex,
    skippedWarmupFailure: result.skippedWarmupFailure,
    cached: result.observedAt !== undefined,
  };
}

async function sweepOnce(harness: SweepHarness): Promise<SweepRunOutcome> {
  const { scenario } = harness;
  harness.events = [];
  const progress: string[] = [];
  let serverReady = 0;
  let writeIndex = 100;
  const results = await runWorkspaceDiagnosticsSwept(harness.core, harness.cwd, {
    files: Object.keys(scenario.files).map((name) => path.join(harness.cwd, name)),
    maxFiles: scenario.maxFiles,
    signal: scenario.withSignal || scenario.preAborted ? harness.controller.signal : undefined,
    onProgress: (completed, total) => progress.push(`${completed}/${total}`),
    onServerReady: () => {
      serverReady += 1;
    },
    nextWriteIndex: () => writeIndex++,
  });
  const summaries = results.map((result) => summarizeResult(harness, result));
  if (!scenario.unordered)
    return { results: summaries, events: harness.events, progress, serverReady };
  return {
    results: summaries.sort((a, b) => a.file.localeCompare(b.file)),
    events: [...harness.events].sort((a, b) => a.localeCompare(b)),
    progress,
    serverReady,
  };
}

const SWEEP_PHASES = [
  "lsp_workspace_diagnostics_start",
  "lsp_workspace_diagnostics",
  "lsp_sweep_group_skipped_warmup",
];

async function sweepPhases(harness: SweepHarness): Promise<SweepOutcome["phases"]> {
  const phases: SweepOutcome["phases"] = [];
  for (const phase of SWEEP_PHASES) {
    for (const record of await latencyRecords(phase)) {
      if (record.filePath?.startsWith(harness.cwd) !== true) continue;
      phases.push({ phase, metadata: record.metadata });
    }
  }
  return phases;
}

async function runSweepScenario(scenario: SweepScenario, dir: string): Promise<SweepOutcome> {
  const harness = await createHarness(dir, scenario);
  const previousPull = process.env.CHOCO_PI_LSP_LSP_WORKSPACE_PULL;
  if (scenario.pull) process.env.CHOCO_PI_LSP_LSP_WORKSPACE_PULL = "1";
  try {
    const runs = [await sweepOnce(harness)];
    if (scenario.rerun) runs.push(await sweepOnce(harness));
    return { runs, phases: await sweepPhases(harness) };
  } finally {
    if (previousPull === undefined)
      Reflect.deleteProperty(process.env, "CHOCO_PI_LSP_LSP_WORKSPACE_PULL");
    else process.env.CHOCO_PI_LSP_LSP_WORKSPACE_PULL = previousPull;
  }
}

const TEN_FILES = Object.fromEntries(
  Array.from({ length: 10 }, (_, index): [string, TouchPlan] => [`f${index}.ts`, "diags"]),
);

const SWEEP_SCENARIOS: SweepScenario[] = [
  {
    label: "mixed-verdicts",
    files: {
      "a.ts": "diags",
      "b.ts": "budget",
      "c.ts": "inconclusive",
      "d.ts": "coverage-gap",
      "e.ts": "throw",
      "missing.ts": "diags",
    },
    warmup: { performedWarmup: true, failedServerIds: [] },
    auxiliary: true,
  },
  { label: "preopen-chunks", files: TEN_FILES },
  { label: "cache-rerun", files: { "a.ts": "diags", "b.ts": "inconclusive" }, rerun: true },
  {
    label: "cache-rerun-multi-group",
    files: { "a.ts": "diags", "b.zig": "diags", "c.toml": "budget" },
    rerun: true,
    unordered: true,
  },
  {
    label: "warmup-failed",
    files: { "a.ts": "diags", "b.ts": "diags" },
    warmup: { performedWarmup: false, failedServerIds: ["typescript"], skippedFromCache: true },
  },
  { label: "destroyed-before", files: { "a.ts": "diags", "b.ts": "diags" }, destroyed: true },
  {
    label: "destroyed-mid-group",
    files: { "a.ts": "destroy", "b.ts": "diags", "c.ts": "diags" },
  },
  { label: "pre-aborted", files: { "a.ts": "diags" }, preAborted: true },
  {
    label: "aborted-mid-group",
    files: { "a.ts": "abort", "b.ts": "diags" },
    withSignal: true,
  },
  {
    label: "hanging-open-with-signal",
    files: { "a.ts": "diags", "b.ts": "diags" },
    primary: "hang",
    withSignal: true,
  },
  { label: "max-files", files: { "a.ts": "diags", "b.ts": "diags", "c.ts": "diags" }, maxFiles: 2 },
  { label: "max-files-invalid", files: { "a.ts": "diags", "b.ts": "diags" }, maxFiles: 0 },
  {
    label: "workspace-pull",
    files: { "a.zig": "diags", "b.zig": "throw", "missing.zig": "diags" },
    primary: "pull",
    pull: true,
  },
  { label: "pull-unsupported", files: { "a.zig": "diags" }, pull: true },
  { label: "pull-skips-multi-server", files: { "a.ts": "diags" }, primary: "pull", pull: true },
  {
    label: "multi-group",
    files: { "a.ts": "diags", "b.zig": "budget", "c.toml": "diags", "d.txt": "throw" },
    primary: "none",
    unordered: true,
  },
];

const EXPECTED_OUTCOMES = new Map<string, SweepOutcome>(
  Object.entries({
    "mixed-verdicts": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "budget",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "c.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "inconclusive",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "d.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "coverage_gap",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 103,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "e.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "error",
              error: "touch failed for e.ts",
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 104,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "missing.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "error",
              error: "ENOENT: no such file or directory, open '<cwd>/missing.ts'",
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 105,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open aux a.ts typescript",
            "open primary b.ts typescript",
            "open aux b.ts typescript",
            "open primary c.ts typescript",
            "open aux c.ts typescript",
            "open primary d.ts typescript",
            "open aux d.ts typescript",
            "open primary e.ts typescript",
            "open aux e.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch c.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch d.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch e.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"],
          serverReady: 1,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 6,
            cacheHits: 0,
            filesToTouch: 6,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 6,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 3,
            unconfirmedByReason: { budget: 1, inconclusive: 1, coverage_gap: 1, error: 2 },
            aborted: false,
          },
        },
      ],
    },
    "preopen-chunks": {
      runs: [
        {
          results: [
            {
              file: "f0.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f1.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f2.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f3.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 103,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f4.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 104,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f5.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 105,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f6.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 106,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f7.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 107,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f8.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 108,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "f9.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 109,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup f0.ts",
            "open primary f0.ts typescript",
            "open primary f1.ts typescript",
            "open primary f2.ts typescript",
            "open primary f3.ts typescript",
            "open primary f4.ts typescript",
            "open primary f5.ts typescript",
            "open primary f6.ts typescript",
            "open primary f7.ts typescript",
            "touch f0.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f1.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f2.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f3.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f4.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f5.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f6.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f7.ts document true all lens_diagnostics_full opengrep gate=true",
            "open primary f8.ts typescript",
            "open primary f9.ts typescript",
            "touch f8.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch f9.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: [
            "1/10",
            "2/10",
            "3/10",
            "4/10",
            "5/10",
            "6/10",
            "7/10",
            "8/10",
            "9/10",
            "10/10",
          ],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 10,
            cacheHits: 0,
            filesToTouch: 10,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 10,
            cacheHits: 0,
            diagnosticCount: 10,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "cache-rerun": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "inconclusive",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2", "2/2"],
          serverReady: 0,
        },
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: undefined,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: true,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "inconclusive",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup b.ts",
            "open primary b.ts typescript",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2", "2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 1,
            filesToTouch: 1,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 1,
            unconfirmedByReason: { inconclusive: 1 },
            aborted: false,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 1,
            diagnosticCount: 0,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 1,
            unconfirmedByReason: { inconclusive: 1 },
            aborted: false,
          },
        },
      ],
    },
    "cache-rerun-multi-group": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.zig",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "c.toml",
              count: 0,
              timedOut: true,
              unconfirmedReason: "budget",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "open primary a.ts typescript",
            "open primary b.zig zig",
            "open primary c.toml toml",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.zig document true all lens_diagnostics_full opengrep gate=true",
            "touch c.toml document true all lens_diagnostics_full opengrep gate=true",
            "warmup a.ts",
            "warmup b.zig",
            "warmup c.toml",
          ],
          progress: ["1/3", "2/3", "3/3"],
          serverReady: 0,
        },
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: undefined,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: true,
            },
            {
              file: "b.zig",
              count: 1,
              timedOut: undefined,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: true,
            },
            {
              file: "c.toml",
              count: 0,
              timedOut: true,
              unconfirmedReason: "budget",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "open primary c.toml toml",
            "touch c.toml document true all lens_diagnostics_full opengrep gate=true",
            "warmup c.toml",
          ],
          progress: ["2/3", "3/3"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 3,
            cacheHits: 0,
            filesToTouch: 3,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 3,
          },
        },
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 3,
            cacheHits: 2,
            filesToTouch: 1,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 3,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 3,
            concurrency: 3,
            maxFiles: 5000,
            timedOutFiles: 1,
            unconfirmedByReason: { budget: 1 },
            aborted: false,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 3,
            cacheHits: 2,
            diagnosticCount: 0,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 1,
            unconfirmedByReason: { budget: 1 },
            aborted: false,
          },
        },
      ],
    },
    "warmup-failed": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "inconclusive",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: undefined,
              skippedWarmupFailure: true,
              cached: false,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "inconclusive",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: undefined,
              skippedWarmupFailure: true,
              cached: false,
            },
          ],
          events: ["warmup a.ts"],
          progress: ["2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 0,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 2,
            unconfirmedByReason: { inconclusive: 2 },
            aborted: false,
          },
        },
        {
          phase: "lsp_sweep_group_skipped_warmup",
          metadata: { failedServerIds: ["typescript"], skippedFromCache: true, skippedFiles: 2 },
        },
      ],
    },
    "destroyed-before": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "service_destroyed",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "service_destroyed",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [],
          progress: ["2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 0,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 2,
            unconfirmedByReason: { service_destroyed: 2 },
            aborted: false,
          },
        },
      ],
    },
    "destroyed-mid-group": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "service_destroyed",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "c.ts",
              count: 0,
              timedOut: true,
              unconfirmedReason: "service_destroyed",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "open primary c.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/3", "3/3"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 3,
            cacheHits: 0,
            filesToTouch: 3,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 3,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 2,
            unconfirmedByReason: { service_destroyed: 2 },
            aborted: false,
          },
        },
      ],
    },
    "pre-aborted": {
      runs: [{ results: [], events: [], progress: [], serverReady: 0 }],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 1,
            cacheHits: 0,
            filesToTouch: 1,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 1,
            cacheHits: 0,
            diagnosticCount: 0,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: true,
          },
        },
      ],
    },
    "aborted-mid-group": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: true,
          },
        },
      ],
    },
    "hanging-open-with-signal": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2", "2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "max-files": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2", "2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 2,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 2,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "max-files-invalid": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "open primary b.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/2", "2/2"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 2,
            cacheHits: 0,
            filesToTouch: 2,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 2,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "workspace-pull": {
      runs: [
        {
          results: [
            {
              file: "a.zig",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: undefined,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.zig",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "missing.zig",
              count: 0,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: ["pull 30000"],
          progress: ["3/3"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 3,
            cacheHits: 0,
            filesToTouch: 3,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 3,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "pull-unsupported": {
      runs: [
        {
          results: [
            {
              file: "a.zig",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.zig",
            "open primary a.zig zig",
            "touch a.zig document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/1"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 1,
            cacheHits: 0,
            filesToTouch: 1,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 1,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "pull-skips-multi-server": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "warmup a.ts",
            "open primary a.ts typescript",
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
          ],
          progress: ["1/1"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 1,
            cacheHits: 0,
            filesToTouch: 1,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 1,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 1,
            cacheHits: 0,
            diagnosticCount: 1,
            serverGroups: 1,
            concurrency: 1,
            maxFiles: 5000,
            timedOutFiles: 0,
            unconfirmedByReason: {},
            aborted: false,
          },
        },
      ],
    },
    "multi-group": {
      runs: [
        {
          results: [
            {
              file: "a.ts",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 100,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "b.zig",
              count: 0,
              timedOut: true,
              unconfirmedReason: "budget",
              error: undefined,
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 101,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "c.toml",
              count: 1,
              timedOut: false,
              unconfirmedReason: undefined,
              error: undefined,
              hasContentHash: true,
              boundToCurrentDisk: true,
              writeIndex: 102,
              skippedWarmupFailure: undefined,
              cached: false,
            },
            {
              file: "d.txt",
              count: 0,
              timedOut: true,
              unconfirmedReason: "error",
              error: "touch failed for d.txt",
              hasContentHash: false,
              boundToCurrentDisk: undefined,
              writeIndex: 103,
              skippedWarmupFailure: undefined,
              cached: false,
            },
          ],
          events: [
            "touch a.ts document true all lens_diagnostics_full opengrep gate=true",
            "touch b.zig document true all lens_diagnostics_full opengrep gate=true",
            "touch c.toml document true all lens_diagnostics_full opengrep gate=true",
            "touch d.txt document true all lens_diagnostics_full opengrep gate=true",
            "warmup a.ts",
            "warmup b.zig",
            "warmup c.toml",
            "warmup d.txt",
          ],
          progress: ["1/4", "2/4", "3/4", "4/4"],
          serverReady: 0,
        },
      ],
      phases: [
        {
          phase: "lsp_workspace_diagnostics_start",
          metadata: {
            fileCount: 4,
            cacheHits: 0,
            filesToTouch: 4,
            maxFiles: 5000,
            perFileMs: 40,
            serverGroups: 4,
          },
        },
        {
          phase: "lsp_workspace_diagnostics",
          metadata: {
            filesChecked: 4,
            cacheHits: 0,
            diagnosticCount: 2,
            serverGroups: 4,
            concurrency: 4,
            maxFiles: 5000,
            timedOutFiles: 1,
            unconfirmedByReason: { budget: 1, error: 1 },
            aborted: false,
          },
        },
      ],
    },
  }),
);

const ENV = { CHOCO_PI_LSP_LSP_WORKSPACE_PER_FILE_MS: "40" };

test("runWorkspaceDiagnosticsSwept keeps its results, progress, and telemetry per scenario", async (t) => {
  const previous = Object.keys(ENV).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, ENV);
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-service-workspace-")));
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  for (const scenario of SWEEP_SCENARIOS) {
    await t.test(scenario.label, async () => {
      const outcome = await runSweepScenario(scenario, dir);
      assert.deepEqual(outcome, EXPECTED_OUTCOMES.get(scenario.label));
    });
  }
});
