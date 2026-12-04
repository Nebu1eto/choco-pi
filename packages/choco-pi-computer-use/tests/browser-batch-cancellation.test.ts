import assert from "node:assert/strict";
import test from "node:test";
import {
  executeAct,
  executeFind,
  executeObserve,
  shutdownComputerUseSession,
  type UiAction,
} from "../src/bridge.ts";
import { createTestExtensionContext } from "./helpers/extension-context.ts";
import {
  replaceWithForbiddenBackend,
  startFakeCdp,
  type FakeCdp,
  type FakeCdpCommand,
} from "./helpers/fake-cdp.ts";

type TestContext = Awaited<ReturnType<typeof createTestExtensionContext>>;

const ABORTED_ACTIONS: UiAction[] = [
  { action: "typeText", text: "first" },
  { action: "click", x: 10, y: 20 },
  { action: "keypress", keys: ["shift", "A", "B"] },
  {
    action: "drag",
    path: [
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ],
  },
];

async function observeBrowserState(ctx: TestContext, root: string): Promise<string> {
  const result = await executeObserve(
    "observe",
    { root, mode: "semantic" },
    undefined,
    undefined,
    ctx,
  );
  if (!result.details || !("stateId" in result.details)) throw new Error("Missing browser details");
  return result.details.stateId;
}

function isPressInput(command: FakeCdpCommand): boolean {
  return (
    command.method.startsWith("Input.") &&
    command.params.type !== "keyUp" &&
    command.params.type !== "mouseReleased"
  );
}

interface HeldInput {
  received: Promise<void>;
  reply: () => (() => void) | undefined;
}

function holdFirstPressInput(fake: FakeCdp): HeldInput {
  const received = Promise.withResolvers<void>();
  let lateReply: (() => void) | undefined;
  fake.hold = (command, reply) => {
    if (lateReply || !isPressInput(command)) return false;
    lateReply = reply;
    received.resolve();
    return true;
  };
  return { received: received.promise, reply: () => lateReply };
}

async function abortMidDelivery(
  fake: FakeCdp,
  ctx: TestContext,
  stateId: string,
  action: UiAction,
): Promise<FakeCdpCommand[]> {
  const controller = new AbortController();
  const held = holdFirstPressInput(fake);
  const start = fake.commands.length;
  const transaction = executeAct(
    "act",
    { stateId, actions: [action, { action: "typeText", text: "second" }] },
    controller.signal,
    undefined,
    ctx,
  );
  const rejected = assert.rejects(transaction, /abort/i);
  await held.received;
  controller.abort();
  const lateReply = held.reply();
  assert.ok(lateReply);
  if (action.action === "typeText") {
    lateReply();
    await rejected;
  } else {
    await rejected;
    lateReply();
  }
  fake.hold = undefined;
  return fake.commands.slice(start).filter((command) => command.method.startsWith("Input."));
}

function assertPairedRelease(action: UiAction, delivered: FakeCdpCommand[]): void {
  assert.equal(
    delivered.some((command) => command.params.text === "second"),
    false,
  );
  const types = delivered.map((command) => command.params.type);
  if (action.action === "click" || action.action === "drag")
    assert.deepEqual(types, ["mousePressed", "mouseReleased"]);
  if (action.action !== "keypress") return;
  assert.deepEqual(types, ["keyDown", "keyUp"]);
  assert.equal(delivered[0].params.modifiers, 8);
  assert.equal(delivered[1].params.modifiers, 8);
}

async function assertFollowingActionRuns(
  fake: FakeCdp,
  ctx: TestContext,
  root: string,
): Promise<void> {
  const freshState = await observeBrowserState(ctx, root);
  await executeAct(
    "following",
    { stateId: freshState, actions: [{ action: "typeText", text: "following" }] },
    undefined,
    undefined,
    ctx,
  );
  assert.ok(fake.commands.some((command) => command.params.text === "following"));
}

test(
  "browser batches stop on abort, release paired input and unlock",
  { timeout: 15000 },
  async () => {
    const restoreBackend = replaceWithForbiddenBackend();
    const fake = await startFakeCdp();
    try {
      const ctx = await createTestExtensionContext(process.cwd());
      const roots = await executeFind("find", { kind: "browser_page" }, undefined, undefined, ctx);
      const root = roots.details?.windows[0]?.windowRef;
      assert.ok(root);
      for (const action of ABORTED_ACTIONS) {
        const stateId = await observeBrowserState(ctx, root);
        const delivered = await abortMidDelivery(fake, ctx, stateId, action);
        assertPairedRelease(action, delivered);
        await assertFollowingActionRuns(fake, ctx, root);
      }
    } finally {
      await shutdownComputerUseSession();
      await fake.close();
      restoreBackend();
    }
  },
);
