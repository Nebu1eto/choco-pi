import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { extname } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { isFunction } from "../profile/extensions/lib/runtime-values.ts";
import {
  defaultExtensionCommandContext,
  defaultExtensionContext,
  defaultExtensionUIContext,
  loadFixtureExtension,
  makeExtensionUIContext,
  testModelRegistry,
} from "./helpers/host-fixtures.ts";
import { importModuleRecord } from "./helpers/runtime-load.ts";
import { exportedValue, mountingCustom } from "./test-fixtures.ts";

const STALE_CONTEXT_MESSAGE = "This extension ctx is stale after session replacement or reload.";
const SYNTHETIC_PACKAGE_PATH = "/packages/choco-pi-provider-synthetic/";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      context.parentURL?.includes(SYNTHETIC_PACKAGE_PATH) &&
      extname(new URL(specifier, context.parentURL).pathname) === ""
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const commandUrl = new URL(
  "../packages/choco-pi-provider-synthetic/extensions/command-quotas/command.ts",
  import.meta.url,
);
const handlerUrl = new URL(
  "../packages/choco-pi-provider-synthetic/extensions/command-quotas/handler.ts",
  import.meta.url,
);
interface QuotasClient {
  quotas: () => Promise<{ success: true; data: { quotas: typeof quotas } }>;
}

interface QuotasCommandDependencies {
  ensureConfig: () => Promise<ResolvedSyntheticConfig>;
  buildClient: (
    config: ResolvedSyntheticConfig,
    getApiKey: () => Promise<string | undefined>,
  ) => Promise<QuotasClient | undefined>;
}

type HandleQuotasCommand = (
  args: string,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
  dependencies?: QuotasCommandDependencies,
) => Promise<void>;

type RegisterQuotasCommand = (
  pi: ExtensionAPI,
  loadRuntime: () => Promise<{ handleQuotasCommand: HandleQuotasCommand }>,
) => void;

function isRegisterQuotasCommand(value: RuntimeValue): value is RegisterQuotasCommand {
  return isFunction(value);
}

function isHandleQuotasCommand(value: RuntimeValue): value is HandleQuotasCommand {
  return isFunction(value);
}

const registerQuotasCommand = exportedValue(
  await importModuleRecord(commandUrl.href),
  "registerQuotasCommand",
  isRegisterQuotasCommand,
);
const handleQuotasCommand = exportedValue(
  await importModuleRecord(handlerUrl.href),
  "handleQuotasCommand",
  isHandleQuotasCommand,
);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve = (_value: T) => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function loadQuotasCommand(
  loadRuntime: () => Promise<{ handleQuotasCommand: HandleQuotasCommand }>,
) {
  const extension = await loadFixtureExtension((pi) => {
    registerQuotasCommand(pi, loadRuntime);
  });
  const [command] = extension.extension.commands.values();
  assert.ok(command);
  const lifecycleContext = defaultExtensionContext();
  return {
    invokeLifecycle(event: string) {
      for (const handler of extension.handlers(event)) {
        void handler({ type: event }, lifecycleContext);
      }
    },
    invokeCommand(ctx: ExtensionCommandContext) {
      return command.handler("", ctx);
    },
  };
}

function customAfter(stage: Promise<void>): ExtensionUIContext["custom"] {
  const noUi = defaultExtensionUIContext();
  return (factory, options) => stage.then(() => noUi.custom(factory, options));
}

function closingCustom(): ExtensionUIContext["custom"] {
  return mountingCustom({ drive: (component) => component.handleInput?.("q") });
}

interface ContextOptions {
  custom?: ExtensionUIContext["custom"];
  apiKey?: string;
}

function createContext(options: ContextOptions = {}) {
  let stale = false;
  let accesses = 0;
  const notifications: Array<[string, string | undefined]> = [];
  const read = <T>(value: T): T => {
    accesses += 1;
    if (stale) throw new Error(STALE_CONTEXT_MESSAGE);
    return value;
  };
  const ui = makeExtensionUIContext({
    notify: (message, level) => {
      notifications.push([message, level]);
    },
  });
  if (options.custom) ui.custom = options.custom;
  const modelRegistry = testModelRegistry();
  modelRegistry.getApiKeyForProvider = () => Promise.resolve(options.apiKey);
  const ctx: ExtensionCommandContext = {
    ...defaultExtensionCommandContext(),
    get ui() {
      return read(ui);
    },
    get modelRegistry() {
      return read(modelRegistry);
    },
  };
  return {
    ctx,
    notifications,
    markStale() {
      stale = true;
    },
    accessCount() {
      return accesses;
    },
  };
}

interface ResolvedSyntheticConfig {
  configVersion: string;
  webSearch: boolean;
  quotasCommand: boolean;
  usageStatus: boolean;
  quotaWarnings: boolean;
  subBarIntegration: boolean;
  proxyUrl: string;
  proxyRequiresAuth: boolean;
}

const config: ResolvedSyntheticConfig = {
  configVersion: "1",
  webSearch: true,
  quotasCommand: true,
  usageStatus: true,
  quotaWarnings: true,
  subBarIntegration: true,
  proxyUrl: "",
  proxyRequiresAuth: true,
};
const quotas = {
  rollingFiveHourLimit: {
    nextTickAt: "2030-01-01T00:00:00.000Z",
    tickPercent: 0.1,
    remaining: 10,
    max: 100,
    limited: false,
  },
};

test("shutdown during lazy handler import prevents stale command context access", async () => {
  const context = createContext();
  const runtime = deferred<{
    handleQuotasCommand: (
      args: string,
      ctx: ExtensionCommandContext,
      isCurrent: () => boolean,
    ) => Promise<void>;
  }>();
  let handlerCalls = 0;
  const fixture = await loadQuotasCommand(() => runtime.promise);
  fixture.invokeLifecycle("session_start");
  const pending = fixture.invokeCommand(context.ctx);
  fixture.invokeLifecycle("session_shutdown");
  context.markStale();
  runtime.resolve({
    handleQuotasCommand() {
      handlerCalls += 1;
      return Promise.resolve();
    },
  });
  await pending;
  assert.equal(handlerCalls, 0);
  assert.equal(context.accessCount(), 0);
});

async function abandonsConfigurationStage(): Promise<void> {
  const context = createContext();
  const configStage = deferred<typeof config>();
  let current = true;
  const pending = handleQuotasCommand("", context.ctx, () => current, {
    ensureConfig: () => configStage.promise,
    buildClient: () =>
      new Promise((resolve) => {
        resolve(assert.fail("client build must not run"));
      }),
  });
  current = false;
  context.markStale();
  configStage.resolve(config);
  await pending;
  assert.equal(context.accessCount(), 0);
}

async function abandonsDeferredAuthCallback(): Promise<void> {
  const context = createContext({ apiKey: "secret" });
  const authStage = deferred<void>();
  let current = true;
  const pending = handleQuotasCommand("", context.ctx, () => current, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: async (
      _config: ResolvedSyntheticConfig,
      getApiKey: () => Promise<string | undefined>,
    ) => {
      await authStage.promise;
      assert.equal(await getApiKey(), undefined);
      return undefined;
    },
  });
  await settle();
  current = false;
  context.markStale();
  authStage.resolve();
  await pending;
  assert.equal(context.accessCount(), 0);
}

async function abandonsClientBuildAfterAuth(): Promise<void> {
  const context = createContext({ apiKey: "key" });
  const authResolved = deferred<void>();
  const buildStage = deferred<void>();
  let current = true;
  const pending = handleQuotasCommand("", context.ctx, () => current, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: async (
      _config: ResolvedSyntheticConfig,
      getApiKey: () => Promise<string | undefined>,
    ) => {
      assert.equal(await getApiKey(), "key");
      authResolved.resolve();
      await buildStage.promise;
      return undefined;
    },
  });
  await authResolved.promise;
  const accessesBeforeShutdown = context.accessCount();
  current = false;
  context.markStale();
  buildStage.resolve();
  await pending;
  assert.equal(context.accessCount(), accessesBeforeShutdown);
}

async function abandonsCustomUi(): Promise<void> {
  const customStage = deferred<void>();
  const context = createContext({ apiKey: "key", custom: customAfter(customStage.promise) });
  let current = true;
  let fetches = 0;
  const pending = handleQuotasCommand("", context.ctx, () => current, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: async (
      _config: ResolvedSyntheticConfig,
      getApiKey: () => Promise<string | undefined>,
    ) => {
      assert.equal(await getApiKey(), "key");
      return {
        quotas() {
          fetches += 1;
          return Promise.resolve({ success: true as const, data: { quotas } });
        },
      };
    },
  });
  await settle();
  current = false;
  context.markStale();
  customStage.resolve();
  await pending;
  assert.equal(fetches, 0);
}

async function abandonsNoninteractiveQuotasFetch(): Promise<void> {
  const fetchStage = deferred<{ success: true; data: { quotas: typeof quotas } }>();
  const context = createContext();
  let current = true;
  const pending = handleQuotasCommand("", context.ctx, () => current, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: () => Promise.resolve({ quotas: () => fetchStage.promise }),
  });
  await settle();
  current = false;
  context.markStale();
  fetchStage.resolve({ success: true, data: { quotas } });
  await pending;
  assert.deepEqual(context.notifications, []);
}

test("handler abandons each awaited stale-context stage without later ctx access", async (t) => {
  await t.test("configuration", abandonsConfigurationStage);
  await t.test("deferred auth callback", abandonsDeferredAuthCallback);
  await t.test("client build after auth resolution", abandonsClientBuildAfterAuth);
  await t.test("custom UI", abandonsCustomUi);
  await t.test("noninteractive quotas fetch", abandonsNoninteractiveQuotasFetch);
});

test("current command keeps interactive and RPC behavior and propagates unrelated errors", async () => {
  const interactive = createContext({ custom: closingCustom() });
  let interactiveFetches = 0;
  await handleQuotasCommand("", interactive.ctx, () => true, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: () =>
      Promise.resolve({
        quotas() {
          interactiveFetches += 1;
          return Promise.resolve({ success: true as const, data: { quotas } });
        },
      }),
  });
  assert.equal(interactiveFetches, 1, "only the mounted quotas view fetches, once");
  assert.deepEqual(interactive.notifications, []);

  const rpc = createContext({ apiKey: "key" });
  await handleQuotasCommand("", rpc.ctx, () => true, {
    ensureConfig: () => Promise.resolve(config),
    buildClient: async (
      _config: ResolvedSyntheticConfig,
      getApiKey: () => Promise<string | undefined>,
    ) => {
      assert.equal(await getApiKey(), "key");
      return { quotas: () => Promise.resolve({ success: true as const, data: { quotas } }) };
    },
  });
  assert.deepEqual(rpc.notifications, [[JSON.stringify(quotas), "info"]]);

  const expected = new Error("unrelated failure");
  await assert.rejects(
    handleQuotasCommand("", createContext().ctx, () => true, {
      ensureConfig: () => Promise.reject(expected),
      buildClient: () => Promise.resolve(undefined),
    }),
    (error) => error === expected,
  );
});
