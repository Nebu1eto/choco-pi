import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  registerRpcHandlers,
  type EventBus,
  type SpawnCapable,
} from "../src/cross-extension-rpc.ts";
import type { SpawnOptions } from "../src/manager/contracts.ts";
import {
  defaultExtensionAPI,
  defaultExtensionContext,
} from "../../../tests/helpers/host-fixtures.ts";

type Payload = Parameters<EventBus["emit"]>[1];

interface RpcHarness {
  request: (payload: Payload) => Promise<Payload>;
  spawned: SpawnOptions[];
}

function rpcHarness(t: TestContext): RpcHarness {
  const handlers = new Map<string, (payload: Payload) => void>();
  const waiting = new Map<string, (reply: Payload) => void>();
  const events: EventBus = {
    on(channel, handler) {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    },
    emit(channel, data) {
      waiting.get(channel)?.(data);
    },
  };
  const spawned: SpawnOptions[] = [];
  const manager: SpawnCapable = {
    spawn: (_pi, _ctx, _type, _prompt, options) => {
      spawned.push(options);
      return `agent-${String(spawned.length)}`;
    },
    abort: () => false,
  };
  const ctx = defaultExtensionContext();
  const handle = registerRpcHandlers({
    events,
    pi: defaultExtensionAPI(),
    getCtx: () => ctx,
    manager,
  });
  t.after(() => {
    handle.unsubSpawn();
  });
  const request = (payload: Payload): Promise<Payload> =>
    new Promise((resolve) => {
      waiting.set("subagents:rpc:spawn:reply:r", resolve);
      handlers.get("subagents:rpc:spawn")?.(payload);
    });
  return { request, spawned };
}

test("a spawn RPC with a mistyped option is refused before anything starts", async (t) => {
  const rpc = rpcHarness(t);
  const reply = await rpc.request({
    requestId: "r",
    type: "general-purpose",
    prompt: "p",
    options: { name: 5 },
  });
  assert.match(JSON.stringify(reply), /"success":false/);
  assert.match(JSON.stringify(reply), /Spawn RPC options are invalid: \/options\/name/);
  assert.deepEqual(rpc.spawned, []);
});

test("a spawn RPC forwards only the documented wire options, normalized", async (t) => {
  const rpc = rpcHarness(t);
  const reply = await rpc.request({
    requestId: "r",
    type: "general-purpose",
    prompt: "p",
    options: {
      description: "task",
      name: "helper",
      isBackground: true,
      cwd: null,
      fast_mode: true,
      budgets: { maxTokens: 10, extra: 1 },
      parentAgentId: "intruder",
      reviewTicket: { roundId: "x", workTask: "w", rootSessionId: "s" },
    },
  });
  assert.match(JSON.stringify(reply), /"success":true/);
  const [options] = rpc.spawned;
  assert.ok(options);
  assert.equal(options.description, "task");
  assert.equal(options.name, "helper");
  assert.equal(options.isBackground, true);
  assert.equal(options.cwd, undefined);
  assert.equal(options.fastModeRequested, true);
  assert.deepEqual(options.budgets, {
    timeoutMs: undefined,
    maxToolCalls: undefined,
    maxTokens: 10,
    idleTimeoutMs: undefined,
  });
  assert.equal(options.parentAgentId, undefined);
  assert.equal(options.reviewTicket, undefined);
});
