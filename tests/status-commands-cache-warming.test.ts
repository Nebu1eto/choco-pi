import assert from "node:assert/strict";
import test from "node:test";
import type { CacheWarmingStatus, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import statusCommands, {
  createTabController,
  renderTabBody,
  statusBody,
} from "../profile/extensions/status-commands.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { ownPropertyValue } from "./helpers/runtime-load.ts";

type HostRun = (this: RuntimeValue) => Promise<void>;

function isHostRun(value: RuntimeValue): value is HostRun {
  return isFunction(value);
}

function fakeContext(): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd: process.cwd(),
    model: undefined,
    sessionManager: makeReadonlySessionManager({
      getEntries: () => [],
      getSessionName: () => undefined,
      getSessionId: () => "session-1",
      getSessionFile: () => undefined,
      getHeader: () => null,
    }),
    getContextUsage: () => undefined,
    getSystemPromptOptions: () => ({ cwd: process.cwd(), contextFiles: [], skills: [] }),
  });
}

test("statusBody synchronously includes cache warming while MCP configuration loads", () => {
  const body = statusBody(fakeContext(), "medium");
  assert.match(body, /MCP servers:\s+checking configuration \(see \/mcp\)/);
  assert.match(body, /^Cache warming {2}unavailable$/m);
});

test("an MCP refresh updates the immediate status body without resetting its scroll", async () => {
  let resolveRefresh = (_render: () => string): void => {};
  const paints: Array<{ body: string; preserveScroll: boolean }> = [];
  const controller = createTabController({
    load: () => ({
      body: "checking configuration",
      refresh: new Promise<() => string>((resolve) => {
        resolveRefresh = resolve;
      }),
    }),
    paint: (body, view) => paints.push({ body: renderTabBody(body, 80), ...view }),
    loading: () => "Loading",
    failure: (_id, message) => message,
  });
  try {
    controller.activate("status");
    assert.equal(paints.at(-1)?.body, "checking configuration");
    resolveRefresh(() => "3 configured (see /mcp)");
    await Promise.resolve();
    assert.deepEqual(paints.at(-1), { body: "3 configured (see /mcp)", preserveScroll: true });
  } finally {
    controller.dispose();
  }
});

for (const transition of ["invalidate", "switch", "dispose"] as const) {
  test(`an MCP refresh does not render a stale context after ${transition}`, async () => {
    let resolveRefresh = (_render: () => string): void => {};
    let rendered = 0;
    const controller = createTabController({
      load: (id) =>
        id === "status"
          ? {
              body: "immediate status",
              refresh: new Promise<() => string>((resolve) => {
                resolveRefresh = resolve;
              }),
            }
          : "Context Usage",
      paint: () => {},
      loading: () => "Loading",
      failure: (_id, message) => message,
    });
    try {
      controller.activate("status");
      const staleResolve = resolveRefresh;
      if (transition === "switch") controller.activate("context");
      else controller[transition]();
      staleResolve(() => {
        rendered += 1;
        return "stale status";
      });
      await Promise.resolve();
      assert.equal(rendered, 0);
    } finally {
      controller.dispose();
    }
  });
}

test("the interactive host is captured when InteractiveMode.run starts", async () => {
  type Host = {
    session: { cacheWarmingStatus: CacheWarmingStatus; prompt: () => Promise<void> };
    settingsManager: { getCacheWarmingMode: () => "streaming" };
  };
  const prototype = InteractiveMode.prototype;
  assert.ok(InteractiveMode.prototype.run instanceof Function);
  const originalRun = ownPropertyValue(prototype, "run");
  const originalApplied = ownPropertyValue(prototype, "__chocoPiSessionCommandApplied");
  test.after(() => {
    Reflect.set(prototype, "run", originalRun);
    Reflect.set(prototype, "__chocoPiSessionCommandApplied", originalApplied);
  });
  let delegated = 0;
  prototype.run = function stubbedRun() {
    delegated += 1;
    return Promise.resolve();
  };
  await loadFixtureExtension(statusCommands, { getThinkingLevel: () => "medium" });
  const status: CacheWarmingStatus = { state: "inactive", reason: "waiting for first request" };
  const host: Host = {
    session: { cacheWarmingStatus: status, prompt: () => Promise.resolve(undefined) },
    settingsManager: { getCacheWarmingMode: () => "streaming" as const },
  };
  const patchedRun = ownPropertyValue(prototype, "run");
  assert.ok(isHostRun(patchedRun), "the extension wraps InteractiveMode.run");
  await patchedRun.call(host);
  assert.equal(delegated, 1);
  const body = statusBody(fakeContext(), "medium");
  assert.match(body, /^Cache warming {2}streaming · Inactive \(waiting for first request\)$/m);
  host.session = {
    cacheWarmingStatus: { state: "inactive", reason: "second session" },
    prompt: () => Promise.resolve(undefined),
  };
  assert.match(statusBody(fakeContext(), "medium"), /Inactive \(second session\)/);
});
