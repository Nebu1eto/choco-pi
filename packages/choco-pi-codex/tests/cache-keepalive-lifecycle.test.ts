import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createExtensionRuntime,
  ExtensionRunner,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  handleCodexAgentSettled,
  registerCodexEvents,
  registerSessionReplacementEvents,
} from "../src/extension/events.ts";
import { withLiveCtx } from "../src/extension/live-context.ts";
import {
  captureSessionOwnedKeepaliveRequest,
  createCodexExtensionRuntime,
} from "../src/extension/runtime.ts";
import {
  installRegisteredToolCapture,
  registeredToolRunner,
  resetRegisteredToolCapture,
} from "@choco-pi/code-mode/tools/code-mode/registered-tool-bridge";
import type { ResponsesBody } from "../src/providers/openai-codex/types.ts";
import {
  type LoadedFixtureExtension,
  loadFixtureExtension,
  makeExtensionAPI,
  makeExtensionContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  testModelRegistry,
  testSessionManager,
} from "../../../tests/helpers/host-fixtures.ts";
import { defaultCodexEventDependencies } from "./codex-host-fixtures.ts";

const STALE_CONTEXT_MESSAGE = "This extension ctx is stale after session replacement or reload.";

function contextFixture(isIdle: () => boolean, notify: () => void): ExtensionContext {
  return makeExtensionContext({ isIdle, ui: makeExtensionUIContext({ notify }) });
}

function lastHandler(loaded: LoadedFixtureExtension, event: string) {
  const handler = loaded.handlers(event).at(-1);
  assert.ok(handler, `${event} handler is registered`);
  return handler;
}

function keepaliveRequest(fields: Partial<ResponsesBody>): ResponsesBody {
  return {
    model: "parent-model",
    store: false,
    stream: true,
    input: [],
    text: { verbosity: "low" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
    ...fields,
  };
}

test("a clone payload cannot replace the parent's keepalive request", () => {
  const parent = keepaliveRequest({
    input: [{ role: "user", content: "parent" }],
    client_metadata: { session_id: "parent" },
  });
  const clone = keepaliveRequest({
    input: [{ role: "user", content: "clone-one-tool" }],
    tools: [{ name: "Agent" }],
    client_metadata: { session_id: "clone" },
  });
  const capturedParent = captureSessionOwnedKeepaliveRequest(undefined, "parent", parent);
  const afterClone = captureSessionOwnedKeepaliveRequest(capturedParent, "parent", clone);

  assert.deepEqual(afterClone, parent);
});

test("session_start resets only the transport lane for the starting session", async () => {
  const resets: Array<string | undefined> = [];
  const dependencies = defaultCodexEventDependencies();
  const loaded = await loadFixtureExtension(
    (pi) => {
      const runtime = createCodexExtensionRuntime(pi);
      runtime.resetTransport = (sessionId) => resets.push(sessionId);
      runtime.configureDiagnostics = () => Promise.resolve();
      runtime.execEnv = () => ({});
      runtime.startPrewarm = () => undefined;
      registerCodexEvents(
        pi,
        runtime,
        dependencies.tools,
        dependencies.ui,
        dependencies.codeMode,
        dependencies.proxyProvider,
      );
    },
    { getActiveTools: () => [], setActiveTools: () => undefined },
  );
  const startContext = (sessionId: string) =>
    makeExtensionContext({
      cwd: process.cwd(),
      getSystemPrompt: () => "test system prompt",
      hasUI: false,
      isProjectTrusted: () => false,
      model: undefined,
      sessionManager: makeReadonlySessionManager({
        getSessionId: () => sessionId,
        getBranch: () => [],
      }),
    });

  const sessionStart = lastHandler(loaded, "session_start");
  await sessionStart({ reason: "resume" }, startContext("parent-session"));
  await sessionStart({ reason: "resume" }, startContext("child-session"));

  assert.deepEqual(resets, ["parent-session", "child-session"]);
});

test("a stale keepalive context exception is contained and does not re-arm", async () => {
  const runtime = createCodexExtensionRuntime(makeExtensionAPI(), {
    cacheKeepaliveIntervalMs: 5,
  });
  runtime.state.config.openai.cacheKeepalive = true;
  let idleChecks = 0;
  let notifications = 0;
  const ctx = contextFixture(
    () => {
      idleChecks += 1;
      throw new Error(STALE_CONTEXT_MESSAGE);
    },
    () => {
      notifications += 1;
    },
  );

  runtime.armCacheKeepalive(ctx);
  await delay(25);

  assert.equal(idleChecks, 1);
  assert.equal(notifications, 0);
});

test("the live-context guard contains stale promise continuations only", async () => {
  const stale = await withLiveCtx<string>(() =>
    Promise.reject(new Error("This extension ctx is stale after session replacement or reload.")),
  );
  assert.equal(stale, undefined);
  await assert.rejects(() => withLiveCtx(() => Promise.reject(new Error("different failure"))), {
    message: "different failure",
  });
});

test("session_before_switch cancels an armed keepalive before it fires", async () => {
  const runtime = createCodexExtensionRuntime(makeExtensionAPI(), {
    cacheKeepaliveIntervalMs: 5,
  });
  runtime.state.config.openai.cacheKeepalive = true;
  let idleChecks = 0;
  const ctx = contextFixture(
    () => {
      idleChecks += 1;
      return true;
    },
    () => {},
  );

  const loaded = await loadFixtureExtension((pi) => {
    registerSessionReplacementEvents(pi, runtime);
  });
  runtime.armCacheKeepalive(ctx);
  const beforeSwitch = lastHandler(loaded, "session_before_switch");
  await beforeSwitch(undefined, ctx);
  await delay(25);

  assert.equal(idleChecks, 0);
});

test("a settled stale child context cannot escape through usage refresh", () => {
  const runtime = createCodexExtensionRuntime(makeExtensionAPI());
  let keepaliveArms = 0;
  let refreshes = 0;
  const settledRuntime = {
    state: runtime.state,
    armCacheKeepalive() {
      keepaliveArms += 1;
    },
  };
  const ui = {
    refreshUsageStatus() {
      refreshes += 1;
      return Promise.resolve();
    },
  };
  const ctx = Object.defineProperty(makeExtensionContext(), "hasUI", {
    get(): boolean {
      throw new Error(STALE_CONTEXT_MESSAGE);
    },
  });

  assert.doesNotThrow(() => {
    handleCodexAgentSettled(settledRuntime, ui, ctx);
  });
  assert.equal(refreshes, 0);
  assert.equal(keepaliveArms, 0);
});

test("session replacement handles switch cleanly without monkey-patching ExtensionRunner", async () => {
  resetRegisteredToolCapture();
  const originalGetAllRegisteredTools = Object.getOwnPropertyDescriptor(
    ExtensionRunner.prototype,
    "getAllRegisteredTools",
  );
  installRegisteredToolCapture();
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(ExtensionRunner.prototype, "getAllRegisteredTools"),
    originalGetAllRegisteredTools,
  );
  const oldRunnerContext = makeExtensionContext({ isIdle: () => true });
  class OldRunner extends ExtensionRunner {
    override createContext(): ExtensionContext {
      return oldRunnerContext;
    }
  }
  const oldRunner = new OldRunner(
    [],
    createExtensionRuntime(),
    process.cwd(),
    testSessionManager(),
    testModelRegistry(),
  );
  ExtensionRunner.prototype.getAllRegisteredTools.call(oldRunner);
  assert.equal(registeredToolRunner(), undefined);

  const runtime = createCodexExtensionRuntime(makeExtensionAPI());
  const loaded = await loadFixtureExtension((pi) => {
    registerSessionReplacementEvents(pi, runtime);
  });
  const beforeSwitch = lastHandler(loaded, "session_before_switch");
  await beforeSwitch(undefined, oldRunnerContext);
  assert.equal(registeredToolRunner(), undefined);
  resetRegisteredToolCapture();
});
