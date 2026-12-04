import assert from "node:assert/strict";
import test from "node:test";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");

function withChildRegistry(inChild: () => boolean, restore: (cleanup: () => void) => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, SUBAGENTS_MANAGER_KEY);
  Object.defineProperty(globalThis, SUBAGENTS_MANAGER_KEY, {
    configurable: true,
    writable: true,
    value: { isChildSessionContext: inChild },
  });
  restore(() => {
    if (previous) Object.defineProperty(globalThis, SUBAGENTS_MANAGER_KEY, previous);
    else Reflect.deleteProperty(globalThis, SUBAGENTS_MANAGER_KEY);
  });
}

const PROVIDER_SYMBOL = Symbol.for("choco-pi.preferences-provider");

type RegisterModule = { registerZentuiPreferencesProvider: (deps: RuntimeValue) => void };
const UNUSED_DEPS: RuntimeValue = {};

function isRegisterModule(
  module: ZentuiModuleRecord,
): module is ZentuiModuleRecord & RegisterModule {
  return exportsFunctions(module, ["registerZentuiPreferencesProvider"]);
}

test(
  "a subagent child load leaves the main session's preferences panel alone",
  { skip: SKIP_WITHOUT_ZENTUI },
  async (t) => {
    const module = await loadZentuiModule("settings-command.js");
    assert.ok(isRegisterModule(module), "settings-command.js exports the preferences registrar");
    const previous = Object.getOwnPropertyDescriptor(globalThis, PROVIDER_SYMBOL);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, PROVIDER_SYMBOL, previous);
      else Reflect.deleteProperty(globalThis, PROVIDER_SYMBOL);
    });
    let inChild = false;
    withChildRegistry(
      () => inChild,
      (cleanup) => {
        t.after(cleanup);
      },
    );

    Reflect.deleteProperty(globalThis, PROVIDER_SYMBOL);
    module.registerZentuiPreferencesProvider(UNUSED_DEPS);
    const mainProvider: unknown = Object.getOwnPropertyDescriptor(
      globalThis,
      PROVIDER_SYMBOL,
    )?.value;
    assert.ok(mainProvider, "the main session publishes the panel");

    inChild = true;
    module.registerZentuiPreferencesProvider(UNUSED_DEPS);
    assert.equal(
      Object.getOwnPropertyDescriptor(globalThis, PROVIDER_SYMBOL)?.value,
      mainProvider,
      "a child load does not replace it",
    );
  },
);
