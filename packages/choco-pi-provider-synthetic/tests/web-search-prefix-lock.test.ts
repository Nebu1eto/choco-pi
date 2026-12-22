import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  createExtensionRuntime,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { syncToolActivation } from "../extensions/web-search/activation.ts";
import webSearchRuntime from "../extensions/web-search/runtime.ts";
import { publishSyntheticConfig } from "../src/config-state.ts";
import { resolveSyntheticConfig } from "../src/config.ts";

const PREFIX_LOCK_SYMBOL = Symbol.for("choco-pi.prefix.locked");

type ActivationHost = Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;

function createHost(commits: string[][]): ActivationHost {
  let activeTools = ["read"];
  return {
    getAllTools: () =>
      ["read", "synthetic_web_search"].map((name) => ({
        name,
        description: name,
        parameters: {},
        exposure: "direct" as const,
        sourceInfo: {
          source: "extension",
          path: name,
          scope: "project",
          origin: "top-level",
        },
      })),
    getActiveTools: () => activeTools,
    setActiveTools: (names) => {
      activeTools = names;
      commits.push([...names]);
    },
  };
}

test("activates when entitlement resolves before the prefix locks", () => {
  const commits: string[][] = [];
  Object.defineProperty(globalThis, PREFIX_LOCK_SYMBOL, {
    configurable: true,
    value: { isLocked: () => false },
  });

  syncToolActivation(createHost(commits), true);

  assert.deepEqual(commits, [["read", "synthetic_web_search"]]);
});

test("defers late entitlement until the next session", () => {
  let locked = true;
  const commits: string[][] = [];
  const host = createHost(commits);
  Object.defineProperty(globalThis, PREFIX_LOCK_SYMBOL, {
    configurable: true,
    value: { isLocked: () => locked },
  });

  const recordedEntitlement = true;
  syncToolActivation(host, recordedEntitlement);
  assert.deepEqual(commits, []);

  locked = false;
  syncToolActivation(host, recordedEntitlement);
  assert.deepEqual(commits, [["read", "synthetic_web_search"]]);
});

test("session start drops the previous session's entitlement until quotas resolve again", async (t) => {
  Reflect.deleteProperty(globalThis, PREFIX_LOCK_SYMBOL);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  publishSyntheticConfig({
    ...resolveSyntheticConfig({}),
    proxyUrl: "https://proxy.example.test",
    proxyRequiresAuth: false,
  });
  const commits: string[][] = [];
  const entitled = Promise.withResolvers<void>();
  const host = createHost(commits);
  const runtime = createExtensionRuntime();
  runtime.getAllTools = host.getAllTools;
  runtime.getActiveTools = host.getActiveTools;
  runtime.setActiveTools = (names) => {
    host.setActiveTools(names);
    if (names.includes("synthetic_web_search")) entitled.resolve();
  };
  const extension = await loadExtensionFromFactory(
    webSearchRuntime,
    process.cwd(),
    createEventBus(),
    runtime,
    "<synthetic-search-runtime>",
  );
  const sessionStart = extension.handlers.get("session_start")?.[0];
  assert.ok(sessionStart);
  const ctx = { modelRegistry: { getApiKeyForProvider: () => Promise.resolve("key") } };

  globalThis.fetch = () =>
    Promise.resolve(
      Response.json({
        subscription: { limit: 100, requests: 1, renewsAt: "2027-01-01T00:00:00Z" },
      }),
    );
  await sessionStart({ type: "session_start" }, ctx);
  await entitled.promise;
  assert.deepEqual(commits.at(-1), ["read", "synthetic_web_search"]);

  globalThis.fetch = () => new Promise(() => {});
  await sessionStart({ type: "session_start" }, ctx);
  assert.deepEqual(commits.at(-1), ["read"]);
});
