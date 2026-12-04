import assert from "node:assert/strict";
import test from "node:test";

import { ManagedSessionRestoreState } from "../extensions/agent-browser/lib/managed-session-restore.ts";
import {
  closeManagedSession,
  inspectManagedSessionDaemon,
  type ManagedSessionDaemonInspection,
} from "../extensions/agent-browser/lib/orchestration/browser-run/managed-session-daemon-policy.ts";
import type { RuntimeValue } from "../extensions/agent-browser/lib/parsing.ts";
import { createBrowserRunHarness, type FakeResponse } from "./fixtures/browser-run-harness.ts";

function sessionInfo(stdout: string, exitCode = 0): FakeResponse {
  return { exitCode, match: ["session", "info"], stdout };
}

function infoEnvelope(data: RuntimeValue, success = true): string {
  return JSON.stringify({ data, success });
}

const INSPECTION_CASES: Array<[string, FakeResponse, ManagedSessionDaemonInspection]> = [
  ["non-zero exit", sessionInfo(infoEnvelope({ active: true }), 1), { status: "unknown" }],
  ["unparseable output", sessionInfo("not json"), { status: "unknown" }],
  [
    "unsuccessful envelope",
    sessionInfo(infoEnvelope({ active: true }, false)),
    { status: "unknown" },
  ],
  ["missing active flag", sessionInfo(infoEnvelope({})), { status: "unknown" }],
  ["inactive daemon", sessionInfo(infoEnvelope({ active: false })), { status: "inactive" }],
  ["active without runtime", sessionInfo(infoEnvelope({ active: true })), { status: "unknown" }],
  [
    "active with restore key",
    sessionInfo(infoEnvelope({ active: true, runtime: { restoreKey: "key-1" } })),
    { restoreKey: "key-1", status: "active" },
  ],
  [
    "active with null restore key",
    sessionInfo(infoEnvelope({ active: true, runtime: { restoreKey: null } })),
    { restoreKey: null, status: "active" },
  ],
  [
    "active with empty restore key",
    sessionInfo(infoEnvelope({ active: true, runtime: { restoreKey: "" } })),
    { status: "unknown" },
  ],
  [
    "active with malformed restore key",
    sessionInfo(infoEnvelope({ active: true, runtime: { restoreKey: 3 } })),
    { status: "unknown" },
  ],
];

test("managed session daemon inspection classifies session info responses", async () => {
  const harness = await createBrowserRunHarness();
  try {
    for (const [label, response, expected] of INSPECTION_CASES) {
      await harness.stageResponses([response]);
      const inspection = await inspectManagedSessionDaemon({
        cwd: harness.cwd,
        namespace: "ns",
        sessionName: "daemon-session",
      });
      assert.deepEqual(inspection, expected, label);
    }
    const [invocation] = await harness.readInvocations();
    assert.deepEqual(invocation?.argv.slice(-7), [
      "--json",
      "--namespace",
      "ns",
      "--session",
      "daemon-session",
      "session",
      "info",
    ]);
  } finally {
    await harness.dispose();
  }
});

test("closing a managed session records the daemon key and reports close failures", async () => {
  const harness = await createBrowserRunHarness();
  try {
    const restoreState = new ManagedSessionRestoreState();
    await harness.stageResponses([
      sessionInfo(infoEnvelope({ active: true, runtime: { restoreKey: null } })),
      { match: ["close"], stdout: infoEnvelope({ closed: true }) },
    ]);
    const closeOptions = {
      cwd: harness.cwd,
      namespace: "ns",
      restoreState,
      sessionName: "daemon-session",
      timeoutMs: 5_000,
    };
    assert.equal(await closeManagedSession(closeOptions), undefined);
    const closeInvocation = (await harness.readInvocations()).at(-1);
    assert.deepEqual(closeInvocation?.argv.slice(-5), [
      "--namespace",
      "ns",
      "--session",
      "daemon-session",
      "close",
    ]);
    await harness.stageResponses([
      { exitCode: 1, match: ["close"], stdout: infoEnvelope({}, false) },
    ]);
    assert.match(String(await closeManagedSession(closeOptions)), /close exited with code 1/u);
  } finally {
    await harness.dispose();
  }
});
