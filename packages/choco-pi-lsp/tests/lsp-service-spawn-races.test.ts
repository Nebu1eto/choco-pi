import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { LSPClientInfo } from "../clients/lsp/client.ts";
import type { LSPServerInfo } from "../clients/lsp/server.ts";
import type { LSPServiceInternals } from "../clients/lsp/service-internals.ts";
import { shutdown } from "../clients/lsp/service-lifecycle.ts";
import { ensureClientForServer } from "../clients/lsp/service-spawn.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";
import { createFakeLspPair, waitUntil, type FakeLspPair } from "./lsp-client-fake-server.ts";
import { createFakeClient, createFakeLspCore } from "./lsp-sub-lsp-fakes.ts";

setProjectTrustState("trusted");

interface ScriptedServer {
  server: LSPServerInfo;
  pairs: FakeLspPair[];
  request: (file: string) => ReturnType<typeof ensureClientForServer>;
}

function scriptedServer(core: LSPServiceInternals, id: string): ScriptedServer {
  const root = `/spawn-races/${id}`;
  const pairs: FakeLspPair[] = [];
  const server: LSPServerInfo = {
    id,
    name: id,
    extensions: [".ts"],
    root: () => Promise.resolve(root),
    spawn: () => {
      const pair = createFakeLspPair({ initialize: () => ({ capabilities: {} }) });
      pairs.push(pair);
      return Promise.resolve({ process: pair.lspProcess, source: "direct" });
    },
  };
  return {
    server,
    pairs,
    request: (file) => ensureClientForServer(core, `${root}/${file}`, server),
  };
}

function disposeAfter(t: TestContext, core: LSPServiceInternals, servers: ScriptedServer[]): void {
  t.after(async () => {
    await shutdown(core, {});
    for (const { pairs } of servers) for (const pair of pairs) pair.close();
  });
}

function fillCeilingWithHeldEvictions(
  t: TestContext,
  core: LSPServiceInternals,
  count: number,
): Array<() => void> {
  const previous = process.env.CHOCO_PI_LSP_LSP_CLIENT_CEILING;
  process.env.CHOCO_PI_LSP_LSP_CLIENT_CEILING = String(count);
  t.after(() => {
    if (previous === undefined)
      Reflect.deleteProperty(process.env, "CHOCO_PI_LSP_LSP_CLIENT_CEILING");
    else process.env.CHOCO_PI_LSP_LSP_CLIENT_CEILING = previous;
  });
  const evictions: Array<() => void> = [];
  for (let n = 1; n <= count; n++) {
    const id = `idle${n}`;
    const base = createFakeClient({ serverId: id, root: `/${id}` }).entry.client;
    let alive = true;
    const idle: LSPClientInfo = {
      ...base,
      isAlive: () => alive,
      shutdown: (options) => {
        alive = false;
        if (options?.reason !== "client_ceiling_lru") return Promise.resolve();
        return new Promise<void>((resolve) => evictions.push(resolve));
      },
    };
    core.state.clients.set(`${id}:/${id}`, idle);
    core.clientLastUsedAt.set(`${id}:/${id}`, n);
  }
  return evictions;
}

async function releaseEviction(evictions: Array<() => void>, position: number): Promise<void> {
  await waitUntil(() => evictions.length === position, `eviction ${position}`);
  evictions[position - 1]?.();
}

async function settleQueuedStart<T>(evictions: Array<() => void>, queued: Promise<T>): Promise<T> {
  let settled = false;
  const result = queued.finally(() => {
    settled = true;
  });
  await waitUntil(() => evictions.length === 3 || settled, "queued start");
  evictions[2]?.();
  return result;
}

test("two callers after a crash count it once and wait out the cooldown", async (t) => {
  const { core } = createFakeLspCore();
  const crashing = scriptedServer(core, "crashing");
  disposeAfter(t, core, [crashing]);
  await crashing.request("a.ts");
  const key = [...core.state.clients.keys()][0] ?? "";
  crashing.pairs[0]?.child.simulateExit(1, null);

  const results = await Promise.all([crashing.request("a.ts"), crashing.request("b.ts")]);

  assert.equal(crashing.pairs.length, 1);
  assert.deepEqual(results, [undefined, undefined]);
  assert.equal(core.runtimeExitCounts.get(key), 1);
  const cooldownMs = (core.state.broken.get(key) ?? 0) - Date.now();
  assert.ok(cooldownMs > 10_000 && cooldownMs <= 15_000, `cooldown was ${cooldownMs}ms`);
});

test("a start queued behind the gate reuses the server registered while it waited", async (t) => {
  const { core } = createFakeLspCore();
  const evictions = fillCeilingWithHeldEvictions(t, core, 3);
  const wanted = scriptedServer(core, "wanted");
  const other = scriptedServer(core, "other");
  disposeAfter(t, core, [wanted, other]);

  const first = wanted.request("a.ts");
  const between = other.request("a.ts");
  const queued = wanted.request("b.ts");
  await releaseEviction(evictions, 1);
  const registered = await first;
  await releaseEviction(evictions, 2);
  await between;
  const reused = await settleQueuedStart(evictions, queued);

  assert.equal(wanted.pairs.length, 1);
  assert.ok(registered);
  assert.equal(reused?.client, registered.client);
  await shutdown(core, {});
  assert.equal(registered.client.isAlive(), false);
});

test("a start queued behind the gate honours a crash that happened while it waited", async (t) => {
  const { core } = createFakeLspCore();
  const evictions = fillCeilingWithHeldEvictions(t, core, 3);
  const wanted = scriptedServer(core, "wanted");
  const other = scriptedServer(core, "other");
  disposeAfter(t, core, [wanted, other]);

  const first = wanted.request("a.ts");
  const between = other.request("a.ts");
  const queued = wanted.request("b.ts");
  await releaseEviction(evictions, 1);
  await first;
  wanted.pairs[0]?.child.simulateExit(1, null);
  await releaseEviction(evictions, 2);
  await between;

  assert.equal(await settleQueuedStart(evictions, queued), undefined);
  assert.equal(wanted.pairs.length, 1);
  assert.deepEqual([...core.runtimeExitCounts.values()], [1]);
});
