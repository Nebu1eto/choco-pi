import { join } from "node:path";

import type { RuntimeValue } from "../../extensions/agent-browser/lib/parsing.ts";
import type { ElectronLaunchRecord } from "../../extensions/agent-browser/lib/electron/launch.ts";
import { handleElectronHostInput } from "../../extensions/agent-browser/lib/orchestration/electron-host/index.ts";
import { resolveAgentBrowserInput } from "../../extensions/agent-browser/lib/orchestration/input-plan.ts";
import type { AgentBrowserToolResult } from "../../extensions/agent-browser/lib/orchestration/browser-run/index.ts";
import type { BrowserRunHarness, FakeInvocation, FakeResponse } from "./browser-run-harness.ts";

export interface ElectronHostStep {
  electron: Record<string, boolean | number | string>;
  managedSession?: { active: boolean; name: string };
  records?: Array<Partial<ElectronLaunchRecord>>;
  responses?: FakeResponse[];
}

export interface ElectronHostScenario {
  name: string;
  steps: ElectronHostStep[];
}

export interface ElectronHostOutcome {
  invocations: FakeInvocation[];
  result: AgentBrowserToolResult | undefined;
}

const OWNER_SESSION_ID = "fixture-session";

function fakeLaunchRecord(
  harness: BrowserRunHarness,
  overrides: Partial<ElectronLaunchRecord>,
): ElectronLaunchRecord {
  return {
    appName: "Fixture App",
    cleanupState: "active",
    createdAtMs: 1_700_000_000_000,
    executablePath: "/nonexistent/fixture-app",
    launchId: "launch-1",
    launchedByWrapper: true,
    ownerSessionId: OWNER_SESSION_ID,
    port: 1,
    userDataDir: join(harness.root, "electron-profile"),
    version: 1,
    ...overrides,
  };
}

function seedLaunchRecords(harness: BrowserRunHarness, step: ElectronHostStep): void {
  for (const overrides of step.records ?? []) {
    const record = fakeLaunchRecord(harness, overrides);
    harness.state.electronLaunchRecords.set(record.launchId, record);
  }
  if (!step.managedSession) return;
  harness.state.managedSessionActive = step.managedSession.active;
  harness.state.managedSessionName = step.managedSession.name;
}

export async function runElectronHostStep(
  harness: BrowserRunHarness,
  step: ElectronHostStep,
): Promise<ElectronHostOutcome> {
  seedLaunchRecords(harness, step);
  await harness.stageResponses(step.responses ?? []);
  const input = await resolveAgentBrowserInput({
    getBatchPreflightValidationError: () => Promise.resolve(undefined),
    managedSessionActive: harness.state.managedSessionActive,
    params: { electron: step.electron },
  });
  if (input.kind !== "electron")
    throw new Error("electron input did not compile: " + String(input.validationError));
  const { state } = harness;
  const result = await handleElectronHostInput({
    attachedSessionKeys: state.attachedSessionKeys,
    compiledElectron: input.compiledElectron,
    cwd: harness.cwd,
    electronChildProcesses: state.electronChildProcesses,
    electronLaunchRecords: state.electronLaunchRecords,
    implicitSessionCloseTimeoutMs: 2_000,
    managedSessionActive: state.managedSessionActive,
    managedSessionName: state.managedSessionName,
    managedSessionNamespace: state.managedSessionNamespace,
    managedSessionRestoreState: state.managedSessionRestoreState,
    ownedManagedSessions: state.ownedManagedSessions,
    ownerSessionId: OWNER_SESSION_ID,
    redactedCompiledElectron: input.redactedCompiledElectron,
    sessionPageState: state.sessionPageState,
  });
  return { invocations: await harness.readInvocations(), result };
}

function ok(data: RuntimeValue): string {
  return JSON.stringify({ data, success: true });
}

const PROBE_RESPONSES: FakeResponse[] = [
  { match: ["get", "url"], stdout: ok({ url: "app://fixture/index.html" }) },
  { match: ["get", "title"], stdout: ok({ title: "Fixture Window" }) },
  {
    match: ["eval"],
    stdout: ok({
      result: {
        focusedElement: {
          id: "search",
          role: "textbox",
          tagName: "input",
          type: "search",
          valueLength: 3,
        },
      },
    }),
  },
  {
    match: ["tab", "list"],
    stdout: ok({
      tabs: [
        { active: true, index: 0, title: "Fixture Window", url: "app://fixture/index.html" },
        { index: 1, title: "Devtools", type: "other", url: "devtools://x" },
      ],
    }),
  },
  {
    match: ["snapshot"],
    stdout: ok({
      origin: "app://fixture/index.html",
      refs: { e1: { name: "Search", role: "textbox" } },
      snapshot: '- textbox "Search" [ref=e1]',
    }),
  },
];

export const electronHostScenarios: ElectronHostScenario[] = [
  {
    name: "electron status and cleanup without launches",
    steps: [
      { electron: { action: "status" } },
      { electron: { action: "status", all: true } },
      { electron: { action: "status", launch_id: "missing" } },
      { electron: { action: "cleanup", all: true } },
      { electron: { action: "cleanup", launch_id: "missing" } },
    ],
  },
  {
    name: "electron probe validation",
    steps: [
      { electron: { action: "probe" } },
      { electron: { action: "probe", launch_id: "missing" } },
      { electron: { action: "probe", launch_id: "launch-1" }, records: [{ launchId: "launch-1" }] },
    ],
  },
  {
    name: "electron status with tracked launches",
    steps: [
      {
        electron: { action: "status" },
        records: [{ launchId: "launch-1", sessionName: "electron-session" }],
        responses: PROBE_RESPONSES,
      },
      {
        electron: { action: "status" },
        records: [{ launchId: "launch-2", cleanupState: "dead", pid: 999_999 }],
      },
      { electron: { action: "status", all: true }, responses: PROBE_RESPONSES },
    ],
  },
  {
    name: "electron probe of tracked launch",
    steps: [
      {
        electron: { action: "probe", launch_id: "launch-1" },
        records: [{ launchId: "launch-1", sessionName: "electron-session" }],
        responses: PROBE_RESPONSES,
      },
      {
        electron: { action: "probe" },
        managedSession: { active: true, name: "electron-session" },
        responses: PROBE_RESPONSES,
      },
      {
        electron: { action: "probe" },
        managedSession: { active: true, name: "other-session" },
        responses: [
          {
            exitCode: 1,
            match: ["get", "url"],
            stdout: JSON.stringify({ error: "no page", success: false }),
          },
        ],
      },
    ],
  },
  {
    name: "electron cleanup of tracked launch",
    steps: [
      {
        electron: { action: "cleanup", launch_id: "launch-1" },
        records: [{ launchId: "launch-1", sessionName: "electron-session" }],
        responses: [{ match: ["close"], stdout: ok({ closed: true }) }, ...PROBE_RESPONSES],
      },
      { electron: { action: "list", query: "zz-no-such-electron-app" } },
    ],
  },
  {
    name: "electron cleanup when the managed session close fails",
    steps: [
      {
        electron: { action: "cleanup" },
        records: [{ launchId: "launch-1", sessionName: "electron-session" }],
        responses: [
          {
            exitCode: 1,
            match: ["close"],
            stdout: JSON.stringify({ error: "close refused", success: false }),
          },
        ],
      },
      { electron: { action: "status" } },
    ],
  },
];
