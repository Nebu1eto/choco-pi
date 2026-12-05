import assert from "node:assert/strict";
import test from "node:test";

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { BoundaryValue } from "../src/tools/boundary.ts";
import { CodeModeDelegateRuntime } from "../src/tools/code-mode/delegate-runtime.ts";
import { registerCodeModePreflightBroker } from "../src/tools/code-mode/nested-tool-preflight.ts";
import {
  type CodeModeToolObservation,
  type CodeModeToolObserver,
  isPreflightBroker,
  PREFLIGHT_AVAILABLE_CHANNEL,
  PREFLIGHT_PROTOCOL,
  PREFLIGHT_REQUEST_CHANNEL,
  type PreflightBroker,
} from "../src/tools/code-mode/preflight-protocol.ts";
import type { ProgrammaticCodeModeToolDefinition } from "../src/tools/code-mode/types.ts";
import {
  makeExtensionAPI,
  makeExtensionToolContext,
} from "../../../tests/helpers/host-fixtures.ts";

interface ObserverHarness {
  readonly runtime: CodeModeDelegateRuntime;
  readonly broker: PreflightBroker;
  readonly notifications: string[];
}

function patchTool(
  invoke: ProgrammaticCodeModeToolDefinition["invoke"],
): ProgrammaticCodeModeToolDefinition {
  return { name: "apply_patch", kind: "freeform", usage: "", deferLoading: false, invoke };
}

function notificationTexts(update: AgentToolResult<unknown>): string[] {
  return update.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
}

function createHarness(tool: ProgrammaticCodeModeToolDefinition): ObserverHarness {
  const pi = makeExtensionAPI();
  const registration = registerCodeModePreflightBroker(pi);
  const brokers: PreflightBroker[] = [];
  pi.events.on(PREFLIGHT_AVAILABLE_CHANNEL, (value) => {
    if (isPreflightBroker(value)) brokers.push(value);
  });
  pi.events.emit(PREFLIGHT_REQUEST_CHANNEL, { protocol: PREFLIGHT_PROTOCOL });
  const broker = brokers[0];
  assert.ok(broker, "the broker announces itself on request");
  const notifications: string[] = [];
  const runtime = new CodeModeDelegateRuntime(() => undefined);
  runtime.bindCell(
    "cell",
    {
      cwd: "/work",
      extensionContext: makeExtensionToolContext({ cwd: "/work" }),
      preflight: registration.run,
      observe: registration.observe,
      onUpdate: (update) => {
        notifications.push(...notificationTexts(update));
      },
    },
    new Map([[tool.name, tool]]),
  );
  return { runtime, broker, notifications };
}

function registerObserver(broker: PreflightBroker, observer: CodeModeToolObserver): void {
  const unregister = broker.registerObserver?.(observer);
  assert.ok(unregister, "the broker supports after-execution observers");
}

test("observers see a frozen snapshot of a completed nested tool before the cell does", async () => {
  const details = { status: "success" };
  const captured = { content: [{ type: "text" as const, text: "patched" }], details };
  const harness = createHarness(
    patchTool((_input, context) => {
      context.captureResult?.(captured);
      return Promise.resolve("patched");
    }),
  );
  const observations: CodeModeToolObservation[] = [];
  let releaseObserver = () => {};
  const observerGate = new Promise<void>((resolve) => {
    releaseObserver = resolve;
  });
  registerObserver(harness.broker, async (observation) => {
    observations.push(observation);
    await observerGate;
  });
  let settled = false;
  const pending = harness.runtime
    .invokeDirect("cell", 1, "apply_patch", "*** Begin Patch")
    .finally(() => {
      settled = true;
    });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(observations.length, 1);
  assert.equal(settled, false, "the cell must wait for observers");
  releaseObserver();
  const result: BoundaryValue = await pending;
  assert.equal(result, "patched");
  const [observation] = observations;
  assert.ok(observation);
  assert.equal(observation.toolName, "apply_patch");
  assert.equal(observation.input, "*** Begin Patch");
  assert.equal(observation.cwd, "/work");
  assert.equal(observation.isError, false);
  assert.ok(Object.isFrozen(observation));
  assert.deepEqual(observation.result, captured);
});

test("an observer failure is reported without changing the nested tool result", async () => {
  const harness = createHarness(patchTool(() => Promise.resolve("patched")));
  const seen: string[] = [];
  registerObserver(harness.broker, () => {
    throw new Error("observer exploded");
  });
  registerObserver(harness.broker, (observation) => {
    seen.push(observation.toolName);
  });
  assert.equal(await harness.runtime.invokeDirect("cell", 1, "apply_patch", "patch"), "patched");
  assert.deepEqual(seen, ["apply_patch"]);
  assert.equal(harness.notifications.length, 1);
  assert.match(
    harness.notifications[0] ?? "",
    /observer failed after apply_patch: observer exploded/,
  );
});

test("observers run after a failing nested tool and the original error still propagates", async () => {
  const harness = createHarness(patchTool(() => Promise.reject(new Error("patch failed"))));
  const errors: boolean[] = [];
  registerObserver(harness.broker, (observation) => {
    errors.push(observation.isError);
  });
  await assert.rejects(harness.runtime.invokeDirect("cell", 1, "apply_patch", "patch"), {
    message: "patch failed",
  });
  assert.deepEqual(errors, [true]);
});

test("observers do not run for a nested tool that a preflight blocked", async () => {
  let invoked = false;
  const harness = createHarness(
    patchTool(() => {
      invoked = true;
      return Promise.resolve("patched");
    }),
  );
  harness.broker.register(() => ({ block: true, reason: "blocked by guard" }));
  const observed: string[] = [];
  registerObserver(harness.broker, (observation) => {
    observed.push(observation.toolName);
  });
  await assert.rejects(harness.runtime.invokeDirect("cell", 1, "apply_patch", "patch"), {
    message: "blocked by guard",
  });
  assert.equal(invoked, false);
  assert.deepEqual(observed, []);
});
