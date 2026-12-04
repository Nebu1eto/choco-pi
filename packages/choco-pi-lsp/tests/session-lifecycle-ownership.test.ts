import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  isFunction,
  isRuntimeRecord,
  type RuntimeFunction,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";
import { AstGrepClient } from "../clients/ast-grep-client.ts";
import { CacheManager } from "../clients/cache-manager.ts";
import { ContextInjectionHistory } from "../clients/context-injection-history.ts";
import { createDefaultHostPorts } from "../clients/host-ports.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import * as sessionLifecycle from "../extension/session-lifecycle.ts";

function withEnv(t: TestContext, env: Record<string, string>): void {
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function uiLabel(ui: RuntimeValue): RuntimeValue {
  return isRuntimeRecord(ui) ? ui.label : undefined;
}

function createFakeActivation() {
  const handlers = new Map<string, RuntimeFunction>();
  const mountedUi: RuntimeValue[] = [];
  const activation = {
    pi: {
      on: (name: string, handler: RuntimeValue) => {
        if (isFunction(handler)) handlers.set(name, handler);
      },
    },
    hostPorts: createDefaultHostPorts(),
    runtime: new RuntimeCoordinator(),
    contextInjectionHistory: new ContextInjectionHistory(),
    astGrepClient: new AstGrepClient(),
    cacheManager: new CacheManager(),
    activationState: {
      ownEventCtx: undefined,
      renderInvalidator: undefined,
      lensEnabled: true,
      contextInjectionEnabled: true,
      lensWidgetVisible: true,
      mountedLensWidgetUi: undefined,
      widgetMountFailureLogged: false,
      pendingForkSnapshot: undefined,
      pendingForkReadGuard: undefined,
      sessionToken: 0,
    },
    getLensFlag: (name: string) => name === "no-lsp" || name === "no-lazy-tools",
    rememberOwnEventCtx: () => {},
    refreshCtxDerivedPlumbing: () => {},
    updateLspStatus: () => {},
    updateRuntimeIdentityFromCtx: () => {},
    mountLensWidget: (ui: RuntimeValue) => {
      mountedUi.push(uiLabel(ui));
      return true;
    },
  };
  return { activation, handlers, mountedUi };
}

function sessionCtx(cwd: string, label: string) {
  return {
    cwd,
    ui: { label, setStatus: () => {}, notify: () => {}, theme: undefined },
    sessionManager: { getSessionId: () => `session-${label}` },
  };
}

test("a session start replaced while suspended does not mount the widget", async (t) => {
  withEnv(t, {
    CHOCO_PI_LSP_STARTUP_MODE: "minimal",
    CHOCO_PI_LSP_COLD_START_QUICK: "0",
    CHOCO_PI_LSP_SUBAGENT_FULL: "1",
  });
  const cwd = await mkdtemp(join(tmpdir(), "lsp-session-lifecycle-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { activation, handlers, mountedUi } = createFakeActivation();
  const register: RuntimeValue = sessionLifecycle.registerSessionStartHooks;
  assert.ok(isFunction(register));
  register(activation, { LAZY_TOOL_CATALOG: [], rememberedLazyTools: new Set() });
  const sessionStart = handlers.get("session_start");
  assert.ok(sessionStart);

  const replaced = sessionStart(
    { type: "session_start", reason: "resume" },
    sessionCtx(cwd, "replaced"),
  );
  const current = sessionStart(
    { type: "session_start", reason: "new" },
    sessionCtx(cwd, "current"),
  );
  assert.ok(replaced instanceof Promise && current instanceof Promise);
  await Promise.all([replaced, current]);

  assert.deepEqual(mountedUi, ["current"]);
});
