import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolvedPathCache } from "../clients/installer/probe-cache.ts";
import type { LSPProcess } from "../clients/lsp/launch.ts";
import {
  FileDirRoot,
  NearestRoot,
  resolveAndLaunch,
  type ResolveAndLaunchSpec,
} from "../clients/lsp/server.ts";
import { flushSessionStartLog, SESSIONSTART_LOG_FILE } from "../clients/sessionstart-logger.ts";
import { flushLatencyLog, getLatencyLogPath } from "../clients/latency-logger.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

interface LaunchFixture {
  dir: string;
  alive: string;
  dies: string;
}

interface LaunchScenario {
  label: string;
  allowInstall?: boolean;
  spec: (fixture: LaunchFixture, missing: string) => Omit<ResolveAndLaunchSpec, "cwd">;
  managedPath?: (fixture: LaunchFixture) => string;
}

interface LaunchOutcome {
  source: string | undefined;
  command: string | undefined;
  error: string | undefined;
  installCalls: number;
  sessionLog: string[];
  phases: string[];
}

async function createLaunchFixture(dir: string): Promise<LaunchFixture> {
  const fixture = {
    dir,
    alive: path.join(dir, "alive.sh"),
    dies: path.join(dir, "not-executable.sh"),
  };
  await writeFile(fixture.alive, "#!/bin/sh\nexec sleep 30\n");
  await writeFile(fixture.dies, "#!/bin/sh\nexit 3\n");
  await chmod(fixture.alive, 0o755);
  await chmod(fixture.dies, 0o644);
  return fixture;
}

async function readLog(filePath: string): Promise<string> {
  return readFile(filePath, "utf8").catch(() => "");
}

async function logSizes(): Promise<[number, number]> {
  await flushSessionStartLog();
  await flushLatencyLog();
  return [
    (await readLog(SESSIONSTART_LOG_FILE)).length,
    (await readLog(getLatencyLogPath())).length,
  ];
}

function normalize(text: string, fixture: LaunchFixture, label: string): string {
  return text
    .replaceAll(fixture.dir, "<dir>")
    .replaceAll(label, "<label>")
    .replace(/pid=\d+/g, "pid=<n>")
    .replace(/\d+ms/g, "<n>ms")
    .replace(/"durationMs":\d+/g, '"durationMs":<n>')
    .replace(/"timestamp":"[^"]*",?/g, "")
    .replace(/"ts":"[^"]*",?/g, "")
    .replace(/,?"pid":\d+/g, "");
}

async function sessionLinesSince(
  offset: number,
  fixture: LaunchFixture,
  label: string,
): Promise<string[]> {
  await flushSessionStartLog();
  return (await readLog(SESSIONSTART_LOG_FILE))
    .slice(offset)
    .split("\n")
    .filter((line) => line.includes(label) || line.includes(fixture.dir))
    .filter((line) => !/\] lsp (launch:|process )/.test(line))
    .map((line) => normalize(line.replace(/^\[[^\]]+\] /, ""), fixture, label));
}

async function phaseLinesSince(
  offset: number,
  fixture: LaunchFixture,
  label: string,
): Promise<string[]> {
  await flushLatencyLog();
  return (await readLog(getLatencyLogPath()))
    .slice(offset)
    .split("\n")
    .filter((line) => line.includes(label) || line.includes(fixture.dir))
    .map((line) => normalize(line, fixture, label));
}

function stopLaunched(launched: { process: LSPProcess } | undefined): void {
  launched?.process.process.kill();
}

async function runLaunchScenario(
  scenario: LaunchScenario,
  fixture: LaunchFixture,
): Promise<LaunchOutcome> {
  const label = `char-${scenario.label}`;
  const missing = `${label}-missing`;
  const spec = scenario.spec(fixture, missing);
  if (scenario.managedPath && spec.managedToolId) {
    resolvedPathCache.set(spec.managedToolId, scenario.managedPath(fixture));
  }
  let installCalls = 0;
  const runtimeInstall = spec.runtimeInstall && {
    ...spec.runtimeInstall,
    install: () => {
      installCalls += 1;
      return spec.runtimeInstall?.install() ?? Promise.resolve(false);
    },
  };
  const [sessionOffset, latencyOffset] = await logSizes();
  const outcome = await launchOutcome(
    { ...spec, runtimeInstall, cwd: fixture.dir },
    scenario.allowInstall,
    fixture,
    label,
  );
  return {
    ...outcome,
    installCalls,
    sessionLog: await sessionLinesSince(sessionOffset, fixture, label),
    phases: await phaseLinesSince(latencyOffset, fixture, label),
  };
}

async function launchOutcome(
  spec: ResolveAndLaunchSpec,
  allowInstall: boolean | undefined,
  fixture: LaunchFixture,
  label: string,
): Promise<Pick<LaunchOutcome, "source" | "command" | "error">> {
  try {
    const launched = await resolveAndLaunch(spec, allowInstall);
    stopLaunched(launched);
    return {
      source: launched?.source,
      command: launched ? normalize(launched.process.command, fixture, label) : undefined,
      error: undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { source: undefined, command: undefined, error: normalize(message, fixture, label) };
  }
}

const installs = (result: boolean) => () => Promise.resolve(result);

const LAUNCH_SCENARIOS: LaunchScenario[] = [
  { label: "direct-first", spec: (f) => ({ candidates: [f.alive], args: [] }) },
  {
    label: "direct-after-missing",
    spec: (f, missing) => ({ candidates: [missing, f.alive], args: [] }),
  },
  {
    label: "missing-install-blocked",
    allowInstall: false,
    spec: (_f, missing) => ({ candidates: [missing], args: [] }),
  },
  { label: "missing-no-recovery", spec: (_f, missing) => ({ candidates: [missing], args: [] }) },
  { label: "runtime-failure", spec: (f) => ({ candidates: [f.dies], args: [] }) },
  {
    label: "missing-then-dies",
    spec: (f, missing) => ({ candidates: [missing, f.dies], args: [] }),
  },
  {
    label: "runtime-install-success",
    spec: (f, missing) => ({
      candidates: [missing],
      args: [],
      runtimeInstall: { runtimeCommand: "sh", install: installs(true), retryCandidates: [f.alive] },
    }),
  },
  {
    label: "runtime-install-declined",
    spec: (f, missing) => ({
      candidates: [missing],
      args: [],
      runtimeInstall: {
        runtimeCommand: "sh",
        install: installs(false),
        retryCandidates: [f.alive],
      },
    }),
  },
  {
    label: "runtime-install-retry-dies",
    spec: (f, missing) => ({
      candidates: [missing],
      args: [],
      runtimeInstall: {
        runtimeCommand: "sh",
        install: installs(true),
        retryCandidates: [missing, f.dies],
      },
    }),
  },
  {
    label: "runtime-install-retries-candidates",
    spec: (_f, missing) => ({
      candidates: [missing],
      args: [],
      runtimeInstall: { runtimeCommand: "sh", install: installs(true) },
    }),
  },
  {
    label: "runtime-missing",
    spec: (f, missing) => ({
      candidates: [missing],
      args: [],
      runtimeInstall: {
        runtimeCommand: `${missing}-runtime`,
        install: installs(true),
        retryCandidates: [f.alive],
      },
    }),
  },
  {
    label: "managed-success",
    spec: (_f, missing) => ({
      candidates: [missing],
      args: [],
      managedToolId: "char-managed-success",
    }),
    managedPath: (f) => f.alive,
  },
  {
    label: "managed-dies",
    spec: (_f, missing) => ({
      candidates: [missing],
      args: [],
      managedToolId: "char-managed-dies",
    }),
    managedPath: (f) => f.dies,
  },
  {
    label: "managed-bare-missing",
    spec: (_f, missing) => ({
      candidates: [missing],
      args: [],
      managedToolId: "char-managed-bare-missing",
    }),
    managedPath: () => "char-managed-bare-missing-command",
  },
  {
    label: "managed-dies-runtime-fallback",
    spec: (f, missing) => ({
      candidates: [missing],
      args: [],
      managedToolId: "char-managed-dies-runtime-fallback",
      runtimeInstall: { runtimeCommand: "sh", install: installs(true), retryCandidates: [f.alive] },
    }),
    managedPath: (f) => f.dies,
  },
];

const EXPECTED_LAUNCH_OUTCOMES = new Map<string, LaunchOutcome>(
  Object.entries({
    "direct-first": {
      source: "direct",
      command: "<dir>/alive.sh",
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<dir>/alive.sh idx=0/0 command=<dir>/alive.sh cwd=<dir>",
        "lsp launch candidate success tool=<dir>/alive.sh idx=0 command=<dir>/alive.sh source=direct",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/alive.sh","command":"<dir>/alive.sh","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_success","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/alive.sh","command":"<dir>/alive.sh","index":0,"source":"direct"}}',
      ],
    },
    "direct-after-missing": {
      source: "direct",
      command: "<dir>/alive.sh",
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<dir>/alive.sh idx=0/1 command=<label>-missing cwd=<dir>",
        "lsp launch candidate attempt tool=<dir>/alive.sh idx=1/1 command=<dir>/alive.sh cwd=<dir>",
        "lsp launch candidate success tool=<dir>/alive.sh idx=1 command=<dir>/alive.sh source=direct",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/alive.sh","command":"<label>-missing","index":0,"totalCandidates":2,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/alive.sh","command":"<dir>/alive.sh","index":1,"totalCandidates":2,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_success","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/alive.sh","command":"<dir>/alive.sh","index":1,"source":"direct"}}',
      ],
    },
    "missing-install-blocked": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch install blocked tool=<label>-missing cwd=<dir> allowInstall=false globalDisabled=false",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":false}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_install_blocked","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","allowInstall":false,"globalInstallDisabled":false}}',
      ],
    },
    "missing-no-recovery": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "runtime-failure": {
      source: undefined,
      command: undefined,
      error: "Cannot spawn <dir>/not-executable.sh: permission denied",
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<dir>/not-executable.sh idx=0/0 command=<dir>/not-executable.sh cwd=<dir>",
        "lsp launch candidate failed tool=<dir>/not-executable.sh idx=0 command=<dir>/not-executable.sh error=Cannot spawn <dir>/not-executable.sh: permission denied",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<dir>/not-executable.sh","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<dir>/not-executable.sh","index":0,"error":"Cannot spawn <dir>/not-executable.sh: permission denied"}}',
      ],
    },
    "missing-then-dies": {
      source: undefined,
      command: undefined,
      error: "Cannot spawn <dir>/not-executable.sh: permission denied",
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<dir>/not-executable.sh idx=0/1 command=<label>-missing cwd=<dir>",
        "lsp launch candidate attempt tool=<dir>/not-executable.sh idx=1/1 command=<dir>/not-executable.sh cwd=<dir>",
        "lsp launch candidate failed tool=<dir>/not-executable.sh idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch candidate failed tool=<dir>/not-executable.sh idx=1 command=<dir>/not-executable.sh error=Cannot spawn <dir>/not-executable.sh: permission denied",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<label>-missing","index":0,"totalCandidates":2,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<dir>/not-executable.sh","index":1,"totalCandidates":2,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<dir>/not-executable.sh","command":"<dir>/not-executable.sh","index":1,"error":"Cannot spawn <dir>/not-executable.sh: permission denied"}}',
      ],
    },
    "runtime-install-success": {
      source: "managed",
      command: "<dir>/alive.sh",
      error: undefined,
      installCalls: 1,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "runtime-install-declined": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 1,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "runtime-install-retry-dies": {
      source: undefined,
      command: undefined,
      error: "Cannot spawn <dir>/not-executable.sh: permission denied",
      installCalls: 1,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "runtime-install-retries-candidates": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 1,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "runtime-missing": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label>-missing idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label>-missing idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>-missing","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
      ],
    },
    "managed-success": {
      source: "managed",
      command: "<dir>/alive.sh",
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label> idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label> idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch ensure-tool start tool=<label> cwd=<dir>",
        "lsp launch ensure-tool result tool=<label> installed=yes path=<dir>/alive.sh",
        "lsp launch managed success tool=<label> command=<dir>/alive.sh source=managed",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_ensure_tool_result","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","installed":true,"path":"<dir>/alive.sh"}}',
        '{"type":"phase","phase":"lsp_launch_managed_success","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<dir>/alive.sh"}}',
      ],
    },
    "managed-dies": {
      source: undefined,
      command: undefined,
      error: "Cannot spawn <dir>/not-executable.sh: permission denied",
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label> idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label> idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch ensure-tool start tool=<label> cwd=<dir>",
        "lsp launch ensure-tool result tool=<label> installed=yes path=<dir>/not-executable.sh",
        "lsp launch managed failed tool=<label> command=<dir>/not-executable.sh error=Cannot spawn <dir>/not-executable.sh: permission denied",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_ensure_tool_result","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","installed":true,"path":"<dir>/not-executable.sh"}}',
        '{"type":"phase","phase":"lsp_launch_managed_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<dir>/not-executable.sh","error":"Cannot spawn <dir>/not-executable.sh: permission denied"}}',
      ],
    },
    "managed-bare-missing": {
      source: undefined,
      command: undefined,
      error: undefined,
      installCalls: 0,
      sessionLog: [
        "lsp launch candidate attempt tool=<label> idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label> idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch ensure-tool start tool=<label> cwd=<dir>",
        "lsp launch ensure-tool result tool=<label> installed=yes path=<label>-command",
        "lsp launch managed failed tool=<label> command=<label>-command error=Cannot spawn <label>-command: tool not found (spawn <label>-command ENOENT)",
        "lsp launch managed retry force-reinstall tool=<label>",
        "auto-install ensure <label>: force reinstall — clearing caches",
        "auto-install <label>: unknown tool id",
        "auto-install ensure <label>: force reinstall failed (<n>ms)",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_ensure_tool_result","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","installed":true,"path":"<label>-command"}}',
        '{"type":"phase","phase":"lsp_launch_managed_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-command","error":"Cannot spawn <label>-command: tool not found (spawn <label>-command ENOENT)"}}',
      ],
    },
    "managed-dies-runtime-fallback": {
      source: "managed",
      command: "<dir>/alive.sh",
      error: undefined,
      installCalls: 1,
      sessionLog: [
        "lsp launch candidate attempt tool=<label> idx=0/0 command=<label>-missing cwd=<dir>",
        "lsp launch candidate failed tool=<label> idx=0 command=<label>-missing error=Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)",
        "lsp launch ensure-tool start tool=<label> cwd=<dir>",
        "lsp launch ensure-tool result tool=<label> installed=yes path=<dir>/not-executable.sh",
        "lsp launch managed failed tool=<label> command=<dir>/not-executable.sh error=Cannot spawn <dir>/not-executable.sh: permission denied",
      ],
      phases: [
        '{"type":"phase","phase":"lsp_launch_candidate_attempt","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"totalCandidates":1,"allowInstall":true}}',
        '{"type":"phase","phase":"lsp_launch_candidate_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<label>-missing","index":0,"error":"Cannot spawn <label>-missing: tool not found (spawn <label>-missing ENOENT)"}}',
        '{"type":"phase","phase":"lsp_launch_ensure_tool_result","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","installed":true,"path":"<dir>/not-executable.sh"}}',
        '{"type":"phase","phase":"lsp_launch_managed_failed","filePath":"<dir>","durationMs":<n>,"metadata":{"tool":"<label>","command":"<dir>/not-executable.sh","error":"Cannot spawn <dir>/not-executable.sh: permission denied"}}',
      ],
    },
  }),
);

const ENV = { CHOCO_PI_LSP_TEST_MODE: "0", CHOCO_PI_LSP_DISABLE_LSP_INSTALL: undefined };

function applyEnv(t: test.TestContext): void {
  const previous = Object.keys(ENV).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(ENV)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });
}

test("resolveAndLaunch keeps its candidate, managed, and runtime-install fallbacks", async (t) => {
  applyEnv(t);
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-service-server-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = await createLaunchFixture(dir);
  for (const scenario of LAUNCH_SCENARIOS) {
    await t.test(scenario.label, async () => {
      const outcome = await runLaunchScenario(scenario, fixture);
      assert.deepEqual(outcome, EXPECTED_LAUNCH_OUTCOMES.get(scenario.label));
    });
  }
});

const EXPECTED_ROOTS = {
  nearest: "proj/src/excluded",
  nearestCached: "proj/src/excluded",
  excludedSkipsToParent: "proj",
  stopDirBelowMarker: "proj/src/excluded",
  stopDirAtMarker: "proj",
  glob: "proj/dotnet/app",
  fixtureFallsBackToProject: "proj",
  plainDirectory: "plain",
};

async function createRootTree(dir: string): Promise<string> {
  const root = path.join(dir, "roots");
  const dirs = ["proj/__fixtures__/case", "proj/src/excluded/inner", "proj/dotnet/app", "plain"];
  for (const entry of dirs) await mkdir(path.join(root, entry), { recursive: true });
  const files = [
    "proj/package.json",
    "proj/src/excluded/package.json",
    "proj/src/excluded/.skip-root",
    "proj/dotnet/app/app.csproj",
  ];
  for (const entry of files) await writeFile(path.join(root, entry), "{}");
  return root;
}

test("root detectors keep their marker, exclusion, and fixture rules", async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-service-roots-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const root = await createRootTree(dir);
  const file = (relative: string): string => path.join(root, relative);
  const relativeRoot = (found: string | undefined): string | undefined =>
    found === undefined ? undefined : path.relative(root, found) || ".";
  const byPackageJson = NearestRoot(["package.json"]);
  const skippingExcluded = NearestRoot(["package.json"], [".skip-root"]);
  const stopped = NearestRoot(["package.json"], undefined, file("proj/src"));
  const byGlob = NearestRoot(["*.csproj"]);

  const observed = {
    nearest: relativeRoot(await byPackageJson(file("proj/src/excluded/inner/a.ts"))),
    nearestCached: relativeRoot(await byPackageJson(file("proj/src/excluded/inner/b.ts"))),
    excludedSkipsToParent: relativeRoot(
      await skippingExcluded(file("proj/src/excluded/inner/a.ts")),
    ),
    stopDirBelowMarker: relativeRoot(await stopped(file("proj/src/excluded/inner/a.ts"))),
    stopDirAtMarker: relativeRoot(
      await NearestRoot(["package.json"], undefined, file("proj"))(file("proj/src/a.ts")),
    ),
    glob: relativeRoot(await byGlob(file("proj/dotnet/app/Program.cs"))),
    fixtureFallsBackToProject: relativeRoot(await FileDirRoot(file("proj/__fixtures__/case/a.ts"))),
    plainDirectory: relativeRoot(await FileDirRoot(file("plain/a.ts"))),
  };
  assert.deepEqual(observed, EXPECTED_ROOTS);
});
