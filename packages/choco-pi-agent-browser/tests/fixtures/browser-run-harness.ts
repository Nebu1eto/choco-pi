import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ManagedSessionRestoreState } from "../../extensions/agent-browser/lib/managed-session-restore.ts";
import {
  resolveAgentBrowserInput,
  type AgentBrowserExecuteParams,
} from "../../extensions/agent-browser/lib/orchestration/input-plan.ts";
import {
  getSessionContextKey,
  runAgentBrowserTool,
  type AgentBrowserToolResult,
  type BrowserRunState,
} from "../../extensions/agent-browser/lib/orchestration/browser-run/index.ts";
import { buildPromptPolicy } from "../../extensions/agent-browser/lib/prompt-policy.ts";
import { createImplicitSessionName } from "../../extensions/agent-browser/lib/runtime.ts";
import { SessionPageState } from "../../extensions/agent-browser/lib/session-page-state.ts";
import { SnapshotRevisionStore } from "../../extensions/agent-browser/lib/snapshot-revisions.ts";

const FIELD_SEPARATOR = "\u001f";
const ENTRY_SEPARATOR = "\u001e\n";
const STDIN_SEPARATOR = "\u001d";
const FAKE_EXECUTABLE = join(dirname(fileURLToPath(import.meta.url)), "fake-agent-browser.ts");

export interface FakeResponse {
  delayMs?: number;
  exitCode?: number;
  match: string[];
  stdout: string;
}

export interface FakeInvocation {
  argv: string[];
  stdin: string;
}

export interface BrowserRunHarness {
  cwd: string;
  dispose: () => Promise<void>;
  readInvocations: () => Promise<FakeInvocation[]>;
  root: string;
  run: (scenario: RunScenario) => Promise<RunOutcome>;
  stageResponses: (responses: FakeResponse[]) => Promise<void>;
  state: BrowserRunState;
}

export interface RunScenario {
  params: AgentBrowserExecuteParams;
  prompt?: string;
  responses?: FakeResponse[];
}

export interface RunOutcome {
  invocations: FakeInvocation[];
  result: AgentBrowserToolResult;
}

const INACTIVE_SESSION_INFO: FakeResponse = {
  match: ["session", "info"],
  stdout: JSON.stringify({ data: { active: false }, success: true }),
};

function createBrowserRunState(cwd: string): BrowserRunState {
  const managedSessionBaseName = createImplicitSessionName(undefined, cwd, "fixture-seed");
  return {
    allowedDomainsBySession: new Map(),
    artifactManifest: undefined,
    attachedSessionKeys: new Set(),
    closedManagedSessionNames: new Set(),
    electronChildProcesses: new Map(),
    electronLaunchRecords: new Map(),
    ephemeralSessionSeed: "fixture-seed",
    freshSessionOrdinal: 0,
    managedSessionActive: false,
    managedSessionBaseName,
    managedSessionCwd: cwd,
    managedSessionName: managedSessionBaseName,
    managedSessionRestoreState: new ManagedSessionRestoreState(),
    networkRoutesBySession: new Map(),
    ownedManagedSessions: new Map(),
    sessionPageState: new SessionPageState(),
    traceOwners: new Map(),
  };
}

function formatResponse(response: FakeResponse): string {
  return [
    response.match.join(" "),
    String(response.exitCode ?? 0),
    String(response.delayMs ?? 0),
    response.stdout,
  ].join("\t");
}

function parseInvocations(log: string): FakeInvocation[] {
  return log
    .split(ENTRY_SEPARATOR)
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [argvText = "", stdin = ""] = entry.split(STDIN_SEPARATOR);
      return { argv: argvText.split(FIELD_SEPARATOR), stdin };
    });
}

async function readInvocations(logPath: string): Promise<FakeInvocation[]> {
  const log = await readFile(logPath, "utf8").catch(() => "");
  return parseInvocations(log);
}

async function installFakeExecutable(binDir: string): Promise<void> {
  const shimPath = join(binDir, "agent-browser");
  await writeFile(
    shimPath,
    '#!/bin/sh\nexec "' + process.execPath + '" "' + FAKE_EXECUTABLE + '" "$@"\n',
  );
  await chmod(shimPath, 0o755);
}

export async function createBrowserRunHarness(): Promise<BrowserRunHarness> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "choco-pi-orchestration-"));
  const binDir = join(root, "bin");
  const socketDir = await mkdtemp(join(await realpath("/tmp"), "piab-fixture-"));
  const cwd = join(root, "project");
  await Promise.all([mkdir(binDir), mkdir(cwd), chmod(socketDir, 0o700)]);
  await installFakeExecutable(binDir);
  const logPath = join(root, "invocations.log");
  const scenarioPath = join(root, "scenario.tsv");
  const previousEnv = {
    FAKE_AGENT_BROWSER_LOG: process.env.FAKE_AGENT_BROWSER_LOG,
    FAKE_AGENT_BROWSER_SCENARIO: process.env.FAKE_AGENT_BROWSER_SCENARIO,
    PATH: process.env.PATH,
    PI_AGENT_BROWSER_SOCKET_DIR: process.env.PI_AGENT_BROWSER_SOCKET_DIR,
  };
  process.env.FAKE_AGENT_BROWSER_LOG = logPath;
  process.env.FAKE_AGENT_BROWSER_SCENARIO = scenarioPath;
  process.env.PATH = binDir + ":" + (previousEnv.PATH ?? "");
  process.env.PI_AGENT_BROWSER_SOCKET_DIR = socketDir;
  const state = createBrowserRunState(cwd);
  const snapshotIdentityBySession = new Map<
    string,
    { documentGeneration: number; tabGeneration: number }
  >();
  const snapshotRevisionStore = new SnapshotRevisionStore();

  const stageResponses = async (responses: FakeResponse[]): Promise<void> => {
    await writeFile(
      scenarioPath,
      [...responses, INACTIVE_SESSION_INFO].map(formatResponse).join("\n"),
    );
    await rm(logPath, { force: true });
  };

  const run = async (scenario: RunScenario): Promise<RunOutcome> => {
    await stageResponses(scenario.responses ?? []);
    const input = await resolveAgentBrowserInput({
      getBatchPreflightValidationError: () => Promise.resolve(undefined),
      managedSessionActive: state.managedSessionActive,
      params: scenario.params,
    });
    if (input.status === "invalid") throw new Error(input.validationError);
    const result = await runAgentBrowserTool({
      ctx: { cwd, sessionManager: { getSessionId: () => "fixture-session" } },
      cwd,
      electronPostCommandStatusSettleMs: 0,
      electronProfileIsolationDetails: undefined,
      implicitSessionCloseTimeoutMs: 2_000,
      implicitSessionIdleTimeoutMs: "60000",
      input,
      params: scenario.params,
      promptPolicy: buildPromptPolicy(scenario.prompt ?? ""),
      sessionPageStateUpdate: state.sessionPageState.beginUpdate(
        getSessionContextKey(state.managedSessionName, state.managedSessionNamespace) ??
          state.managedSessionName,
      ),
      snapshotIdentityBySession,
      snapshotRevisionStore,
      state,
    });
    return { invocations: await readInvocations(logPath), result };
  };

  const dispose = async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { force: true, recursive: true });
    await rm(socketDir, { force: true, recursive: true });
  };

  return {
    cwd,
    dispose,
    readInvocations: () => readInvocations(logPath),
    root,
    run,
    stageResponses,
    state,
  };
}
