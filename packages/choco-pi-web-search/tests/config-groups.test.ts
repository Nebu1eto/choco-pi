import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityShortcut,
  DEFAULT_SHORTCUTS,
  isCommandEnabled,
  isToolEnabled,
} from "../extension-config.ts";

test("the activity shortcut accepts only key ids and otherwise keeps the default", () => {
  assert.equal(activityShortcut({ shortcuts: { activity: "ctrl+alt+w" } }), "ctrl+alt+w");
  assert.equal(activityShortcut({ shortcuts: { activity: "shift++" } }), "shift++");
  for (const shortcuts of [
    { activity: 5 },
    { activity: "" },
    { activity: "ctrl+ctrl+w" },
    "ctrl+w",
    null,
  ]) {
    assert.equal(activityShortcut({ shortcuts }), DEFAULT_SHORTCUTS.activity);
  }
});

test("tool and command switches honour only boolean enabled flags", () => {
  assert.equal(
    isToolEnabled({ tools: { fetchContent: { enabled: false } } }, "fetchContent"),
    false,
  );
  assert.equal(isToolEnabled({ tools: { fetchContent: { enabled: "no" } } }, "fetchContent"), true);
  assert.equal(isToolEnabled({ tools: "off" }, "fetchContent"), true);
  assert.equal(isToolEnabled({ webSearch: { enabled: false } }, "webSearch"), false);
  assert.equal(isToolEnabled({ webSearch: { enabled: false } }, "fetchContent"), true);
  assert.equal(isToolEnabled({ webSearch: { enabled: 0 } }, "sourceCheck"), true);
  assert.equal(isCommandEnabled({ commands: { search: { enabled: false } } }, "search"), false);
  assert.equal(isCommandEnabled({ commands: { search: false } }, "search"), true);
});
