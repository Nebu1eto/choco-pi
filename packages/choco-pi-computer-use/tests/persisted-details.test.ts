import assert from "node:assert/strict";
import test from "node:test";
import { decodePersistedToolDetails } from "../src/bridge/persisted-details.ts";
import type { JsonObject } from "../src/json.ts";

const ROOT_NODE: JsonObject = {
  ref: "@e1",
  role: "AXWindow",
  subrole: "",
  identifier: "",
  title: "Main",
  description: "",
  value: "",
  actions: [],
  canPress: false,
  canFocus: false,
  canSetValue: false,
  canScroll: false,
  canIncrement: false,
  canDecrement: false,
  isTextInput: false,
  focused: false,
  offscreen: false,
  pictureOnly: false,
  truncated: false,
  text: [],
  children: [],
};

function observation(overrides: JsonObject = {}): JsonObject {
  return {
    tool: "observe_ui",
    target: { app: "Notes", pid: 41.9, windowId: 7, windowTitle: 3 },
    capture: { stateId: "s1", width: "800", height: 600, scaleFactor: 2, timestamp: 1_000 },
    outline: { lookId: "look-1", root: ROOT_NODE },
    note: { windowRef: "@r1", title: "Main", pairing: "exact", regions: [] },
    ...overrides,
  };
}

test("find_roots rows are decoded one by one with their documented defaults", () => {
  const decoded = decodePersistedToolDetails({
    tool: "find_roots",
    windows: [
      { windowRef: "@r2", pid: 12.7, app: 5, framePoints: { x: "4", w: 0 }, isMain: true },
      { windowRef: "@r3" },
      "not a row",
      { windowRef: "@r4", pid: 9, windowId: 3.5, windowTitle: "Inbox", isFocused: "true" },
    ],
  });
  assert.deepEqual(decoded, {
    kind: "roots",
    windows: [
      {
        ref: "@r2",
        appName: "Unknown App",
        bundleId: undefined,
        pid: 12,
        windowTitle: "(untitled)",
        windowId: undefined,
        nativeWindowRef: undefined,
        framePoints: { x: 4, y: 0, w: 1, h: 1 },
        scaleFactor: 1,
        isMinimized: false,
        isOnscreen: false,
        isMain: true,
        isFocused: false,
      },
      {
        ref: "@r4",
        appName: "Unknown App",
        bundleId: undefined,
        pid: 9,
        windowTitle: "Inbox",
        windowId: 3,
        nativeWindowRef: undefined,
        framePoints: { x: 0, y: 0, w: 1, h: 1 },
        scaleFactor: 1,
        isMinimized: false,
        isOnscreen: false,
        isMain: false,
        isFocused: false,
      },
    ],
  });
});

test("a desktop observation decodes its target, capture, outline and note", () => {
  const decoded = decodePersistedToolDetails(observation());
  assert.equal(decoded?.kind, "desktop");
  if (decoded?.kind !== "desktop") return;
  const { target, capture, outline, note } = decoded.observation;
  assert.deepEqual(target, {
    appName: "Notes",
    bundleId: undefined,
    pid: 41,
    windowTitle: "(untitled)",
    windowId: 7,
    windowRef: undefined,
    nativeWindowRef: undefined,
  });
  assert.deepEqual(capture, {
    stateId: "s1",
    width: 800,
    height: 600,
    scaleFactor: 2,
    timestamp: 1_000,
  });
  assert.deepEqual(outline, { lookId: "look-1", root: ROOT_NODE });
  assert.equal(note?.windowRef, "@r1");
});

test("a malformed note is dropped, while a malformed outline, target or capture drops the record", () => {
  const withoutNote = decodePersistedToolDetails(observation({ note: { windowRef: 1 } }));
  assert.equal(
    withoutNote?.kind === "desktop" ? withoutNote.observation.note : "missing",
    undefined,
  );
  assert.equal(
    decodePersistedToolDetails(observation({ outline: { root: ROOT_NODE } })),
    undefined,
  );
  assert.equal(
    decodePersistedToolDetails(observation({ outline: { lookId: "l", root: { ref: "@e1" } } })),
    undefined,
  );
  assert.equal(
    decodePersistedToolDetails(observation({ target: { app: "Notes", pid: 1 } })),
    undefined,
  );
  assert.equal(decodePersistedToolDetails(observation({ capture: { width: 10 } })), undefined);
});
