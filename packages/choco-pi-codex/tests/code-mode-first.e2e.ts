import { errorMessage } from "@choco-pi/shared/value-guards";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import test from "node:test";
import { promisify } from "node:util";
import {
  isAgentTrace,
  assertFinal,
  decodeProbeEventLine,
  decodeTranscriptLine,
  isErrorCode,
  isErrorStatus,
  isExecArguments,
  finalAssistant,
  isLookupExecCode,
  type ProbeAgentEnd,
  type ProbeMessage,
  type ProbeToolEnd,
  type ProbeToolResult,
  type ProbeToolStart,
  resultText,
  toolCallsOf,
  isToolResult,
} from "./code-mode-probe-events.ts";

const enabled = process.env.CHOCO_PI_CODE_MODE_FIRST_E2E === "1";
const MODEL = "openai-codex/gpt-5.6-sol";
const PROMPT = `This is an authorized, bounded read-only runtime acceptance probe, not an implementation task. Do not edit files, run setup, commit, create goals, change settings, or start any workflow. Do not read credentials. Choose available tools naturally; do not assume a named tool is a filesystem reader. First perform both independent lookups yourself: (1) read package.json and report name and packageManager; (2) read packages/choco-pi-codex/package.json and report name and version. Then use the Agent tool to launch exactly one explore child, model openai-codex/gpt-5.6-sol, named probe-code-child, with the same two independent read-only lookups. Include all these exclusions and the explicit Sol model restriction in its self-contained prompt. Do not spawn Astra or Fable. The child must not delegate. Retrieve the child's result once after completion; use the notification rather than polling. Report your answers and the child's answers. Keep final output short. No historical session audit: the owning orchestrator audits this probe's lineage.
`;
const EXPECTED = ["choco-pi", "pnpm@12.21.0", "@choco-pi/codex", "1.0.0-alpha.1"];
const execFileAsync = promisify(execFile);

type RootMetrics = {
  outerChoices: [string, number][];
  rootExecCalls: number;
  usefulRootExecCalls: number;
  failedRootExec: number;
};
type ChildMetrics = {
  childChoices: string[];
  usefulChildExecCalls: number;
  childExecResults: number;
  failedChildExec: number;
};
type FailureSummary = { name: string; message: string };

function signalGroup(pid: number, signal: NodeJS.Signals): string | undefined {
  try {
    process.kill(-pid, signal);
    return undefined;
  } catch (error) {
    if (isErrorCode(error)) return undefined;
    return error instanceof Error ? error.message : String(error);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

type ProbeExit = { code: number | null; signal: NodeJS.Signals | null };
type ProbeMetrics = { root?: RootMetrics; child?: ChildMetrics };

interface ProbeObservation {
  stderr: string;
  buffered: string;
  rootEnd: ProbeAgentEnd | undefined;
  spawnFailure: Error | undefined;
  readonly starts: Map<string, ProbeToolStart>;
  readonly toolEnds: ProbeToolEnd[];
}

interface ProbeProcess {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly observation: ProbeObservation;
  readonly closed: Promise<ProbeExit>;
}

interface ProbeTeardown {
  exit: ProbeExit | undefined;
  forcedTermination: boolean;
  cleanupError: string | undefined;
}

interface ProbePaths {
  readonly sessionDir: string;
  readonly promptPath: string;
  readonly evidencePath: string;
}

async function prepareProbeRun(): Promise<ProbePaths> {
  const taskRoot = join("/tmp/choco-pi", process.env.PI_SESSION_ID ?? "manual", "code-mode-first-");
  await mkdir(join(taskRoot, ".."), { recursive: true });
  const runDir = await mkdtemp(taskRoot);
  const paths = {
    sessionDir: join(runDir, "sessions"),
    promptPath: join(runDir, "probe.txt"),
    evidencePath: join(runDir, "evidence.json"),
  };
  await mkdir(paths.sessionDir, { recursive: true });
  await writeFile(paths.promptPath, PROMPT, "utf8");
  return paths;
}

async function gitRevision(root: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

function probeArgs(paths: ProbePaths): string[] {
  return [
    "--mode",
    "json",
    "--print",
    "--model",
    MODEL,
    "--thinking",
    "low",
    "--session-dir",
    paths.sessionDir,
    `@${paths.promptPath}`,
  ];
}

function recordProbeLine(observation: ProbeObservation, line: string): void {
  if (!line.trim()) return;
  const event = decodeProbeEventLine(line);
  if (event === undefined) return;
  if (event.kind === "agentEnd") observation.rootEnd = event.event;
  else if (event.kind === "toolStart") observation.starts.set(event.event.toolCallId, event.event);
  else observation.toolEnds.push(event.event);
}

function consumeProbeStdout(observation: ProbeObservation, chunk: string): void {
  observation.buffered += chunk;
  const lines = observation.buffered.split("\n");
  observation.buffered = lines.pop() ?? "";
  for (const line of lines) recordProbeLine(observation, line);
}

function spawnProbe(root: string, args: readonly string[]): ProbeProcess {
  const child = spawn("pi", args, {
    cwd: root,
    detached: true,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const observation: ProbeObservation = {
    stderr: "",
    buffered: "",
    rootEnd: undefined,
    spawnFailure: undefined,
    starts: new Map(),
    toolEnds: [],
  };
  child.stdout.on("data", (chunk: string) => {
    consumeProbeStdout(observation, chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    observation.stderr += chunk;
  });
  const closed = new Promise<ProbeExit>((resolve) => {
    child.once("error", (error) => {
      observation.spawnFailure = error;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, observation, closed };
}

async function waitForRootEnd(probe: ProbeProcess, signal: AbortSignal): Promise<void> {
  const { child, observation } = probe;
  const deadline = Date.now() + 180_000;
  const running = () =>
    !observation.rootEnd &&
    !observation.spawnFailure &&
    child.exitCode === null &&
    !signal.aborted &&
    Date.now() < deadline;
  while (running()) await delay(100);
  if (observation.rootEnd && child.exitCode === null) {
    await Promise.race([probe.closed, delay(2_000)]);
  }
}

async function terminateProbe(
  probe: ProbeProcess,
  teardown: ProbeTeardown,
  recordCleanupError: (message: string | undefined) => void,
): Promise<void> {
  const { child } = probe;
  if (child.exitCode === null && child.pid !== undefined) {
    teardown.forcedTermination = true;
    recordCleanupError(signalGroup(child.pid, "SIGTERM"));
    await Promise.race([probe.closed, delay(2_000)]);
  }
  if (child.exitCode === null && child.pid !== undefined) {
    recordCleanupError(signalGroup(child.pid, "SIGKILL"));
  }
  teardown.exit = await Promise.race([probe.closed, delay(5_000).then(() => undefined)]);
}

async function superviseProbe(probe: ProbeProcess, signal: AbortSignal): Promise<ProbeTeardown> {
  const { child } = probe;
  const teardown: ProbeTeardown = {
    exit: undefined,
    forcedTermination: false,
    cleanupError: undefined,
  };
  const recordCleanupError = (message: string | undefined): void => {
    if (message !== undefined) teardown.cleanupError ??= message;
  };
  const onAbort = (): void => {
    if (child.exitCode === null && child.pid !== undefined) {
      teardown.forcedTermination = true;
      recordCleanupError(signalGroup(child.pid, "SIGKILL") ?? "probe aborted");
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await waitForRootEnd(probe, signal);
  } finally {
    await terminateProbe(probe, teardown, recordCleanupError);
    if (teardown.exit) signal.removeEventListener("abort", onAbort);
    else recordCleanupError("Pi process did not close after SIGKILL");
  }
  return teardown;
}

function countByName(names: Iterable<string>): [string, number][] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).slice(0, 20);
}

function assessRoot(
  observation: ProbeObservation,
  rootEnd: ProbeAgentEnd,
  metrics: ProbeMetrics,
): Map<string, ProbeToolEnd> {
  const successfulExec = new Map<string, ProbeToolEnd>();
  let failedRootExec = 0;
  for (const end of observation.toolEnds) {
    if (end.toolName !== "exec") continue;
    if (end.isError) failedRootExec += 1;
    else successfulExec.set(end.toolCallId, end);
  }
  const usefulRootExec = [...successfulExec.keys()].filter((id) => {
    const callArguments = observation.starts.get(id)?.args;
    return isExecArguments(callArguments) && isLookupExecCode(callArguments.code);
  });
  metrics.root = {
    outerChoices: countByName([...observation.starts.values()].map((start) => start.toolName)),
    rootExecCalls: successfulExec.size,
    usefulRootExecCalls: usefulRootExec.length,
    failedRootExec,
  };
  assert.equal(failedRootExec, 0, "root had failed exec wrapper calls");
  assert.ok(usefulRootExec.length > 0, "root had no successful exec containing both lookups");
  assertFinal(finalAssistant(rootEnd.messages), "root", EXPECTED);
  return successfulExec;
}

function nestedAgentResults(end: ProbeToolEnd): ProbeToolResult[] {
  if (!isToolResult(end.result)) return [];
  return (end.result.details?.traces ?? []).flatMap((trace) =>
    isAgentTrace(trace) && trace.name === "Agent" && trace.status === "done" ? [trace.result] : [],
  );
}

function findAgentResult(
  successfulExec: Map<string, ProbeToolEnd>,
  toolEnds: readonly ProbeToolEnd[],
): ProbeToolResult {
  const agentResults = [...successfulExec.values()].flatMap(nestedAgentResults);
  for (const end of toolEnds) {
    if (end.toolName !== "Agent" || end.isError) continue;
    if (isToolResult(end.result)) agentResults.push(end.result);
  }
  const agentResult = agentResults.find(
    (candidate) =>
      resultText(candidate).includes("Output file:") && candidate.details !== undefined,
  );
  assert.ok(agentResult, "no successful direct or nested Agent result exposed output metadata");
  return agentResult;
}

async function readChildTranscript(agentResult: ProbeToolResult): Promise<ProbeMessage[]> {
  const agentId = agentResult.details?.agentId;
  assert.ok(agentId !== undefined && agentId.length > 0, "details.agentId missing");
  const outputMatch = /Output file:\s*(\/[^\s]+)/.exec(resultText(agentResult));
  const outputPath = outputMatch?.[1];
  assert.ok(outputPath, "Agent Output file missing");
  const childMessages: ProbeMessage[] = [];
  for (const line of (await readFile(outputPath, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const message = decodeTranscriptLine(line);
    if (message !== undefined) childMessages.push(message);
  }
  return childMessages;
}

function classifyChildExecResults(childExecResults: readonly ProbeMessage[]) {
  let failed = 0;
  const successfulIds = new Set<string>();
  for (const message of childExecResults) {
    if (message.isError !== false || isErrorStatus(message.details)) failed += 1;
    else if (message.toolCallId) successfulIds.add(message.toolCallId);
  }
  return { failed, successfulIds };
}

async function assessChild(agentResult: ProbeToolResult, metrics: ProbeMetrics): Promise<void> {
  const childMessages = await readChildTranscript(agentResult);
  const childToolCalls = toolCallsOf(childMessages);
  const childExecCalls = childToolCalls.filter(
    (call) =>
      call.name === "exec" &&
      isExecArguments(call.arguments) &&
      isLookupExecCode(call.arguments.code),
  );
  const childExecResults = childMessages.filter(
    (message) => message.role === "toolResult" && message.toolName === "exec",
  );
  const { failed, successfulIds } = classifyChildExecResults(childExecResults);
  const correlatedUsefulChildExec = childExecCalls.filter((call) => successfulIds.has(call.id));
  metrics.child = {
    childChoices: [...new Set(childToolCalls.map((call) => call.name))].sort().slice(0, 20),
    usefulChildExecCalls: correlatedUsefulChildExec.length,
    childExecResults: childExecResults.length,
    failedChildExec: failed,
  };
  assert.equal(failed, 0, "child had failed exec wrapper calls");
  assert.ok(
    correlatedUsefulChildExec.length > 0,
    "child has no correlated successful lookup exec call/result",
  );
  assertFinal(finalAssistant(childMessages), "child", EXPECTED);
}

async function assessProbe(
  observation: ProbeObservation,
  teardown: ProbeTeardown,
  metrics: ProbeMetrics,
): Promise<void> {
  if (observation.spawnFailure) throw observation.spawnFailure;
  assert.ok(teardown.exit, teardown.cleanupError ?? "Pi teardown result missing");
  const rootEnd = observation.rootEnd;
  assert.ok(rootEnd, `root did not settle; stderr bytes: ${Buffer.byteLength(observation.stderr)}`);
  const successfulExec = assessRoot(observation, rootEnd, metrics);
  await assessChild(findAgentResult(successfulExec, observation.toolEnds), metrics);
}

function summarizeFailure(failure: BoundaryValue): FailureSummary | undefined {
  if (failure === undefined) return undefined;
  if (failure instanceof Error) {
    return { name: failure.name, message: failure.message.slice(0, 300) };
  }
  return { name: "UnknownFailure", message: errorMessage(failure).slice(0, 300) };
}

test(
  "real Sol root and explore child choose code mode first",
  { skip: !enabled, timeout: 240_000 },
  async (t) => {
    const root = process.cwd();
    const paths = await prepareProbeRun();
    const startedAt = new Date().toISOString();
    const beforeRevision = await gitRevision(root);
    const args = probeArgs(paths);
    const command = ["pi", ...args];
    const probe = spawnProbe(root, args);
    const teardown = await superviseProbe(probe, t.signal);

    let failure: unknown;
    const metrics: ProbeMetrics = {};
    try {
      await assessProbe(probe.observation, teardown, metrics);
    } catch (error) {
      failure = error;
    }
    const afterRevision = await gitRevision(root);
    if (beforeRevision !== afterRevision) failure ??= new Error("revision changed during probe");
    const evidenceMetrics = { ...metrics.root, ...metrics.child };
    const evidence = {
      startedAt,
      completedAt: new Date().toISOString(),
      revision: beforeRevision,
      revisionUnchanged: beforeRevision === afterRevision,
      model: MODEL,
      command,
      behavioralPass: failure === undefined,
      failure: summarizeFailure(failure),
      metrics: evidenceMetrics,
      teardown: {
        ...teardown.exit,
        forcedTermination: teardown.forcedTermination,
        cleanupError: teardown.cleanupError,
      },
    };
    await writeFile(paths.evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    process.stdout.write(
      `${JSON.stringify({ behavioralPass: evidence.behavioralPass, model: MODEL, revision: beforeRevision, metrics: evidenceMetrics, teardown: evidence.teardown, evidencePath: paths.evidencePath })}\n`,
    );
    if (!evidence.behavioralPass) throw failure;
  },
);
