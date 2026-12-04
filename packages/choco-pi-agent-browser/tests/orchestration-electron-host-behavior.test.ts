import assert from "node:assert/strict";
import test from "node:test";

import type { ElectronLaunchRecord } from "../extensions/agent-browser/lib/electron/launch.ts";
import {
  formatElectronProbeFocusedElement,
  restoreElectronLaunchRecordsFromBranch,
} from "../extensions/agent-browser/lib/orchestration/electron-host/index.ts";
import { getActiveElectronRecords } from "../extensions/agent-browser/lib/orchestration/browser-run/session-state.ts";
import { collectBranchManagedResourceEvents } from "../extensions/agent-browser/lib/extension/managed-resources.ts";
import { hasRuntimeType, isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import { createBrowserRunHarness } from "./fixtures/browser-run-harness.ts";
import {
  electronHostScenarios,
  runElectronHostStep,
  type ElectronHostOutcome,
} from "./fixtures/electron-host-harness.ts";

async function runElectronScenario(name: string): Promise<ElectronHostOutcome[]> {
  const scenario = electronHostScenarios.find((candidate) => candidate.name === name);
  assert.ok(scenario, "unknown scenario " + name);
  const harness = await createBrowserRunHarness();
  try {
    const outcomes: ElectronHostOutcome[] = [];
    for (const step of scenario.steps) outcomes.push(await runElectronHostStep(harness, step));
    return outcomes;
  } finally {
    await harness.dispose();
  }
}

function outcomeAt(outcomes: ElectronHostOutcome[], index: number): ElectronHostOutcome {
  const outcome = outcomes[index];
  assert.ok(outcome, "missing step " + String(index));
  return outcome;
}

function summaryOf(outcome: ElectronHostOutcome): string {
  const details = outcome.result?.details;
  assert.ok(isRecord(details) && hasRuntimeType(details.summary, "string"));
  return details.summary;
}

function textOf(outcome: ElectronHostOutcome): string {
  const first = outcome.result?.content[0];
  assert.equal(first?.type, "text");
  return first.type === "text" ? first.text : "";
}

test("electron status and cleanup report when no launches are tracked", async () => {
  const outcomes = await runElectronScenario("electron status and cleanup without launches");
  assert.equal(
    textOf(outcomeAt(outcomes, 0)),
    "Electron status: no active wrapper-tracked launches.",
  );
  assert.equal(outcomeAt(outcomes, 1).result?.isError, false);
  assert.equal(
    summaryOf(outcomeAt(outcomes, 2)),
    "No wrapper-tracked Electron launch found for launch_id missing.",
  );
  assert.equal(
    textOf(outcomeAt(outcomes, 3)),
    "Electron cleanup: no active wrapper-tracked launches.",
  );
  assert.equal(outcomeAt(outcomes, 4).result?.isError, true);
});

test("electron probe validates its target before touching a session", async () => {
  const outcomes = await runElectronScenario("electron probe validation");
  assert.match(
    summaryOf(outcomeAt(outcomes, 0)),
    /^electron\.probe requires an active attached session/u,
  );
  assert.match(summaryOf(outcomeAt(outcomes, 1)), /launch_id missing\.$/u);
  assert.match(summaryOf(outcomeAt(outcomes, 2)), /has no attached managed session_name/u);
  for (const outcome of outcomes) assert.deepEqual(outcome.invocations, []);
});

test("electron status inspects tracked launches and requires a selector for several", async () => {
  const outcomes = await runElectronScenario("electron status with tracked launches");
  assert.equal(summaryOf(outcomeAt(outcomes, 0)), "Electron status inspected 1 launch(es).");
  assert.match(
    textOf(outcomeAt(outcomes, 0)),
    /- launch-1: Fixture App, session_name electron-session; debug port dead \(port 1\)/u,
  );
  assert.equal(
    summaryOf(outcomeAt(outcomes, 1)),
    "Multiple wrapper-tracked Electron launches are active; pass electron.launch_id or electron.all.",
  );
  assert.equal(summaryOf(outcomeAt(outcomes, 2)), "Electron status inspected 2 launch(es).");
});

test("electron probe summarizes title, focus, tabs, and refs of the probed session", async () => {
  const outcomes = await runElectronScenario("electron probe of tracked launch");
  const byLaunch = outcomeAt(outcomes, 0);
  assert.equal(
    summaryOf(byLaunch),
    'Electron probe collected title "Fixture Window", url app://fixture/index.html, focused element, 2 tab(s), 1 ref(s).',
  );
  assert.match(
    textOf(byLaunch),
    /\nProbe context: wrapper launch launch-1 session electron-session\.\n/u,
  );
  assert.match(
    textOf(byLaunch),
    /\nFocused: textbox\/input \(#search, type=search, value_length=3\)\n/u,
  );
  assert.match(
    textOf(outcomeAt(outcomes, 1)),
    /current managed session electron-session maps to Electron launch launch-1/u,
  );
  assert.match(summaryOf(outcomeAt(outcomes, 2)), /^Electron probe failed: get url:/u);
});

test("electron cleanup closes the attached managed session before removing launch resources", async () => {
  const outcomes = await runElectronScenario("electron cleanup of tracked launch");
  const cleanup = outcomeAt(outcomes, 0);
  assert.equal(summaryOf(cleanup), "Electron cleanup completed.");
  assert.equal(cleanup.invocations.at(-1)?.argv.at(-1), "close");
  assert.match(textOf(cleanup), /\n {2}- managed-session: removed\n/u);
  assert.match(
    textOf(outcomeAt(outcomes, 1)),
    /No Electron apps matched query "zz-no-such-electron-app"\./u,
  );
});

test("electron cleanup stays partial and keeps the session when the managed session close fails", async () => {
  const outcomes = await runElectronScenario(
    "electron cleanup when the managed session close fails",
  );
  const cleanup = outcomeAt(outcomes, 0);
  assert.equal(cleanup.result?.isError, true);
  assert.equal(summaryOf(cleanup), "Electron cleanup was partial.");
  assert.match(textOf(cleanup), /\n {2}- managed-session: failed \(/u);
  assert.match(
    textOf(outcomeAt(outcomes, 1)),
    /launch-1: Fixture App, session_name electron-session;/u,
  );
});

function launchRecord(overrides: Partial<ElectronLaunchRecord>): ElectronLaunchRecord {
  return {
    appName: "App",
    cleanupState: "active",
    createdAtMs: 1,
    executablePath: "/app",
    launchId: "l1",
    launchedByWrapper: true,
    port: 9,
    userDataDir: "/profile",
    version: 1,
    ...overrides,
  };
}

interface ElectronDetails {
  electron: { cleanup?: { records: object[] }; launch?: ElectronLaunchRecord };
  namespace?: string;
}

function agentBrowserMessage(details: ElectronDetails) {
  return { message: { details, toolName: "agent_browser" }, type: "message" };
}

test("electron launch records restore from launch and cleanup details with the entry namespace", () => {
  const restored = restoreElectronLaunchRecordsFromBranch([
    { type: "custom" },
    {
      message: {
        details: { electron: { launch: launchRecord({ launchId: "x" }) } },
        toolName: "other",
      },
      type: "message",
    },
    agentBrowserMessage({ electron: { launch: launchRecord({}) }, namespace: "ns" }),
    agentBrowserMessage({
      electron: { launch: launchRecord({ launchId: "l2", namespace: "own" }) },
    }),
    agentBrowserMessage({
      electron: {
        cleanup: { records: [launchRecord({ cleanupState: "cleaned" }), { launchId: "bad" }] },
      },
    }),
  ]);
  assert.deepEqual([...restored.keys()], ["l1", "l2"]);
  assert.equal(restored.get("l1")?.cleanupState, "cleaned");
  assert.equal(restored.get("l1")?.namespace, undefined);
  assert.equal(restored.get("l2")?.namespace, "own");
});

test("an incomplete later launch record leaves the last valid active record intact", () => {
  const incomplete = {
    appName: "Stale",
    createdAtMs: 2,
    executablePath: "/app",
    launchId: "l1",
    launchedByWrapper: true,
    port: 9,
    userDataDir: "/profile",
    version: 1,
  };
  const malformedOptional = { ...launchRecord({ cleanupState: "cleaned" }), pid: "123" };
  const branch = [
    agentBrowserMessage({ electron: { launch: launchRecord({}) } }),
    agentBrowserMessage({ electron: { cleanup: { records: [incomplete] } } }),
    agentBrowserMessage({ electron: { cleanup: { records: [malformedOptional] } } }),
  ];
  const restored = restoreElectronLaunchRecordsFromBranch(branch);
  assert.equal(restored.get("l1")?.appName, "App");
  assert.deepEqual(
    getActiveElectronRecords(restored).map((record) => record.launchId),
    ["l1"],
  );
  const events = collectBranchManagedResourceEvents(branch);
  assert.equal(events.electronLaunchActiveRanks.get("l1"), 1);
  assert.equal(events.electronLaunchCleanupRanks.has("l1"), false);
});

test("focused element descriptions prefer the accessible name and list identifying attributes", () => {
  assert.equal(formatElectronProbeFocusedElement(undefined), undefined);
  assert.equal(formatElectronProbeFocusedElement({}), "Focused: element");
  assert.equal(
    formatElectronProbeFocusedElement({
      id: "q",
      name: "Query",
      placeholder: "Type",
      role: "textbox",
      tagName: "input",
      textLength: 0,
      type: "text",
      valueLength: 2,
    }),
    'Focused: textbox/input "Query" (#q, type=text, value_length=2, text_length=0)',
  );
  assert.equal(
    formatElectronProbeFocusedElement({ ariaLabel: "Aria", placeholder: "Type" }),
    'Focused: element "Type"',
  );
});
