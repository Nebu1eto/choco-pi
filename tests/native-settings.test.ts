import assert from "node:assert/strict";
import test from "node:test";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import {
  buildNativeSettingsSections,
  createHostCommandContext,
  hostThinkingLevel,
  installNativeSettingsBridge,
  MODEL_PICKER_FOCUS,
  type NativeSettingsHost,
} from "../profile/extensions/lib/native-settings.ts";
import type { PreferencesExtraSection } from "../profile/extensions/lib/agent-preferences.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { globalPropertyValue, ownPropertyValue } from "./helpers/runtime-load.ts";

const BRIDGE_SYMBOL = Symbol.for("choco-pi.native-settings-bridge");
const RULE = "─".repeat(20);
const STALE_MESSAGE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

type HostCall = (this: NativeSettingsHost) => void;
type ModelCommand = (this: NativeSettingsHost, searchTerm?: string) => Promise<void>;

function hostMember(name: string): RuntimeValue {
  return ownPropertyValue(InteractiveMode.prototype, name);
}

function setHostMember(name: string, value: RuntimeValue): void {
  Reflect.set(InteractiveMode.prototype, name, value);
}

function isHostCall(value: RuntimeValue): value is HostCall {
  return isFunction(value);
}

function isModelCommand(value: RuntimeValue): value is ModelCommand {
  return isFunction(value);
}

function patchedSettingsSelector(): HostCall {
  const patched = hostMember("showSettingsSelector");
  assert.ok(isHostCall(patched), "showSettingsSelector is a method");
  return patched;
}

function patchedModelCommand(): ModelCommand {
  const patched = hostMember("handleModelCommand");
  assert.ok(isModelCommand(patched), "handleModelCommand is a method");
  return patched;
}

class FixtureHost implements NativeSettingsHost {
  showSettingsSelector(): void {}

  showSelector(_create: (done: () => void) => RuntimeValue): void {}
}

class SessionHost extends FixtureHost {
  session: RuntimeValue;

  constructor(session: RuntimeValue) {
    super();
    this.session = session;
  }
}

function fakeNativeSettings(items: SettingItem[], changes: [string, string][]) {
  return function fakeShowSettingsSelector(this: NativeSettingsHost): void {
    this.showSelector(() => ({
      component: {
        getSettingsList: () => ({
          items,
          onChange: (id: string, newValue: string) => changes.push([id, newValue]),
        }),
      },
      focus: undefined,
    }));
  };
}

function withPatchedPrototype(showSettingsSelector: RuntimeValue, run: () => void | Promise<void>) {
  return async () => {
    const originalShow = hostMember("showSettingsSelector");
    const originalSetup = hostMember("setupAutocompleteProvider");
    const originalModelCommand = hostMember("handleModelCommand");
    const originalBridge = globalPropertyValue(BRIDGE_SYMBOL);
    setHostMember("showSettingsSelector", showSettingsSelector);
    Reflect.deleteProperty(globalThis, BRIDGE_SYMBOL);
    try {
      await run();
    } finally {
      setHostMember("showSettingsSelector", originalShow);
      setHostMember("setupAutocompleteProvider", originalSetup);
      setHostMember("handleModelCommand", originalModelCommand);
      if (originalBridge === undefined) Reflect.deleteProperty(globalThis, BRIDGE_SYMBOL);
      else Reflect.set(globalThis, BRIDGE_SYMBOL, originalBridge);
    }
  };
}

const ROWS: SettingItem[] = [
  { id: "theme", label: "Theme", currentValue: "nord-dark" },
  { id: "hide-thinking", label: "Hide thinking", currentValue: "false", values: ["true", "false"] },
  { id: "editor-padding", label: "Editor padding", currentValue: "0", values: ["0", "1"] },
  { id: "output-padding", label: "Output padding", currentValue: "1", values: ["0", "1"] },
  { id: "tui-mode", label: "TUI mode", currentValue: "regular", values: ["regular", "fullscreen"] },
  { id: "autocompact", label: "Auto-compact", currentValue: "true", values: ["true", "false"] },
  {
    id: "cache-miss-notices",
    label: "Cache miss notices",
    currentValue: "false",
    values: ["true", "false"],
  },
  { id: "thinking", label: "Thinking level", currentValue: "high" },
  { id: "model-thinking", label: "Default thinking level per model", currentValue: "9 configured" },
  {
    id: "skill-commands",
    label: "Skill commands",
    currentValue: "true",
    values: ["true", "false"],
  },
  { id: "future-row", label: "Future row", currentValue: "off", values: ["off", "on"] },
];

function sectionRowIds(sections: PreferencesExtraSection[], id: string): string[] {
  return (
    sections
      .find((section) => section.id === id)
      ?.buildItems()
      .map((item) => item.id) ?? []
  );
}

test(
  "/settings opens the unified dialog and remembers the interactive mode",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    const opened: NativeSettingsHost[] = [];
    installNativeSettingsBridge((host) => opened.push(host));

    const host = new FixtureHost();
    const patched = patchedSettingsSelector();
    patched.call(host);

    assert.deepEqual(opened, [host]);
    assert.ok(buildNativeSettingsSections().length > 0);
  }),
);

test(
  "Pi's rows form one source the host layout places by id",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    const changes: [string, string][] = [];
    setHostMember("showSettingsSelector", fakeNativeSettings(ROWS, changes));
    installNativeSettingsBridge(() => {});

    const host = new FixtureHost();
    patchedSettingsSelector().call(host);

    const sections = buildNativeSettingsSections();

    assert.deepEqual(
      sections.map((section) => [section.id, section.label, section.mergeInto]),
      [["pi", "Pi", undefined]],
    );
    assert.deepEqual(sectionRowIds(sections, "pi"), [
      "piModel",
      "piScopedModels",
      ...ROWS.map((row) => row.id),
    ]);

    const model = sections.find((section) => section.id === "pi");
    assert.equal(
      model?.buildItems().find((item) => item.id === "thinking")?.label,
      "Reasoning effort",
    );
    const modelItem = model?.buildItems().find((item) => item.id === "piModel");
    assert.ok(modelItem?.submenu instanceof Function, "the picker opens inside the panel");
    assert.deepEqual(model?.handleChange("piModel", "gpt-5.6-luna"), { kind: "update" });

    assert.deepEqual(model?.handleChange("hide-thinking", "true"), { kind: "update" });
    assert.deepEqual(model?.handleChange("tui-mode", "fullscreen"), { kind: "update" });
    assert.deepEqual(changes, [
      ["hide-thinking", "true"],
      ["tui-mode", "fullscreen"],
    ]);

    assert.equal(Object.prototype.hasOwnProperty.call(host, "showSelector"), false);
  }),
);

test(
  "an unreadable settings list degrades to a single explanatory row",
  withPatchedPrototype(
    function brokenShowSettingsSelector(this: NativeSettingsHost): void {
      this.showSelector(() => ({ component: {}, focus: undefined }));
    },
    () => {
      installNativeSettingsBridge(() => {});
      const host = new FixtureHost();
      patchedSettingsSelector().call(host);

      const sections = buildNativeSettingsSections();
      assert.deepEqual(sectionRowIds(sections, "pi"), ["piSettingsUnavailable"]);
      const fallback = sections.find((section) => section.id === "pi");
      assert.deepEqual(fallback?.handleChange("piSettingsUnavailable", "unavailable"), {
        kind: "update",
      });
    },
  ),
);

test(
  "the bridge reports no command context when the host exposes no session",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    installNativeSettingsBridge(() => {});
    assert.equal(createHostCommandContext(new FixtureHost()), undefined);
  }),
);

test(
  "a bare /model opens the dialog on the picker and keeps the pattern form",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), async () => {
    const opened: (RuntimeValue | undefined)[] = [];
    const searched: (string | undefined)[] = [];
    setHostMember("handleModelCommand", function original(searchTerm?: string) {
      searched.push(searchTerm);
      return Promise.resolve();
    });
    installNativeSettingsBridge((_host, focus) => opened.push(focus));

    const host = new FixtureHost();
    const patched = patchedModelCommand();

    await patched.call(host);
    assert.deepEqual(opened, [MODEL_PICKER_FOCUS], "a bare /model routes to the dialog");
    assert.deepEqual(searched, [], "and never reaches Pi's own selector");

    await patched.call(host, "sonnet");
    assert.deepEqual(searched, ["sonnet"], "a pattern keeps Pi's matching");
    assert.equal(opened.length, 1, "and does not open the dialog");
  }),
);

test(
  "a subagent child load leaves the main session's opener in place",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    const opened: string[] = [];
    installNativeSettingsBridge(() => opened.push("main"));
    installNativeSettingsBridge(() => opened.push("child"), { inChildLoad: true });

    patchedSettingsSelector().call(new FixtureHost());

    assert.deepEqual(opened, ["main"]);
  }),
);

test(
  "a child load never installs the bridge on its own",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    const before = hostMember("showSettingsSelector");
    installNativeSettingsBridge(() => {}, { inChildLoad: true });

    assert.equal(hostMember("showSettingsSelector"), before);
    assert.equal(globalPropertyValue(BRIDGE_SYMBOL), undefined);
  }),
);

test(
  "a stale opener falls back to Pi's own UI instead of crashing",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), async () => {
    let nativeMenus = 0;
    const searched: (string | undefined)[] = [];
    setHostMember("showSettingsSelector", function nativeMenu() {
      nativeMenus += 1;
    });
    setHostMember("handleModelCommand", function original(searchTerm?: string) {
      searched.push(searchTerm);
      return Promise.resolve();
    });
    let calls = 0;
    installNativeSettingsBridge(() => {
      calls += 1;
      throw new Error(STALE_MESSAGE);
    });
    const host = new FixtureHost();
    const patchedModel = patchedModelCommand();

    await patchedModel.call(host);
    assert.deepEqual(searched, [undefined], "a bare /model reaches Pi's picker");

    patchedSettingsSelector().call(host);
    assert.equal(nativeMenus, 1, "/settings opens Pi's menu");
    assert.equal(calls, 1, "the stale opener is dropped after its first failure");
  }),
);

test(
  "an opener failure other than staleness still propagates",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    installNativeSettingsBridge(() => {
      throw new Error("boom");
    });
    assert.throws(() => {
      patchedSettingsSelector().call(new FixtureHost());
    }, /boom/);
  }),
);

test("the reasoning effort comes from the live host session", () => {
  const host = (session: RuntimeValue) => new SessionHost(session);
  assert.equal(hostThinkingLevel(host({ thinkingLevel: "xhigh" })), "xhigh");
  assert.equal(hostThinkingLevel(host(undefined)), undefined);
  assert.equal(hostThinkingLevel(host({ thinkingLevel: 3 })), undefined);
  const retired = {
    get thinkingLevel(): string {
      throw new Error(STALE_MESSAGE);
    },
  };
  assert.equal(hostThinkingLevel(host(retired)), undefined);
});

test(
  "the embedded model picker drops the rules Pi draws around it",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    installNativeSettingsBridge(() => {});
    const picker = {
      render: () => [RULE, "", "Scope: all | scoped", "> ", RULE],
      invalidate: () => {},
      handleInput: () => {},
    };
    class ModelPickerHost extends SessionHost {
      showModelSelector(): void {
        this.showSelector(() => ({ component: picker, focus: picker }));
      }
    }
    const host = new ModelPickerHost({ model: { id: "gpt-5.6-luna" } });
    patchedSettingsSelector().call(host);

    const row = buildNativeSettingsSections()
      .find((section) => section.id === "pi")
      ?.buildItems()
      .find((item) => item.id === "piModel");
    assert.equal(row?.currentValue, "gpt-5.6-luna");
    const submenu = row?.submenu?.("gpt-5.6-luna", () => {});
    assert.deepEqual(submenu?.render(40), ["", "Scope: all | scoped", "> "]);
  }),
);

test(
  "a missing native reasoning row is restored in the Model section",
  withPatchedPrototype(
    fakeNativeSettings(
      ROWS.filter((row) => row.id !== "thinking"),
      [],
    ),
    () => {
      installNativeSettingsBridge(() => {});
      const picker = {
        render: () => [RULE, "Reasoning effort", "> high", RULE],
        invalidate: () => {},
        handleInput: () => {},
      };
      class ThinkingPickerHost extends SessionHost {
        showThinkingSelector(): void {
          this.showSelector(() => ({ component: picker, focus: picker }));
        }
      }
      const host = new ThinkingPickerHost({ thinkingLevel: "high" });
      patchedSettingsSelector().call(host);

      const row = buildNativeSettingsSections()
        .find((section) => section.id === "pi")
        ?.buildItems()
        .find((item) => item.id === "thinking");
      assert.equal(row?.label, "Reasoning effort");
      assert.equal(row?.currentValue, "high");
      assert.deepEqual(row?.submenu?.("high", () => {}).render(40), ["Reasoning effort", "> high"]);
    },
  ),
);

function fakeNativeRows(items: RuntimeValue) {
  return function fakeShowSettingsSelector(this: NativeSettingsHost): void {
    this.showSelector(() => ({
      component: { getSettingsList: () => ({ items, onChange: () => {} }) },
      focus: undefined,
    }));
  };
}

test(
  "native rows without a label or a current value degrade to the explanatory row",
  withPatchedPrototype(fakeNativeRows([{ id: "theme" }]), () => {
    installNativeSettingsBridge(() => {});
    patchedSettingsSelector().call(new FixtureHost());

    assert.deepEqual(sectionRowIds(buildNativeSettingsSections(), "pi"), ["piSettingsUnavailable"]);
  }),
);

test(
  "a session that is not Pi's own session yields no command context",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    installNativeSettingsBridge(() => {});
    const lookalike = new SessionHost({
      extensionRunner: {
        createCommandContext: () => ({ waitForIdle: () => {}, getSystemPromptOptions: () => {} }),
      },
    });

    assert.equal(createHostCommandContext(lookalike), undefined);
  }),
);

test(
  "an embedded picker that cannot be invalidated is replaced by the unavailable notice",
  withPatchedPrototype(fakeNativeSettings(ROWS, []), () => {
    installNativeSettingsBridge(() => {});
    const picker = { render: () => ["Scope: all | scoped"], handleInput: () => {} };
    class PartialPickerHost extends SessionHost {
      showModelSelector(): void {
        this.showSelector(() => ({ component: picker, focus: picker }));
      }
    }
    const host = new PartialPickerHost({ model: { id: "gpt-5.6-luna" } });
    patchedSettingsSelector().call(host);

    const row = buildNativeSettingsSections()
      .find((section) => section.id === "pi")
      ?.buildItems()
      .find((item) => item.id === "piModel");
    assert.deepEqual(row?.submenu?.("gpt-5.6-luna", () => {}).render(60), [
      "",
      "  The model selector is unavailable in this session.",
      "",
    ]);
  }),
);
