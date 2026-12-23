import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createHost,
  type Host,
  mentions,
  reply,
} from "../../choco-pi-compaction/tests/host-boundary-fixture.ts";
import { registerGoalRuntimeController } from "../src/goal-runtime-controller.ts";

const FOLLOW_UP = "CHECK FIRST";
const GOAL_B = "objective B";
const QUIET_MS = 200;

interface Rig {
  readonly host: Host;
  readonly firstRun: Promise<void>;
  readonly editor: string[];
  releaseFirst(): void;
  pressEscape(): void;
}

interface RigOptions {
  readonly interactive: boolean;
  readonly holdSecondCall?: boolean;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await pause(5);
  }
}

async function startHeldRun(options: RigOptions): Promise<Rig> {
  const first = Promise.withResolvers<void>();
  const never = Promise.withResolvers<AssistantMessage>();
  const editor: string[] = [];
  const host = await createHost({
    extensions: [
      (pi: ExtensionAPI) => {
        registerGoalRuntimeController(pi);
      },
    ],
    respond: async (index, context) => {
      if (index === 0) await first.promise;
      else if (mentions(context, GOAL_B)) return never.promise;
      else if (index === 1 && options.holdSecondCall === true) return never.promise;
      return reply(`R${index}`);
    },
  });
  const pressEscape = (): void => {
    if (options.interactive) {
      const { steering, followUp } = host.session.clearQueue();
      editor.push(...steering, ...followUp);
    }
    void host.session.abort();
  };
  if (options.interactive) await host.session.bindExtensions({ abortHandler: pressEscape });
  const firstRun = host.session.prompt("do some work");
  await waitFor(() => host.calls.length === 1, "the first provider call");
  return {
    host,
    firstRun,
    editor,
    pressEscape,
    releaseFirst: () => {
      first.resolve();
    },
  };
}

async function shutDown(host: Host): Promise<void> {
  await host.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  await host.dispose();
}

async function clearQueuedGoal(host: Host): Promise<void> {
  await host.session.prompt("/goal objective A");
  await host.session.prompt("/goal clear");
}

async function queueFollowUp(host: Host): Promise<void> {
  await host.session.prompt(FOLLOW_UP, { streamingBehavior: "followUp" });
}

function deliveredWork(host: Host): string[] {
  const texts = host.manager.getBranch().flatMap((entry) => {
    if (entry.type === "custom_message") return [JSON.stringify(entry.content)];
    if (entry.type === "message" && entry.message.role === "user") {
      return [JSON.stringify(entry.message.content)];
    }
    return [];
  });
  return [FOLLOW_UP, GOAL_B]
    .flatMap((label) =>
      texts.flatMap((text, position) => (text.includes(label) ? [{ label, position }] : [])),
    )
    .toSorted((left, right) => left.position - right.position)
    .map(({ label }) => label);
}

for (const interactive of [false, true]) {
  const mode = interactive ? "interactive" : "plain";

  test(`${mode}: a goal set after a cleared queued goal starts once`, async () => {
    const rig = await startHeldRun({ interactive });
    try {
      await clearQueuedGoal(rig.host);
      await rig.host.session.prompt(`/goal ${GOAL_B}`);
      rig.releaseFirst();
      await waitFor(() => mentions(rig.host.calls.at(-1), GOAL_B), "a provider call for goal B");
      await pause(QUIET_MS);
      assert.deepEqual(deliveredWork(rig.host), [GOAL_B]);
      assert.equal(rig.host.session.agent.hasQueuedMessages(), false);
      assert.equal(rig.host.calls.length, 3);
    } finally {
      await shutDown(rig.host);
    }
  });

  test(`${mode}: a follow-up behind a cleared goal reaches the model`, async () => {
    const rig = await startHeldRun({ interactive });
    try {
      await clearQueuedGoal(rig.host);
      await queueFollowUp(rig.host);
      rig.releaseFirst();
      await rig.firstRun;
      await pause(QUIET_MS);
      assert.deepEqual(rig.editor, []);
      assert.ok(mentions(rig.host.calls.at(-1), FOLLOW_UP));
      assert.equal(rig.host.calls.length, 3);
      assert.ok(mentions(rig.host.calls[1], "Reply only with"), "the stale turn is told to stop");
      assert.equal(mentions(rig.host.calls[2], "Reply only with"), false);
    } finally {
      await shutDown(rig.host);
    }
  });

  test(`${mode}: a follow-up queued before a new goal runs before it`, async () => {
    const rig = await startHeldRun({ interactive });
    try {
      await clearQueuedGoal(rig.host);
      await queueFollowUp(rig.host);
      await rig.host.session.prompt(`/goal ${GOAL_B}`);
      rig.releaseFirst();
      await waitFor(() => mentions(rig.host.calls.at(-1), GOAL_B), "a provider call for goal B");
      await pause(QUIET_MS);
      assert.deepEqual(rig.editor, []);
      assert.deepEqual(deliveredWork(rig.host), [FOLLOW_UP, GOAL_B]);
      assert.equal(rig.host.session.agent.hasQueuedMessages(), false);
      assert.equal(rig.host.calls.length, 4);
    } finally {
      await shutDown(rig.host);
    }
  });

  test(`${mode}: a cleared queued goal with nothing behind it runs nothing`, async () => {
    const rig = await startHeldRun({ interactive });
    try {
      await clearQueuedGoal(rig.host);
      rig.releaseFirst();
      await rig.firstRun;
      await pause(QUIET_MS);
      assert.equal(rig.host.calls.length, 1);
      assert.equal(rig.host.session.isIdle, true);
    } finally {
      await shutDown(rig.host);
    }
  });

  for (const abortedCall of [1, 2]) {
    test(`${mode}: Escape during call ${abortedCall} keeps Pi's own queue handling`, async () => {
      const rig = await startHeldRun({ interactive, holdSecondCall: true });
      try {
        await clearQueuedGoal(rig.host);
        await queueFollowUp(rig.host);
        await rig.host.session.prompt(`/goal ${GOAL_B}`);
        if (abortedCall === 2) rig.releaseFirst();
        await waitFor(() => rig.host.calls.length === abortedCall, "the call to abort");
        rig.pressEscape();
        await rig.firstRun;
        await pause(QUIET_MS);
        assert.equal(rig.host.calls.length, abortedCall);
        assert.deepEqual(deliveredWork(rig.host), []);
        assert.deepEqual(rig.editor, interactive ? [FOLLOW_UP] : []);
        assert.equal(rig.host.session.pendingMessageCount, interactive ? 0 : 1);
      } finally {
        rig.releaseFirst();
        await shutDown(rig.host);
      }
    });
  }
}
