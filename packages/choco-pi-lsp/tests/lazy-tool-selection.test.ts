import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { _resetSessionLifecycleForTests } from "../clients/session-lifecycle.ts";
import { createActivation } from "../extension/activation.ts";
import { registerSessionStartHooks } from "../extension/session-lifecycle.ts";

function invoke(fn: RuntimeValue, ...args: RuntimeValue[]): Promise<RuntimeValue> {
  assert.ok(isFunction(fn));
  return Promise.resolve(fn(...args));
}

async function activeToolsAfterStart(
  t: TestContext,
  reason: string,
  initial: readonly string[],
  remembered: readonly string[],
): Promise<string[]> {
  const previousMode = process.env.CHOCO_PI_LSP_STARTUP_MODE;
  process.env.CHOCO_PI_LSP_STARTUP_MODE = "minimal";
  _resetSessionLifecycleForTests();
  const cwd = await mkdtemp(join(tmpdir(), "lsp-lazy-tools-"));
  t.after(async () => {
    if (previousMode === undefined) delete process.env.CHOCO_PI_LSP_STARTUP_MODE;
    else process.env.CHOCO_PI_LSP_STARTUP_MODE = previousMode;
    _resetSessionLifecycleForTests();
    await rm(cwd, { recursive: true, force: true });
  });
  let active = [...initial];
  const handlers = new Map<string, RuntimeValue>();
  const runtime = new RuntimeCoordinator();
  const host = {
    on: (event: string, handler: RuntimeValue) => {
      handlers.set(event, handler);
      return () => {};
    },
    events: { on: () => () => {}, emit: () => {} },
    registerFlag: () => {},
    getFlag: (name: string) => name === "no-lsp",
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    getAllTools: () => [],
  };
  const activation = await invoke(createActivation, host, runtime);
  await invoke(registerSessionStartHooks, activation, {
    LAZY_TOOL_CATALOG: [{ name: "lsp_navigation" }, { name: "ast_grep_search" }],
    rememberedLazyTools: new Set(remembered),
  });
  await invoke(
    handlers.get("session_start"),
    { type: "session_start", reason },
    {
      cwd,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "lazy" },
    },
  );
  return active;
}

test("lazy tools named with --tools stay active in every kind of session start", async (t) => {
  for (const reason of ["startup", "new", "resume", "fork"]) {
    assert.deepEqual(
      await activeToolsAfterStart(t, reason, ["read", "lsp_navigation"], []),
      ["read", "lsp_navigation"],
      reason,
    );
  }
});

test("lazy tools activated earlier return on a rebuild and not in a fresh session", async (t) => {
  const remembered = ["ast_grep_search"];
  assert.deepEqual(await activeToolsAfterStart(t, "reload", ["read"], remembered), [
    "read",
    "ast_grep_search",
  ]);
  assert.deepEqual(await activeToolsAfterStart(t, "new", ["read"], remembered), ["read"]);
});
